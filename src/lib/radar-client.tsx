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
  enqueueOutboxAction,
  listOutboxActions,
  loadCachedSnapshot,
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

  const deviceId = useMemo(() => getOrCreateDeviceId(), []);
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
        if (res.ok) {
          await removeOutboxAction(item.id);
          flushed++;
        }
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
        const es = new EventSource('/api/stream');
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
            reconnectTimer = window.setTimeout(connectWs, 2500);
          }
        };
      } catch {
        setTransport('offline');
      }
    };

    const connectWs = () => {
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
      const wsUrl = import.meta.env.VITE_WS_URL || `${proto}//${window.location.host}/ws`;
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
          else reconnectTimer = window.setTimeout(connectWs, 2200);
        };
        ws.onerror = () => {
          // handled by onclose / fallbackTimer
        };
      } catch {
        connectSse();
      }
    };

    connectWs();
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

  const approveCampaign = useCallback(async () => {
    await postJson('/api/ops/approve', {});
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

  const runWhatIf = useCallback(
    async (params: Omit<WhatIfParams, 'policy'>) => {
      await postJson('/api/twin/what-if', params);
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
    state: effectiveState,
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
