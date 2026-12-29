#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${HOME}/.local/bin"
TARGET_LINK="${TARGET_DIR}/clipbridge"

mkdir -p "$TARGET_DIR"
chmod +x "${ROOT_DIR}/clipbridge" "${ROOT_DIR}/scripts/start.sh" "${ROOT_DIR}/scripts/install-autostart.sh"
ln -sf "${ROOT_DIR}/clipbridge" "$TARGET_LINK"

echo "[clipbridge] Installed command at: ${TARGET_LINK} -> ${ROOT_DIR}/clipbridge"
if [[ ":$PATH:" != *":${TARGET_DIR}:"* ]]; then
  echo ""
  echo "  Add ~/.local/bin to your PATH by appending this to ~/.bashrc or ~/.zshrc:"
  echo '    export PATH="$HOME/.local/bin:$PATH"'
else
  echo "  Run 'clipbridge' from anywhere in your terminal!"
fi
