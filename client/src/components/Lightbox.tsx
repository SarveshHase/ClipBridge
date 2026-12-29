import React, { useEffect } from 'react';
import { ClipItem } from '../types';
import { authFileUrl } from '../api';
import { formatBytes } from '../utils';
import { CloseIcon, CopyIcon, DownloadIcon } from './Icons';

interface LightboxProps {
  clip: ClipItem | null;
  onClose: () => void;
  onRepush: (clip: ClipItem) => void;
}

export const Lightbox: React.FC<LightboxProps> = ({ clip, onClose, onRepush }) => {
  useEffect(() => {
    if (!clip) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clip, onClose]);

  if (!clip || !clip.fileUrl) return null;

  const src = authFileUrl(clip.fileUrl);
  const dl = authFileUrl(clip.fileUrl, true);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={clip.fileName || 'Image preview'}
        style={{ maxWidth: 860, padding: 18 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <h3 className="modal-title">{clip.fileName || 'Image clip'}</h3>
            <p className="modal-sub mono">
              {clip.mimeType} · {formatBytes(clip.byteSize)} · from {clip.sourceDeviceName}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn btn-sm" onClick={() => onRepush(clip)}>
              <CopyIcon /> Push to clipboard
            </button>
            <a className="btn btn-sm" href={dl} download={clip.fileName || 'image.png'} style={{ textDecoration: 'none' }}>
              <DownloadIcon /> Save
            </a>
            <button className="icon-btn" onClick={onClose} aria-label="Close">
              <CloseIcon />
            </button>
          </div>
        </div>
        <div
          style={{
            display: 'flex',
            justifyContent: 'center',
            background: 'var(--bg-canvas)',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border)',
            padding: 12,
          }}
        >
          <img
            src={src}
            alt={clip.fileName || 'Clipboard image'}
            style={{ maxWidth: '100%', maxHeight: '68vh', objectFit: 'contain', borderRadius: 6 }}
          />
        </div>
      </div>
    </div>
  );
};
