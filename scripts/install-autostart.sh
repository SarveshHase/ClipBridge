#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
SERVICE_DIR="${HOME}/.config/systemd/user"
SERVICE_FILE="${SERVICE_DIR}/pasteline.service"

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=PasteLine — Instant LAN Cross-Device Clipboard Sync
After=graphical-session.target network-online.target
PartOf=graphical-session.target

[Service]
Type=simple
WorkingDirectory=${ROOT_DIR}
ExecStart=${NODE_BIN} ${ROOT_DIR}/dist/server/index.js
Restart=on-failure
RestartSec=3
Environment=PORT=8787
Environment=HTTPS_PORT=8788

[Install]
WantedBy=graphical-session.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now pasteline.service

echo ""
echo "[PasteLine] Autostart service installed and started!"
echo "  Dashboard: http://127.0.0.1:8787"
echo "  Status:    systemctl --user status pasteline.service"
echo "  Logs:      journalctl --user -u pasteline.service -f"
echo "  Stop:      systemctl --user disable --now pasteline.service"
