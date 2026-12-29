import crypto from 'node:crypto';
import path from 'node:path';

export type ClipKind = 'text' | 'url' | 'code' | 'color' | 'image' | 'file';

export interface ClassificationResult {
  kind: ClipKind;
  meta: Record<string, unknown>;
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB_COLOR_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i;
const HSL_COLOR_RE = /^hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i;

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/,
];

const CODE_SIGNALS: RegExp[] = [
  /^\s*(?:import|export|const|let|var|function|class|interface|type|def|async|return|from|SELECT|INSERT|UPDATE|DELETE|CREATE|#!)/m,
  /[{}\[\]();]\s*$/m,
  /=>|\bconsole\.log\b|\bprintln!\b|\bfmt\.Print|\bcurl\s+-|\bsudo\s+|\bdocker\s+|\bgit\s+/,
];

export function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function looksLikeSecret(text: string): boolean {
  if (text.length > 4096) return false;
  return SECRET_PATTERNS.some((re) => re.test(text));
}

export function classifyText(text: string): ClassificationResult {
  const trimmed = text.trim();
  const isSensitive = looksLikeSecret(trimmed);

  // Single-line color value
  if (!trimmed.includes('\n') && (HEX_COLOR_RE.test(trimmed) || RGB_COLOR_RE.test(trimmed) || HSL_COLOR_RE.test(trimmed))) {
    return {
      kind: 'color',
      meta: { color: trimmed, isSensitive },
    };
  }

  // Single-line HTTP(S) URL
  if (!trimmed.includes('\n') && !/\s/.test(trimmed) && /^https?:\/\/[^\s]+$/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return {
        kind: 'url',
        meta: {
          hostname: parsed.hostname.replace(/^www\./, ''),
          pathname: parsed.pathname === '/' ? '' : parsed.pathname,
          protocol: parsed.protocol,
          isSensitive,
        },
      };
    } catch {
      // Fall through to text
    }
  }

  // JSON or code heuristic
  const lines = trimmed.split('\n');
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      JSON.parse(trimmed);
      return { kind: 'code', meta: { language: 'json', lines: lines.length, isSensitive } };
    } catch {
      // Not valid JSON
    }
  }

  let codeScore = 0;
  for (const re of CODE_SIGNALS) {
    if (re.test(trimmed)) codeScore += 1;
  }
  if (codeScore >= 2 || (lines.length >= 2 && codeScore >= 1 && /^\s{2,}/m.test(trimmed))) {
    return { kind: 'code', meta: { lines: lines.length, isSensitive } };
  }

  return {
    kind: 'text',
    meta: {
      lines: lines.length,
      words: trimmed ? trimmed.split(/\s+/).length : 0,
      isSensitive,
    },
  };
}

export function isImageMime(mimeType: string): boolean {
  return /^image\/(png|jpeg|jpg|webp|gif|bmp|avif)$/i.test(mimeType.split(';')[0].trim());
}

export function sanitizeFilename(name: string): string {
  const base = path.basename(name || 'file').replace(/[^a-zA-Z0-9._ -]/g, '_').trim();
  return base.slice(0, 120) || 'file';
}

export function extFromMime(mimeType: string): string {
  const clean = mimeType.split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'application/json': '.json',
    'application/zip': '.zip',
  };
  return map[clean] || '';
}

export function mimeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.zip': 'application/zip',
    '.mp4': 'video/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
  };
  return map[ext] || 'application/octet-stream';
}
