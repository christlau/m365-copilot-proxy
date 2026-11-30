#!/bin/bash
# Copy MSAL token cache from Windows to WSL so the WSL proxy can run silently
WIN_CACHE="/mnt/c/Users/lauch/.config/opencode-m365/msal-cache.json"
WSL_CACHE="$HOME/.config/opencode-m365/msal-cache.json"

if [ -f "$WIN_CACHE" ]; then
    cp "$WIN_CACHE" "$WSL_CACHE"
    chmod 600 "$WSL_CACHE"
    echo "Token cache synced from Windows to WSL."
    echo "You can now start the WSL proxy with: cd ~/m365-copilot-proxy && pnpm proxy"
else
    echo "ERROR: No Windows token cache found at $WIN_CACHE"
    echo "Run start-proxy.bat on Windows first to complete the interactive login."
fi
