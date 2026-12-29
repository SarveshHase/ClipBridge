import React, { useEffect, useState } from 'react';
import { api, setStoredToken } from './api';
import { DesktopDashboard } from './components/DesktopDashboard';
import { MobileCompanion } from './components/MobileCompanion';

const THEME_KEY = 'pasteline_theme';

function getInitialTheme(): 'light' | 'dark' {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore
  }
  return 'light';
}

const PairLanding: React.FC = () => {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const secret = params.get('s') || '';
    if (!secret) {
      window.location.replace('/m');
      return;
    }

    api
      .exchangePairing({ secret })
      .then((res) => {
        setStoredToken(res.token);
        window.location.replace('/m');
      })
      .catch((err) => {
        setError((err as Error).message || 'QR code expired. Generate a fresh one on your laptop.');
      });
  }, []);

  return (
    <div className="mobile-pair-wrap">
      <div className="brand">
        <img src="/icon.svg" alt="PasteLine" className="brand-logo" />
        <div>
          <div className="brand-title">PasteLine</div>
          <div className="brand-sub">Pairing with your laptop…</div>
        </div>
      </div>
      <div className="mobile-card">
        {error ? (
          <>
            <div style={{ color: 'var(--danger)', fontWeight: 600 }}>{error}</div>
            <a href="/m" className="btn btn-primary" style={{ textDecoration: 'none' }}>
              Enter 6-digit PIN manually
            </a>
          </>
        ) : (
          <div style={{ color: 'var(--ink-secondary)' }}>Establishing secure LAN device token…</div>
        )}
      </div>
    </div>
  );
};

export const App: React.FC = () => {
  const [theme, setTheme] = useState<'light' | 'dark'>(getInitialTheme);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Ignore
    }
  }, [theme]);

  const toggleTheme = () => setTheme((t) => (t === 'light' ? 'dark' : 'light'));
  const path = window.location.pathname;

  if (path.startsWith('/pair')) {
    return <PairLanding />;
  }
  if (path.startsWith('/m')) {
    return <MobileCompanion theme={theme} onToggleTheme={toggleTheme} />;
  }

  return <DesktopDashboard theme={theme} onToggleTheme={toggleTheme} />;
};
