import type { ReviewedOfferTerms } from '@/engine/offer-review';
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
import { applyOfflineFallbackToSnapshot } from '@/engine/offline-forecast';
import { openRadarSocket } from './remote-socket';
import {
  enqueueOutboxAction,
  listOutboxActions,
  OUTBOX_CHANGED_EVENT,
} from '@/lib/outbox-db';
import {
  activeOwnPasses,
  currentSessionOwner,
  loadFanPasses,
  loadScopedSnapshot,
  replaceFanPasses,
  saveScopedSnapshot,
} from '@/lib/pass-cache';
import { deliverOutboxItem, outboxHeld } from '@/lib/scanner-sync';

/** Romanian message for a refused or failed ops/conductor call (thrown to the dashboard). */
function opsErrorMessage(status: number, code?: string): string {
  const c = (code ?? '').toUpperCase();
  if (status === 409 || /CHANGED|STALE|MISMATCH|NO_PROPOSAL|NO_OFFER|OFFER_/.test(c)) {
    return 'Oferta propusă s-a schimbat sau nu mai există. Verifică propunerea actualizată și aprobă din nou.';
  }
  if (status === 401 || c === 'NO_SESSION') return 'Sesiunea a expirat. Autentifică-te din nou ca operator.';
  if (c === 'DEMO_ONLY') return 'Comenzile demo sunt disponibile doar în sesiunea demo.';
  if (status === 403 || c === 'FORBIDDEN') return 'Nu ai drepturi de operator pentru această acțiune.';
  if (status === 429 || c === 'RATE_LIMITED') return 'Prea multe cereri. Așteaptă câteva secunde și încearcă din nou.';
  if (c === 'NO_OPEN_TARGETS') return 'Niciun bar deschis nu poate primi campania acum.';
  if (c === 'UNKNOWN_ACTION') return 'Comandă necunoscută pentru server.';
  if (c === 'SKIP_BACKWARD') return 'Cronologia simulată merge doar înainte.';
  if (c === 'BAD_SPEED') return 'Viteză de simulare invalidă (1–60×).';
  if (status >= 500) return `Eroare de server (HTTP ${status}). Încearcă din nou.`;
  if (c) return `Serverul a refuzat acțiunea (${c}).`;
  return status >= 400 ? `Serverul a refuzat acțiunea (HTTP ${status}).` : 'Serverul a refuzat acțiunea.';
}

const randomKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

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
  /** Visual direction: the base Board look (default) or the Beach, Please! festival look. */
  brand: Brand;
  setBrand: (brand: Brand) => void;

  // Attendee & Squad actions
  /** ageBand: the host's or self-declared band; the server refuses bar vouchers to 16-17 */
  claimVoucher: (venueId?: string, ageBand?: string) => Promise<ClaimVoucherResult>;
  claimSquadRally: (squadId: string, venueId?: string, ageBand?: string) => Promise<ClaimVoucherResult>;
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
  /** `qrPayload` (signed evidence) is required by the server for QR redemptions; short codes go by `shortCode`. */
  syncStaffRedemption: (payload: {
    voucherId?: string;
    shortCode?: string;
    qrPayload?: string;
    venueId: string;
    method: 'ed25519_qr' | 'short_code';
    redeemedAtMs: number;
    offline?: boolean;
  }) => Promise<{ ok: boolean; error?: string; voucher?: IssuedVoucher; duplicate?: boolean; queued?: boolean }>;
  setStaffVenueStatus: (
    venueId: string,
    opStatus: VenueOperationalStatus,
    staffOverride?: StaffOverrideBand,
  ) => Promise<void>;

  // Ops & Demo Conductor actions
  approveCampaign: (fixedEurTier?: 0 | 1 | 2 | 3) => Promise<void>;
  /** Approve the operator's reviewed draft of the proposal on screen, exactly as edited (#41) */
  approveReviewedOffer: (terms: ReviewedOfferTerms) => Promise<void>;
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
  /** Simulated timeline: sim speed (1, 5, 20, 60× real time) and optional pause */
  setSimSpeed: (speed?: number, paused?: boolean) => Promise<void>;
  /** Simulated timeline: jump forward to `toSimMin` (minutes since 22:55); forward only */
  skipSim: (toSimMin: number) => Promise<void>;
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

export type Brand = 'base' | 'beach-please';

function initialBrand(): Brand {
  try {
    const q = new URLSearchParams(window.location.search).get('brand');
    if (q === 'bp' || q === 'beach-please') return 'beach-please';
    // 'glass' is the old name of the base look; old links and stored values still work.
    if (q === 'base' || q === 'glass') return 'base';
    return localStorage.getItem('qr_brand') === 'beach-please' ? 'beach-please' : 'base';
  } catch {
    return 'base';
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
      return localStorage.getItem('qr_theme') === 'paper' ? 'paper' : 'night';
    } catch {
      return 'night';
    }
  });

  const [brand, setBrand] = useState<Brand>(initialBrand);

  const fallbackDeviceId = useMemo(() => getOrCreateDeviceId(), []);
  // Session identity (fan + ops/staff grants) this browser's cookie was last bound to. Cached views
  // and passes are scoped to it, and the realtime feed reconnects whenever it changes.
  const [owner, setOwner] = useState(() => currentSessionOwner(fallbackDeviceId));
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const deviceId = owner.fanId;
  const rawStateRef = useRef<RadarWorldState | null>(null);
  rawStateRef.current = rawState;
  /** The fan's own active passes from the offline pass store (survive snapshot trimming / staleness). */
  const [cachedPasses, setCachedPasses] = useState<IssuedVoucher[]>([]);
  /** An authoritative server view already replaced the pass store for the current identity. */
  const passesAuthoritativeRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const sseRef = useRef<EventSource | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'night' ? '#0B0B0C' : '#FFFFFF');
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
      setBrand((b) => (b === 'base' ? 'beach-please' : 'base'));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'night' ? 'paper' : 'night'));
  }, []);

  // Load this identity's cached view + passes immediately for <300ms offline-first paint.
  // On an identity / grant change, drop the previous identity's private view first.
  const prevOwnerKeyRef = useRef<string | null>(null);
  const liveViewRef = useRef(false); // a server view arrived for this identity
  useEffect(() => {
    let cancelled = false;
    if (prevOwnerKeyRef.current !== null && prevOwnerKeyRef.current !== owner.ownerKey) {
      setRawState(null);
      setCachedPasses([]);
    }
    prevOwnerKeyRef.current = owner.ownerKey;
    passesAuthoritativeRef.current = false;
    liveViewRef.current = false;
    loadScopedSnapshot(owner.ownerKey).then(({ state, savedAtMs }) => {
      if (cancelled || !state) return;
      setRawState((prev) => prev ?? state);
      // A live view may have landed first: then its sync time stands, not the older cache's.
      if (savedAtMs && !liveViewRef.current) setLastSyncMs(savedAtMs);
    });
    loadFanPasses(owner.fanId).then((passes) => {
      if (!cancelled && !passesAuthoritativeRef.current) setCachedPasses(passes);
    });
    return () => {
      cancelled = true;
    };
  }, [owner.ownerKey, owner.fanId]);

  useEffect(() => {
    listOutboxActions().then((items) => setPendingOutboxCount(items.length));
  }, []);

  // 1s clock for freshness & countdown displays; also notices a session bind / login / logout.
  useEffect(() => {
    const checkOwner = () => {
      const next = currentSessionOwner(fallbackDeviceId);
      setOwner((prev) => (prev.ownerKey === next.ownerKey ? prev : next));
    };
    const id = window.setInterval(() => {
      setNowMs(Date.now());
      checkOwner();
    }, 1000);
    window.addEventListener('storage', checkOwner);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('storage', checkOwner);
    };
  }, [fallbackDeviceId]);

  /**
   * A server view received with the session `viaOwnerKey` (the connection's or request's identity).
   * Views from a previous identity are dropped. For a bound fan session the view is authoritative
   * for that fan's passes (the server sends all of them), so it replaces the offline pass store.
   */
  const applyServerSnapshot = useCallback((next: RadarWorldState, viaOwnerKey: string) => {
    const cur = ownerRef.current;
    if (viaOwnerKey !== cur.ownerKey) return;
    // the crowd grid only rides on some broadcasts: keep the last one until a fresh grid arrives
    setRawState((prev) => (next.crowd || !prev?.crowd ? next : { ...next, crowd: prev.crowd }));
    setLastSyncMs(Date.now());
    liveViewRef.current = true;
    const { crowd: _crowd, ...persisted } = next;
    void saveScopedSnapshot(cur.ownerKey, persisted);
    if (cur.bound) {
      passesAuthoritativeRef.current = true;
      const own = activeOwnPasses(next.vouchers, cur.fanId);
      setCachedPasses(own);
      void replaceFanPasses(cur.fanId, own);
    }
  }, []);

  const refreshPendingCount = useCallback(async () => {
    try {
      setPendingOutboxCount((await listOutboxActions()).length);
    } catch {
      // keep last count
    }
  }, []);

  // Any committed outbox write (here or in StaffPad) refreshes the pending count.
  useEffect(() => {
    const onChanged = () => void refreshPendingCount();
    window.addEventListener(OUTBOX_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(OUTBOX_CHANGED_EVENT, onChanged);
  }, [refreshPendingCount]);

  // Simulated offline (Ops conductor) must keep the outbox on the phone like a real outage.
  const simulatedOfflineRef = useRef(false);
  simulatedOfflineRef.current = rawState?.simulatedOffline ?? false;

  // Outbox flusher (boot, online, transport reconnect, visibilitychange — iOS Safari safe).
  // One flush at a time: concurrent callers share the in-flight run, and a call that lands
  // mid-run schedules one more pass so items enqueued meanwhile are not skipped.
  const flushInFlightRef = useRef<Promise<number> | null>(null);
  const flushAgainRef = useRef(false);
  const flushOnce = useCallback(async (): Promise<number> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
    if (simulatedOfflineRef.current || outboxHeld()) return 0;
    const items = (await listOutboxActions()).sort((a, b) => a.clientTsMs - b.clientTsMs);
    let flushed = 0;
    for (const item of items) {
      if (simulatedOfflineRef.current || outboxHeld()) break;
      const out = await deliverOutboxItem(item).catch(() => ({ kind: 'stop' as const }));
      if (out.kind === 'stop') break;
      if (out.kind === 'skip') continue;
      if (out.accepted) flushed++;
    }
    return flushed;
  }, []);
  const flushOutboxNow = useCallback((): Promise<number> => {
    if (flushInFlightRef.current) {
      flushAgainRef.current = true;
      return flushInFlightRef.current;
    }
    const run = (async () => {
      let total = 0;
      try {
        do {
          flushAgainRef.current = false;
          total += await flushOnce();
        } while (flushAgainRef.current);
      } finally {
        flushInFlightRef.current = null;
        await refreshPendingCount();
      }
      return total;
    })();
    flushInFlightRef.current = run;
    return run;
  }, [flushOnce, refreshPendingCount]);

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
  const ownerKey = owner.ownerKey;
  useEffect(() => {
    let closed = false;
    // the cookie this feed opens with belongs to this identity; a grant change reconnects
    const connOwnerKey = ownerKey;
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
          applyServerSnapshot(msg.state, connOwnerKey);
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
        // a feed torn down by cleanup must never touch the live connection's state
        es.onopen = () => {
          if (closed) return;
          setConnected(true);
          setTransport('sse');
          void flushOutboxNow();
        };
        es.onmessage = (e) => handleMessage(e.data);
        es.onerror = () => {
          if (closed) return;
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

    const connectWs = async () => {
      if (closed) return;
      // Initial HTTP hydrate for instant first render
      fetch('/api/state')
        .then((r) => (r.ok ? r.json() : null))
        .then((data: RadarWorldState | null) => {
          if (data && !closed) applyServerSnapshot(data, connOwnerKey);
        })
        .catch(() => {});

      // VITE_WS_URL: the API host when the PWA is served elsewhere (Vercel site + Fly API)
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = import.meta.env.VITE_WS_URL || `${proto}//${window.location.host}/ws`;
      try {
        const ws = await openRadarSocket(wsUrl);
        if (closed) { ws.close(); return; }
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
          if (closed) return;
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
          // Cleanup closes this socket after the next effect has opened its own: its late close
          // event would mark the new, working connection offline (approvals stay blocked).
          if (closed) return;
          setConnected(false);
          setTransport('offline');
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
  }, [applyServerSnapshot, flushOutboxNow, ownerKey]);

  const offlineAgeSec = Math.max(0, Math.floor((nowMs - lastSyncMs) / 1000));
  // the 10 s grace covers a reconnect; before any view arrived, only a live connection counts
  const isOnline = browserOnline && (connected || (!!rawState && offlineAgeSec < 10)) && !rawState?.simulatedOffline;

  // Recover the queue when connectivity returns (incl. end of simulated offline), and keep
  // retrying while items are pending (retryable failures stop a flush early).
  const hasPendingOutbox = pendingOutboxCount > 0;
  useEffect(() => {
    if (!isOnline) return;
    void flushOutboxNow();
    if (!hasPendingOutbox) return;
    const id = window.setInterval(() => void flushOutboxNow(), 20_000);
    return () => window.clearInterval(id);
  }, [isOnline, hasPendingOutbox, flushOutboxNow]);

  // Apply client-side offline timetable projection if disconnected > 180s or simulated offline
  const effectiveState = useMemo(() => {
    if (!rawState) return null;
    if (!isOnline && (offlineAgeSec > 180 || rawState.simulatedOffline)) {
      // simulated offline shows ~4 sim minutes ahead at any speed (240 wall s × 60× was 4 sim hours)
      const speed = rawState.simSpeed && rawState.simSpeed > 0 ? rawState.simSpeed : 1;
      const simAge = rawState.simulatedOffline ? Math.max(offlineAgeSec, 240 / speed) : offlineAgeSec;
      return applyOfflineFallbackToSnapshot(rawState, simAge);
    }
    return rawState;
  }, [rawState, isOnline, offlineAgeSec]);

  // Own passes from the view, plus stored active passes the view lacks (cold offline, trimmed or stale snapshot).
  const myVouchers = useMemo(() => {
    const own = effectiveState ? effectiveState.vouchers.filter((v) => v.claimedByDeviceId === deviceId) : [];
    const seen = new Set(own.map((v) => v.voucherId));
    const stored = cachedPasses.filter((v) => v.claimedByDeviceId === deviceId && !seen.has(v.voucherId));
    return [...own, ...stored].sort((a, b) => b.issuedAtMs - a.issuedAtMs);
  }, [effectiveState, deviceId, cachedPasses]);

  type ServerReply = { ok?: boolean; reason?: string; error?: string; state?: RadarWorldState };
  /**
   * POST; throws only on network failure, including a stalled link (no answer in 12 s),
   * so a hung request never leaves a button or the staff scanner busy for good.
   * Applies any returned view (as the identity that sent it).
   */
  const postRaw = useCallback(
    async <T,>(url: string, body: unknown): Promise<{ status: number; data: (T & ServerReply) | null }> => {
      const sentAs = ownerRef.current.ownerKey;
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 12_000);
      let res: Response;
      let data: (T & ServerReply) | null = null;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        try {
          data = (await res.json()) as T & ServerReply;
        } catch (e) {
          if (ctrl.signal.aborted) throw e;
          data = null;
        }
      } finally {
        window.clearTimeout(timer);
      }
      if (data && typeof data === 'object' && data.state) applyServerSnapshot(data.state, sentAs);
      return { status: res.status, data };
    },
    [applyServerSnapshot],
  );

  const postJson = useCallback(
    async <T,>(url: string, body: unknown): Promise<T> => {
      const { status, data } = await postRaw<T>(url, body);
      if (!data || typeof data !== 'object') throw new Error(`HTTP ${status}`);
      return data;
    },
    [postRaw],
  );

  /** Ops / conductor calls: network errors, HTTP errors and {ok:false} all throw a Romanian message. */
  const postOps = useCallback(
    async (url: string, body: unknown): Promise<ServerReply> => {
      let r: { status: number; data: ServerReply | null };
      try {
        r = await postRaw<ServerReply>(url, body);
      } catch {
        throw new Error('Serverul nu răspunde. Verifică conexiunea și încearcă din nou.');
      }
      const d = r.data && typeof r.data === 'object' ? r.data : null;
      if (r.status >= 400 || !d || d.ok === false) throw new Error(opsErrorMessage(r.status, d?.reason ?? d?.error));
      return d;
    },
    [postRaw],
  );

  /**
   * Claims never queue offline. One idempotency key per fan + campaign + venue/squad is reused
   * across network / 429 / 5xx retries (the server replays the stored result) and renewed once
   * the server gives a final answer, so a later claim is a new request.
   */
  const claimKeysRef = useRef(new Map<string, string>());
  const postClaim = useCallback(
    async (scope: string, body: Record<string, unknown>): Promise<ClaimVoucherResult> => {
      if (!isOnline) throw new Error('OFFLINE');
      const fanId = ownerRef.current.fanId;
      const campaignId = rawStateRef.current?.activeCampaign?.campaignId ?? 'none';
      const slot = `${fanId}|${campaignId}|${scope}`;
      let key = claimKeysRef.current.get(slot);
      if (!key) {
        key = `${scope.startsWith('s:') ? 'rally' : 'claim'}-${randomKey()}`;
        claimKeysRef.current.set(slot, key);
      }
      const { status, data } = await postRaw<ClaimVoucherResult>('/api/vouchers/claim', {
        ...body,
        deviceId: fanId,
        idempotencyKey: key,
      });
      if (!data || typeof data !== 'object' || status === 429 || status >= 500) throw new Error(`HTTP ${status}`);
      claimKeysRef.current.delete(slot);
      return data;
    },
    [isOnline, postRaw],
  );

  const claimVoucher = useCallback(
    async (venueId?: string, ageBand?: string): Promise<ClaimVoucherResult> =>
      postClaim(`v:${venueId ?? '*'}`, { venueId, partySize: 1, ageBand }),
    [postClaim],
  );

  const claimSquadRally = useCallback(
    async (squadId: string, venueId?: string, ageBand?: string): Promise<ClaimVoucherResult> =>
      postClaim(`s:${squadId}|v:${venueId ?? '*'}`, { squadId, venueId, ageBand }),
    [postClaim],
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
      const res = await postJson<{ ok: boolean; error?: string; squad?: SquadGroup }>('/api/squads/join', {
        deviceId,
        joinCode,
        displayName,
      });
      // The server's reason (NOT_FOUND, SQUAD_FULL, RATE_LIMITED...) so the form can say what went wrong.
      if (!res.ok) throw new Error(res.error || 'JOIN_FAILED');
      return res.squad ?? null;
    },
    [deviceId, postJson],
  );

  const leaveSquad = useCallback(
    async (squadId: string) => {
      const r = await postJson<{ ok?: boolean }>('/api/squads/leave', { deviceId, squadId });
      if (r.ok === false) throw new Error('leave failed');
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
        const { status, data } = await postRaw<{ ok: boolean; error?: string }>('/api/checkins', payload);
        // Busy or failing server: keep the check-in and retry later, like offline.
        if (data && typeof data === 'object' && status !== 429 && status < 500) return data;
        throw new Error(`HTTP ${status}`);
      } catch {
        await enqueueOutboxAction('checkin', payload);
        const rem = await listOutboxActions();
        setPendingOutboxCount(rem.length);
        return { ok: true, queuedOffline: true };
      }
    },
    [deviceId, isOnline, postRaw],
  );

  const pingSquadMember = useCallback(
    async (squadId: string, targetMemberId: string, fromName: string) => {
      const r = await postJson<{ ok?: boolean }>('/api/squads/ping', { squadId, targetMemberId, fromName });
      if (r.ok === false) throw new Error('ping failed');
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
      qrPayload?: string;
      venueId: string;
      method: 'ed25519_qr' | 'short_code';
      redeemedAtMs: number;
      offline?: boolean;
    }) => {
      if (payload.offline || !isOnline) {
        // Only recordScanAtomically can create a pending redemption with a used mark.
        throw new Error('OFFLINE');
      }
      // A 200 with ok:false (wrong venue, expired, bad signature...) is returned as-is.
      return postJson<{ ok: boolean; error?: string; voucher?: IssuedVoucher; duplicate?: boolean }>(
        '/api/staff/redeem',
        { ...payload, sentAtMs: Date.now() }, // lets the server correct this till's clock
      );
    },
    [isOnline, postJson],
  );

  const setStaffVenueStatus = useCallback(
    async (
      venueId: string,
      opStatus: VenueOperationalStatus,
      staffOverride?: StaffOverrideBand,
    ) => {
      await postOps('/api/staff/status', { venueId, opStatus, staffOverride });
    },
    [postOps],
  );

  /** Approves exactly the offer on screen; the server answers 409 if it is gone or changed. */
  const approveCampaign = useCallback(async (fixedEurTier?: 0 | 1 | 2 | 3) => {
    if (!isOnline) throw new Error('Aprobarea are nevoie de conexiune la server. Reîncearcă după reconectare.');
    const offer = rawState?.proposedCampaign;
    if (!offer) throw new Error('Nu există nicio ofertă propusă de aprobat.');
    await postOps('/api/ops/approve', {
      campaignId: offer.campaignId,
      cap: offer.totalCap,
      inputRevision: rawState?.planRevision,
      ...(fixedEurTier !== undefined ? { fixedEurTier } : {}),
    });
  }, [isOnline, postOps, rawState?.proposedCampaign, rawState?.planRevision]);

  const approveReviewedOffer = useCallback(async (terms: ReviewedOfferTerms) => {
    if (!isOnline) throw new Error('Aprobarea are nevoie de conexiune la server. Reîncearcă după reconectare.');
    const offer = rawState?.proposedCampaign;
    if (!offer || offer.campaignId !== terms.baseCampaignId) {
      throw new Error('Propunerea pe care ai editat-o nu mai există. Anulează ciorna și deschide propunerea nouă.');
    }
    let r: { status: number; data: (ServerReply & { errors?: { messageRo: string }[] }) | null };
    try {
      r = await postRaw('/api/ops/approve', { campaignId: offer.campaignId, cap: offer.totalCap, terms });
    } catch {
      throw new Error('Serverul nu răspunde. Verifică conexiunea și încearcă din nou.');
    }
    const d = r.data && typeof r.data === 'object' ? r.data : null;
    if (r.status >= 400 || !d || d.ok === false) {
      const detail = d?.errors?.map((e) => e.messageRo).join(' ');
      throw new Error(detail || opsErrorMessage(r.status, d?.reason ?? d?.error));
    }
  }, [isOnline, postRaw, rawState?.proposedCampaign]);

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
      await postOps('/api/conductor', { action, ...extra });
    },
    [postOps],
  );

  const setSimSpeed = useCallback(
    async (speed?: number, paused?: boolean) => {
      await postOps('/api/sim/speed', { ...(speed !== undefined ? { speed } : {}), ...(paused !== undefined ? { paused } : {}) });
    },
    [postOps],
  );

  const skipSim = useCallback(
    async (toSimMin: number) => {
      await postOps('/api/sim/skip', { toSimMin });
    },
    [postOps],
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
    approveReviewedOffer,
    runConductor,
    runWhatIf,
    setSimSpeed,
    skipSim,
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
