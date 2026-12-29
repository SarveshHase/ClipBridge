import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, authFileUrl, createSyncSocket, getStoredToken, setStoredToken } from '../api';
import { ClipItem, StatusPayload } from '../types';
import {
  copyTextToBrowserClipboard,
  formatBytes,
  formatRelativeTime,
  readTextFromBrowserClipboard,
} from '../utils';
import { ClipCard } from './ClipCard';
import {
  CheckIcon,
  ClipboardPasteIcon,
  CopyIcon,
  DownloadIcon,
  MoonIcon,
  PaperclipIcon,
  SendIcon,
  SunIcon,
} from './Icons';
import { Lightbox } from './Lightbox';

interface MobileCompanionProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}

export const MobileCompanion: React.FC<MobileCompanionProps> = ({ theme, onToggleTheme }) => {
  const [needsPairing, setNeedsPairing] = useState(false);
  const [pin, setPin] = useState('');
  const [deviceName, setDeviceName] = useState('My Android');
  const [pairError, setPairError] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [rttMs, setRttMs] = useState<number | null>(null);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [autoSyncOnFocus, setAutoSyncOnFocus] = useState(true);
  const [lightboxClip, setLightboxClip] = useState<ClipItem | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastAutoSentRef = useRef('');
  const lastAutoCopiedIdRef = useRef('');
  const clipsRef = useRef<ClipItem[]>([]);
  const isSecure = typeof window !== 'undefined' && window.isSecureContext;

  useEffect(() => {
    clipsRef.current = clips;
  }, [clips]);

  // Support seamless HTTP -> HTTPS token handoff via #t=<token>
  useEffect(() => {
    if (window.location.hash.startsWith('#t=')) {
      const incoming = decodeURIComponent(window.location.hash.slice(3));
      if (incoming) {
        setStoredToken(incoming);
      }
      window.history.replaceState({}, '', window.location.pathname + window.location.search);
    }
  }, []);

  const showToast = useCallback((msg: string) => setToast(msg), []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);

  // Show feedback if opened via Android Share Sheet
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('shared') === '1') {
      showToast('Shared straight to laptop clipboard');
      window.history.replaceState({}, '', '/m');
    } else if (params.get('auth') === 'required') {
      setNeedsPairing(true);
      window.history.replaceState({}, '', '/m');
    }
  }, [showToast]);

  const loadData = useCallback(async () => {
    try {
      const [st, list] = await Promise.all([api.getStatus(), api.listClips({ limit: 80 })]);
      setStatus(st);
      setClips(list.clips);
      setNeedsPairing(false);
    } catch (err) {
      if ((err as Error & { status?: number }).status === 401) {
        setNeedsPairing(true);
      } else {
        showToast('Could not connect to laptop');
      }
    }
  }, [showToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Connect WebSocket once authorized
  useEffect(() => {
    if (needsPairing || !status) return;
    const sock = createSyncSocket({
      onConnected: (ok) => setWsConnected(ok),
      onLatency: (ms) => setRttMs(ms),
      onClipNew: (clip) => {
        setClips((prev) => [clip, ...prev.filter((c) => c.id !== clip.id)]);
        // If this clip came from the laptop and we're in a secure context with focus, auto-write to phone clipboard!
        if (
          clip.sourceDeviceType === 'laptop' &&
          clip.textContent &&
          document.visibilityState === 'visible' &&
          window.isSecureContext
        ) {
          void copyTextToBrowserClipboard(clip.textContent).then((ok) => {
            if (ok) {
              lastAutoSentRef.current = clip.textContent || '';
              lastAutoCopiedIdRef.current = clip.id;
              showToast('Auto-copied from laptop → ready to paste');
            }
          });
        }
      },
      onClipUpdated: (clip) => {
        setClips((prev) => prev.map((c) => (c.id === clip.id ? clip : c)));
      },
      onClipDeleted: (id) => {
        setClips((prev) => prev.filter((c) => c.id !== id));
      },
      onClipsCleared: () => {
        setClips((prev) => prev.filter((c) => c.pinned));
      },
      onUnauthorized: () => {
        setNeedsPairing(true);
      },
    });
    return () => sock.close();
  }, [needsPairing, status, showToast]);

  // Bidirectional auto-sync on tab focus (HTTPS only):
  // 1) If laptop pushed a newer clip while tab was in background -> auto-copy to phone clipboard.
  // 2) Otherwise if phone clipboard has new text -> auto-push to laptop Ctrl+V.
  useEffect(() => {
    if (!isSecure || !autoSyncOnFocus || needsPairing || !status) return;
    const syncOnFocus = async () => {
      if (document.visibilityState !== 'visible') return;
      const latestItem = clipsRef.current[0];

      // First check if laptop sent a clip we haven't auto-copied to phone yet
      if (
        latestItem &&
        latestItem.sourceDeviceType === 'laptop' &&
        latestItem.textContent &&
        latestItem.id !== lastAutoCopiedIdRef.current
      ) {
        const copied = await copyTextToBrowserClipboard(latestItem.textContent);
        if (copied) {
          lastAutoCopiedIdRef.current = latestItem.id;
          lastAutoSentRef.current = latestItem.textContent;
          showToast('Auto-copied laptop clip → ready to paste');
          return;
        }
      }

      // Otherwise check if phone clipboard has fresh text to push to laptop
      const res = await readTextFromBrowserClipboard();
      if (!res.ok || !res.text || !res.text.trim()) return;
      if (res.text === lastAutoSentRef.current) return;
      if (latestItem?.textContent === res.text) {
        lastAutoSentRef.current = res.text;
        return;
      }
      lastAutoSentRef.current = res.text;
      try {
        await api.pushText(res.text);
        showToast('Auto-sent phone clipboard → Laptop Ctrl+V');
      } catch {
        // Ignore silent failure
      }
    };
    window.addEventListener('focus', syncOnFocus);
    document.addEventListener('visibilitychange', syncOnFocus);
    return () => {
      window.removeEventListener('focus', syncOnFocus);
      document.removeEventListener('visibilitychange', syncOnFocus);
    };
  }, [autoSyncOnFocus, isSecure, needsPairing, showToast, status]);

  const handleManualPair = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = pin.replace(/[^0-9]/g, '');
    if (cleaned.length !== 6) {
      setPairError('Enter the 6-digit PIN shown on your laptop.');
      return;
    }
    setPairingBusy(true);
    setPairError('');
    try {
      const res = await api.exchangePairing({
        code: cleaned,
        deviceName: deviceName.trim() || 'Android Phone',
      });
      setStoredToken(res.token);
      setNeedsPairing(false);
      await loadData();
      showToast(`Paired with ${res.hostName}`);
    } catch (err) {
      setPairError((err as Error).message || 'Invalid or expired PIN');
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCopyClip = async (clip: ClipItem) => {
    if (clip.textContent !== null) {
      const ok = await copyTextToBrowserClipboard(clip.textContent);
      lastAutoSentRef.current = clip.textContent;
      setCopiedId(clip.id);
      showToast(ok ? 'Copied to phone clipboard' : 'Tap and hold text to copy');
      setTimeout(() => setCopiedId((curr) => (curr === clip.id ? null : curr)), 1600);
    } else if (clip.fileUrl) {
      window.open(authFileUrl(clip.fileUrl, true), '_blank');
    }
  };

  const handleReadPhoneClipboardAndSend = async () => {
    const res = await readTextFromBrowserClipboard();
    if (!res.ok) {
      if (res.reason === 'insecure-context' && status?.network.httpsUrl) {
        showToast('Paste into the box below, or open HTTPS link for 1-tap clipboard read');
      } else {
        showToast('Clipboard permission denied — paste into the box below');
      }
      return;
    }
    if (!res.text || !res.text.trim()) {
      showToast('Phone clipboard is empty');
      return;
    }
    setSending(true);
    try {
      lastAutoSentRef.current = res.text;
      await api.pushText(res.text);
      showToast('Sent to laptop Ctrl+V');
    } catch {
      showToast('Could not send to laptop');
    } finally {
      setSending(false);
    }
  };

  const handleSendDraft = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      lastAutoSentRef.current = text;
      await api.pushText(text);
      setDraft('');
      showToast('Ready to Ctrl+V on laptop');
    } catch (err) {
      showToast((err as Error).message || 'Send failed');
    } finally {
      setSending(false);
    }
  };

  const handleFileChange = async (files: FileList | null) => {
    if (!files || !files.length) return;
    setSending(true);
    try {
      for (const f of Array.from(files)) {
        await api.pushFile(f);
      }
      showToast(files.length === 1 ? `Sent ${files[0].name}` : `Sent ${files.length} files`);
    } catch (err) {
      showToast((err as Error).message || 'Upload failed');
    } finally {
      setSending(false);
    }
  };

  const handlePin = async (clip: ClipItem) => {
    const res = await api.togglePin(clip.id);
    setClips((prev) => prev.map((c) => (c.id === clip.id ? res.clip : c)));
  };

  const handleDelete = async (clip: ClipItem) => {
    await api.deleteClip(clip.id);
    setClips((prev) => prev.filter((c) => c.id !== clip.id));
  };

  if (needsPairing) {
    return (
      <div className="mobile-pair-wrap">
        <div className="brand">
          <img src="/icon.svg" alt="PasteLine" className="brand-logo" />
          <div>
            <div className="brand-title">PasteLine</div>
            <div className="brand-sub">Pair your Android phone</div>
          </div>
        </div>

        <form className="mobile-card" onSubmit={handleManualPair}>
          <div style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>
            Open PasteLine on your laptop, click <strong>Connect Android Phone</strong>, and either scan the QR code or enter the 6-digit PIN below.
          </div>

          <input
            type="text"
            inputMode="numeric"
            maxLength={7}
            className="pin-input"
            placeholder="000 000"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            autoFocus
          />

          <input
            type="text"
            className="text-input"
            placeholder="Device name (e.g. Pixel 9)"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
          />

          {pairError && (
            <div style={{ color: 'var(--danger)', fontSize: 12.5, fontWeight: 500 }}>{pairError}</div>
          )}

          <button className="btn btn-primary mobile-big-btn" type="submit" disabled={pairingBusy}>
            {pairingBusy ? 'Pairing…' : 'Pair with Laptop'}
          </button>
        </form>
      </div>
    );
  }

  const latest = clips[0] || null;

  return (
    <div className="mobile-shell">
      <header className="mobile-bar">
        <div className="brand">
          <img src="/icon.svg" alt="PasteLine" className="brand-logo" />
          <div>
            <div className="brand-title">PasteLine</div>
            <div className="brand-sub">
              {status?.settings.hostName || 'Laptop'}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="rtt-chip mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className={`status-dot ${wsConnected ? 'live' : 'offline'}`} style={{ width: 6, height: 6 }} />
            {wsConnected ? (rttMs ? `${rttMs}ms` : 'Live') : 'Offline'}
          </span>
          <button className="icon-btn" onClick={onToggleTheme} aria-label="Toggle theme">
            {theme === 'light' ? <MoonIcon /> : <SunIcon />}
          </button>
        </div>
      </header>

      {/* Suggest HTTPS upgrade when opened over plain HTTP so Android Chrome allows auto-clipboard */}
      {!isSecure && status?.network.httpsUrl && (
        <div
          className="mobile-card"
          style={{
            padding: '11px 13px',
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            background: 'var(--bg-well)',
          }}
        >
          <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.4 }}>
            <strong style={{ color: 'var(--ink)' }}>Want automatic copy?</strong> Chrome blocks auto-clipboard on HTTP. Switch to HTTPS (tap <em>Advanced → Proceed</em> once).
          </div>
          <a
            className="btn btn-ink btn-sm"
            style={{ textDecoration: 'none', flexShrink: 0 }}
            href={`${status.network.httpsUrl}/m${getStoredToken() ? `#t=${encodeURIComponent(getStoredToken())}` : ''}`}
          >
            Use HTTPS
          </a>
        </div>
      )}

      {/* Hero Sync Deck */}
      <section className="mobile-hero">
        {/* Card 1: Instant Copy from Laptop */}
        <div className="mobile-card mobile-card-accent">
          <div className="rail-label">
            <span>Latest Clipboard</span>
            {latest && (
              <span className="mono">
                {latest.sourceDeviceName} · {formatRelativeTime(latest.createdAt, now)}
              </span>
            )}
          </div>

          {latest ? (
            <>
              {latest.kind === 'image' && latest.fileUrl ? (
                <img
                  src={authFileUrl(latest.fileUrl)}
                  alt={latest.fileName || 'Clipboard image'}
                  style={{
                    width: '100%',
                    maxHeight: 200,
                    objectFit: 'contain',
                    borderRadius: 8,
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                  }}
                  onClick={() => setLightboxClip(latest)}
                />
              ) : latest.kind === 'file' ? (
                <div className="clip-file-row">
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{latest.fileName}</span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    {formatBytes(latest.byteSize)}
                  </span>
                </div>
              ) : (
                <div
                  className={latest.kind === 'code' ? 'clip-code' : 'clip-body-text clamped'}
                  style={{ maxHeight: 130 }}
                >
                  {latest.textContent}
                </div>
              )}

              {latest.textContent !== null ? (
                <button
                  className="btn btn-ink mobile-big-btn"
                  onClick={() => handleCopyClip(latest)}
                >
                  {copiedId === latest.id ? <CheckIcon /> : <CopyIcon />}
                  {copiedId === latest.id ? 'Copied to Phone!' : 'Tap to Copy to Phone'}
                </button>
              ) : latest.fileUrl ? (
                <a
                  className="btn btn-ink mobile-big-btn"
                  href={authFileUrl(latest.fileUrl, true)}
                  download={latest.fileName || 'clip'}
                  style={{ textDecoration: 'none' }}
                >
                  <DownloadIcon /> Download {latest.fileName || 'File'}
                </a>
              ) : null}
            </>
          ) : (
            <div style={{ fontSize: 13, color: 'var(--ink-muted)' }}>
              Copy anything on your laptop — it will appear right here in milliseconds.
            </div>
          )}
        </div>

        {/* Card 2: Instant Send to Laptop */}
        <div className="mobile-card">
          <div className="rail-label">
            <span>Send to Laptop Ctrl+V</span>
            {isSecure && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, textTransform: 'none', letterSpacing: 0, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoSyncOnFocus}
                  onChange={(e) => setAutoSyncOnFocus(e.target.checked)}
                />
                Auto-read
              </label>
            )}
          </div>

          {isSecure && (
            <button
              className="btn btn-primary mobile-big-btn"
              onClick={handleReadPhoneClipboardAndSend}
              disabled={sending}
            >
              <ClipboardPasteIcon /> Send Phone Clipboard Now
            </button>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <textarea
              rows={2}
              className="text-input"
              style={{ resize: 'none', flex: 1 }}
              placeholder="Paste or type here to push straight to your laptop…"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleFileChange(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              className="btn"
              style={{ flex: 1 }}
              onClick={() => fileInputRef.current?.click()}
              disabled={sending}
            >
              <PaperclipIcon /> Photo / File
            </button>
            <button
              className="btn btn-primary"
              style={{ flex: 1.4 }}
              onClick={handleSendDraft}
              disabled={!draft.trim() || sending}
            >
              <SendIcon /> Send to Laptop
            </button>
          </div>
        </div>
      </section>

      {/* Recent Clips */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
        <div className="rail-label">
          <span>Recent History</span>
          <span className="mono">{clips.length}</span>
        </div>
        {clips.slice(1).map((clip) => (
          <ClipCard
            key={clip.id}
            clip={clip}
            compact
            isCopied={copiedId === clip.id}
            now={now}
            onCopy={handleCopyClip}
            onPin={handlePin}
            onDelete={handleDelete}
            onOpenImage={(c) => setLightboxClip(c)}
          />
        ))}
      </section>

      <Lightbox
        clip={lightboxClip}
        onClose={() => setLightboxClip(null)}
        onRepush={handleCopyClip}
      />
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
