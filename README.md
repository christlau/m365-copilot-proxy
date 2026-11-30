# m365-copilot-proxy

Local proxy that exposes your Microsoft 365 Copilot work/school account as OpenAI-compatible and Anthropic-compatible API endpoints — no paid API key needed.

## Endpoints

| Endpoint | Schema | Use with |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI | pi, OpenCode, Codex, any OpenAI client |
| `POST /v1/messages` | Anthropic | Claude Code, any Anthropic client |
| `GET /v1/models` | — | model discovery |
| `GET /health` | — | health check |

## Available models

| Model ID | Description |
|---|---|
| `m365-copilot` | Default (GPT-5.6 Sol) — works on any work account including Basic |
| `gpt-5.6` | GPT-5.6 explicit |
| `gpt-5.6-quick` | Fast, lightweight responses |
| `gpt-5.6-think-deeper` | GPT-5.6 with extended reasoning |
| `gpt-6-think-deeper` | GPT-6 deep reasoning (may require paid tier) |
| `think-deeper` | Alias for deep reasoning |
| `quick` | Alias for fast responses |
| `claude-sonnet-5.5` | Claude Sonnet 5.5 tone (requires paid M365 seat) |

## Prerequisites

- Node.js 24+, pnpm 10+
- Work/school Entra ID account with M365 Copilot Chat (Basic tier is fine for GPT-5.6)
- A display for first-time interactive login **or** a TOTP base32 secret for headless login

## Install

```sh
git clone https://github.com/christlau/m365-copilot-proxy
cd m365-copilot-proxy
pnpm install
pnpm build
```

## First-time login

Create `~/.config/opencode-m365/secrets.json` with at minimum your email:

```json
{ "email": "you@company.com" }
```

Start with interactive login (opens a browser window once, then caches the token):

```sh
M365_ENABLE_INTERACTIVE_APPROVAL=1 pnpm proxy
```

Sign in normally. The MSAL token is cached at `~/.config/opencode-m365/msal-cache.json` and silently refreshed for ~90 days. After the first login, re-auths via the persistent browser profile complete with no user interaction (SSO).

**Headless / no display:** Add `password` and `mfaSecret` (TOTP base32 key) to `secrets.json` for fully automated login without a browser.

## Start

```sh
pnpm proxy              # starts on http://localhost:4141
pnpm proxy 4200         # custom port
```

Or use the included helper (checks token expiry, starts the proxy idempotently):

```sh
m365-start.sh
```

## Use with pi

```sh
pi --provider m365-copilot --model m365-copilot
pi --provider m365-copilot --model gpt-5.6-think-deeper
```

Configure `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "m365-copilot": {
      "baseUrl": "http://localhost:4141/v1",
      "api": "openai-completions",
      "apiKey": "not-needed",
      "models": [
        { "id": "m365-copilot", "name": "M365 Copilot (GPT-5.6)" },
        { "id": "gpt-5.6-think-deeper", "name": "GPT-5.6 Think-Deeper" },
        { "id": "quick", "name": "Quick" }
      ]
    }
  }
}
```

## Use with Claude Code

```sh
export ANTHROPIC_BASE_URL=http://localhost:4141
export ANTHROPIC_API_KEY=not-needed
claude
```

Incoming `claude-opus-*` model requests map to `gpt-5.6-think-deeper`; `claude-sonnet-*` to `m365-copilot`; `claude-haiku-*` to `quick`. You can also pass M365 model IDs directly.

## Use with OpenCode

```sh
opencode config set api.base_url http://localhost:4141/v1
opencode config set api.key not-needed
opencode run --model m365-copilot/m365-copilot
```

## m365-ask (CLI advisor)

Included helper script for quick one-shot advice from any terminal or KiroCrew session:

```sh
m365-ask "explain this error"
m365-ask --think "review this architecture decision"
m365-ask --quick "what flag does grep use for case-insensitive?"
cat main.py | m365-ask "what does this do?"
cat policy.json | m365-ask --think "is this least-privilege?"
```

## Linux notes

On a Linux desktop with a display, `M365_ENABLE_INTERACTIVE_APPROVAL=1` opens a browser window natively — no Windows or WSL required.

**WSL2 phantom socket (port stuck in use):** Run `netsh interface portproxy reset` in Windows PowerShell once to clear stale WSL port forwarding state.

**Token expired on Windows:** Run `start-proxy.bat` in the repo root on Windows, complete the browser login, then copy the token cache to WSL:

```sh
sync-token-from-windows.sh
```

## Protocol details

The M365 Copilot WebSocket/SignalR protocol, auth flow, tones, throttling behaviour, and tool-calling implementation are documented in [`docs/m365-copilot-api.md`](docs/m365-copilot-api.md).
