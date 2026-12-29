import { AutomationBundle, ClipItem, DeviceItem, PairingBundle, StatusPayload } from './types';

const TOKEN_KEY = 'pasteline_device_token';

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
      document.cookie = `pl_token=${encodeURIComponent(token)}; path=/; max-age=31536000; SameSite=Lax`;
    } else {
      localStorage.removeItem(TOKEN_KEY);
      document.cookie = 'pl_token=; path=/; max-age=0; SameSite=Lax';
    }
  } catch {
    // Ignore storage errors
  }
}

export function authFileUrl(fileUrl: string | null, download = false): string {
  if (!fileUrl) return '';
  const token = getStoredToken();
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  if (download) params.set('download', '1');
  const qs = params.toString();
  return qs ? `${fileUrl}?${qs}` : fileUrl;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(init.headers);
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    const err = new Error('UNAUTHORIZED') as Error & { status?: number };
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) msg = data.error;
    } catch {
      // Ignore parse error
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  getStatus: () => apiFetch<StatusPayload>('/api/status'),

  listClips: (opts: { q?: string; kind?: string; pinned?: boolean; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.kind && opts.kind !== 'all') params.set('kind', opts.kind);
    if (opts.pinned) params.set('pinned', '1');
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiFetch<{ clips: ClipItem[] }>(`/api/clips${qs ? `?${qs}` : ''}`);
  },

  pushText: (text: string) =>
    apiFetch<{ clip: ClipItem }>('/api/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }),

  pushFile: (file: File) => {
    const form = new FormData();
    form.append('file', file, file.name);
    return apiFetch<{ clip: ClipItem }>('/api/clip', {
      method: 'POST',
      body: form,
    });
  },

  repushClip: (id: string) =>
    apiFetch<{ clip: ClipItem }>(`/api/clips/${encodeURIComponent(id)}/push`, {
      method: 'POST',
    }),

  togglePin: (id: string) =>
    apiFetch<{ clip: ClipItem }>(`/api/clips/${encodeURIComponent(id)}/pin`, {
      method: 'POST',
    }),

  deleteClip: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/clips/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  clearUnpinned: () =>
    apiFetch<{ deletedCount: number }>('/api/clips/clear', {
      method: 'POST',
    }),

  setPaused: (paused: boolean) =>
    apiFetch<{ settings: StatusPayload['settings'] }>('/api/settings/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused }),
    }),

  createPairing: () =>
    apiFetch<PairingBundle>('/api/pair/create', {
      method: 'POST',
    }),

  createAutomationToken: (mode: 'termux' | 'shortcuts', name?: string) =>
    apiFetch<AutomationBundle>('/api/pair/automation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, name }),
    }),

  exchangePairing: (input: { code?: string; secret?: string; deviceName?: string }) =>
    apiFetch<{ device: DeviceItem; token: string; hostName: string }>('/api/pair/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  revokeDevice: (id: string) =>
    apiFetch<{ removed: boolean }>(`/api/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
};

export interface WsCallbacks {
  onConnected?: (connected: boolean) => void;
  onLatency?: (rttMs: number) => void;
  onHello?: (data: {
    paused: boolean;
    clipboardBackend: string;
    devices: DeviceItem[];
    latestClip: ClipItem | null;
  }) => void;
  onClipNew?: (clip: ClipItem) => void;
  onClipUpdated?: (clip: ClipItem) => void;
  onClipDeleted?: (id: string) => void;
  onClipsCleared?: () => void;
  onStateUpdated?: (state: { paused: boolean }) => void;
  onDevicesUpdated?: (devices: DeviceItem[]) => void;
  onUnauthorized?: () => void;
}

export function createSyncSocket(callbacks: WsCallbacks): { close: () => void } {
  let ws: WebSocket | null = null;
  let closed = false;
  let retryDelay = 600;
  let pingTimer: number | null = null;
  let reconnectTimer: number | null = null;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getStoredToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const url = `${proto}//${window.location.host}/ws${qs}`;

    ws = new WebSocket(url);

    ws.onopen = () => {
      retryDelay = 600;
      callbacks.onConnected?.(true);
      ws?.send(JSON.stringify({ type: 'ping', t: performance.now() }));
      pingTimer = window.setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping', t: performance.now() }));
        }
      }, 6000);
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as { event: string; data: unknown };
        switch (msg.event) {
          case 'pong': {
            const t = (msg.data as { t?: number })?.t;
            if (typeof t === 'number') {
              callbacks.onLatency?.(Math.max(1, Math.round(performance.now() - t)));
            }
            break;
          }
          case 'hello':
            callbacks.onHello?.(msg.data as Parameters<NonNullable<WsCallbacks['onHello']>>[0]);
            break;
          case 'clip:new':
            callbacks.onClipNew?.(msg.data as ClipItem);
            break;
          case 'clip:updated':
            callbacks.onClipUpdated?.(msg.data as ClipItem);
            break;
          case 'clip:deleted':
            callbacks.onClipDeleted?.((msg.data as { id: string }).id);
            break;
          case 'clips:cleared':
            callbacks.onClipsCleared?.();
            break;
          case 'state:updated':
            callbacks.onStateUpdated?.(msg.data as { paused: boolean });
            break;
          case 'devices:updated':
            callbacks.onDevicesUpdated?.(msg.data as DeviceItem[]);
            break;
        }
      } catch {
        // Ignore invalid frame
      }
    };

    ws.onclose = (ev) => {
      callbacks.onConnected?.(false);
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (ev.code === 4001) {
        setStoredToken('');
        callbacks.onUnauthorized?.();
        return;
      }
      if (!closed) {
        reconnectTimer = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 1.6, 5000);
      }
    };

    ws.onerror = () => {
      ws?.close();
    };
  };

  connect();

  return {
    close: () => {
      closed = true;
      if (pingTimer) clearInterval(pingTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    },
  };
}
