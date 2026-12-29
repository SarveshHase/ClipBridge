import http, { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import {
  classifyText,
  extFromMime,
  isImageMime,
  mimeFromFilename,
  sanitizeFilename,
  sha256,
} from './classify.js';
import { ClipRecord, DeviceRecord, DeviceType, PasteLineDB } from './db.js';
import { LinuxClipboardMonitor } from './clipboard.js';
import { detectNetworkInfo, ensureLocalTlsCert, generateQrSvg } from './network.js';
import {
  generateHttpShortcutsConfig,
  generateTermuxScript,
  generateWebManifest,
} from './android-scripts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works cleanly both via `tsx server/index.ts` and `node dist/server/index.js`
const PROJECT_ROOT = fs.existsSync(path.resolve(__dirname, '../package.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '../..');

const HTTP_PORT = Number(process.env.PORT || 8787);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8788);
const ENABLE_HTTPS = process.env.DISABLE_HTTPS !== '1';
const CLIENT_DIST = path.join(PROJECT_ROOT, 'dist', 'client');

interface AuthContext {
  isHost: boolean;
  deviceId: string;
  deviceName: string;
  deviceType: DeviceType;
}

interface LiveClient {
  ws: WebSocket;
  auth: AuthContext;
  connectedAt: number;
  lastPingAt: number;
}

interface SseClient {
  res: ServerResponse;
  auth: AuthContext;
}

const db = new PasteLineDB(PROJECT_ROOT);
const settings = db.getSettings();
const maxFileBytes = settings.maxFileMb * 1024 * 1024;
const clipboard = new LinuxClipboardMonitor({ maxImageBytes: maxFileBytes });
const netInfo = detectNetworkInfo();
const tlsBundle = ENABLE_HTTPS
  ? ensureLocalTlsCert(path.join(PROJECT_ROOT, '.certs'), netInfo.lanIp)
  : null;

const wsClients = new Set<LiveClient>();
const sseClients = new Set<SseClient>();

function isLoopback(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

function extractToken(req: IncomingMessage, url: URL): string {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const customHeader = req.headers['x-pasteline-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken && queryToken.trim()) {
    return queryToken.trim();
  }
  return '';
}

function authenticate(req: IncomingMessage, url: URL): AuthContext | null {
  const token = extractToken(req, url);
  if (token) {
    const dev = db.authenticateToken(token);
    if (dev) {
      return {
        isHost: false,
        deviceId: dev.id,
        deviceName: dev.name,
        deviceType: dev.type,
      };
    }
  }

  if (isLoopback(req.socket.remoteAddress)) {
    const current = db.getSettings();
    return {
      isHost: true,
      deviceId: current.hostDeviceId,
      deviceName: current.hostName,
      deviceType: 'laptop',
    };
  }

  return null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serializeClip(clip: ClipRecord): Record<string, unknown> {
  return {
    ...clip,
    fileUrl: clip.filePath ? `/files/${encodeURIComponent(clip.filePath)}` : null,
  };
}

function getOnlineDeviceIds(): Set<string> {
  const ids = new Set<string>();
  const current = db.getSettings();
  ids.add(current.hostDeviceId);
  for (const client of wsClients) {
    if (client.ws.readyState === WebSocket.OPEN) {
      ids.add(client.auth.deviceId);
    }
  }
  for (const sse of sseClients) {
    ids.add(sse.auth.deviceId);
  }
  return ids;
}

function listDevicesWithStatus(): Array<DeviceRecord & { online: boolean; isHost?: boolean }> {
  const onlineIds = getOnlineDeviceIds();
  const current = db.getSettings();
  const hostDevice: DeviceRecord & { online: boolean; isHost: boolean } = {
    id: current.hostDeviceId,
    name: current.hostName,
    type: 'laptop',
    createdAt: 0,
    lastSeenAt: Date.now(),
    userAgent: `Linux (${clipboard.backend})`,
    online: true,
    isHost: true,
  };
  const paired = db.listDevices().map((d) => ({
    ...d,
    online: onlineIds.has(d.id),
    isHost: false,
  }));
  return [hostDevice, ...paired];
}

function broadcastWs(event: string, data: unknown): void {
  const msg = JSON.stringify({ event, data, ts: Date.now() });
  for (const client of wsClients) {
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(msg);
    }
  }
}

function broadcastSseClip(clip: ClipRecord): void {
  if (sseClients.size === 0) return;
  let line = '';
  if (clip.textContent !== null) {
    const b64 = Buffer.from(clip.textContent, 'utf8').toString('base64');
    line = `data: TEXT|${clip.sha256}|${b64}\n\n`;
  } else {
    line = `data: FILE|${clip.id}|${clip.fileName || 'file'}|${clip.mimeType}\n\n`;
  }
  for (const client of sseClients) {
    try {
      client.res.write(line);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function applyClipToLinuxClipboard(clip: ClipRecord): Promise<boolean> {
  if (db.getSettings().paused) return false;

  if (clip.textContent !== null) {
    return clipboard.writeText(clip.textContent);
  }
  if (clip.kind === 'image' && clip.filePath) {
    const full = db.resolveBlobPath(clip.filePath);
    if (fs.existsSync(full)) {
      const buf = fs.readFileSync(full);
      return clipboard.writeImage(buf, clip.mimeType);
    }
  }
  return false;
}

async function ingestTextClip(text: string, auth: AuthContext, applyToHost: boolean): Promise<ClipRecord> {
  const classification = classifyText(text);
  const hash = sha256(text);
  const byteSize = Buffer.byteLength(text, 'utf8');

  const { clip } = db.addClip({
    kind: classification.kind,
    textContent: text,
    fileName: null,
    mimeType: 'text/plain;charset=utf-8',
    filePath: null,
    byteSize,
    sha256: hash,
    sourceDeviceId: auth.deviceId,
    sourceDeviceName: auth.deviceName,
    sourceDeviceType: auth.deviceType,
    meta: classification.meta,
  });

  if (applyToHost) {
    await applyClipToLinuxClipboard(clip);
  }

  broadcastWs('clip:new', serializeClip(clip));
  broadcastSseClip(clip);
  return clip;
}

async function ingestBinaryClip(
  buffer: Buffer,
  fileNameRaw: string,
  mimeRaw: string,
  auth: AuthContext,
  applyToHost: boolean
): Promise<ClipRecord> {
  const cleanName = sanitizeFilename(fileNameRaw || 'clip');
  const mimeType =
    mimeRaw && mimeRaw !== 'application/octet-stream'
      ? mimeRaw.split(';')[0].trim()
      : mimeFromFilename(cleanName);
  const isImage = isImageMime(mimeType);
  const ext = path.extname(cleanName) || extFromMime(mimeType) || (isImage ? '.png' : '.bin');
  const finalName = path.extname(cleanName) ? cleanName : `${cleanName}${ext}`;
  const { filePath, hash } = db.saveBlob(buffer, ext);

  const { clip } = db.addClip({
    kind: isImage ? 'image' : 'file',
    textContent: null,
    fileName: finalName,
    mimeType,
    filePath,
    byteSize: buffer.length,
    sha256: hash,
    sourceDeviceId: auth.deviceId,
    sourceDeviceName: auth.deviceName,
    sourceDeviceType: auth.deviceType,
    meta: {},
  });

  if (applyToHost && isImage) {
    await applyClipToLinuxClipboard(clip);
  }

  broadcastWs('clip:new', serializeClip(clip));
  broadcastSseClip(clip);
  return clip;
}

function getBaseUrls(): { httpUrl: string; httpsUrl: string | null; lanIp: string } {
  const info = detectNetworkInfo();
  const httpUrl = `http://${info.lanIp}:${HTTP_PORT}`;
  const httpsUrl = tlsBundle ? `https://${info.lanIp}:${HTTPS_PORT}` : null;
  return { httpUrl, httpsUrl, lanIp: info.lanIp };
}

function inferDeviceName(userAgent: string): string {
  const ua = userAgent || '';
  const androidMatch = ua.match(/Android\s[\d.]+;\s*([^;)]+)/i);
  if (androidMatch && androidMatch[1]) {
    const model = androidMatch[1].replace(/\s*Build\/.*$/i, '').trim();
    if (model && model.toLowerCase() !== 'k') return model;
  }
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  return 'Mobile Device';
}

const STATIC_MIMES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function serveStaticFile(res: ServerResponse, filePath: string): boolean {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return false;
  const ext = path.extname(filePath).toLowerCase();
  const contentType = STATIC_MIMES[ext] || 'application/octet-stream';
  const cacheControl = filePath.includes('/assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

async function handleMultipartRequest(req: IncomingMessage): Promise<FormData> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(', '));
  }
  const webReq = new Request('http://pasteline.local/upload', {
    method: 'POST',
    headers,
    body: req as never,
    duplex: 'half',
  });
  return webReq.formData();
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  const host = req.headers.host || `127.0.0.1:${HTTP_PORT}`;
  const url = new URL(req.url || '/', `http://${host}`);
  const pathname = url.pathname;

  // Basic CORS for local dev convenience
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-PasteLine-Token,X-Filename',
    });
    res.end();
    return;
  }

  // Public PWA manifest
  if (method === 'GET' && pathname === '/manifest.webmanifest') {
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(JSON.stringify(generateWebManifest()));
    return;
  }

  // Public health check
  if (method === 'GET' && pathname === '/api/health') {
    const urls = getBaseUrls();
    sendJson(res, 200, {
      ok: true,
      service: 'pasteline',
      lanIp: urls.lanIp,
      clipboardBackend: clipboard.backend,
      httpsAvailable: Boolean(tlsBundle),
    });
    return;
  }

  // Public pairing exchange (consumes single-use QR secret or 6-digit PIN)
  if (method === 'POST' && pathname === '/api/pair/exchange') {
    try {
      const raw = await readRawBody(req, 16 * 1024);
      const body = JSON.parse(raw.toString('utf8')) as {
        code?: string;
        secret?: string;
        deviceName?: string;
        deviceType?: DeviceType;
      };
      const ua = String(req.headers['user-agent'] || '');
      const result = db.consumePairing({
        code: body.code,
        secret: body.secret,
        deviceName: body.deviceName || inferDeviceName(ua),
        deviceType: body.deviceType || (/Android/i.test(ua) ? 'android' : 'web'),
        userAgent: ua,
      });

      if (!result) {
        sendJson(res, 401, { error: 'Invalid or expired pairing code. Generate a fresh QR/PIN on your laptop.' });
        return;
      }

      broadcastWs('devices:updated', listDevicesWithStatus());
      sendJson(res, 200, {
        device: result.device,
        token: result.token,
        hostName: db.getSettings().hostName,
      });
    } catch {
      sendJson(res, 400, { error: 'Invalid pairing request' });
    }
    return;
  }

  // Authenticated Android setup script downloads (token verified)
  if (method === 'GET' && pathname === '/setup/termux.sh') {
    const auth = authenticate(req, url);
    if (!auth) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('# Unauthorized: invalid or missing PasteLine token\n');
      return;
    }
    const token = extractToken(req, url);
    const urls = getBaseUrls();
    const script = generateTermuxScript({
      baseUrl: urls.httpUrl,
      token,
      deviceName: auth.deviceName,
    });
    res.writeHead(200, {
      'Content-Type': 'text/x-shellscript; charset=utf-8',
      'Content-Disposition': 'inline; filename="pasteline-termux.sh"',
      'Cache-Control': 'no-store',
    });
    res.end(script);
    return;
  }

  if (method === 'GET' && pathname === '/setup/http-shortcuts.json') {
    const auth = authenticate(req, url);
    if (!auth) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    const token = extractToken(req, url);
    const urls = getBaseUrls();
    const config = generateHttpShortcutsConfig({
      baseUrl: urls.httpUrl,
      token,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="pasteline-http-shortcuts.json"',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(config, null, 2));
    return;
  }

  // Android PWA Web Share Target endpoint
  if (method === 'POST' && pathname === '/share-target') {
    try {
      const form = await handleMultipartRequest(req);
      // Share target comes from an installed PWA; check token in query or cookie if present
      const cookieHeader = String(req.headers.cookie || '');
      const cookieTokenMatch = cookieHeader.match(/(?:^|;\s*)pl_token=([^;]+)/);
      const token = cookieTokenMatch ? decodeURIComponent(cookieTokenMatch[1]) : extractToken(req, url);
      const dev = token ? db.authenticateToken(token) : null;
      const auth: AuthContext | null = dev
        ? { isHost: false, deviceId: dev.id, deviceName: dev.name, deviceType: dev.type }
        : isLoopback(req.socket.remoteAddress)
        ? {
            isHost: true,
            deviceId: db.getSettings().hostDeviceId,
            deviceName: db.getSettings().hostName,
            deviceType: 'laptop',
          }
        : null;

      if (!auth) {
        res.writeHead(303, { Location: '/m?auth=required' });
        res.end();
        return;
      }

      const fileEntry = form.get('file');
      if (fileEntry && typeof fileEntry !== 'string') {
        const ab = await fileEntry.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length > 0 && buf.length <= maxFileBytes) {
          await ingestBinaryClip(buf, fileEntry.name || 'shared-file', fileEntry.type, auth, true);
        }
      } else {
        const parts = [form.get('url'), form.get('text'), form.get('title')]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        // Prefer URL if shared text is just title + URL
        const combined =
          parts.length === 1
            ? parts[0].trim()
            : parts.find((p) => /^https?:\/\//i.test(p.trim())) || parts.join('\n').trim();
        if (combined) {
          await ingestTextClip(combined, auth, true);
        }
      }

      res.writeHead(303, { Location: '/m?shared=1' });
      res.end();
    } catch {
      res.writeHead(303, { Location: '/m?shared=err' });
      res.end();
    }
    return;
  }

  // Protected API & File routes
  if (pathname.startsWith('/api/') || pathname.startsWith('/files/')) {
    const auth = authenticate(req, url);
    if (!auth) {
      sendJson(res, 401, { error: 'Unauthorized', needsPairing: true });
      return;
    }

    // Serve uploaded/captured media & files
    if (method === 'GET' && pathname.startsWith('/files/')) {
      const requested = path.basename(decodeURIComponent(pathname.slice('/files/'.length)));
      const fullPath = db.resolveBlobPath(requested);
      if (!fs.existsSync(fullPath)) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }
      const mime = mimeFromFilename(requested);
      const download = url.searchParams.get('download') === '1';
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Disposition': download
          ? `attachment; filename="${requested}"`
          : `inline; filename="${requested}"`,
        'Cache-Control': 'private, max-age=3600',
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    // Server status
    if (method === 'GET' && pathname === '/api/status') {
      const urls = getBaseUrls();
      const currentSettings = db.getSettings();
      const latest = db.getLatestClip();
      sendJson(res, 200, {
        auth,
        settings: currentSettings,
        clipboardBackend: clipboard.backend,
        network: {
          lanIp: urls.lanIp,
          httpUrl: urls.httpUrl,
          httpsUrl: urls.httpsUrl,
          httpPort: HTTP_PORT,
          httpsPort: tlsBundle ? HTTPS_PORT : null,
        },
        devices: listDevicesWithStatus(),
        latestClip: latest ? serializeClip(latest) : null,
      });
      return;
    }

    // SSE stream for Termux / lightweight CLI sync clients
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      const client: SseClient = { res, auth };
      sseClients.add(client);
      broadcastWs('devices:updated', listDevicesWithStatus());

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(client);
        }
      }, 20000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(client);
        broadcastWs('devices:updated', listDevicesWithStatus());
      });
      return;
    }

    // Create pairing QR & 6-digit PIN (host laptop only)
    if (method === 'POST' && pathname === '/api/pair/create') {
      if (!auth.isHost) {
        sendJson(res, 403, { error: 'Only the host laptop can generate pairing codes' });
        return;
      }
      const pair = db.createPairingCode(5 * 60 * 1000);
      const urls = getBaseUrls();
      const pairHttpUrl = `${urls.httpUrl}/pair?s=${encodeURIComponent(pair.secret)}`;
      const pairHttpsUrl = urls.httpsUrl
        ? `${urls.httpsUrl}/pair?s=${encodeURIComponent(pair.secret)}`
        : null;
      const qrHttpSvg = await generateQrSvg(pairHttpUrl);
      const qrHttpsSvg = pairHttpsUrl ? await generateQrSvg(pairHttpsUrl) : null;

      sendJson(res, 200, {
        code: pair.code,
        expiresAt: pair.expiresAt,
        pairHttpUrl,
        pairHttpsUrl,
        qrHttpSvg,
        qrHttpsSvg,
      });
      return;
    }

    // Create a dedicated Android automation token (Termux / HTTP Shortcuts) — host only
    if (method === 'POST' && pathname === '/api/pair/automation') {
      if (!auth.isHost) {
        sendJson(res, 403, { error: 'Host only' });
        return;
      }
      const raw = await readRawBody(req, 8 * 1024);
      const body = raw.length ? (JSON.parse(raw.toString('utf8')) as { mode?: string; name?: string }) : {};
      const mode = body.mode === 'shortcuts' ? 'shortcuts' : 'termux';
      const label =
        body.name ||
        (mode === 'termux' ? 'Android (Termux Daemon)' : 'Android (HTTP Shortcuts)');
      const { device, token } = db.registerDevice({
        name: label,
        type: 'android',
        userAgent: `PasteLine-${mode}`,
      });
      broadcastWs('devices:updated', listDevicesWithStatus());

      const urls = getBaseUrls();
      sendJson(res, 200, {
        device,
        token,
        termuxCommand: `curl -s "${urls.httpUrl}/setup/termux.sh?token=${token}" | bash`,
        termuxInstallCommand: `curl -s "${urls.httpUrl}/setup/termux.sh?token=${token}" -o ~/pasteline.sh && chmod +x ~/pasteline.sh && ~/pasteline.sh`,
        shortcutsDownloadUrl: `${urls.httpUrl}/setup/http-shortcuts.json?token=${token}`,
        latestClipCurl: `curl -s -H "Authorization: Bearer ${token}" "${urls.httpUrl}/api/clip/latest?raw=1"`,
      });
      return;
    }

    // List / revoke / rename devices
    if (method === 'GET' && pathname === '/api/devices') {
      sendJson(res, 200, { devices: listDevicesWithStatus() });
      return;
    }

    if (method === 'DELETE' && pathname.startsWith('/api/devices/')) {
      if (!auth.isHost) {
        sendJson(res, 403, { error: 'Only the host laptop can revoke devices' });
        return;
      }
      const id = decodeURIComponent(pathname.slice('/api/devices/'.length));
      const removed = db.revokeDevice(id);
      // Disconnect any live WS/SSE sessions belonging to that device
      for (const client of wsClients) {
        if (client.auth.deviceId === id) {
          client.ws.close(4001, 'Device revoked');
          wsClients.delete(client);
        }
      }
      for (const sse of sseClients) {
        if (sse.auth.deviceId === id) {
          sse.res.end();
          sseClients.delete(sse);
        }
      }
      broadcastWs('devices:updated', listDevicesWithStatus());
      sendJson(res, 200, { removed });
      return;
    }

    if (method === 'PATCH' && pathname.startsWith('/api/devices/')) {
      if (!auth.isHost) {
        sendJson(res, 403, { error: 'Host only' });
        return;
      }
      const id = decodeURIComponent(pathname.slice('/api/devices/'.length));
      const raw = await readRawBody(req, 4096);
      const body = JSON.parse(raw.toString('utf8')) as { name?: string };
      const updated = db.renameDevice(id, body.name || '');
      broadcastWs('devices:updated', listDevicesWithStatus());
      sendJson(res, 200, { updated });
      return;
    }

    // Pause / Resume sync
    if (method === 'POST' && pathname === '/api/settings/pause') {
      const raw = await readRawBody(req, 4096);
      const body = raw.length ? (JSON.parse(raw.toString('utf8')) as { paused?: boolean }) : {};
      const nextPaused =
        typeof body.paused === 'boolean' ? body.paused : !db.getSettings().paused;
      db.updateSetting('paused', String(nextPaused));
      const updated = db.getSettings();
      broadcastWs('state:updated', { paused: updated.paused });
      sendJson(res, 200, { settings: updated });
      return;
    }

    // Latest clip (JSON or raw text)
    if (method === 'GET' && pathname === '/api/clip/latest') {
      const latest = db.getLatestClip();
      const wantsRaw =
        url.searchParams.get('raw') === '1' ||
        String(req.headers.accept || '').includes('text/plain');
      if (wantsRaw) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(latest?.textContent ?? '');
        return;
      }
      sendJson(res, 200, { clip: latest ? serializeClip(latest) : null });
      return;
    }

    // List/search clips
    if (method === 'GET' && pathname === '/api/clips') {
      const clips = db.listClips({
        q: url.searchParams.get('q') || undefined,
        kind: url.searchParams.get('kind') || undefined,
        pinnedOnly: url.searchParams.get('pinned') === '1',
        limit: Number(url.searchParams.get('limit') || 120),
      });
      sendJson(res, 200, { clips: clips.map(serializeClip) });
      return;
    }

    // Push a new clip (JSON text, plain text, or multipart file/image)
    if (method === 'POST' && pathname === '/api/clip') {
      try {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();

        if (contentType.includes('multipart/form-data')) {
          const form = await handleMultipartRequest(req);
          const fileEntry = form.get('file');
          if (!fileEntry || typeof fileEntry === 'string') {
            sendJson(res, 400, { error: 'Missing file field in multipart upload' });
            return;
          }
          const ab = await fileEntry.arrayBuffer();
          const buf = Buffer.from(ab);
          if (buf.length === 0) {
            sendJson(res, 400, { error: 'Empty file' });
            return;
          }
          if (buf.length > maxFileBytes) {
            sendJson(res, 413, { error: `File exceeds ${settings.maxFileMb} MB limit` });
            return;
          }
          const clip = await ingestBinaryClip(
            buf,
            fileEntry.name || 'upload',
            fileEntry.type,
            auth,
            true
          );
          sendJson(res, 200, { clip: serializeClip(clip) });
          return;
        }

        if (contentType.startsWith('text/plain')) {
          const raw = await readRawBody(req, 4 * 1024 * 1024);
          const text = raw.toString('utf8');
          if (!text.length) {
            sendJson(res, 400, { error: 'Empty text payload' });
            return;
          }
          const clip = await ingestTextClip(text, auth, true);
          sendJson(res, 200, { clip: serializeClip(clip) });
          return;
        }

        if (contentType.startsWith('image/') || contentType === 'application/octet-stream') {
          const raw = await readRawBody(req, maxFileBytes);
          const fileName = String(req.headers['x-filename'] || `image${extFromMime(contentType) || '.png'}`);
          const clip = await ingestBinaryClip(raw, fileName, contentType, auth, true);
          sendJson(res, 200, { clip: serializeClip(clip) });
          return;
        }

        // Default JSON payload { text: string }
        const raw = await readRawBody(req, 4 * 1024 * 1024);
        const body = JSON.parse(raw.toString('utf8')) as { text?: string };
        if (typeof body.text !== 'string' || !body.text.length) {
          sendJson(res, 400, { error: 'Missing text content' });
          return;
        }
        const clip = await ingestTextClip(body.text, auth, true);
        sendJson(res, 200, { clip: serializeClip(clip) });
      } catch (err) {
        const msg = (err as Error).message;
        if (msg === 'PAYLOAD_TOO_LARGE') {
          sendJson(res, 413, { error: `Payload exceeds ${settings.maxFileMb} MB limit` });
        } else {
          sendJson(res, 400, { error: 'Could not process clip payload' });
        }
      }
      return;
    }

    // Clear all unpinned clips
    if (method === 'POST' && pathname === '/api/clips/clear') {
      const deletedCount = db.clearUnpinned();
      broadcastWs('clips:cleared', { deletedCount });
      sendJson(res, 200, { deletedCount });
      return;
    }

    // Clip-specific actions: /api/clips/:id/(pin|push) or DELETE /api/clips/:id
    const clipActionMatch = pathname.match(/^\/api\/clips\/([^/]+)(?:\/(pin|push))?$/);
    if (clipActionMatch) {
      const clipId = decodeURIComponent(clipActionMatch[1]);
      const action = clipActionMatch[2];

      if (method === 'POST' && action === 'pin') {
        const updated = db.togglePin(clipId);
        if (!updated) {
          sendJson(res, 404, { error: 'Clip not found' });
          return;
        }
        broadcastWs('clip:updated', serializeClip(updated));
        sendJson(res, 200, { clip: serializeClip(updated) });
        return;
      }

      if (method === 'POST' && action === 'push') {
        const touched = db.touchClip(clipId);
        if (!touched) {
          sendJson(res, 404, { error: 'Clip not found' });
          return;
        }
        await applyClipToLinuxClipboard(touched);
        broadcastWs('clip:new', serializeClip(touched));
        broadcastSseClip(touched);
        sendJson(res, 200, { clip: serializeClip(touched) });
        return;
      }

      if (method === 'DELETE' && !action) {
        const deleted = db.deleteClip(clipId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Clip not found' });
          return;
        }
        broadcastWs('clip:deleted', { id: clipId });
        sendJson(res, 200, { deleted: true });
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  // Static frontend assets & SPA fallback
  if (method === 'GET') {
    const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
    const candidate = path.join(CLIENT_DIST, safeRel);
    if (pathname !== '/' && serveStaticFile(res, candidate)) {
      return;
    }
    const indexHtml = path.join(CLIENT_DIST, 'index.html');
    if (serveStaticFile(res, indexHtml)) {
      return;
    }
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('PasteLine frontend is not built yet. Run `npm run build` first.');
    return;
  }

  res.writeHead(404);
  res.end('Not found');
}

function attachWebSocket(server: http.Server | https.Server): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const host = req.headers.host || `127.0.0.1:${HTTP_PORT}`;
    const url = new URL(req.url || '/', `http://${host}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const auth = authenticate(req, url);
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, auth);
    });
  });

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage, auth: AuthContext) => {
    const client: LiveClient = {
      ws,
      auth,
      connectedAt: Date.now(),
      lastPingAt: Date.now(),
    };
    wsClients.add(client);

    // Send initial snapshot immediately
    const latest = db.getLatestClip();
    ws.send(
      JSON.stringify({
        event: 'hello',
        data: {
          auth,
          paused: db.getSettings().paused,
          clipboardBackend: clipboard.backend,
          devices: listDevicesWithStatus(),
          latestClip: latest ? serializeClip(latest) : null,
        },
        ts: Date.now(),
      })
    );

    broadcastWs('devices:updated', listDevicesWithStatus());

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          t?: number;
          text?: string;
        };
        if (msg.type === 'ping') {
          client.lastPingAt = Date.now();
          ws.send(JSON.stringify({ event: 'pong', data: { t: msg.t }, ts: Date.now() }));
          return;
        }
        if (msg.type === 'clip:push' && typeof msg.text === 'string' && msg.text.length > 0) {
          await ingestTextClip(msg.text, auth, true);
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on('close', () => {
      wsClients.delete(client);
      broadcastWs('devices:updated', listDevicesWithStatus());
    });

    ws.on('error', () => {
      wsClients.delete(client);
    });
  });
}

// Listen to local Linux laptop clipboard changes
clipboard.on('change', async (evt) => {
  const current = db.getSettings();
  if (current.paused) return;

  const hostAuth: AuthContext = {
    isHost: true,
    deviceId: current.hostDeviceId,
    deviceName: current.hostName,
    deviceType: 'laptop',
  };

  try {
    if (evt.type === 'text' && evt.text) {
      await ingestTextClip(evt.text, hostAuth, false);
    } else if (evt.type === 'image' && evt.buffer) {
      const ext = extFromMime(evt.mimeType) || '.png';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      await ingestBinaryClip(evt.buffer, `clipboard-${stamp}${ext}`, evt.mimeType, hostAuth, false);
    }
  } catch (err) {
    console.error('[clipboard] Failed to ingest local clipboard change:', (err as Error).message);
  }
});

async function main(): Promise<void> {
  const backend = await clipboard.start();

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  attachWebSocket(httpServer);

  await new Promise<void>((resolve) => {
    httpServer.listen(HTTP_PORT, '0.0.0.0', () => resolve());
  });

  let httpsServer: https.Server | null = null;
  if (tlsBundle) {
    httpsServer = https.createServer(
      { key: tlsBundle.key, cert: tlsBundle.cert },
      (req, res) => {
        void handleRequest(req, res);
      }
    );
    attachWebSocket(httpsServer);
    await new Promise<void>((resolve) => {
      httpsServer!.listen(HTTPS_PORT, '0.0.0.0', () => resolve());
    });
  }

  const urls = getBaseUrls();
  console.log('');
  console.log('  PasteLine — Instant LAN Clipboard Sync');
  console.log('  ──────────────────────────────────────────────');
  console.log(`  Dashboard (Laptop):  http://127.0.0.1:${HTTP_PORT}`);
  console.log(`  Android LAN (HTTP):  ${urls.httpUrl}/m`);
  if (urls.httpsUrl) {
    console.log(`  Android LAN (HTTPS): ${urls.httpsUrl}/m  (auto-clipboard + PWA)`);
  }
  console.log(`  Clipboard Backend:   ${backend}`);
  console.log('  ──────────────────────────────────────────────');
  console.log('');

  const shutdown = () => {
    clipboard.stop();
    httpServer.close();
    httpsServer?.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[pasteline] Fatal startup error:', err);
  process.exit(1);
});
