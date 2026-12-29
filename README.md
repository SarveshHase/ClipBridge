# PasteLine (`clipbridge`)

Instant, zero-cloud, local Wi-Fi clipboard sync between your **Linux laptop** and **Android phone** — no WhatsApp self-chats, no accounts, no third-party relay servers.

Copy on your Linux laptop (`Ctrl+C` or screenshot) and paste on your Android phone immediately. Copy or share on Android and press `Ctrl+V` on your laptop in milliseconds.

---

## Highlights

- **Zero-Flicker Native Linux Clipboard Daemon**:
  - Uses an event-driven GTK3 XWayland bridge (`GDK_BACKEND=x11` XFixes `owner-change` events) on Ubuntu/GNOME Wayland and X11 — **0% idle CPU, zero polling, and zero Wayland popup flicker**, while bridging seamlessly with both native Wayland and X11 apps.
  - Falls back cleanly to `xclip`, `xsel`, or `wl-clipboard` (on wlroots compositors).
  - Syncs **text, URLs, code snippets, hex colors, images (`PNG`/`JPEG`/`WebP`), and files** with SHA-256 echo suppression so copies never loop.
- **Desktop Dashboard + Mobile Companion (`/m`)**:
  - Two-column desktop workbench with live engine status, RTT latency, searchable history (`/`), type filters, pinning, secret masking, drag-and-drop & global `Ctrl+V` file push, light/dark themes, and 1-click pause (`P`).
  - Thumb-first Android companion web app (`/m`) with live WebSocket sync, HTTPS auto-clipboard sync on focus, photo/file upload, and PWA Share Sheet integration.
- **3 Android Sync Modes**:
  1. **Instant Mobile Web App / PWA (`/m`)** — Scan the QR code from the dashboard (supports both HTTP `:8787` and auto-generated local HTTPS `:8788` for Chrome auto-clipboard & Share Sheet install).
  2. **True Invisible Background Sync (Termux + Termux:API)** — Copy on laptop → paste directly into any Android app without opening a browser. Generated as a 1-line command inside the dashboard.
  3. **Android Quick Settings Tile & Share Sheet (HTTP Shortcuts)** — 1-click JSON export for *Send Clipboard to Laptop* and *Pull Laptop Clipboard*.
- **Private & LAN-Only**:
  - Stored locally in SQLite (`node:sqlite`, zero native DB build dependencies).
  - Localhost auto-authenticates as your laptop; LAN devices must pair with a single-use 5-minute QR code or 6-digit PIN and can be revoked anytime.

---

## Requirements

- **Linux**: Ubuntu / Debian / Arch / Fedora (Wayland or X11)
- **Node.js**: v22.5+ (uses built-in `node:sqlite`)
- **Clipboard bridge** (usually preinstalled on Ubuntu Desktop):
  - `python3` + `python3-gi` + `gir1.2-gtk-3.0` *(recommended zero-flicker backend)*, or `xclip` / `xsel`
- **Optional**: `openssl` (for auto local HTTPS on `:8788`), `qrencode` (for terminal QR codes)

---

## Quick Start

```bash
git clone https://github.com/<your-username>/Cross-Device_Copy-Paste.git
cd Cross-Device_Copy-Paste

npm install
npm run build
./scripts/install-cli.sh
```

Now launch it from **anywhere** in your terminal:

```bash
clipbridge
```

Then open **http://127.0.0.1:8787** on your laptop, click **Connect Android Phone**, and scan the QR code with your Android phone on the same Wi-Fi network.

---

## `clipbridge` CLI Commands

| Command | Description |
| --- | --- |
| `clipbridge` / `clipbridge start` | Start in the foreground and print a scannable QR code in the terminal |
| `clipbridge bg` / `clipbridge up` | Start in the background so you can close the terminal |
| `clipbridge stop` | Stop the background server |
| `clipbridge restart` | Restart the background server |
| `clipbridge status` | Check running status, LAN URLs, clipboard backend, and online devices |
| `clipbridge open` | Open `http://127.0.0.1:8787` in your browser (starts in background if stopped) |
| `clipbridge logs` | Follow background server logs (`data/clipbridge.log`) |
| `clipbridge rebuild` | Rebuild the frontend and backend bundles |
| `clipbridge autostart` | Install a `systemd --user` service to start automatically on login |

---

## Automatic Sync Tips (Android)

1. **In Chrome / PWA**: Open the **HTTPS** URL (`https://<LAN-IP>:8788/m` — tap *Use HTTPS* at the top of `/m` and accept the local certificate once via *Advanced → Proceed*). Over HTTPS, switching to PasteLine automatically copies incoming laptop clips to your Android clipboard and pushes fresh phone copies straight to your laptop's `Ctrl+V`.
2. **True Background Sync (Zero App Switching)**: Open **Connect Android Phone → 2. Auto Background (Termux)** in the dashboard and paste the generated 1-line command into **Termux + Termux:API** (from F-Droid). Laptop → Phone runs invisibly in the background across all Android apps.

---

## Firewall Note (Ubuntu UFW)

If your Android phone cannot reach `http://<LAN-IP>:8787` on the same Wi-Fi, allow ports `8787` (HTTP) and `8788` (HTTPS):

```bash
sudo ufw allow 8787/tcp
sudo ufw allow 8788/tcp
```

---

## Project Structure

```text
├── clipbridge                  # Global CLI launcher (symlinked to ~/.local/bin/clipbridge)
├── server/
│   ├── index.ts                # HTTP/HTTPS + WebSocket + SSE + REST + PWA Share Target server
│   ├── clipboard.ts            # Linux clipboard manager (gtk-x11 / xclip / xsel / wayland)
│   ├── clipboard_gtk_x11.py    # Zero-flicker event-driven GTK3 XWayland clipboard bridge
│   ├── db.ts                   # node:sqlite persistence for clips, devices, pairing codes
│   ├── classify.ts             # Smart content classifier (text, url, code, color, image, file)
│   ├── network.ts              # LAN IP detection, openssl SAN TLS cert generator, QR SVG
│   └── android-scripts.ts      # Termux daemon, HTTP Shortcuts exporter, PWA manifest
├── client/                     # React + TypeScript + Vite desktop dashboard & mobile companion
└── scripts/
    ├── install-cli.sh          # Installs `clipbridge` into ~/.local/bin
    ├── install-autostart.sh    # Installs systemd --user background service
    └── start.sh                # Direct launcher script
```

## Keyboard Shortcuts (Dashboard)

- `/` — Focus search
- `N` — Focus quick-push composer
- `P` — Pause / resume clipboard sync
- `Ctrl+V` — Paste an image or file anywhere on the dashboard to sync immediately
- `Esc` — Close modal or image preview

## License

[MIT](./LICENSE)
