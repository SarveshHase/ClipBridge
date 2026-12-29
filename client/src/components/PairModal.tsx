import React, { useEffect, useState } from 'react';
import { api } from '../api';
import { AutomationBundle, PairingBundle, StatusPayload } from '../types';
import { copyTextToBrowserClipboard, formatPin } from '../utils';
import { CheckIcon, CloseIcon, CopyIcon, DownloadIcon, RefreshIcon } from './Icons';

interface PairModalProps {
  open: boolean;
  network: StatusPayload['network'] | null;
  onClose: () => void;
  onToast: (msg: string) => void;
}

type PairTab = 'qr' | 'termux' | 'shortcuts';

export const PairModal: React.FC<PairModalProps> = ({ open, network, onClose, onToast }) => {
  const [tab, setTab] = useState<PairTab>('qr');
  const [protocol, setProtocol] = useState<'http' | 'https'>('http');
  const [bundle, setBundle] = useState<PairingBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [automation, setAutomation] = useState<AutomationBundle | null>(null);
  const [autoLoading, setAutoLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');

  const loadPairing = async () => {
    setLoading(true);
    try {
      const next = await api.createPairing();
      setBundle(next);
    } catch (err) {
      onToast((err as Error).message || 'Could not generate pairing QR');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadPairing();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const activeUrl =
    protocol === 'https' && bundle?.pairHttpsUrl ? bundle.pairHttpsUrl : bundle?.pairHttpUrl || '';
  const activeQr =
    protocol === 'https' && bundle?.qrHttpsSvg ? bundle.qrHttpsSvg : bundle?.qrHttpSvg || '';

  const copyText = async (key: string, value: string, label: string) => {
    await copyTextToBrowserClipboard(value);
    setCopiedKey(key);
    onToast(label);
    setTimeout(() => setCopiedKey(''), 1600);
  };

  const generateAutomation = async (mode: 'termux' | 'shortcuts') => {
    setAutoLoading(true);
    try {
      const data = await api.createAutomationToken(mode);
      setAutomation(data);
    } catch (err) {
      onToast((err as Error).message || 'Could not generate Android token');
    } finally {
      setAutoLoading(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Connect your Android phone"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h2 className="modal-title">Connect your Android phone</h2>
            <p className="modal-sub">
              Same Wi-Fi LAN only (<span className="mono">{network?.lanIp || 'detecting…'}</span>). Zero cloud servers.
            </p>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <CloseIcon />
          </button>
        </div>

        <div className="tabs">
          <button
            className={`tab-btn ${tab === 'qr' ? 'active' : ''}`}
            onClick={() => setTab('qr')}
          >
            1. Phone Web App (QR)
          </button>
          <button
            className={`tab-btn ${tab === 'termux' ? 'active' : ''}`}
            onClick={() => setTab('termux')}
          >
            2. Auto Background (Termux)
          </button>
          <button
            className={`tab-btn ${tab === 'shortcuts' ? 'active' : ''}`}
            onClick={() => setTab('shortcuts')}
          >
            3. Quick Tile / Share
          </button>
        </div>

        {tab === 'qr' && (
          <>
            <div className="pair-grid">
              <div className="qr-frame">
                {loading ? (
                  <span style={{ color: '#5E5C55', fontSize: 12 }}>Generating QR…</span>
                ) : activeQr ? (
                  <div dangerouslySetInnerHTML={{ __html: activeQr }} />
                ) : (
                  <span>Unavailable</span>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <div className="rail-label" style={{ marginBottom: 6 }}>
                    <span>Manual 6-digit PIN</span>
                    <button className="btn btn-ghost btn-sm" onClick={loadPairing} style={{ padding: '2px 6px' }}>
                      <RefreshIcon size={12} /> Refresh
                    </button>
                  </div>
                  <div className="pin-box">{bundle ? formatPin(bundle.code) : '— — —'}</div>
                </div>

                {bundle?.pairHttpsUrl && (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className={`btn btn-sm ${protocol === 'http' ? 'btn-ink' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() => setProtocol('http')}
                    >
                      HTTP (instant)
                    </button>
                    <button
                      className={`btn btn-sm ${protocol === 'https' ? 'btn-ink' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() => setProtocol('https')}
                    >
                      HTTPS (auto-read + PWA)
                    </button>
                  </div>
                )}

                <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                  {protocol === 'http' ? (
                    <>
                      Scan with your Android camera to pair immediately. For <strong>1-tap auto-clipboard read</strong> and installing PasteLine into your Android Share Sheet, switch to <strong>HTTPS</strong> and accept the local certificate once.
                    </>
                  ) : (
                    <>
                      HTTPS enables Chrome&apos;s native <strong>auto-clipboard sync on focus</strong> and <strong>Add to Home Screen</strong> (registers PasteLine in Android&apos;s Share menu). Tap <em>Advanced → Proceed</em> once for the local self-signed cert.
                    </>
                  )}
                </div>

                <button
                  className="btn btn-sm"
                  onClick={() => copyText('url', activeUrl, 'Pairing link copied')}
                  disabled={!activeUrl}
                >
                  {copiedKey === 'url' ? <CheckIcon /> : <CopyIcon />} Copy pairing URL
                </button>
              </div>
            </div>
          </>
        )}

        {tab === 'termux' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>
              Want <strong>100% invisible background sync</strong> without even opening a browser tab? Run PasteLine&apos;s lightweight daemon inside <strong>Termux + Termux:API</strong> (free on F-Droid). Copy in any Android app → immediately paste with <span className="mono">Ctrl+V</span> on Ubuntu, and vice versa.
            </p>

            {!automation ? (
              <button
                className="btn btn-primary"
                onClick={() => generateAutomation('termux')}
                disabled={autoLoading}
              >
                {autoLoading ? 'Creating device token…' : 'Generate 1-Line Termux Command'}
              </button>
            ) : (
              <>
                <div className="rail-label">
                  <span>Run once in Termux on Android</span>
                  <button
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      copyText('termux', automation.termuxInstallCommand, 'Termux command copied')
                    }
                  >
                    {copiedKey === 'termux' ? <CheckIcon /> : <CopyIcon />} Copy
                  </button>
                </div>
                <div className="code-block-row">{automation.termuxInstallCommand}</div>
                <ol className="steps-list">
                  <li>Install <strong>Termux</strong> and <strong>Termux:API</strong> from F-Droid.</li>
                  <li>Inside Termux, run <span className="mono">pkg install termux-api curl</span>.</li>
                  <li>Paste the command above — it saves <span className="mono">~/pasteline.sh</span> and starts bidirectional sync immediately.</li>
                  <li>Optional: run <span className="mono">termux-wake-lock</span> so sync stays alive with screen off.</li>
                </ol>
              </>
            )}
          </div>
        )}

        {tab === 'shortcuts' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>
              Use the open-source <strong>HTTP Shortcuts</strong> Android app to add <strong>Send Clipboard to Laptop</strong> and <strong>Pull Laptop Clipboard</strong> directly to your Android Quick Settings shade, Home Screen, or Share Sheet.
            </p>

            {!automation ? (
              <button
                className="btn btn-primary"
                onClick={() => generateAutomation('shortcuts')}
                disabled={autoLoading}
              >
                {autoLoading ? 'Creating device token…' : 'Generate HTTP Shortcuts Pack'}
              </button>
            ) : (
              <>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <a
                    className="btn btn-ink"
                    href={automation.shortcutsDownloadUrl}
                    download="pasteline-http-shortcuts.json"
                    style={{ textDecoration: 'none' }}
                  >
                    <DownloadIcon /> Download shortcuts JSON
                  </a>
                  <button
                    className="btn"
                    onClick={() =>
                      copyText('sc-url', automation.shortcutsDownloadUrl, 'Import URL copied')
                    }
                  >
                    {copiedKey === 'sc-url' ? <CheckIcon /> : <CopyIcon />} Copy import URL
                  </button>
                </div>
                <ol className="steps-list">
                  <li>Open <strong>HTTP Shortcuts</strong> on Android → Menu → <strong>Import / Export</strong> → <strong>Import from URL</strong>.</li>
                  <li>Paste the import URL above (or open the downloaded JSON file).</li>
                  <li>Pin both shortcuts to your Android Quick Settings panel for instant 1-tap sync from any app.</li>
                </ol>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
