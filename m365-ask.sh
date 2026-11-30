#!/bin/bash
# m365-ask — Ask M365 Copilot as an advisor from any KiroCrew session or terminal
#
# USAGE:
#   m365-ask "Your question"                        # default model (m365-copilot / GPT-5.6 Sol)
#   m365-ask --think "Complex reasoning question"   # think-deeper model (slower, deeper)
#   m365-ask --quick "Simple lookup question"       # quick model (fast, lightweight)
#   m365-ask --model gpt-6-sol "Question"           # any specific model
#   m365-ask --system "You are a security expert" "Review this..."
#   cat file.tf | m365-ask "Is this correct Terraform?"
#   cat file.tf | m365-ask --think "Deep review of this Terraform"
#
# AVAILABLE MODELS (from /v1/models):
#   m365-copilot, auto, quick, think-deeper
#   gpt-5.6, gpt-5.6-quick, gpt-5.6-think-deeper
#   gpt-6-sol, gpt-6.1-sol (premium, may be rate-limited)
#   claude-sonnet, claude-sonnet-4.6, claude-sonnet-5
#   claude-opus, claude-opus-4.8 (premium)
#
# NOTE: gpt-6-sol requires premium M365 Copilot seat (may 429 on Basic)

PROXY_PORT=${M365_PROXY_PORT:-4141}
PROXY_DIR="$HOME/m365-copilot-proxy"
MODEL="m365-copilot"
SYSTEM_PROMPT="You are a senior technical advisor with deep expertise in AWS, cloud architecture, and software engineering. Provide concise, accurate, actionable answers."
QUESTION=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --think|-t)
            MODEL="think-deeper"
            shift ;;
        --quick|-q)
            MODEL="quick"
            shift ;;
        --model|-m)
            MODEL="$2"
            shift 2 ;;
        --system|-s)
            SYSTEM_PROMPT="$2"
            shift 2 ;;
        *)
            QUESTION="$1"
            shift ;;
    esac
done

# read from stdin if no question arg
if [ -z "$QUESTION" ]; then
    QUESTION=$(cat)
fi

if [ -z "$QUESTION" ]; then
    echo "Usage: m365-ask [--think|--quick|--model <id>] [--system <prompt>] \"question\""
    echo "       cat file | m365-ask [--think] \"question about the file\""
    exit 1
fi

# --- ensure proxy is running ---
if ! curl -sf "http://localhost:$PROXY_PORT/v1/models" >/dev/null 2>&1; then
    echo "[m365] Starting proxy..." >&2
    cd "$PROXY_DIR"
    nohup pnpm proxy > /tmp/m365-proxy.log 2>&1 &
    for i in $(seq 1 15); do
        sleep 1
        curl -sf "http://localhost:$PROXY_PORT/v1/models" >/dev/null 2>&1 && break
        [ $i -eq 15 ] && { echo "[m365] ERROR: Proxy failed. Check /tmp/m365-proxy.log" >&2; exit 1; }
    done
    echo "[m365] Proxy ready." >&2
fi

echo "[m365] Asking ${MODEL}..." >&2

# --- call ---
python3 - "$MODEL" "$SYSTEM_PROMPT" "$QUESTION" "$PROXY_PORT" << 'PYEOF'
import json, sys, urllib.request, urllib.error

model, system, question, port = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

payload = json.dumps({
    "model": model,
    "messages": [
        {"role": "system", "content": system},
        {"role": "user",   "content": question}
    ]
}).encode()

req = urllib.request.Request(
    f"http://localhost:{port}/v1/chat/completions",
    data=payload,
    headers={"Content-Type": "application/json"}
)
try:
    with urllib.request.urlopen(req, timeout=120) as resp:
        r = json.load(resp)
        print(r["choices"][0]["message"]["content"])
except urllib.error.HTTPError as e:
    body = e.read().decode()
    print(f"ERROR {e.code}: {body}", file=sys.stderr)
    sys.exit(1)
PYEOF
