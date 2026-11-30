/**
 * POST /v1/messages  — Anthropic Messages API compatibility layer.
 *
 * Translates an Anthropic-format request to the OpenAI-format ChatCompletionRequest,
 * delegates to handleChatCompletion (which drives the M365 Copilot backend), then
 * translates the response back to Anthropic format — including SSE streaming.
 *
 * Compatible clients: Claude Code, any tool that speaks the Anthropic Messages API.
 *
 * Model mapping (Anthropic ID → M365 model ID):
 *   claude-opus-*          → gpt-5.6-think-deeper  (best reasoning available on Basic)
 *   claude-sonnet-5*       → claude-sonnet-5.5      (native tone, needs paid tier)
 *   claude-sonnet-*        → m365-copilot           (default magic router, Basic OK)
 *   claude-haiku-* / -instant-* → gpt-5.6-quick
 *   known M365 ID          → pass through unchanged
 */

import { ChatCompletionRequest, handleChatCompletion } from "@m365-copilot/proxy-lib";
import { z } from "zod/v4";
import { pool } from "../../server-pool";

// ---------------------------------------------------------------------------
// Anthropic request schema (subset — enough to drive the OpenAI backend)
// ---------------------------------------------------------------------------

const AnthropicContentBlock = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image"),
    source: z.object({
      type: z.enum(["base64", "url"]),
      media_type: z.string().optional(),
      data: z.string().optional(),
      url: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: z.any(),
  }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }))]).optional(),
  }),
]);

const AnthropicMessage = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(AnthropicContentBlock)]),
});

const AnthropicTool = z.object({
  name: z.string(),
  description: z.string().optional(),
  input_schema: z.any(),
});

const AnthropicRequest = z.object({
  model: z.string().default("m365-copilot"),
  max_tokens: z.number().optional(),
  messages: z.array(AnthropicMessage).min(1),
  system: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string() }))]).optional(),
  stream: z.boolean().optional().default(false),
  temperature: z.number().optional(),
  tools: z.array(AnthropicTool).optional(),
  tool_choice: z.any().optional(),
  stop_sequences: z.array(z.string()).optional(),
  metadata: z.any().optional(),
});

// ---------------------------------------------------------------------------
// Model mapping
// ---------------------------------------------------------------------------

// M365 model IDs recognised by the cramt proxy (from core/src/copilot.test.ts).
const KNOWN_M365_MODELS = new Set([
  "m365-copilot", "think-deeper", "quick",
  "gpt-5.5-think-deeper", "gpt-5.6", "gpt-5.6-quick", "gpt-5.6-think-deeper",
  "gpt-6-think-deeper", "gpt-6-sol",
  "claude-sonnet-5", "claude-sonnet-5.5",
]);

function mapModel(anthropicModel: string): string {
  if (KNOWN_M365_MODELS.has(anthropicModel)) return anthropicModel;
  const m = anthropicModel.toLowerCase();
  if (m.includes("opus"))                              return "gpt-5.6-think-deeper";
  if (m.includes("sonnet-5") || m.includes("sonnet5")) return "claude-sonnet-5.5";
  if (m.includes("haiku") || m.includes("instant"))   return "gpt-5.6-quick";
  if (m.includes("sonnet"))                            return "m365-copilot";
  return "m365-copilot"; // fallback for unknown Anthropic IDs
}

// ---------------------------------------------------------------------------
// Request translation: Anthropic → OpenAI
// ---------------------------------------------------------------------------

function extractSystemText(system: z.infer<typeof AnthropicRequest>["system"]): string | null {
  if (!system) return null;
  if (typeof system === "string") return system;
  return system.map((b) => b.text || "").join("\n").trim() || null;
}

function anthropicContentToOpenAI(content: z.infer<typeof AnthropicMessage>["content"]): string | null {
  if (typeof content === "string") return content;
  const textBlocks = content.filter((b) => b.type === "text") as Array<{ type: "text"; text: string }>;
  return textBlocks.map((b) => b.text).join("\n") || null;
}

function anthropicMessagesToOpenAI(
  messages: z.infer<typeof AnthropicRequest>["messages"],
  systemPrompt: string | null,
): z.infer<typeof ChatCompletionRequest>["messages"] {
  const result: z.infer<typeof ChatCompletionRequest>["messages"] = [];

  if (systemPrompt) {
    result.push({ role: "system" as const, content: systemPrompt });
  }

  for (const msg of messages) {
    const content = msg.content;

    if (typeof content === "string") {
      result.push({ role: msg.role, content });
      continue;
    }

    // Check for tool_use blocks (assistant making tool calls)
    const toolUseBlocks = content.filter((b) => b.type === "tool_use") as Array<{
      type: "tool_use"; id: string; name: string; input: any;
    }>;

    if (toolUseBlocks.length > 0 && msg.role === "assistant") {
      const textContent = anthropicContentToOpenAI(content.filter((b) => b.type === "text"));
      result.push({
        role: "assistant" as const,
        content: textContent,
        tool_calls: toolUseBlocks.map((b) => ({
          id: b.id,
          type: "function" as const,
          function: {
            name: b.name,
            arguments: JSON.stringify(b.input ?? {}),
          },
        })),
      });
      continue;
    }

    // Check for tool_result blocks (user providing tool outputs)
    const toolResultBlocks = content.filter((b) => b.type === "tool_result") as Array<{
      type: "tool_result"; tool_use_id: string; content?: any;
    }>;

    if (toolResultBlocks.length > 0) {
      for (const tr of toolResultBlocks) {
        const trContent = typeof tr.content === "string"
          ? tr.content
          : Array.isArray(tr.content)
            ? tr.content.map((c: any) => c.text || "").join("\n")
            : "";
        result.push({
          role: "tool" as const,
          tool_call_id: tr.tool_use_id,
          content: trContent,
        });
      }
      continue;
    }

    // Plain user/assistant message — concatenate text blocks
    result.push({ role: msg.role, content: anthropicContentToOpenAI(content) ?? "" });
  }

  return result;
}

function anthropicToolsToOpenAI(
  tools?: z.infer<typeof AnthropicRequest>["tools"],
): z.infer<typeof ChatCompletionRequest>["tools"] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

function anthropicToolChoiceToOpenAI(
  choice: any,
): z.infer<typeof ChatCompletionRequest>["tool_choice"] {
  if (!choice) return undefined;
  if (choice.type === "auto")  return "auto";
  if (choice.type === "any")   return "required";
  if (choice.type === "none")  return "none";
  if (choice.type === "tool")  return { type: "function" as const, function: { name: choice.name } };
  return "auto";
}

// ---------------------------------------------------------------------------
// Response translation: OpenAI → Anthropic (non-streaming)
// ---------------------------------------------------------------------------

function finishReasonToAnthropic(r: string | null): string {
  if (r === "tool_calls") return "tool_use";
  if (r === "length")     return "max_tokens";
  return "end_turn";
}

function openAIResponseToAnthropic(oai: any, originalModel: string): any {
  const choice  = oai.choices?.[0];
  const message = choice?.message ?? {};
  const content: any[] = [];

  if (message.content) {
    content.push({ type: "text", text: message.content });
  }

  if (message.tool_calls?.length) {
    for (const tc of message.tool_calls) {
      let input: any = {};
      try { input = JSON.parse(tc.function?.arguments ?? "{}"); } catch {}
      content.push({ type: "tool_use", id: tc.id, name: tc.function?.name, input });
    }
  }

  return {
    id:            oai.id?.replace(/^chatcmpl-/, "msg_") ?? `msg_${Date.now()}`,
    type:          "message",
    role:          "assistant",
    content,
    model:         originalModel,
    stop_reason:   finishReasonToAnthropic(choice?.finish_reason ?? null),
    stop_sequence: null,
    usage: {
      input_tokens:  oai.usage?.prompt_tokens    ?? 0,
      output_tokens: oai.usage?.completion_tokens ?? 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Stream transformation: OpenAI SSE → Anthropic SSE
// ---------------------------------------------------------------------------

/**
 * Reads an OpenAI-format SSE ReadableStream and writes Anthropic-format SSE
 * into `writer`. Handles text deltas, tool-call deltas, usage, and [DONE].
 */
async function transformOAIStreamToAnthropic(
  oaiBody: ReadableStream<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
  msgId: string,
  originalModel: string,
): Promise<void> {
  const enc     = new TextEncoder();
  const dec     = new TextDecoder();
  const send    = async (event: string, data: unknown) => {
    await writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };

  const reader  = oaiBody.getReader();
  let   buffer  = "";
  let   inputTokens  = 0;
  let   outputTokens = 0;
  let   stopReason   = "end_turn";
  let   textStarted  = false;
  // tool-call accumulation: index → {id, name, argsChunks}
  const tcAcc: Record<number, { id: string; name: string; args: string }> = {};

  await send("message_start", {
    type: "message_start",
    message: {
      id: msgId, type: "message", role: "assistant",
      content: [], model: originalModel,
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += dec.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const raw = line.slice(6).trimEnd();
        if (raw === "[DONE]") {
          // Flush any accumulated tool calls as content blocks
          for (const [idxStr, tc] of Object.entries(tcAcc)) {
            const idx = Number(idxStr);
            await send("content_block_start", {
              type: "content_block_start",
              index: textStarted ? idx + 1 : idx,
              content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} },
            });
            let input: any = {};
            try { input = JSON.parse(tc.args); } catch {}
            await send("content_block_delta", {
              type: "content_block_delta",
              index: textStarted ? idx + 1 : idx,
              delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
            });
            await send("content_block_stop", {
              type: "content_block_stop",
              index: textStarted ? idx + 1 : idx,
            });
          }
          if (textStarted) {
            await send("content_block_stop", { type: "content_block_stop", index: 0 });
          }
          await send("message_delta", {
            type: "message_delta",
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: outputTokens },
          });
          await send("message_stop", { type: "message_stop" });
          return;
        }

        let chunk: any;
        try { chunk = JSON.parse(raw); } catch { continue; }

        const delta       = chunk.choices?.[0]?.delta;
        const finishReason = chunk.choices?.[0]?.finish_reason;
        if (finishReason) stopReason = finishReasonToAnthropic(finishReason);

        // Usage from the final chunk (stream_options.include_usage)
        if (chunk.usage) {
          inputTokens  = chunk.usage.prompt_tokens    ?? inputTokens;
          outputTokens = chunk.usage.completion_tokens ?? outputTokens;
        }

        if (!delta) continue;

        // Text content delta
        if (typeof delta.content === "string" && delta.content !== "") {
          if (!textStarted) {
            textStarted = true;
            await send("content_block_start", {
              type: "content_block_start", index: 0,
              content_block: { type: "text", text: "" },
            });
            await send("ping", { type: "ping" });
          }
          outputTokens += Math.ceil(delta.content.length / 4); // rough est.
          await send("content_block_delta", {
            type: "content_block_delta", index: 0,
            delta: { type: "text_delta", text: delta.content },
          });
        }

        // Tool-call deltas
        if (delta.tool_calls?.length) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!tcAcc[idx]) tcAcc[idx] = { id: tc.id ?? "", name: tc.function?.name ?? "", args: "" };
            if (tc.id)                    tcAcc[idx].id    = tc.id;
            if (tc.function?.name)        tcAcc[idx].name  = tc.function.name;
            if (tc.function?.arguments)   tcAcc[idx].args += tc.function.arguments;
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
    try { await writer.close(); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

export default defineEventHandler(async (event) => {
  let anthReq: z.infer<typeof AnthropicRequest>;
  try {
    anthReq = AnthropicRequest.parse(await readBody(event));
  } catch (err: any) {
    return new Response(
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: err.message } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  const originalModel = anthReq.model;
  const m365Model     = mapModel(anthReq.model);
  const systemText    = extractSystemText(anthReq.system);
  const oaiMessages   = anthropicMessagesToOpenAI(anthReq.messages, systemText);

  let oaiBody: z.infer<typeof ChatCompletionRequest>;
  try {
    oaiBody = ChatCompletionRequest.parse({
      model:       m365Model,
      messages:    oaiMessages,
      stream:      anthReq.stream,
      max_tokens:  anthReq.max_tokens,
      temperature: anthReq.temperature,
      tools:       anthropicToolsToOpenAI(anthReq.tools),
      tool_choice: anthropicToolChoiceToOpenAI(anthReq.tool_choice),
    });
  } catch (err: any) {
    return new Response(
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: err.message } }),
      { status: 422, headers: { "Content-Type": "application/json" } },
    );
  }

  // Client disconnect propagation
  const ac  = new AbortController();
  const req = event.node?.req;
  const res = event.node?.res;
  if (req && res) {
    let finished = false;
    res.once("finish", () => { finished = true; });
    const maybeAbort = () => { if (!finished && !res.writableEnded) ac.abort(); };
    req.once("close", maybeAbort);
    res.once("close", maybeAbort);
  }

  const oaiResponse = await handleChatCompletion(oaiBody, pool, { signal: ac.signal });

  // ---- Non-streaming: translate JSON response ----
  if (!anthReq.stream) {
    let oaiJson: any;
    try {
      oaiJson = await oaiResponse.json();
    } catch {
      return new Response(
        JSON.stringify({ type: "error", error: { type: "api_error", message: "Upstream returned non-JSON" } }),
        { status: 502, headers: { "Content-Type": "application/json" } },
      );
    }
    if (!oaiResponse.ok) {
      return new Response(
        JSON.stringify({ type: "error", error: { type: "api_error", message: oaiJson?.error?.message ?? "Upstream error" } }),
        { status: oaiResponse.status, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify(openAIResponseToAnthropic(oaiJson, originalModel)),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  // ---- Streaming: pipe through transform ----
  if (!oaiResponse.body) {
    return new Response(
      JSON.stringify({ type: "error", error: { type: "api_error", message: "Upstream returned no body" } }),
      { status: 502, headers: { "Content-Type": "application/json" } },
    );
  }

  const msgId = `msg_${Date.now().toString(36)}`;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  // Run transform in background — h3 returns `readable` immediately.
  transformOAIStreamToAnthropic(oaiResponse.body, writer, msgId, originalModel).catch(() => {
    try { writer.abort(); } catch {}
  });

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type":  "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection":    "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});
