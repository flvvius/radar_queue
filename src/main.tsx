import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

// Text uses the system font (SF Pro on iPhone, Roboto on Android): no download.
// Archivo (variable width + weight) is the display face for wait times and titles;
// all subsets, so Romanian diacritics work offline once cached. Plex Mono is for codes only.
import '@fontsource-variable/archivo/wdth.css';
import '@fontsource/ibm-plex-mono/500.css';
// Beach, Please! brand layer: Anton (display, closest OFL match to their "gravity") + Geist (body).
import '@fontsource/anton/400.css';
import '@fontsource/geist-sans/400.css';
import '@fontsource/geist-sans/600.css';
import '@fontsource/geist-sans/800.css';

import './styles/tokens.css';
import './styles/brand-beach-please.css';
import { App } from './App';
import { SessionGate } from './features/session/SessionGate';
import { bootstrapSession, cachedSessionView, isRoleRoute, type BootResult } from './features/session/session-client';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');
const rootEl = root;

/**
 * First use online, and /ops or /staff (the login gate needs the answer): get a server session
 * (HttpOnly cookie) and sync the local device ID BEFORE the app mounts, so every request and the
 * realtime feed act as that fan.
 * A returning fan (a bound session is cached) or an offline cold load: mount at once from the
 * cache and bind the session in the background (#79: congested Wi-Fi no longer delays the first
 * paint by up to 5 s). RadarProvider switches identity and reconnects in place on session changes.
 */
function bindLater(): void {
  let timer = 0;
  const attempt = () => {
    window.clearTimeout(timer);
    if (!navigator.onLine) return;
    bootstrapSession()
      .then((r) => {
        window.removeEventListener('online', attempt);
        // Only the staff/ops login gate needs a fresh boot after an offline identity change.
        if (r.deviceChanged && isRoleRoute()) window.location.reload();
      })
      .catch(() => {
        timer = window.setTimeout(attempt, 15_000);
      });
  };
  window.addEventListener('online', attempt);
  attempt();
}

async function start(): Promise<void> {
  let boot: BootResult | null = null;
  const mustWait = isRoleRoute() || !cachedSessionView();
  if (navigator.onLine !== false && mustWait) {
    try {
      boot = await bootstrapSession();
    } catch {
      boot = null;
    }
  }
  if (!boot) bindLater();
  createRoot(rootEl).render(
    <StrictMode>
      <SessionGate boot={boot}>
        <App />
      </SessionGate>
    </StrictMode>,
  );

  if ('serviceWorker' in navigator) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
      navigator.serviceWorker.getRegistration().then((reg) => reg?.update()).catch(() => {});
    });
  }
}

void start();
