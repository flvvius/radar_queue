import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CopilotResponse,
  FrictionCode,
  IssuedVoucher,
  OperatingMode,
  RadarWorldState,
  SquadGroup,
  StaffOverrideBand,
  VenueOperationalStatus,
  WhatIfParams,
} from '@/engine/types';
import { applyOfflineTimetableFallback } from '@/engine/offline-forecast';
import {
  classifyRedeemResponse,
  enqueueOutboxAction,
  listOutboxActions,
  loadCachedSnapshot,
  markOutboxResult,
  removeOutboxAction,
  saveCachedSnapshot,
} from '@/lib/outbox-db';

export interface ClaimVoucherResult {
  ok: boolean;
  reason?: string;
  voucher?: IssuedVoucher;
  vouchers?: IssuedVoucher[];
}

export interface RadarContextValue {
  state: RadarWorldState | null;
  connected: boolean;
  transport: 'ws' | 'sse' | 'offline';
  isOnline: boolean;
  offlineAgeSec: number;
  pendingOutboxCount: number;
  deviceId: string;
  myVouchers: IssuedVoucher[];
  activeToast: { id: string; title: string; body: string; venueId?: string } | null;
  dismissToast: () => void;
  theme: 'night' | 'paper';
  toggleTheme: () => void;
  /** Visual direction: Apple glass (default) or the Beach, Please! festival look. */
  brand: Brand;
  setBrand: (brand: Brand) => void;

  // Attendee & Squad actions
  claimVoucher: (venueId?: string) => Promise<ClaimVoucherResult>;
  claimSquadRally: (squadId: string, venueId?: string) => Promise<ClaimVoucherResult>;
  createSquad: (displayName: string) => Promise<SquadGroup | null>;
  joinSquad: (joinCode: string, displayName: string) => Promise<SquadGroup | null>;
  leaveSquad: (squadId: string) => Promise<void>;
  sendCheckin: (
    zoneId: string,
    opts?: { posterId?: string; sig?: string; squadId?: string; source?: string },
  ) => Promise<{ ok: boolean; queuedOffline?: boolean; error?: string }>;
  pingSquadMember: (squadId: string, targetMemberId: string, fromName: string) => Promise<void>;
  sendFrictionPulse: (venueId: string, code: FrictionCode) => Promise<void>;

  // Staff actions
  syncStaffRedemption: (payload: {
    voucherId?: string;
    shortCode?: string;
    venueId: string;
    method: 'ed25519_qr' | 'short_code';
    redeemedAtMs: number;
    offline?: boolean;
  }) => Promise<{ ok: boolean; error?: string; voucher?: IssuedVoucher }>;
  setStaffVenueStatus: (
    venueId: string,
    opStatus: VenueOperationalStatus,
    staffOverride?: StaffOverrideBand,
  ) => Promise<void>;

  // Ops & Demo Conductor actions
  approveCampaign: () => Promise<void>;
  runConductor: (
    action:
      | 'reset_calm'
      | 'trigger_surge'
      | 'approve_220'
      | 'simulate_claims'
      | 'toggle_heatwave'
      | 'toggle_offline'
      | 'simulate_broken_sunset'
      | 'simulate_squad_rally'
      | 'set_mode',
    extra?: Record<string, unknown>,
  ) => Promise<void>;
  runWhatIf: (params: Omit<WhatIfParams, 'policy'>) => Promise<void>;
  askCopilot: (query: string, locale: 'ro' | 'en', mode?: 'fast' | 'refine') => Promise<CopilotResponse>;
  flushOutboxNow: () => Promise<number>;
}

const RadarContext = createContext<RadarContextValue | null>(null);

// ---------------- sessions ----------------
// Every /api request carries a server-issued session. Fans get one silently;
// ops and staff screens use the demo passcode (?passcode= or VITE_DEMO_PASSCODE).
// Staff calls use a scanner session bound to the venue in the request.

const DEMO_PASSCODE = (() => {
  try {
    const q = new URLSearchParams(window.location.search).get('passcode');
    if (q) localStorage.setItem('qr_passcode', q);
    return q || localStorage.getItem('qr_passcode') || (import.meta.env.VITE_DEMO_PASSCODE as string | undefined) || 'radar-demo';
  } catch {
    return 'radar-demo';
  }
})();
const rawFetch: typeof fetch | null = typeof window !== 'undefined' ? window.fetch.bind(window) : null;
const pendingTokens = new Map<string, Promise<string | null>>();

function tokenFresh(t: string | null): t is string {
  if (!t) return false;
  try {
    const p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { e?: number };
    return (p.e ?? 0) > Date.now() + 60_000;
  } catch {
    return false;
  }
}

function lsGet(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k: string, v: string | null): void {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    // ignore
  }
}

/** key: 'fan' | 'operator' | 'scanner:<venueId>' */
function getSessionToken(key: string): Promise<string | null> {
  const stored = lsGet(`qr_session_${key}`);
  if (tokenFresh(stored)) return Promise.resolve(stored);
  const inflight = pendingTokens.get(key);
  if (inflight) return inflight;
  const [role, venueId] = key.split(':');
  const p = (async () => {
    try {
      const res = await rawFetch!('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(role === 'fan' ? { role } : { role, venueId, passcode: DEMO_PASSCODE }),
      });
      if (!res.ok) return null;
      const j = (await res.json()) as { token?: string; subjectId?: string };
      if (!j.token) return null;
      lsSet(`qr_session_${key}`, j.token);
      if (role === 'fan' && j.subjectId) lsSet('qr_device_id', j.subjectId);
      return j.token;
    } catch {
      return null;
    } finally {
      pendingTokens.delete(key);
    }
  })();
  pendingTokens.set(key, p);
  return p;
}

/** The session the page's own stream uses: /ops and /staff read as operator, everything else as fan */
function pageSessionKey(): string {
  const first = typeof window !== 'undefined' ? window.location.pathname.split('/').filter(Boolean)[0] : '';
  return first === 'ops' || first === 'staff' ? 'operator' : 'fan';
}

function venueOf(url: URL, init?: RequestInit): string {
  const q = url.searchParams.get('venueId');
  if (q) return q;
  try {
    const b = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { venueId?: string; batch?: Array<{ venueId?: string }> };
    return b.venueId || b.batch?.[0]?.venueId || '';
  } catch {
    return '';
  }
}

function sessionKeyFor(url: URL, init?: RequestInit): string {
  const p = url.pathname;
  if (p.startsWith('/api/staff/')) {
    const v = venueOf(url, init);
    return v ? `scanner:${v}` : 'operator';
  }
  if (/^\/api\/(ops|conductor|twin|copilot)(\/|$)/.test(p)) return 'operator';
  if (p === '/api/state' || p === '/api/stream' || p === '/api/me') return pageSessionKey();
  return 'fan';
}

/** Adds the session to same-origin /api calls (incl. direct fetches in feature screens); re-issues once on 401. */
function installSessionFetch(): void {
  if (!rawFetch || (window as unknown as { __radarFetch?: boolean }).__radarFetch) return;
  (window as unknown as { __radarFetch?: boolean }).__radarFetch = true;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/') || url.pathname === '/api/session') {
      return rawFetch(input, init);
    }
    const key = sessionKeyFor(url, init);
    const send = async () => {
      const token = await getSessionToken(key);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
      return rawFetch(input, { ...init, headers });
    };
    const res = await send();
    if (res.status !== 401) return res;
    lsSet(`qr_session_${key}`, null);
    return send();
  };
}
if (typeof window !== 'undefined') installSessionFetch();

function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem('qr_device_id');
    if (existing) return existing;
    const id = `dev-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem('qr_device_id', id);
    return id;
  } catch {
    return `dev-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export type Brand = 'glass' | 'beach-please';

function initialBrand(): Brand {
  try {
    const q = new URLSearchParams(window.location.search).get('brand');
    if (q === 'bp' || q === 'beach-please') return 'beach-please';
    if (q === 'glass') return 'glass';
    return localStorage.getItem('qr_brand') === 'beach-please' ? 'beach-please' : 'glass';
  } catch {
    return 'glass';
  }
}

export function RadarProvider({ children }: { children: React.ReactNode }) {
  const [rawState, setRawState] = useState<RadarWorldState | null>(null);
  const [connected, setConnected] = useState(false);
  const [transport, setTransport] = useState<'ws' | 'sse' | 'offline'>('offline');
  const [browserOnline, setBrowserOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [lastSyncMs, setLastSyncMs] = useState<number>(Date.now());
  const [nowMs, setNowMs] = useState<number>(Date.now());
  const [pendingOutboxCount, setPendingOutboxCount] = useState(0);
  const [activeToast, setActiveToast] = useState<RadarContextValue['activeToast']>(null);
  const [theme, setTheme] = useState<'night' | 'paper'>(() => {
    try {
      return (localStorage.getItem('qr_theme') as 'night' | 'paper') || 'night';
    } catch {
      return 'night';
    }
  });

  const [brand, setBrand] = useState<Brand>(initialBrand);

  // the fan's id is the server-issued session subject (qr_device_id is updated when the session arrives)
  const [deviceId, setDeviceId] = useState(() => getOrCreateDeviceId());
  useEffect(() => {
    void getSessionToken('fan').then(() => {
      const id = lsGet('qr_device_id');
      if (id) setDeviceId(id);
    });
  }, []);
  const wsRef = useRef<WebSocket | null>(null);
  const sseRef = useRef<EventSource | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'night' ? '#050507' : '#F2F2F7');
    try {
      localStorage.setItem('qr_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-brand', brand);
    try {
      localStorage.setItem('qr_brand', brand);
    } catch {
      // ignore
    }
  }, [brand]);

  // Shift+B flips the visual direction (demo aid), never while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'b') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      setBrand((b) => (b === 'glass' ? 'beach-please' : 'glass'));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'night' ? 'paper' : 'night'));
  }, []);

  // Load cached snapshot immediately for <300ms offline-first paint
  useEffect(() => {
    loadCachedSnapshot().then(({ state, savedAtMs }) => {
      if (state) {
        setRawState((prev) => prev ?? state);
        if (savedAtMs) setLastSyncMs(savedAtMs);
      }
    });
    listOutboxActions().then((items) => setPendingOutboxCount(items.length));
  }, []);

  // 1s clock for freshness & countdown displays
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const applyServerSnapshot = useCallback((next: RadarWorldState) => {
    setRawState(next);
    setLastSyncMs(Date.now());
    void saveCachedSnapshot(next);
  }, []);

  // Outbox flusher (boot, online, visibilitychange — iOS Safari safe)
  const flushOutboxNow = useCallback(async (): Promise<number> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
    const items = await listOutboxActions();
    let flushed = 0;
    for (const item of items) {
      try {
        const endpoint =
          item.kind === 'checkin'
            ? '/api/checkins'
            : item.kind === 'friction'
              ? '/api/friction'
              : '/api/staff/redeem';
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...item.payload, clientTsMs: item.clientTsMs }),
        });
        // leave the queue only on a terminal verdict; rejected / conflict scans stay visible for review
        const body = (await res.json().catch(() => null)) as { reason?: string; error?: string } | null;
        const verdict = item.kind === 'staff_redeem' ? classifyRedeemResponse(res.status, body) : res.ok ? 'accepted' : 'retry';
        if (verdict === 'retry') continue;
        if (item.kind === 'staff_redeem') await markOutboxResult(item.id, verdict, body?.reason ?? body?.error);
        else await removeOutboxAction(item.id);
        flushed++;
      } catch {
        break;
      }
    }
    const rem = await listOutboxActions();
    setPendingOutboxCount(rem.length);
    return flushed;
  }, []);

  useEffect(() => {
    const onOnline = () => {
      setBrowserOnline(true);
      void flushOutboxNow();
    };
    const onOffline = () => {
      setBrowserOnline(false);
      setConnected(false);
      setTransport('offline');
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void flushOutboxNow();
      }
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [flushOutboxNow]);

  // Dual-transport realtime: WebSocket primary -> SSE automatic fallback in 1.5s
  useEffect(() => {
    let closed = false;
    let reconnectTimer: number | null = null;
    let fallbackTimer: number | null = null;

    const handleMessage = (raw: string) => {
      try {
        const msg = JSON.parse(raw) as {
          type: string;
          state?: RadarWorldState;
          toast?: { title: string; body: string; venueId?: string };
        };
        if (msg.type === 'SNAPSHOT' && msg.state) {
          applyServerSnapshot(msg.state);
        } else if (msg.type === 'VOUCHER_PUSH' && msg.toast) {
          setActiveToast({ id: `${Date.now()}`, ...msg.toast });
          if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
            try {
              navigator.vibrate([45, 35, 45]);
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore malformed frame
      }
    };

    const connectSse = () => {
      if (closed) return;
      try {
        sseRef.current?.close();
        const es = new EventSource(`/api/stream?token=${encodeURIComponent(streamToken)}`);
        sseRef.current = es;
        es.onopen = () => {
          setConnected(true);
          setTransport('sse');
        };
        es.onmessage = (e) => handleMessage(e.data);
        es.onerror = () => {
          setConnected(false);
          setTransport('offline');
          es.close();
          if (!closed) {
            reconnectTimer = window.setTimeout(() => void connectWs(), 2500);
          }
        };
      } catch {
        setTransport('offline');
      }
    };

    let streamToken = '';
    const connectWs = async () => {
      if (closed) return;
      streamToken = (await getSessionToken(pageSessionKey())) ?? '';
      if (closed) return;
      // Initial HTTP hydrate for instant first render
      fetch('/api/state')
        .then((r) => (r.ok ? r.json() : null))
        .then((data: RadarWorldState | null) => {
          if (data && !closed) applyServerSnapshot(data);
        })
        .catch(() => {});

      // VITE_WS_URL: the API host when the PWA is served elsewhere (Vercel site + Fly API)
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsBase = import.meta.env.VITE_WS_URL || `${proto}//${window.location.host}/ws`;
      const wsUrl = `${wsBase}${wsBase.includes('?') ? '&' : '?'}token=${encodeURIComponent(streamToken)}`;
      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        fallbackTimer = window.setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN && !closed) {
            ws.onclose = null;
            ws.close();
            connectSse();
          }
        }, 1600);

        ws.onopen = () => {
          if (fallbackTimer) window.clearTimeout(fallbackTimer);
          setConnected(true);
          setTransport('ws');
          void flushOutboxNow();
        };
        ws.onmessage = (e) => handleMessage(String(e.data));
        let opened = false;
        ws.addEventListener('open', () => {
          opened = true;
        });
        ws.onclose = () => {
          if (fallbackTimer) window.clearTimeout(fallbackTimer);
          setConnected(false);
          setTransport('offline');
          if (closed) return;
          // A socket that never opened means no WebSocket on this host (e.g. Vercel): use SSE now.
          if (!opened) connectSse();
          else reconnectTimer = window.setTimeout(() => void connectWs(), 2200);
        };
        ws.onerror = () => {
          // handled by onclose / fallbackTimer
        };
      } catch {
        connectSse();
      }
    };

    void connectWs();
    return () => {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      wsRef.current?.close();
      sseRef.current?.close();
    };
  }, [applyServerSnapshot, flushOutboxNow]);

  const isOnline = browserOnline && !(rawState?.simulatedOffline ?? false);
  const offlineAgeSec = Math.max(0, Math.floor((nowMs - lastSyncMs) / 1000));

  // Apply client-side offline timetable projection if disconnected > 180s or simulated offline
  const effectiveState = useMemo(() => {
    if (!rawState) return null;
    if (!isOnline && (offlineAgeSec > 180 || rawState.simulatedOffline)) {
      const simAge = rawState.simulatedOffline ? Math.max(offlineAgeSec, 240) : offlineAgeSec;
      return {
        ...rawState,
        venues: applyOfflineTimetableFallback(rawState.venues, simAge, 5),
      };
    }
    return rawState;
  }, [rawState, isOnline, offlineAgeSec]);

  const myVouchers = useMemo(() => {
    if (!effectiveState) return [];
    return effectiveState.vouchers
      .filter((v) => v.claimedByDeviceId === deviceId)
      .sort((a, b) => b.issuedAtMs - a.issuedAtMs);
  }, [effectiveState, deviceId]);

  const postJson = useCallback(async <T,>(url: string, body: unknown): Promise<T> => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as T & { state?: RadarWorldState };
    if (data && typeof data === 'object' && 'state' in data && data.state) {
      applyServerSnapshot(data.state);
    }
    return data;
  }, [applyServerSnapshot]);

  const claimVoucher = useCallback(
    async (venueId?: string): Promise<ClaimVoucherResult> => {
      return postJson<ClaimVoucherResult>('/api/vouchers/claim', {
        deviceId,
        venueId,
        partySize: 1,
        idempotencyKey: `${deviceId}-${Date.now()}`,
      });
    },
    [deviceId, postJson],
  );

  const claimSquadRally = useCallback(
    async (squadId: string, venueId?: string): Promise<ClaimVoucherResult> => {
      return postJson<ClaimVoucherResult>('/api/vouchers/claim', {
        deviceId,
        squadId,
        venueId,
        idempotencyKey: `rally-${squadId}-${Date.now()}`,
      });
    },
    [deviceId, postJson],
  );

  const createSquad = useCallback(
    async (displayName: string): Promise<SquadGroup | null> => {
      const res = await postJson<{ ok: boolean; squad?: SquadGroup }>('/api/squads', {
        deviceId,
        displayName,
      });
      return res.squad ?? null;
    },
    [deviceId, postJson],
  );

  const joinSquad = useCallback(
    async (joinCode: string, displayName: string): Promise<SquadGroup | null> => {
      const res = await postJson<{ ok: boolean; squad?: SquadGroup }>('/api/squads/join', {
        deviceId,
        joinCode,
        displayName,
      });
      return res.squad ?? null;
    },
    [deviceId, postJson],
  );

  const leaveSquad = useCallback(
    async (squadId: string) => {
      await postJson('/api/squads/leave', { deviceId, squadId });
    },
    [deviceId, postJson],
  );

  const sendCheckin = useCallback(
    async (
      zoneId: string,
      opts?: { posterId?: string; sig?: string; squadId?: string; source?: string },
    ) => {
      const payload = { deviceId, zoneId, ...opts };
      if (!isOnline) {
        await enqueueOutboxAction('checkin', payload);
        const rem = await listOutboxActions();
        setPendingOutboxCount(rem.length);
        return { ok: true, queuedOffline: true };
      }
      try {
        return await postJson<{ ok: boolean; error?: string }>('/api/checkins', payload);
      } catch {
        await enqueueOutboxAction('checkin', payload);
        const rem = await listOutboxActions();
        setPendingOutboxCount(rem.length);
        return { ok: true, queuedOffline: true };
      }
    },
    [deviceId, isOnline, postJson],
  );

  const pingSquadMember = useCallback(
    async (squadId: string, targetMemberId: string, fromName: string) => {
      await postJson('/api/squads/ping', { squadId, targetMemberId, fromName });
    },
    [postJson],
  );

  const sendFrictionPulse = useCallback(
    async (venueId: string, code: FrictionCode) => {
      const payload = { deviceId, venueId, code };
      if (!isOnline) {
        await enqueueOutboxAction('friction', payload);
        const rem = await listOutboxActions();
        setPendingOutboxCount(rem.length);
        return;
      }
      try {
        await postJson('/api/friction', payload);
      } catch {
        await enqueueOutboxAction('friction', payload);
        const rem = await listOutboxActions();
        setPendingOutboxCount(rem.length);
      }
    },
    [deviceId, isOnline, postJson],
  );

  const syncStaffRedemption = useCallback(
    async (payload: {
      voucherId?: string;
      shortCode?: string;
      venueId: string;
      method: 'ed25519_qr' | 'short_code';
      redeemedAtMs: number;
      offline?: boolean;
    }) => {
      if (payload.offline || !browserOnline) {
        await enqueueOutboxAction('staff_redeem', payload);
        const rem = await listOutboxActions();
        setPendingOutboxCount(rem.length);
        return { ok: true };
      }
      return postJson<{ ok: boolean; error?: string; voucher?: IssuedVoucher }>(
        '/api/staff/redeem',
        payload,
      );
    },
    [browserOnline, postJson],
  );

  const setStaffVenueStatus = useCallback(
    async (
      venueId: string,
      opStatus: VenueOperationalStatus,
      staffOverride?: StaffOverrideBand,
    ) => {
      await postJson('/api/staff/status', { venueId, opStatus, staffOverride });
    },
    [postJson],
  );

  // approval names the candidate and input revision the operator is looking at (stale -> 409 stale_plan)
  const stateRef = useRef<RadarWorldState | null>(null);
  stateRef.current = rawState;
  const approveCampaign = useCallback(async () => {
    const s = stateRef.current;
    await postJson('/api/ops/approve', {
      candidateId: s?.proposedCampaign?.campaignId ?? s?.activeCampaign?.campaignId ?? '',
      inputRevision: s?.planRevision ?? 0,
    });
  }, [postJson]);

  const runConductor = useCallback(
    async (
      action:
        | 'reset_calm'
        | 'trigger_surge'
        | 'approve_220'
        | 'simulate_claims'
        | 'toggle_heatwave'
        | 'toggle_offline'
        | 'simulate_broken_sunset'
        | 'simulate_squad_rally'
        | 'set_mode',
      extra?: Record<string, unknown>,
    ) => {
      await postJson('/api/conductor', { action, ...extra });
    },
    [postJson],
  );

  // the scenario is private: shown on this screen only, the public forecast is untouched
  const [scenario, setScenario] = useState<{ summary: RadarWorldState['whatIfSummary']; untilMs: number } | null>(null);
  const runWhatIf = useCallback(
    async (params: Omit<WhatIfParams, 'policy'>) => {
      const r = await postJson<{ ok: boolean; summary?: RadarWorldState['whatIfSummary'] }>('/api/twin/what-if', params);
      if (r.summary) setScenario({ summary: r.summary, untilMs: Date.now() + 30_000 });
    },
    [postJson],
  );

  const askCopilot = useCallback(
    async (query: string, locale: 'ro' | 'en', mode?: 'fast' | 'refine'): Promise<CopilotResponse> => {
      return postJson<CopilotResponse>('/api/copilot/query', { query, locale, mode });
    },
    [postJson],
  );

  const dismissToast = useCallback(() => setActiveToast(null), []);

  const value: RadarContextValue = {
    state:
      effectiveState && scenario && nowMs < scenario.untilMs
        ? { ...effectiveState, whatIfSummary: scenario.summary }
        : effectiveState,
    connected,
    transport,
    isOnline,
    offlineAgeSec,
    pendingOutboxCount,
    deviceId,
    myVouchers,
    activeToast,
    dismissToast,
    theme,
    toggleTheme,
    brand,
    setBrand,
    claimVoucher,
    claimSquadRally,
    createSquad,
    joinSquad,
    leaveSquad,
    sendCheckin,
    pingSquadMember,
    sendFrictionPulse,
    syncStaffRedemption,
    setStaffVenueStatus,
    approveCampaign,
    runConductor,
    runWhatIf,
    askCopilot,
    flushOutboxNow,
  };

  return <RadarContext.Provider value={value}>{children}</RadarContext.Provider>;
}

export function useRadar(): RadarContextValue {
  const ctx = useContext(RadarContext);
  if (!ctx) throw new Error('useRadar must be used inside RadarProvider');
  return ctx;
}
