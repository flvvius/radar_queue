/**
 * Session bootstrap for the PWA. Runs before React mounts (see main.tsx) so the
 * RadarProvider reads a device ID that the server has bound to this browser's
 * HttpOnly session cookie. Same-origin fetch / WebSocket / EventSource then carry
 * the cookie without any change to the shared client.
 */

export interface SessionView {
  fanId: string;
  ops: boolean;
  venues: string[];
  demo: boolean;
  demoControls: boolean;
}

export interface BootResult {
  session: SessionView | null;
  demoAvailable: boolean;
  loginConfigured: boolean;
  /** the server-bound fan ID differs from the one this device had locally */
  deviceChanged: boolean;
}

/** Same keys as radar-client (`qr_device_id`) and outbox-db (`queue_radar_offline_v1` / kv). */
const DEVICE_KEY = 'qr_device_id';
const VIEW_KEY = 'qr_session_view';
const DB_NAME = 'queue_radar_offline_v1';

export function isLoopbackHost(): boolean {
  const h = window.location.hostname.replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function readLocalDeviceId(): string {
  try {
    return localStorage.getItem(DEVICE_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Mirror the bound ID into IndexedDB kv like outbox-db's other cached values (best effort). */
function putKv(key: string, value: unknown): Promise<void> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve();
      const req = indexedDB.open(DB_NAME);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('redeemed_vids')) db.createObjectStore('redeemed_vids', { keyPath: 'voucherId' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put({ key, value, savedAtMs: Date.now() });
          tx.oncomplete = tx.onerror = tx.onabort = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      };
      req.onerror = req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function syncDevice(session: SessionView): Promise<boolean> {
  const changed = readLocalDeviceId() !== session.fanId;
  try {
    localStorage.setItem(DEVICE_KEY, session.fanId);
    localStorage.setItem(VIEW_KEY, JSON.stringify(session));
  } catch {
    // private mode: the cookie still identifies the fan
  }
  await putKv('device_id', session.fanId);
  return changed;
}

export function cachedSessionView(): SessionView | null {
  try {
    const raw = localStorage.getItem(VIEW_KEY);
    return raw ? (JSON.parse(raw) as SessionView) : null;
  } catch {
    return null;
  }
}

async function call<T>(path: string, body?: unknown, timeoutMs = 4000): Promise<{ status: number; data: T }> {
  const ctl = new AbortController();
  const t = window.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
      cache: 'no-store',
    });
    return { status: res.status, data: (await res.json()) as T };
  } finally {
    window.clearTimeout(t);
  }
}

type SessionReply = { ok: boolean; error?: string; session?: SessionView | null; demoAvailable?: boolean; loginConfigured?: boolean };

/**
 * Ensure this browser has a server session. On a loopback host the local demo
 * entry grants every role (zero-config); elsewhere a plain fan session is issued
 * and operator / staff roles need a code. Throws if the server is unreachable.
 */
export async function bootstrapSession(timeoutMs = 2500): Promise<BootResult> {
  const local = readLocalDeviceId();
  const info = (await call<SessionReply>('/api/session', undefined, timeoutMs)).data;
  let session = info.session ?? null;
  const demoAvailable = !!info.demoAvailable;
  if (demoAvailable && isLoopbackHost() && !session?.demo) {
    const r = await call<SessionReply>('/api/session/demo', { deviceId: session?.fanId ?? local }, timeoutMs);
    if (r.data.session) session = r.data.session;
  }
  if (!session) {
    const r = await call<SessionReply>('/api/session', { deviceId: local }, timeoutMs);
    session = r.data.session ?? null;
  }
  const deviceChanged = session ? await syncDevice(session) : false;
  return { session, demoAvailable, loginConfigured: !!info.loginConfigured, deviceChanged };
}

export async function loginWithCode(code: string, venueId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await call<SessionReply>('/api/session/login', { code, venueId: venueId || undefined, deviceId: readLocalDeviceId() });
    if (r.data.session) await syncDevice(r.data.session);
    return { ok: !!r.data.ok, error: r.data.error };
  } catch {
    return { ok: false, error: 'NETWORK' };
  }
}

export async function enterLocalDemo(): Promise<{ ok: boolean; error?: string }> {
  try {
    const r = await call<SessionReply>('/api/session/demo', { deviceId: readLocalDeviceId() });
    if (r.data.session) await syncDevice(r.data.session);
    return { ok: !!r.data.ok, error: r.data.error };
  } catch {
    return { ok: false, error: 'NETWORK' };
  }
}

export async function logoutRoles(): Promise<void> {
  try {
    const r = await call<SessionReply>('/api/session/logout', {});
    if (r.data.session) await syncDevice(r.data.session);
  } catch {
    // offline: nothing to drop server-side yet
  }
}
