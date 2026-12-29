import { EventEmitter } from 'node:events';
import { execFile, spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sha256 } from './classify.js';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type ClipboardBackend = 'gtk-x11' | 'x11-xclip' | 'x11-xsel' | 'wayland' | 'none';

export interface ClipboardChangeEvent {
  type: 'text' | 'image';
  mimeType: string;
  text?: string;
  buffer: Buffer;
  hash: string;
}

const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
const TEXT_MIMES = ['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING', 'STRING'];

async function commandExists(cmd: string): Promise<boolean> {
  try {
    await execFileAsync('which', [cmd], { timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

async function hasPythonGtk3(): Promise<boolean> {
  try {
    await execFileAsync(
      'python3',
      ['-c', "import gi; gi.require_version('Gtk', '3.0'); from gi.repository import Gtk, Gdk"],
      {
        timeout: 2500,
        env: { ...process.env, GDK_BACKEND: 'x11' },
      }
    );
    return true;
  } catch {
    return false;
  }
}

function resolveGtkHelperPath(): string {
  const sameDir = path.join(__dirname, 'clipboard_gtk_x11.py');
  if (fs.existsSync(sameDir)) return sameDir;
  const srcDir = path.resolve(__dirname, '../../server/clipboard_gtk_x11.py');
  if (fs.existsSync(srcDir)) return srcDir;
  return sameDir;
}

export class LinuxClipboardMonitor extends EventEmitter {
  public backend: ClipboardBackend = 'none';
  private pollTimer: NodeJS.Timeout | null = null;
  private helperProc: ChildProcess | null = null;
  private isReading = false;
  private running = false;
  private lastSeenHash = '';
  private lastAppliedHash = '';
  private lastAppliedAt = 0;
  private maxImageBytes: number;
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(opts: { maxImageBytes?: number } = {}) {
    super();
    this.maxImageBytes = opts.maxImageBytes ?? 25 * 1024 * 1024;
  }

  async detectBackend(): Promise<ClipboardBackend> {
    const hasDisplay = Boolean(process.env.DISPLAY);
    const hasWayland = Boolean(process.env.WAYLAND_DISPLAY);
    const desktop = String(process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
    const isGnome = desktop.includes('gnome') || desktop.includes('ubuntu');

    // 1. Best backend on Ubuntu/GNOME Wayland (via XWayland) AND X11:
    //    Event-driven GTK3 X11 owner-change listener (zero polling, zero Wayland popups, zero flicker!)
    if (hasDisplay && (await commandExists('python3')) && (await hasPythonGtk3())) {
      this.backend = 'gtk-x11';
      return this.backend;
    }

    // 2. X11 / XWayland xclip fallback (never spawns Wayland surfaces)
    if (hasDisplay && (await commandExists('xclip'))) {
      this.backend = 'x11-xclip';
      return this.backend;
    }

    if (hasDisplay && (await commandExists('xsel'))) {
      this.backend = 'x11-xsel';
      return this.backend;
    }

    // 3. Pure wlroots Wayland (Sway/Hyprland) — avoid on GNOME where wl-paste steals focus
    if (hasWayland && !isGnome && (await commandExists('wl-paste')) && (await commandExists('wl-copy'))) {
      this.backend = 'wayland';
      return this.backend;
    }

    this.backend = 'none';
    return this.backend;
  }

  async start(): Promise<ClipboardBackend> {
    await this.detectBackend();
    if (this.backend === 'none') {
      console.warn('[clipboard] No active Linux clipboard backend detected; running in web-only mode.');
      return this.backend;
    }

    this.running = true;

    if (this.backend === 'gtk-x11') {
      this.startGtkX11Helper();
      return this.backend;
    }

    if (this.backend === 'wayland') {
      this.startWaylandWatcher();
      return this.backend;
    }

    // Gentle fallback polling only for xclip/xsel when GTK3 isn't available
    const initial = await this.readCurrent().catch(() => null);
    if (initial) {
      this.lastSeenHash = initial.hash;
    }
    this.pollTimer = setInterval(() => {
      void this.checkClipboard();
    }, 1000);

    return this.backend;
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.helperProc) {
      try {
        if (this.backend === 'gtk-x11' && this.helperProc.stdin?.writable) {
          this.helperProc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n');
          this.helperProc.stdin.end();
        }
      } catch {
        // Ignore
      }
      this.helperProc.kill();
      this.helperProc = null;
    }
  }

  private startGtkX11Helper(): void {
    const scriptPath = resolveGtkHelperPath();
    const proc = spawn('python3', ['-u', scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GDK_BACKEND: 'x11',
        PASTELINE_MAX_BYTES: String(this.maxImageBytes),
      },
    });
    this.helperProc = proc;

    if (proc.stdout) {
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        if (!this.running || !line.trim()) return;
        try {
          const msg = JSON.parse(line) as {
            event?: string;
            type?: 'text' | 'image';
            mimeType?: string;
            hash?: string;
            text?: string;
            base64?: string;
            message?: string;
          };

          if (msg.event === 'change' && msg.hash) {
            if (msg.hash === this.lastAppliedHash && Date.now() - this.lastAppliedAt < 4000) {
              return;
            }
            this.lastSeenHash = msg.hash;

            if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.length > 0) {
              this.emit('change', {
                type: 'text',
                mimeType: msg.mimeType || 'text/plain;charset=utf-8',
                text: msg.text,
                buffer: Buffer.from(msg.text, 'utf8'),
                hash: msg.hash,
              } satisfies ClipboardChangeEvent);
            } else if (msg.type === 'image' && typeof msg.base64 === 'string') {
              const buf = Buffer.from(msg.base64, 'base64');
              if (buf.length > 0) {
                this.emit('change', {
                  type: 'image',
                  mimeType: msg.mimeType || 'image/png',
                  buffer: buf,
                  hash: msg.hash,
                } satisfies ClipboardChangeEvent);
              }
            }
          } else if (msg.event === 'error' && msg.message) {
            console.warn('[clipboard:gtk-x11]', msg.message);
          }
        } catch {
          // Ignore non-JSON lines
        }
      });
    }

    proc.stderr?.on('data', () => {
      // Suppress harmless GTK theme/portal stderr noise
    });

    proc.on('exit', () => {
      this.helperProc = null;
      if (this.running) {
        setTimeout(() => {
          if (this.running) this.startGtkX11Helper();
        }, 2500);
      }
    });
  }

  private startWaylandWatcher(): void {
    try {
      const proc = spawn('wl-paste', ['--watch', 'echo', 'CHANGED'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      this.helperProc = proc;

      proc.stdout?.on('data', () => {
        if (!this.running) return;
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          void this.checkClipboard();
        }, 50);
      });

      proc.on('exit', () => {
        this.helperProc = null;
        if (this.running) {
          setTimeout(() => {
            if (this.running) this.startWaylandWatcher();
          }, 3000);
        }
      });
    } catch {
      // Ignore
    }
  }

  async checkClipboard(): Promise<void> {
    if (!this.running || this.isReading || this.backend === 'gtk-x11') return;
    this.isReading = true;
    try {
      const current = await this.readCurrent();
      if (!current) return;

      if (current.hash === this.lastSeenHash) return;
      this.lastSeenHash = current.hash;

      if (current.hash === this.lastAppliedHash && Date.now() - this.lastAppliedAt < 4000) {
        return;
      }

      this.emit('change', current);
    } catch {
      // Clipboard may momentarily be empty
    } finally {
      this.isReading = false;
    }
  }

  async readCurrent(): Promise<ClipboardChangeEvent | null> {
    if (this.backend === 'x11-xclip') return this.readXclip();
    if (this.backend === 'x11-xsel') return this.readXsel();
    if (this.backend === 'wayland') return this.readWayland();
    return null;
  }

  private async readWayland(): Promise<ClipboardChangeEvent | null> {
    const { stdout: typesRaw } = await execFileAsync('wl-paste', ['--list-types'], {
      timeout: 1200,
      maxBuffer: 64 * 1024,
    });
    const types = typesRaw.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
    const preferredTextMime = TEXT_MIMES.find((m) => types.includes(m));
    const preferredImageMime = IMAGE_MIMES.find((m) => types.includes(m));

    if (preferredImageMime && !preferredTextMime) {
      const buf = await this.execBinary('wl-paste', ['--type', preferredImageMime], this.maxImageBytes);
      if (!buf || buf.length === 0) return null;
      return { type: 'image', mimeType: preferredImageMime, buffer: buf, hash: sha256(buf) };
    }
    if (preferredTextMime) {
      const buf = await this.execBinary('wl-paste', ['--no-newline', '--type', preferredTextMime], 4 * 1024 * 1024);
      if (!buf || buf.length === 0) return null;
      const text = buf.toString('utf8');
      return { type: 'text', mimeType: 'text/plain;charset=utf-8', text, buffer: Buffer.from(text, 'utf8'), hash: sha256(text) };
    }
    return null;
  }

  private async readXclip(): Promise<ClipboardChangeEvent | null> {
    const { stdout: targetsRaw } = await execFileAsync(
      'xclip',
      ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
      { timeout: 1200, maxBuffer: 64 * 1024 }
    );
    const types = targetsRaw.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
    const preferredTextMime = TEXT_MIMES.find((m) => types.includes(m));
    const preferredImageMime = IMAGE_MIMES.find((m) => types.includes(m));

    if (preferredImageMime && !preferredTextMime) {
      const buf = await this.execBinary(
        'xclip',
        ['-selection', 'clipboard', '-t', preferredImageMime, '-o'],
        this.maxImageBytes
      );
      if (!buf || buf.length === 0) return null;
      return { type: 'image', mimeType: preferredImageMime, buffer: buf, hash: sha256(buf) };
    }
    if (preferredTextMime) {
      const buf = await this.execBinary('xclip', ['-selection', 'clipboard', '-o'], 4 * 1024 * 1024);
      if (!buf || buf.length === 0) return null;
      const text = buf.toString('utf8');
      return { type: 'text', mimeType: 'text/plain;charset=utf-8', text, buffer: Buffer.from(text, 'utf8'), hash: sha256(text) };
    }
    return null;
  }

  private async readXsel(): Promise<ClipboardChangeEvent | null> {
    const buf = await this.execBinary('xsel', ['--clipboard', '--output'], 4 * 1024 * 1024);
    if (!buf || buf.length === 0) return null;
    const text = buf.toString('utf8');
    return { type: 'text', mimeType: 'text/plain;charset=utf-8', text, buffer: Buffer.from(text, 'utf8'), hash: sha256(text) };
  }

  private execBinary(cmd: string, args: string[], maxBytes: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      const finish = (result: Buffer | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        proc.kill();
        finish(null);
      }, 2500);

      proc.stdout?.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          proc.kill();
          finish(null);
          return;
        }
        chunks.push(chunk);
      });

      proc.on('close', (code) => finish(code === 0 ? Buffer.concat(chunks) : null));
      proc.on('error', () => finish(null));
    });
  }

  async writeText(text: string): Promise<boolean> {
    const buf = Buffer.from(text, 'utf8');
    const hash = sha256(text);
    this.lastAppliedHash = hash;
    this.lastSeenHash = hash;
    this.lastAppliedAt = Date.now();

    if (this.backend === 'gtk-x11' && this.helperProc?.stdin?.writable) {
      this.helperProc.stdin.write(JSON.stringify({ cmd: 'write_text', text }) + '\n');
      return true;
    }
    if (this.backend === 'x11-xclip') {
      return this.spawnWrite('xclip', ['-selection', 'clipboard', '-i'], buf);
    }
    if (this.backend === 'x11-xsel') {
      return this.spawnWrite('xsel', ['--clipboard', '--input'], buf);
    }
    if (this.backend === 'wayland') {
      return this.spawnWrite('wl-copy', ['--type', 'text/plain;charset=utf-8'], buf);
    }
    return false;
  }

  async writeImage(buffer: Buffer, mimeType: string): Promise<boolean> {
    const hash = sha256(buffer);
    this.lastAppliedHash = hash;
    this.lastSeenHash = hash;
    this.lastAppliedAt = Date.now();

    if (this.backend === 'gtk-x11' && this.helperProc?.stdin?.writable) {
      this.helperProc.stdin.write(
        JSON.stringify({ cmd: 'write_image', base64: buffer.toString('base64') }) + '\n'
      );
      return true;
    }
    const cleanMime = mimeType.split(';')[0].trim();
    if (this.backend === 'x11-xclip') {
      return this.spawnWrite('xclip', ['-selection', 'clipboard', '-t', cleanMime, '-i'], buffer);
    }
    if (this.backend === 'wayland') {
      return this.spawnWrite('wl-copy', ['--type', cleanMime], buffer);
    }
    return false;
  }

  private spawnWrite(cmd: string, args: string[], payload: Buffer): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        const proc = spawn(cmd, args, {
          stdio: ['pipe', 'ignore', 'ignore'],
          detached: true,
        });
        proc.on('error', () => resolve(false));
        proc.stdin?.on('error', () => resolve(false));
        proc.stdin?.end(payload, () => {
          proc.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
  }
}
