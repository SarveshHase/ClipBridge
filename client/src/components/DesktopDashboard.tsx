import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, authFileUrl, createSyncSocket } from '../api';
import { ClipItem, DeviceItem, StatusPayload } from '../types';
import { copyTextToBrowserClipboard, formatRelativeTime } from '../utils';
import { ClipCard } from './ClipCard';
import {
  ClipboardPasteIcon,
  PinIcon,
  LaptopIcon,
  MoonIcon,
  PaperclipIcon,
  PauseIcon,
  PhoneIcon,
  PlayIcon,
  QrIcon,
  SearchIcon,
  SendIcon,
  SunIcon,
  TrashIcon,
} from './Icons';
import { Lightbox } from './Lightbox';
import { PairModal } from './PairModal';

interface DesktopDashboardProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'text', label: 'Text' },
  { id: 'url', label: 'Links' },
  { id: 'code', label: 'Code' },
  { id: 'image', label: 'Images' },
  { id: 'file', label: 'Files' },
  { id: 'pinned', label: 'Pinned' },
] as const;

type FilterId = (typeof FILTERS)[number]['id'];

export const DesktopDashboard: React.FC<DesktopDashboardProps> = ({ theme, onToggleTheme }) => {
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [devices, setDevices] = useState<DeviceItem[]>([]);
  const [paused, setPaused] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [rttMs, setRttMs] = useState<number | null>(null);

  const [filter, setFilter] = useState<FilterId>('all');
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [lightboxClip, setLightboxClip] = useState<ClipItem | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  const searchRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const dragDepthRef = useRef(0);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(t);
  }, [toast]);

  // Keep relative timestamps fresh
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);

  // Initial load
  const loadInitial = useCallback(async () => {
    try {
      const [st, list] = await Promise.all([api.getStatus(), api.listClips({ limit: 150 })]);
      setStatus(st);
      setPaused(st.settings.paused);
      setDevices(st.devices);
      setClips(list.clips);
    } catch (err) {
      showToast((err as Error).message || 'Could not reach PasteLine daemon');
    }
  }, [showToast]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  // Real-time WebSocket sync
  useEffect(() => {
    const sock = createSyncSocket({
      onConnected: (ok) => setWsConnected(ok),
      onLatency: (ms) => setRttMs(ms),
      onHello: (data) => {
        setPaused(data.paused);
        setDevices(data.devices);
      },
      onClipNew: (clip) => {
        setClips((prev) => [clip, ...prev.filter((c) => c.id !== clip.id)]);
        if (clip.sourceDeviceType !== 'laptop') {
          showToast(`Auto-copied from ${clip.sourceDeviceName} — press Ctrl+V anywhere`);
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
      onStateUpdated: (st) => {
        setPaused(st.paused);
      },
      onDevicesUpdated: (devs) => {
        setDevices(devs);
      },
    });
    return () => sock.close();
  }, []);

  const handleTogglePause = useCallback(async () => {
    try {
      const res = await api.setPaused(!paused);
      setPaused(res.settings.paused);
      showToast(res.settings.paused ? 'Clipboard sync paused' : 'Clipboard sync resumed');
    } catch {
      showToast('Failed to toggle pause');
    }
  }, [paused, showToast]);

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const arr = Array.from(files);
      if (!arr.length) return;
      setSending(true);
      try {
        for (const file of arr) {
          await api.pushFile(file);
        }
        showToast(arr.length === 1 ? `Synced ${arr[0].name}` : `Synced ${arr.length} files`);
      } catch (err) {
        showToast((err as Error).message || 'Upload failed');
      } finally {
        setSending(false);
      }
    },
    [showToast]
  );

  // Keyboard shortcuts + global paste image/file support
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      if (e.key === '/' && !inField && !pairOpen) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if ((e.key === 'p' || e.key === 'P') && !inField && !pairOpen && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        void handleTogglePause();
      } else if ((e.key === 'n' || e.key === 'N') && !inField && !pairOpen && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        composerRef.current?.focus();
      }
    };

    const onPaste = (e: ClipboardEvent) => {
      const files = e.clipboardData?.files;
      if (files && files.length > 0) {
        e.preventDefault();
        void handleUploadFiles(files);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('paste', onPaste);
    };
  }, [handleTogglePause, handleUploadFiles, pairOpen]);

  // Global drag-and-drop overlay
  useEffect(() => {
    const onDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragging(false);
      if (e.dataTransfer?.files?.length) {
        void handleUploadFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleUploadFiles]);

  const handleSendText = async () => {
    const value = draft.trim();
    if (!value || sending) return;
    setSending(true);
    try {
      await api.pushText(value);
      setDraft('');
      showToast('Synced to laptop & phone');
    } catch (err) {
      showToast((err as Error).message || 'Could not send clip');
    } finally {
      setSending(false);
    }
  };

  const handleCopyClip = async (clip: ClipItem) => {
    try {
      if (clip.textContent !== null) {
        await copyTextToBrowserClipboard(clip.textContent);
      }
      await api.repushClip(clip.id);
      setCopiedId(clip.id);
      showToast('Copied & pushed to all devices');
      setTimeout(() => setCopiedId((curr) => (curr === clip.id ? null : curr)), 1500);
    } catch {
      showToast('Could not sync clip');
    }
  };

  const handlePinClip = async (clip: ClipItem) => {
    try {
      const res = await api.togglePin(clip.id);
      setClips((prev) => prev.map((c) => (c.id === clip.id ? res.clip : c)));
    } catch {
      showToast('Could not update pin');
    }
  };

  const handleDeleteClip = async (clip: ClipItem) => {
    try {
      await api.deleteClip(clip.id);
      setClips((prev) => prev.filter((c) => c.id !== clip.id));
    } catch {
      showToast('Could not delete clip');
    }
  };

  const handleClearUnpinned = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3200);
      return;
    }
    setConfirmClear(false);
    try {
      const res = await api.clearUnpinned();
      setClips((prev) => prev.filter((c) => c.pinned));
      showToast(`Cleared ${res.deletedCount} unpinned clip${res.deletedCount === 1 ? '' : 's'}`);
    } catch {
      showToast('Could not clear history');
    }
  };

  const handleRevokeDevice = async (dev: DeviceItem) => {
    try {
      await api.revokeDevice(dev.id);
      showToast(`Disconnected ${dev.name}`);
    } catch {
      showToast('Could not revoke device');
    }
  };

  const filteredClips = useMemo(() => {
    const q = search.trim().toLowerCase();
    return clips.filter((c) => {
      if (filter === 'pinned' && !c.pinned) return false;
      if (filter !== 'all' && filter !== 'pinned' && c.kind !== filter) return false;
      if (!q) return true;
      return (
        (c.textContent && c.textContent.toLowerCase().includes(q)) ||
        (c.fileName && c.fileName.toLowerCase().includes(q)) ||
        c.sourceDeviceName.toLowerCase().includes(q)
      );
    });
  }, [clips, filter, search]);

  const latestClip = clips[0] || null;
  const onlineCount = devices.filter((d) => d.online).length;

  return (
    <div className="workbench">
      {/* Left Rail */}
      <aside className={`rail ${detailsOpen ? 'expanded' : ''}`}>
        <div className="brand-row">
          <div className="brand">
            <img src="/icon.svg" alt="" className="brand-logo" />
            <div>
              <div className="brand-title">PasteLine</div>
              <div className="brand-sub">Local clipboard sync</div>
            </div>
          </div>
          <button
            className="btn details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(!detailsOpen)}
          >
            <span className={`status-dot ${!wsConnected ? 'offline' : paused ? 'paused' : 'live'}`} />
            {detailsOpen ? 'Hide details' : 'Sync & devices'}
          </button>
          <button
            className="icon-btn"
            onClick={onToggleTheme}
            title={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}
            aria-label="Toggle theme"
          >
            {theme === 'light' ? <MoonIcon /> : <SunIcon />}
          </button>
        </div>

        {/* Engine Status Card */}
        <section className="rail-section">
          <div className="rail-label">
            <span>Sync Engine</span>
            <span className="mono">{status?.clipboardBackend || '—'}</span>
          </div>
          <div className="engine-card">
            <div className="engine-top">
              <span className="status-pill">
                <span
                  className={`status-dot ${
                    !wsConnected ? 'offline' : paused ? 'paused' : 'live'
                  }`}
                />
                {!wsConnected ? 'Reconnecting' : paused ? 'Paused' : 'Live Sync'}
              </span>
              {wsConnected && rttMs !== null && <span className="rtt-chip mono">{rttMs} ms</span>}
            </div>
            <div className="sync-path" aria-hidden="true">
              <LaptopIcon size={27} />
              <span className={wsConnected && !paused && devices.some(d => d.online && d.type === 'android') ? 'connected' : ''} />
              <PhoneIcon size={25} />
            </div>
            <div className="engine-meta">
              <span>{onlineCount} device{onlineCount === 1 ? '' : 's'} online</span>
              <span className="mono">{clips.length} clips</span>
            </div>
            <button
              className={`btn btn-sm btn-full ${paused ? 'btn-primary' : ''}`}
              onClick={handleTogglePause}
            >
              {paused ? <PlayIcon /> : <PauseIcon />}
              {paused ? 'Resume sync' : 'Pause sync'} <kbd>P</kbd>
            </button>
          </div>
        </section>

        {/* Active Clipboard Preview */}
        <section className="rail-section">
          <div className="rail-label">
            <span>Active Clipboard</span>
            {latestClip && <span className="mono">{formatRelativeTime(latestClip.createdAt, now)}</span>}
          </div>
          <div className="live-clip-card">
            {latestClip ? (
              <>
                {latestClip.kind === 'image' && latestClip.fileUrl ? (
                  <img
                    className="live-clip-thumb"
                    src={authFileUrl(latestClip.fileUrl)}
                    alt="Current clipboard"
                    onClick={() => setLightboxClip(latestClip)}
                    style={{ cursor: 'zoom-in' }}
                  />
                ) : (
                  <div className={`live-clip-preview ${latestClip.kind === 'code' ? 'mono' : ''}`}>
                    {latestClip.meta?.isSensitive ? 'Sensitive clip hidden' : latestClip.textContent || latestClip.fileName || 'Binary clip'}
                  </div>
                )}
                <div className="live-clip-foot">
                  <span>from {latestClip.sourceDeviceName}</span>
                  <span className="mono">{latestClip.kind}</span>
                </div>
              </>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                Copy anything on this laptop or your Android phone to start syncing.
              </div>
            )}
          </div>
        </section>

        {/* Paired Devices */}
        <section className="rail-section">
          <div className="rail-label">
            <span>Devices</span>
            <span className="mono">{devices.length}</span>
          </div>
          <div className="device-list">
            {devices.map((dev) => (
              <div key={dev.id} className="device-row">
                <div className="device-info">
                  <span className={`status-dot ${dev.online ? 'live' : 'offline'}`} />
                  <div style={{ minWidth: 0 }}>
                    <div className="device-name">
                      {dev.name} {dev.isHost ? '(this laptop)' : ''}
                    </div>
                    <div className="device-sub">
                      {dev.online ? 'Connected now' : `Seen ${formatRelativeTime(dev.lastSeenAt, now)}`}
                    </div>
                  </div>
                </div>
                {!dev.isHost ? (
                  <button
                    className="revoke-btn"
                    onClick={() => handleRevokeDevice(dev)}
                    title="Disconnect and revoke device"
                    aria-label={`Revoke ${dev.name}`}
                  >
                    <TrashIcon size={13} />
                  </button>
                ) : (
                  <span style={{ color: 'var(--ink-muted)' }}>
                    <LaptopIcon size={14} />
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>

        {/* Pair Android CTA */}
        <div className="rail-footer">
          <button className="btn btn-primary btn-full" onClick={() => setPairOpen(true)}>
            <QrIcon /> Connect Android phone
          </button>
          <div className="lan-badge">
            <span>LAN address</span>
            <span className="mono" style={{ fontWeight: 600 }}>
              {status ? `${status.network.lanIp}:${status.network.httpPort}` : '—'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Stage */}
      <main className="stage">
        <header className="stage-header">
          <h1>Clipboard</h1>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <a
              href="/m"
              className="btn btn-sm"
              style={{ textDecoration: 'none' }}
              title="Preview the Android phone companion view"
            >
              <PhoneIcon size={13} /> Mobile view
            </a>
            <button
              className="btn btn-sm"
              onClick={handleClearUnpinned}
              style={confirmClear ? { borderColor: 'var(--danger)', color: 'var(--danger)' } : undefined}
            >
              <TrashIcon size={13} />
              {confirmClear ? 'Confirm clear unpinned?' : 'Clear unpinned'}
            </button>
          </div>
        </header>

        {/* Quick Send Composer */}
        <div className="composer">
          <textarea
            ref={composerRef}
            rows={2}
            aria-label="New clip"
            className="composer-input"
            placeholder="Type a message, paste an image, or drop a file…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSendText();
              }
            }}
          />
          <div className="composer-actions">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                if (e.target.files?.length) {
                  void handleUploadFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />
            <button
              className="btn btn-ghost attach"
              onClick={() => fileInputRef.current?.click()}
              title="Send image or file"
              aria-label="Send image or file"
            >
              <PaperclipIcon /> Attach file
            </button>
            <button
              className="btn btn-primary btn-sm"
              onClick={handleSendText}
              disabled={!draft.trim() || sending}
            >
              <SendIcon /> {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </div>

        <div className="history-header">
          <h2>History</h2>
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            {filteredClips.length} item{filteredClips.length === 1 ? '' : 's'}
          </span>
          <div className="search-wrap">
            <SearchIcon className="search-icon" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search clipboard history"
              className="search-input"
              placeholder="Search clipboard history…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {!search && <span className="kbd-hint">/</span>}
          </div>
        </div>

        {/* Filter Bar */}
        <div className="filter-bar">
          <div className="filter-pills">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                className={`pill ${filter === f.id ? 'active' : ''}`}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                {f.id === 'pinned' && <PinIcon />} {f.label}
              </button>
            ))}
          </div>
        </div>

        {/* Stream */}
        <section className="stream">
          {filteredClips.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">
                {search || filter !== 'all' ? <SearchIcon size={26} /> : <ClipboardPasteIcon size={28} />}
              </div>
              <div className="empty-title">
                {search || filter !== 'all'
                  ? 'No matching clipboard items'
                  : 'Your history is empty'}
              </div>
              <div style={{ maxWidth: 420, fontSize: 13 }}>
                {search || filter !== 'all'
                  ? 'Try clearing the search query or switching to All.'
                  : 'Copy something on your laptop or send a clip above to see it here.'}
              </div>
              {!search && filter === 'all' && !devices.some(d => d.type === 'android') && (
                <button className="btn btn-primary" style={{ marginTop: 6 }} onClick={() => setPairOpen(true)}>
                  <QrIcon /> Pair Android phone
                </button>
              )}
            </div>
          ) : (
            filteredClips.map((clip, idx) => (
              <ClipCard
                key={clip.id}
                clip={clip}
                isLatest={idx === 0 && filter === 'all' && !search}
                isCopied={copiedId === clip.id}
                now={now}
                onCopy={handleCopyClip}
                onPin={handlePinClip}
                onDelete={handleDeleteClip}
                onOpenImage={(c) => setLightboxClip(c)}
              />
            ))
          )}
        </section>
      </main>

      {/* Drag & drop overlay */}
      {dragging && (
        <div className="drop-overlay">
          <div className="drop-box">
            <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 6 }}>
              Drop images or files to sync
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
              Images copy directly into your clipboard and appear instantly on your Android phone.
            </div>
          </div>
        </div>
      )}

      <PairModal
        open={pairOpen}
        network={status?.network || null}
        onClose={() => setPairOpen(false)}
        onToast={showToast}
      />
      <Lightbox
        clip={lightboxClip}
        onClose={() => setLightboxClip(null)}
        onRepush={handleCopyClip}
      />
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};
