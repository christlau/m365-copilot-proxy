#!/bin/bash
# m365-start.sh — Start M365 Copilot proxy, auto-refresh token if needed
set -e

PROXY_DIR="$HOME/m365-copilot-proxy"
CACHE_FILE="$HOME/.config/opencode-m365/msal-cache.json"
WIN_CACHE="/mnt/c/Users/lauch/.config/opencode-m365/msal-cache.json"
PROXY_LOG="/tmp/m365-proxy.log"
PROXY_PORT=${M365_PROXY_PORT:-4141}
REFRESH_MARGIN_SEC=300  # refresh if expiring within 5 min

# --- check if proxy is already running ---
if curl -sf "http://localhost:$PROXY_PORT/v1/models" >/dev/null 2>&1; then
    echo "[m365] Proxy already running on :$PROXY_PORT"
    exit 0
fi

# --- check token expiry ---
token_ok() {
    python3 - <<'PYEOF'
import json, time, sys, os
cache_file = os.path.expanduser("~/.config/opencode-m365/msal-cache.json")
margin = int(os.environ.get("REFRESH_MARGIN_SEC", 300))
try:
    with open(cache_file) as f:
        cache = json.load(f)
    tokens = cache.get("AccessToken", {})
    if not tokens:
        sys.exit(1)  # no token
    now = int(time.time())
    for v in tokens.values():
        exp = int(v.get("expires_on", 0))
        if exp - now > margin:
            sys.exit(0)  # token valid
    sys.exit(2)  # token expiring soon (but refresh token still valid)
except Exception:
    sys.exit(1)  # no cache
PYEOF
}

token_ok
STATUS=$?

if [ $STATUS -eq 1 ]; then
    echo "[m365] No token cache found."
    echo "[m365] Run start-proxy.bat on Windows first, then sync-token-from-windows.sh"
    exit 1
elif [ $STATUS -eq 2 ]; then
    echo "[m365] Access token expiring soon — syncing from Windows..."
    if [ -f "$WIN_CACHE" ]; then
        cp "$WIN_CACHE" "$CACHE_FILE"
        chmod 600 "$CACHE_FILE"
        echo "[m365] Token synced from Windows."
    else
        echo "[m365] Windows cache not found. Proxy will use MSAL silent refresh."
    fi
fi

# --- start proxy in background ---
echo "[m365] Starting proxy on :$PROXY_PORT..."
cd "$PROXY_DIR"
nohup pnpm proxy "$PROXY_PORT" > "$PROXY_LOG" 2>&1 &
PROXY_PID=$!

# --- wait for it to be ready ---
for i in $(seq 1 15); do
    sleep 1
    if curl -sf "http://localhost:$PROXY_PORT/v1/models" >/dev/null 2>&1; then
        echo "[m365] Proxy ready (PID $PROXY_PID) — http://localhost:$PROXY_PORT"
        echo "[m365] Use with pi: pi --model m365-copilot/m365-copilot"
        exit 0
    fi
done

echo "[m365] Proxy did not start in time. Check $PROXY_LOG"
exit 1
