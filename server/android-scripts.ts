export function generateTermuxScript(opts: {
  baseUrl: string;
  token: string;
  deviceName: string;
}): string {
  const safeBase = opts.baseUrl.replace(/\/+$/, '');
  const safeToken = opts.token;
  const safeName = opts.deviceName.replace(/'/g, '');

  return `#!/data/data/com.termux/files/usr/bin/bash
# PasteLine — True Background Bidirectional Clipboard Sync for Android (Termux + Termux:API)
# Device: ${safeName}
# Server: ${safeBase}

set -euo pipefail

SERVER="${safeBase}"
TOKEN="${safeToken}"
POLL_INTERVAL="0.8"

if ! command -v termux-clipboard-get >/dev/null 2>&1 || ! command -v termux-clipboard-set >/dev/null 2>&1; then
  echo "[PasteLine] Missing termux-api package."
  echo "  1. Install 'Termux:API' companion app from F-Droid"
  echo "  2. Run: pkg install termux-api curl"
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "[PasteLine] Installing curl..."
  pkg install -y curl
fi

STATE_DIR="\${HOME}/.pasteline"
mkdir -p "\$STATE_DIR"
LAST_HASH_FILE="\$STATE_DIR/last_hash"
echo -n "" > "\$LAST_HASH_FILE"

hash_text() {
  printf '%s' "\$1" | sha256sum | awk '{print \$1}'
}

echo "[PasteLine] Connected to \$SERVER as '${safeName}'"
echo "[PasteLine] Tip: Run 'termux-wake-lock' so Android keeps syncing with the screen off."
echo "[PasteLine] Press Ctrl+C to stop."

# 1. Background listener: receives laptop clipboard updates in real time via SSE
(
  while true; do
    curl -sS -N --max-time 0 \\
      -H "Authorization: Bearer \$TOKEN" \\
      "\$SERVER/api/events" 2>/dev/null | while IFS= read -r line; do
        case "\$line" in
          data:*)
            payload="\${line#data: }"
            # Payload format for text clips: TEXT|<sha256>|<base64_utf8>
            if [[ "\$payload" == TEXT\\|* ]]; then
              rest="\${payload#TEXT|}"
              incoming_hash="\${rest%%|*}"
              b64="\${rest#*|}"
              current_hash="\$(cat "\$LAST_HASH_FILE" 2>/dev/null || true)"
              if [[ -n "\$incoming_hash" && "\$incoming_hash" != "\$current_hash" ]]; then
                echo -n "\$incoming_hash" > "\$LAST_HASH_FILE"
                printf '%s' "\$b64" | base64 -d | termux-clipboard-set
                echo "[PasteLine] ← Laptop clipboard synced to Android (\${incoming_hash:0:8})"
              fi
            fi
            ;;
        esac
      done
    sleep 2
  done
) &
SSE_PID=\$!

cleanup() {
  kill "\$SSE_PID" 2>/dev/null || true
  exit 0
}
trap cleanup INT TERM

# Seed initial clipboard hash
init_clip="\$(termux-clipboard-get 2>/dev/null || true)"
if [[ -n "\$init_clip" ]]; then
  hash_text "\$init_clip" > "\$LAST_HASH_FILE"
fi

# 2. Foreground watcher: pushes Android clipboard copies instantly to laptop
while true; do
  clip="\$(termux-clipboard-get 2>/dev/null || true)"
  if [[ -n "\$clip" ]]; then
    h="\$(hash_text "\$clip")"
    last="\$(cat "\$LAST_HASH_FILE" 2>/dev/null || true)"
    if [[ "\$h" != "\$last" ]]; then
      echo -n "\$h" > "\$LAST_HASH_FILE"
      if printf '%s' "\$clip" | curl -sS -f -X POST \\
        -H "Authorization: Bearer \$TOKEN" \\
        -H "Content-Type: text/plain; charset=utf-8" \\
        --data-binary @- \\
        "\$SERVER/api/clip" >/dev/null 2>&1; then
        echo "[PasteLine] → Android clipboard pushed to Laptop (\${h:0:8})"
      fi
    fi
  fi
  sleep "\$POLL_INTERVAL"
done
`;
}

export function generateHttpShortcutsConfig(opts: {
  baseUrl: string;
  token: string;
}): Record<string, unknown> {
  const safeBase = opts.baseUrl.replace(/\/+$/, '');
  return {
    version: 70,
    compatibilityVersion: 70,
    categories: [
      {
        id: 'pasteline-cat',
        name: 'PasteLine',
        shortcuts: [
          {
            id: 'pasteline-push',
            name: 'Send Clipboard to Laptop',
            description: 'Sends your Android clipboard or shared text straight to your laptop Ctrl+V.',
            iconName: 'flat_color_arrow_up',
            method: 'POST',
            url: `${safeBase}/api/clip`,
            requestBodyType: 'custom_text',
            contentType: 'text/plain; charset=utf-8',
            bodyContent: '{pasteline_clip}',
            headers: [
              {
                id: 'h-auth-push',
                key: 'Authorization',
                value: `Bearer ${opts.token}`,
              },
            ],
            responseHandling: {
              uiType: 'toast',
              successOutput: 'message',
              successMessage: 'Sent to Laptop clipboard',
              failureOutput: 'detailed',
            },
          },
          {
            id: 'pasteline-pull',
            name: 'Pull Laptop Clipboard',
            description: 'Fetches the latest laptop clipboard item and copies it to Android.',
            iconName: 'flat_color_arrow_down',
            method: 'GET',
            url: `${safeBase}/api/clip/latest?raw=1`,
            headers: [
              {
                id: 'h-auth-pull',
                key: 'Authorization',
                value: `Bearer ${opts.token}`,
              },
            ],
            codeOnSuccess: 'copyToClipboard(response.body); showToast("Copied from Laptop");',
            responseHandling: {
              uiType: 'none',
              successOutput: 'none',
              failureOutput: 'detailed',
            },
          },
        ],
      },
    ],
    variables: [
      {
        id: 'pasteline_clip',
        key: 'pasteline_clip',
        type: 'clipboard',
        title: 'Clipboard Content',
        shareSupport: 'text',
      },
    ],
  };
}

export function generateWebManifest(): Record<string, unknown> {
  return {
    name: 'PasteLine — Instant Clipboard Sync',
    short_name: 'PasteLine',
    description: 'Instant local Wi-Fi clipboard sync between your Android phone and Linux laptop.',
    start_url: '/m',
    scope: '/',
    display: 'standalone',
    background_color: '#F7F6F3',
    theme_color: '#141413',
    orientation: 'portrait-primary',
    icons: [
      {
        src: '/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any maskable',
      },
    ],
    share_target: {
      action: '/share-target',
      method: 'POST',
      enctype: 'multipart/form-data',
      params: {
        title: 'title',
        text: 'text',
        url: 'url',
        files: [
          {
            name: 'file',
            accept: ['image/*', 'text/*', 'application/pdf', '*/*'],
          },
        ],
      },
    },
  };
}
