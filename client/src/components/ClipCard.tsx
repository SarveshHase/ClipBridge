import React, { useState } from 'react';
import { ClipItem } from '../types';
import { authFileUrl } from '../api';
import { formatBytes, formatClockTime, formatRelativeTime } from '../utils';
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LaptopIcon,
  PhoneIcon,
  PinIcon,
  TrashIcon,
} from './Icons';

interface ClipCardProps {
  clip: ClipItem;
  isLatest?: boolean;
  isCopied?: boolean;
  now: number;
  compact?: boolean;
  onCopy: (clip: ClipItem) => void;
  onPin: (clip: ClipItem) => void;
  onDelete: (clip: ClipItem) => void;
  onOpenImage?: (clip: ClipItem) => void;
}

export const ClipCard: React.FC<ClipCardProps> = ({
  clip,
  isLatest,
  isCopied,
  now,
  compact,
  onCopy,
  onPin,
  onDelete,
  onOpenImage,
}) => {
  const [expanded, setExpanded] = useState(false);
  const isSensitive = Boolean(clip.meta?.isSensitive);
  const [revealed, setRevealed] = useState(false);

  const fileExt = clip.fileName?.includes('.')
    ? clip.fileName.split('.').pop()?.slice(0, 5) || 'FILE'
    : 'FILE';

  const longText = Boolean(clip.textContent && (clip.textContent.length > 360 || clip.textContent.split('\n').length > 6));

  return (
    <article className={`clip-card ${isLatest ? 'is-latest' : ''}`}>
      <div className="clip-head">
        <div className="clip-meta">
          {isLatest && (
            <span className="kind-tag live-badge">
              {compact ? 'Latest' : 'In Clipboard · Ctrl+V'}
            </span>
          )}
          <span className="kind-tag">{clip.kind}</span>
          {isSensitive && <span className="kind-tag secret-badge">Sensitive</span>}
          <span className="source-chip">
            {clip.sourceDeviceType === 'android' ? <PhoneIcon size={12} /> : <LaptopIcon size={12} />}
            {clip.sourceDeviceName}
          </span>
          <span className="mono" title={formatClockTime(clip.createdAt)}>
            {formatRelativeTime(clip.createdAt, now)}
          </span>
          <span className="mono">{formatBytes(clip.byteSize)}</span>
        </div>

        <div className="clip-actions">
          <button
            className={`btn btn-sm ${isCopied ? 'btn-ink' : ''}`}
            onClick={() => onCopy(clip)}
            title="Copy & sync to all devices"
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
            {isCopied ? 'Copied' : compact ? 'Copy' : 'Copy & sync'}
          </button>
          <button
            className="icon-btn"
            style={{
              width: 30,
              height: 30,
              color: clip.pinned ? 'var(--accent)' : undefined,
              borderColor: clip.pinned ? 'var(--accent)' : undefined,
            }}
            onClick={() => onPin(clip)}
            title={clip.pinned ? 'Unpin clip' : 'Pin clip'}
            aria-label={clip.pinned ? 'Unpin clip' : 'Pin clip'}
          >
            <PinIcon size={13} filled={clip.pinned} />
          </button>
          <button
            className="icon-btn"
            style={{ width: 30, height: 30 }}
            onClick={() => onDelete(clip)}
            title="Delete clip"
            aria-label="Delete clip"
          >
            <TrashIcon size={13} />
          </button>
        </div>
      </div>

      {/* Content body tailored by clip kind */}
      {isSensitive && !revealed && clip.textContent ? (
        <div className="clip-file-row">
          <span className="mono" style={{ color: 'var(--ink-secondary)', fontSize: 12.5 }}>
            {'•'.repeat(Math.min(28, clip.textContent.length))} (hidden secret)
          </span>
          <button className="btn btn-sm" onClick={() => setRevealed(true)}>
            Reveal
          </button>
        </div>
      ) : clip.kind === 'color' && clip.textContent ? (
        <div className="clip-color-row">
          <span className="color-swatch" style={{ background: clip.textContent.trim() }} />
          <div>
            <div className="mono" style={{ fontWeight: 600, fontSize: 14 }}>
              {clip.textContent.trim()}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>Color token</div>
          </div>
        </div>
      ) : clip.kind === 'url' && clip.textContent ? (
        <div className="clip-url-row">
          <div style={{ minWidth: 0 }}>
            <a
              className="clip-url-link"
              href={clip.textContent.trim()}
              target="_blank"
              rel="noopener noreferrer"
            >
              {clip.textContent.trim()}
            </a>
            {typeof clip.meta?.hostname === 'string' && (
              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                {clip.meta.hostname}
              </div>
            )}
          </div>
          <a
            className="btn btn-sm"
            href={clip.textContent.trim()}
            target="_blank"
            rel="noopener noreferrer"
            style={{ textDecoration: 'none', flexShrink: 0 }}
          >
            Open <ExternalLinkIcon />
          </a>
        </div>
      ) : clip.kind === 'code' && clip.textContent ? (
        <pre className="clip-code">{clip.textContent}</pre>
      ) : clip.kind === 'image' && clip.fileUrl ? (
        <div className="clip-image-wrap">
          <img
            className="clip-thumb"
            src={authFileUrl(clip.fileUrl)}
            alt={clip.fileName || 'Clipboard image'}
            onClick={() => onOpenImage?.(clip)}
            loading="lazy"
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{clip.fileName || 'Clipboard image'}</div>
            <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
              {clip.mimeType} · {formatBytes(clip.byteSize)}
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <a
                className="btn btn-sm"
                href={authFileUrl(clip.fileUrl, true)}
                download={clip.fileName || 'image.png'}
                style={{ textDecoration: 'none' }}
              >
                <DownloadIcon /> Download
              </a>
            </div>
          </div>
        </div>
      ) : clip.kind === 'file' && clip.fileUrl ? (
        <div className="clip-file-row">
          <div className="clip-file-left">
            <span className="file-ext">{fileExt}</span>
            <div style={{ minWidth: 0 }}>
              <div className="file-name">{clip.fileName || 'Attachment'}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                {clip.mimeType} · {formatBytes(clip.byteSize)}
              </div>
            </div>
          </div>
          <a
            className="btn btn-sm"
            href={authFileUrl(clip.fileUrl, true)}
            download={clip.fileName || 'file'}
            style={{ textDecoration: 'none', flexShrink: 0 }}
          >
            <DownloadIcon /> Download
          </a>
        </div>
      ) : (
        <div>
          <div className={`clip-body-text ${longText && !expanded ? 'clamped' : ''}`}>
            {clip.textContent}
          </div>
          {longText && (
            <button
              className="btn btn-ghost btn-sm"
              style={{ marginTop: 4, paddingLeft: 0 }}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? 'Show less' : 'Expand full clip'}
            </button>
          )}
        </div>
      )}
    </article>
  );
};
