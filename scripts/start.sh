#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ ! -d "dist/client" ] || [ ! -d "dist/server" ]; then
  echo "[PasteLine] Building production bundle..."
  npm run build
fi

LAN_IP="$(ip -4 -o addr show scope global 2>/dev/null | awk '!/docker|br-|veth/ {split($4,a,"/"); print a[1]; exit}')"
PORT="${PORT:-8787}"

if [ -n "$LAN_IP" ] && command -v qrencode >/dev/null 2>&1; then
  echo ""
  echo "  Scan to open PasteLine on Android (or open http://127.0.0.1:${PORT} for 1-click QR pairing):"
  qrencode -t ANSIUTF8 -m 2 "http://${LAN_IP}:${PORT}/m" || true
fi

exec node dist/server/index.js
