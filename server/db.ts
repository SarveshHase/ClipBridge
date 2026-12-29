import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClipKind, sha256 } from './classify.js';

export type DeviceType = 'laptop' | 'android' | 'web';

export interface ClipRecord {
  id: string;
  kind: ClipKind;
  textContent: string | null;
  fileName: string | null;
  mimeType: string;
  filePath: string | null;
  byteSize: number;
  sha256: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  sourceDeviceType: DeviceType;
  pinned: boolean;
  createdAt: number;
  meta: Record<string, unknown>;
}

export interface DeviceRecord {
  id: string;
  name: string;
  type: DeviceType;
  createdAt: number;
  lastSeenAt: number;
  userAgent: string;
}

export interface PairingCodeRecord {
  code: string;
  secret: string;
  createdAt: number;
  expiresAt: number;
}

export interface AppSettings {
  paused: boolean;
  maxHistory: number;
  maxFileMb: number;
  hostName: string;
  hostDeviceId: string;
}

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function randomCode(len = 6): string {
  const digits = '0123456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += digits[crypto.randomInt(0, digits.length)];
  }
  return out;
}

export class PasteLineDB {
  private db: DatabaseSync;
  public readonly dataDir: string;
  public readonly filesDir: string;

  constructor(baseDir: string) {
    this.dataDir = path.join(baseDir, 'data');
    this.filesDir = path.join(this.dataDir, 'files');
    fs.mkdirSync(this.filesDir, { recursive: true });

    const dbPath = path.join(this.dataDir, 'pasteline.db');
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS clips (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        text_content TEXT,
        file_name TEXT,
        mime_type TEXT NOT NULL,
        file_path TEXT,
        byte_size INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL,
        source_device_id TEXT NOT NULL,
        source_device_name TEXT NOT NULL,
        source_device_type TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        meta_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_clips_created_at ON clips(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_clips_sha256 ON clips(sha256);

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        user_agent TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        secret TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const defaults: Record<string, string> = {
      paused: 'false',
      maxHistory: '250',
      maxFileMb: '25',
      hostName: os.hostname(),
      hostDeviceId: `host-${crypto.randomBytes(6).toString('hex')}`,
    };

    const insertSetting = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
    );
    for (const [k, v] of Object.entries(defaults)) {
      insertSetting.run(k, v);
    }
  }

  getSettings(): AppSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      paused: map.get('paused') === 'true',
      maxHistory: Number(map.get('maxHistory') || '250'),
      maxFileMb: Number(map.get('maxFileMb') || '25'),
      hostName: map.get('hostName') || os.hostname(),
      hostDeviceId: map.get('hostDeviceId') || 'host-local',
    };
  }

  updateSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  private mapClipRow(row: Record<string, unknown>): ClipRecord {
    let meta: Record<string, unknown> = {};
    if (typeof row.meta_json === 'string' && row.meta_json) {
      try {
        meta = JSON.parse(row.meta_json);
      } catch {
        meta = {};
      }
    }
    return {
      id: String(row.id),
      kind: String(row.kind) as ClipKind,
      textContent: row.text_content == null ? null : String(row.text_content),
      fileName: row.file_name == null ? null : String(row.file_name),
      mimeType: String(row.mime_type),
      filePath: row.file_path == null ? null : String(row.file_path),
      byteSize: Number(row.byte_size || 0),
      sha256: String(row.sha256),
      sourceDeviceId: String(row.source_device_id),
      sourceDeviceName: String(row.source_device_name),
      sourceDeviceType: String(row.source_device_type) as DeviceType,
      pinned: Number(row.pinned) === 1,
      createdAt: Number(row.created_at),
      meta,
    };
  }

  getLatestClip(): ClipRecord | null {
    const row = this.db
      .prepare('SELECT * FROM clips ORDER BY created_at DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapClipRow(row) : null;
  }

  getClipById(id: string): ClipRecord | null {
    const row = this.db
      .prepare('SELECT * FROM clips WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapClipRow(row) : null;
  }

  listClips(opts: {
    limit?: number;
    kind?: string;
    pinnedOnly?: boolean;
    q?: string;
  } = {}): ClipRecord[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 300);
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (opts.kind && opts.kind !== 'all') {
      clauses.push('kind = ?');
      params.push(opts.kind);
    }
    if (opts.pinnedOnly) {
      clauses.push('pinned = 1');
    }
    if (opts.q && opts.q.trim()) {
      clauses.push('(text_content LIKE ? OR file_name LIKE ? OR source_device_name LIKE ?)');
      const like = `%${opts.q.trim()}%`;
      params.push(like, like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `SELECT * FROM clips ${where} ORDER BY created_at DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapClipRow(r));
  }

  addClip(input: {
    kind: ClipKind;
    textContent: string | null;
    fileName: string | null;
    mimeType: string;
    filePath: string | null;
    byteSize: number;
    sha256: string;
    sourceDeviceId: string;
    sourceDeviceName: string;
    sourceDeviceType: DeviceType;
    meta?: Record<string, unknown>;
  }): { clip: ClipRecord; deduplicated: boolean } {
    const now = Date.now();
    const latest = this.getLatestClip();

    // If the exact same payload is already the newest clip, just bump timestamp instead of duplicating
    if (latest && latest.sha256 === input.sha256 && latest.kind === input.kind) {
      this.db
        .prepare(
          'UPDATE clips SET created_at = ?, source_device_id = ?, source_device_name = ?, source_device_type = ? WHERE id = ?'
        )
        .run(now, input.sourceDeviceId, input.sourceDeviceName, input.sourceDeviceType, latest.id);

      // Clean up newly written duplicate file if it differs from latest.filePath
      if (input.filePath && input.filePath !== latest.filePath) {
        const dupFull = path.join(this.filesDir, input.filePath);
        fs.rmSync(dupFull, { force: true });
      }
      return { clip: this.getClipById(latest.id)!, deduplicated: true };
    }

    const id = `clip_${crypto.randomBytes(8).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO clips (
          id, kind, text_content, file_name, mime_type, file_path,
          byte_size, sha256, source_device_id, source_device_name,
          source_device_type, pinned, created_at, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
        input.kind,
        input.textContent,
        input.fileName,
        input.mimeType,
        input.filePath,
        input.byteSize,
        input.sha256,
        input.sourceDeviceId,
        input.sourceDeviceName,
        input.sourceDeviceType,
        now,
        JSON.stringify(input.meta || {})
      );

    this.pruneOldClips();
    return { clip: this.getClipById(id)!, deduplicated: false };
  }

  togglePin(id: string): ClipRecord | null {
    const existing = this.getClipById(id);
    if (!existing) return null;
    const next = existing.pinned ? 0 : 1;
    this.db.prepare('UPDATE clips SET pinned = ? WHERE id = ?').run(next, id);
    return this.getClipById(id);
  }

  touchClip(id: string): ClipRecord | null {
    const existing = this.getClipById(id);
    if (!existing) return null;
    this.db.prepare('UPDATE clips SET created_at = ? WHERE id = ?').run(Date.now(), id);
    return this.getClipById(id);
  }

  deleteClip(id: string): boolean {
    const existing = this.getClipById(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM clips WHERE id = ?').run(id);
    if (existing.filePath) {
      this.removeFileIfUnreferenced(existing.filePath);
    }
    return true;
  }

  clearUnpinned(): number {
    const toDelete = this.db
      .prepare('SELECT id, file_path FROM clips WHERE pinned = 0')
      .all() as Array<{ id: string; file_path: string | null }>;
    this.db.prepare('DELETE FROM clips WHERE pinned = 0').run();
    for (const row of toDelete) {
      if (row.file_path) {
        this.removeFileIfUnreferenced(row.file_path);
      }
    }
    return toDelete.length;
  }

  private removeFileIfUnreferenced(relPath: string): void {
    const ref = this.db
      .prepare('SELECT COUNT(*) as cnt FROM clips WHERE file_path = ?')
      .get(relPath) as { cnt: number };
    if (ref.cnt === 0) {
      const fullPath = path.join(this.filesDir, path.basename(relPath));
      fs.rmSync(fullPath, { force: true });
    }
  }

  private pruneOldClips(): void {
    const { maxHistory } = this.getSettings();
    const unpinned = this.db
      .prepare('SELECT id, file_path FROM clips WHERE pinned = 0 ORDER BY created_at DESC LIMIT -1 OFFSET ?')
      .all(maxHistory) as Array<{ id: string; file_path: string | null }>;
    if (!unpinned.length) return;

    const del = this.db.prepare('DELETE FROM clips WHERE id = ?');
    for (const row of unpinned) {
      del.run(row.id);
      if (row.file_path) {
        this.removeFileIfUnreferenced(row.file_path);
      }
    }
  }

  saveBlob(buffer: Buffer, ext: string): { filePath: string; hash: string } {
    const hash = sha256(buffer);
    const safeExt = ext.replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
    const fileName = `${hash.slice(0, 16)}_${Date.now()}${safeExt}`;
    const fullPath = path.join(this.filesDir, fileName);
    fs.writeFileSync(fullPath, buffer);
    return { filePath: fileName, hash };
  }

  resolveBlobPath(relPath: string): string {
    return path.join(this.filesDir, path.basename(relPath));
  }

  // --- Pairing & Devices ---

  createPairingCode(ttlMs = 5 * 60 * 1000): PairingCodeRecord {
    const now = Date.now();
    this.db.prepare('DELETE FROM pairing_codes WHERE expires_at < ? OR used = 1').run(now);

    let code = randomCode(6);
    while (this.db.prepare('SELECT code FROM pairing_codes WHERE code = ?').get(code)) {
      code = randomCode(6);
    }
    const secret = crypto.randomBytes(18).toString('base64url');
    const expiresAt = now + ttlMs;

    this.db
      .prepare('INSERT INTO pairing_codes (code, secret, created_at, expires_at, used) VALUES (?, ?, ?, ?, 0)')
      .run(code, secret, now, expiresAt);

    return { code, secret, createdAt: now, expiresAt };
  }

  consumePairing(input: {
    code?: string;
    secret?: string;
    deviceName: string;
    deviceType: DeviceType;
    userAgent: string;
  }): { device: DeviceRecord; token: string } | null {
    const now = Date.now();
    let row: { code: string; secret: string; expires_at: number; used: number } | undefined;

    if (input.secret) {
      row = this.db
        .prepare('SELECT code, secret, expires_at, used FROM pairing_codes WHERE secret = ?')
        .get(input.secret) as typeof row;
    } else if (input.code) {
      const normalized = input.code.replace(/[^0-9]/g, '');
      row = this.db
        .prepare('SELECT code, secret, expires_at, used FROM pairing_codes WHERE code = ?')
        .get(normalized) as typeof row;
    }

    if (!row || row.used === 1 || row.expires_at < now) {
      return null;
    }

    this.db.prepare('UPDATE pairing_codes SET used = 1 WHERE code = ?').run(row.code);

    return this.registerDevice({
      name: input.deviceName,
      type: input.deviceType,
      userAgent: input.userAgent,
    });
  }

  registerDevice(input: {
    name: string;
    type: DeviceType;
    userAgent: string;
  }): { device: DeviceRecord; token: string } {
    const now = Date.now();
    const id = `dev_${crypto.randomBytes(6).toString('hex')}`;
    const rawToken = `pl_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = hashToken(rawToken);
    const cleanName = (input.name || 'Android Phone').trim().slice(0, 48);

    this.db
      .prepare(
        `INSERT INTO devices (id, name, type, token_hash, created_at, last_seen_at, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, cleanName, input.type, tokenHash, now, now, (input.userAgent || '').slice(0, 200));

    return {
      device: {
        id,
        name: cleanName,
        type: input.type,
        createdAt: now,
        lastSeenAt: now,
        userAgent: (input.userAgent || '').slice(0, 200),
      },
      token: rawToken,
    };
  }

  authenticateToken(rawToken: string): DeviceRecord | null {
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken.trim());
    const row = this.db
      .prepare('SELECT id, name, type, created_at, last_seen_at, user_agent FROM devices WHERE token_hash = ?')
      .get(tokenHash) as Record<string, unknown> | undefined;

    if (!row) return null;

    const now = Date.now();
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, String(row.id));

    return {
      id: String(row.id),
      name: String(row.name),
      type: String(row.type) as DeviceType,
      createdAt: Number(row.created_at),
      lastSeenAt: now,
      userAgent: String(row.user_agent || ''),
    };
  }

  listDevices(): DeviceRecord[] {
    const rows = this.db
      .prepare('SELECT id, name, type, created_at, last_seen_at, user_agent FROM devices ORDER BY last_seen_at DESC')
      .all() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      type: String(row.type) as DeviceType,
      createdAt: Number(row.created_at),
      lastSeenAt: Number(row.last_seen_at),
      userAgent: String(row.user_agent || ''),
    }));
  }

  revokeDevice(id: string): boolean {
    const res = this.db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  renameDevice(id: string, name: string): boolean {
    const clean = name.trim().slice(0, 48);
    if (!clean) return false;
    const res = this.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(clean, id);
    return Number(res.changes) > 0;
  }
}
