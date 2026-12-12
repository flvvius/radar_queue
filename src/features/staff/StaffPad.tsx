import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Ban,
  Camera,
  CameraOff,
  Check,
  CircleCheck,
  CircleX,
  CloudOff,
  Keyboard,
  Lock,
  Pause,
  Plane,
  Play,
  QrCode,
  RefreshCw,
  Timer,
  TriangleAlert,
  Users,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { IssuedVoucher, StaffOverrideBand, VenueOperationalStatus } from '@/engine/types';
import { verifyVoucherOffline } from '@/engine/crypto-voucher';
import type { OfflineVerifyResult } from '@/engine/crypto-voucher';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { useRadar } from '@/lib/radar-client';
import {
  checkLocalRedeemed,
  listLocalRedeemed,
  listOutboxActions,
  loadCachedPublicKeyHex,
  markLocalRedeemedSynced,
  recordLocalRedeemed,
  type LocalRedeemedRecord,
} from '@/lib/outbox-db';

// ─────────────────────────────────────────────────────────────────────────────
// StaffPad (/staff): bar staff redeem vouchers on a phone, one-handed, wet
// hands, dark bar, often with no signal. Every verdict is computed on the
// phone (Ed25519 + local single-use ledger); the server only hears about it
// later through the outbox.
// ─────────────────────────────────────────────────────────────────────────────

const STAFF_BARS = [
  { id: 'sunset-bar', label: 'Sunset Bar' },
  { id: 'beer-garden', label: 'Nibiru Beer Garden' },
  { id: 'motans-bar', label: 'The Motans Karaoke Bar' },
  { id: 'bar-nord', label: 'Bar Nord' },
] as const;
type StaffBarId = (typeof STAFF_BARS)[number]['id'];

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PAUSE_MS = 10 * 60 * 1000;
const FAIL_WINDOW_MS = 60_000;
const MAX_FAILS = 3;
const LOCK_MS = 15_000;
const SCAN_INTERVAL_MS = 140;
const SAME_CODE_IGNORE_MS = 6_000;
const LS_BAR = 'qr_staff_bar';
const LS_META = 'qr_staff_redeem_meta';
const LS_PAUSE = 'qr_staff_pause_until';

type Method = 'qr' | 'cod';
type RedeemMeta = Record<string, { method: Method; note?: 'respins' }>;

type FlashKind = 'ok' | 'replay' | 'wrongbar' | 'expired' | 'bad';
interface Flash {
  kind: FlashKind;
  word: string;
  reason: string;
  discountPct: number | null;
  sponsor: string | null;
  venueName: string | null;
  verifyMs: number;
  keyFp: string;
  method: Method;
}

type Verdict = FlashKind | 'busy';

interface BarcodeDetectorLike {
  detect: (src: CanvasImageSource) => Promise<Array<{ rawValue: string }>>;
}
interface BarcodeDetectorCtor {
  new (opts?: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

// ── Small helpers ───────────────────────────────────────────────────────────

function readLs<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeLs(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage full or blocked: the IndexedDB ledger still holds the truth
  }
}

function isStaffBar(id: unknown): id is StaffBarId {
  return STAFF_BARS.some((b) => b.id === id);
}

function fmtClock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function fmtMs(ms: number): string {
  return `${ms < 10 ? ms.toFixed(1).replace('.', ',') : Math.round(ms)} ms`;
}

function fmtMinSec(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function keyFingerprint(hex: string): string {
  const h = hex.toUpperCase();
  return `${h.slice(0, 4)} ${h.slice(4, 8)} ${h.slice(8, 12)} ${h.slice(12, 16)}`;
}

/** Normalise what staff type: drop "NIB-", map Crockford look-alikes (O→0, I/L→1). */
function normaliseShortCode(input: string): string {
  let s = input.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (s.startsWith('NIB')) s = s.slice(3);
  return s
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-HJKMNP-TV-Z]/g, '')
    .slice(0, 4);
}

/** Flip one byte inside the 64-byte signature so the Ed25519 check must fail. */
function tamperSignature(token: string): string {
  const b64 = token.slice(3).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  bytes[40] ^= 0x5a;
  const out = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `Q1:${out}`;
}

/** Voucher lifecycle (GLOSSARY): Claimed -> Redeemed | Expired. Tolerates the legacy `state` field. */
function isRedeemed(v: IssuedVoucher): boolean {
  const legacy = (v as { state?: string }).state;
  return v.status ? v.status === 'redeemed' : Boolean(legacy?.startsWith('redeemed'));
}
function isClaimedLive(v: IssuedVoucher, nowMs: number): boolean {
  const legacy = (v as { state?: string }).state;
  const claimed = v.status ? v.status === 'claimed' : legacy === 'active';
  return claimed && v.expiresAtSec * 1000 > nowMs;
}

// ── Demo tokens: signed on the server (the signing key never ships to the browser) ──
interface DemoToken {
  qrPayload: string;
  shortCode?: string;
}
const DEMO_ROUTES = (venueId: string) => [
  `/api/staff/demo-tokens?venueId=${encodeURIComponent(venueId)}`,
  `/api/staff/demo-token?venueId=${encodeURIComponent(venueId)}`,
];
function asToken(x: unknown): DemoToken | null {
  if (typeof x === 'string' && x.startsWith('Q1:')) return { qrPayload: x };
  if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    const q = o.qrPayload ?? o.token ?? o.qr;
    if (typeof q === 'string' && q.startsWith('Q1:')) {
      return { qrPayload: q, shortCode: typeof o.shortCode === 'string' ? o.shortCode : undefined };
    }
  }
  return null;
}
/** Returns {valid, tampered?, wrongBar?} or null when the server has no demo route. */
async function fetchDemoTokens(
  venueId: string,
): Promise<{ valid: DemoToken; tampered: DemoToken | null; wrongBar: DemoToken | null } | null> {
  for (const url of DEMO_ROUTES(venueId)) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const j = (await res.json()) as Record<string, unknown>;
      const src = (j.tokens && typeof j.tokens === 'object' ? j.tokens : j) as Record<string, unknown>;
      const valid = asToken(src.valid);
      if (!valid) continue;
      return {
        valid,
        tampered: asToken(src.tampered ?? src.badSignature ?? src.forged),
        wrongBar: asToken(src.wrongBar ?? src.wrong_bar ?? src.wrongVenue ?? src.otherBar),
      };
    } catch {
      // try next route
    }
  }
  return null;
}

function vibrate(pattern: number[]) {
  try {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(pattern);
  } catch {
    // unsupported (iOS)
  }
}

// ── Scoped styles: press feedback, focus ring, flash entrance ───────────────

const SCOPED_CSS = `
.sp-root { font-family: var(--sans); }
.sp-btn {
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  user-select: none;
  cursor: pointer;
  border: 0;
  font: inherit;
  color: inherit;
  transition: transform 140ms var(--ease-out), opacity 160ms ease;
}
.sp-btn:active:not(:disabled) { transform: scale(0.97); }
.sp-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.sp-btn:focus-visible, .sp-input:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.sp-input::placeholder { color: var(--muted); opacity: 0.6; }
.sp-section { padding: 18px 16px; border-top: 1px solid var(--rule); }
.sp-kicker {
  font-family: var(--mono); font-size: 11px; font-weight: 500; letter-spacing: 0.14em;
  text-transform: uppercase; color: var(--muted); margin: 0 0 12px;
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.sp-num { font-family: var(--mono); font-variant-numeric: tabular-nums; }
@keyframes spFlashIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes spFlashPop { from { opacity: 0; transform: scale(0.94); } to { opacity: 1; transform: scale(1); } }
.sp-flash { animation: spFlashIn 140ms ease-out both; }
.sp-flash-body { animation: spFlashPop 220ms var(--ease-out) both; }
`;

const FLASH_THEME: Record<FlashKind, { bg: string; ink: string; rule: string }> = {
  ok: { bg: '#93C48E', ink: '#0E160C', rule: 'rgba(14,22,12,0.28)' },
  wrongbar: { bg: '#E9B44C', ink: '#1A1206', rule: 'rgba(26,18,6,0.28)' },
  expired: { bg: '#E9B44C', ink: '#1A1206', rule: 'rgba(26,18,6,0.28)' },
  replay: { bg: '#F2543A', ink: '#1A0603', rule: 'rgba(26,6,3,0.3)' },
  bad: { bg: '#F2543A', ink: '#1A0603', rule: 'rgba(26,6,3,0.3)' },
};

function FlashIcon({ kind, size }: { kind: FlashKind; size: number }) {
  const props = { size, strokeWidth: 2.25, 'aria-hidden': true } as const;
  if (kind === 'ok') return <CircleCheck {...props} />;
  if (kind === 'replay') return <Ban {...props} />;
  if (kind === 'wrongbar' || kind === 'expired') return <TriangleAlert {...props} />;
  return <CircleX {...props} />;
}

const btnBase: React.CSSProperties = {
  minHeight: 56,
  borderRadius: 12,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  fontWeight: 600,
  fontSize: 15,
  padding: '0 14px',
};

const quietBtn: React.CSSProperties = {
  ...btnBase,
  background: 'var(--raised)',
  color: 'var(--ink)',
  boxShadow: 'inset 0 0 0 1px var(--rule-strong)',
};

// ─────────────────────────────────────────────────────────────────────────────

export default function StaffPad() {
  const radar = useRadar();
  const state = radar.state;

  // ── Bar + connectivity ────────────────────────────────────────────────────
  const [bar, setBar] = useState<StaffBarId>(() => {
    const saved = readLs<unknown>(LS_BAR, null);
    return isStaffBar(saved) ? saved : 'sunset-bar';
  });
  useEffect(() => writeLs(LS_BAR, bar), [bar]);

  const [airplane, setAirplaneState] = useState(false);
  const [netOnline, setNetOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  useEffect(() => {
    const on = () => setNetOnline(true);
    const off = () => setNetOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const offline = airplane || !netOnline || !radar.isOnline;
  // Ref copy so async verify paths read the value set in the same tap.
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const setAirplane = useCallback((on: boolean) => {
    setAirplaneState(on);
    offlineRef.current = on || !navigator.onLine || offlineRef.current;
  }, []);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);

  // ── Verification key (server snapshot → IndexedDB cache). Public key only; signing stays on the server.
  const [cachedKey, setCachedKey] = useState('');
  useEffect(() => {
    loadCachedPublicKeyHex().then(setCachedKey).catch(() => {});
  }, []);
  const pubKeyHex = state?.ed25519PublicKeyHex || cachedKey;
  const keyFp = keyFingerprint(pubKeyHex);

  // ── Local ledger + per-redemption metadata ───────────────────────────────
  const [ledger, setLedger] = useState<LocalRedeemedRecord[]>([]);
  const [meta, setMeta] = useState<RedeemMeta>(() => readLs<RedeemMeta>(LS_META, {}));
  const syncingRef = useRef(new Set<string>());

  const refreshLedger = useCallback(async () => {
    try {
      setLedger(await listLocalRedeemed());
    } catch {
      // keep last known list
    }
  }, []);
  useEffect(() => {
    void refreshLedger();
  }, [refreshLedger]);

  const patchMeta = useCallback((voucherId: string, patch: RedeemMeta[string]) => {
    setMeta((prev) => {
      const next = { ...prev, [voucherId]: { ...prev[voucherId], ...patch } };
      writeLs(LS_META, next);
      return next;
    });
  }, []);

  /** Mark local rows synced once their outbox item is gone (flushed by us or by the client's auto-flush). */
  const reconcileLedger = useCallback(async () => {
    try {
      const [rows, outbox] = await Promise.all([listLocalRedeemed(), listOutboxActions()]);
      const pending = new Set(
        outbox
          .filter((a) => a.kind === 'staff_redeem')
          .map((a) => String((a.payload as { voucherId?: unknown }).voucherId ?? '')),
      );
      for (const r of rows) {
        if (!r.synced && !pending.has(r.voucherId) && !syncingRef.current.has(r.voucherId)) {
          await markLocalRedeemedSynced(r.voucherId);
        }
      }
    } catch {
      // ignore; next reconcile will retry
    }
    await refreshLedger();
  }, [refreshLedger]);

  useEffect(() => {
    void reconcileLedger();
  }, [radar.pendingOutboxCount, reconcileLedger]);

  // ── Flash overlay ─────────────────────────────────────────────────────────
  const [flash, setFlash] = useState<Flash | null>(null);
  const flashOpenRef = useRef(false);
  const showFlash = useCallback((f: Flash) => {
    flashOpenRef.current = true;
    setFlash(f);
    vibrate(f.kind === 'ok' ? [40, 30, 40] : [120, 60, 120]);
  }, []);
  const closeFlash = useCallback(() => {
    flashOpenRef.current = false;
    setFlash(null);
  }, []);
  useEffect(() => {
    if (!flash) return;
    const t = window.setTimeout(closeFlash, flash.kind === 'ok' ? 3500 : 5000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') closeFlash();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [flash, closeFlash]);

  // ── Sponsor / discount lookups ────────────────────────────────────────────
  const sponsorFor = useCallback(
    (voucherId: string, venueId: string): string | null => {
      const v = state?.vouchers.find((x) => x.voucherId === voucherId);
      if (v?.sponsorName) return v.sponsorName;
      const alloc = state?.activeCampaign?.allocations.find((a) => a.venueId === venueId);
      if (alloc?.sponsorName) return alloc.sponsorName;
      return VENUE_BY_ID[venueId]?.sponsorAffinity ?? null;
    },
    [state],
  );

  // ── Core: verify a Q1 token on the phone, check the local ledger, redeem ─
  const verifyingRef = useRef(false);

  const redeemToken = useCallback(
    async (token: string, method: Method): Promise<Verdict> => {
      if (verifyingRef.current) return 'busy';
      verifyingRef.current = true;
      try {
        const t0 = performance.now();
        let res: OfflineVerifyResult;
        try {
          res = verifyVoucherOffline(token, bar, pubKeyHex);
        } catch {
          res = { valid: false, code: 'BAD_FORMAT', messageRo: 'INVALID · Cod QR ilizibil' };
        }
        const verifyMs = performance.now() - t0;
        const p = res.payload;
        const base = {
          verifyMs,
          keyFp,
          method,
          venueName: p?.venueName ?? null,
          discountPct: p?.discountPct ?? null,
          sponsor: p ? sponsorFor(p.voucherId, p.venueId) : null,
        };

        if (!res.valid || !p) {
          if (res.code === 'WRONG_VENUE') {
            showFlash({ ...base, kind: 'wrongbar', word: 'ALT BAR', reason: `Voucherul e pentru ${p?.venueName ?? 'alt bar'}. Trimite clientul acolo.` });
            return 'wrongbar';
          }
          if (res.code === 'EXPIRED') {
            showFlash({ ...base, kind: 'expired', word: 'EXPIRAT', reason: 'Au trecut cele 15 minute. Nu aplica reducerea.' });
            return 'expired';
          }
          showFlash({
            ...base,
            kind: 'bad',
            word: 'INVALID',
            reason:
              res.code === 'BAD_SIGNATURE'
                ? 'Semnătura nu se potrivește. Voucher falsificat sau modificat.'
                : 'Nu e un voucher Queue Radar.',
          });
          return 'bad';
        }

        // Single use: local IndexedDB ledger first (works in airplane mode), then the last server snapshot.
        const local = await checkLocalRedeemed(p.voucherId).catch(() => null);
        const serverV = state?.vouchers.find((v) => v.voucherId === p.voucherId);
        const serverUsed = serverV ? isRedeemed(serverV) : false;
        if (local || serverUsed) {
          const at = local?.redeemedAtMs ?? serverV?.redeemedAtMs ?? null;
          showFlash({
            ...base,
            kind: 'replay',
            word: 'DEJA FOLOSIT',
            reason: at ? `Folosit la ${fmtClock(at)}. Un voucher merge o singură dată.` : 'Un voucher merge o singură dată.',
          });
          return 'replay';
        }

        const redeemedAtMs = Date.now();
        const goOffline = offlineRef.current;
        syncingRef.current.add(p.voucherId);
        await recordLocalRedeemed({
          voucherId: p.voucherId,
          venueId: bar,
          discountPct: p.discountPct,
          shortCode: serverV?.shortCode,
          redeemedAtMs,
          synced: false,
        }).catch(() => {});
        patchMeta(p.voucherId, { method });

        showFlash({
          ...base,
          kind: 'ok',
          word: 'VALID',
          reason: goOffline ? 'Verificat offline · salvat, se trimite când revine semnalul' : 'Verificat offline · trimis la server',
        });

        // Report to the server in the background; the verdict never waits on the network.
        void (async () => {
          const payload = {
            voucherId: p.voucherId,
            shortCode: serverV?.shortCode,
            venueId: bar,
            method: method === 'cod' ? ('short_code' as const) : ('ed25519_qr' as const),
            redeemedAtMs,
          };
          try {
            if (goOffline) {
              await radar.syncStaffRedemption({ ...payload, offline: true });
            } else {
              let r: { ok: boolean; error?: string };
              try {
                r = await radar.syncStaffRedemption(payload);
              } catch {
                r = await radar.syncStaffRedemption({ ...payload, offline: true }).then(() => ({ ok: false, error: 'queued' }));
              }
              // Demo vouchers minted on this phone are unknown to the server; delivery is what counts there.
              if (r.ok || (r.error !== 'queued' && !serverV)) await markLocalRedeemedSynced(p.voucherId);
              else if (r.error !== 'queued') patchMeta(p.voucherId, { method, note: 'respins' });
            }
          } catch {
            // outbox write failed; row stays "în coadă" and reconcile will retry
          } finally {
            syncingRef.current.delete(p.voucherId);
            await refreshLedger();
          }
        })();
        return 'ok';
      } finally {
        verifyingRef.current = false;
      }
    },
    [bar, pubKeyHex, keyFp, sponsorFor, showFlash, state, patchMeta, radar, refreshLedger],
  );

  // ── Demo panel ────────────────────────────────────────────────────────────
  const demoCodesRef = useRef(new Map<string, string>()); // NIB-XXXX → Q1 token
  const lastValidRef = useRef<string | null>(null);
  const [demoHint, setDemoHint] = useState<string | null>(null);

  // Demo tokens are fetched while online and kept, so the offline demo still works.
  // null = not loaded yet, false = the server has no demo route (panel hidden).
  type DemoSet = { valid: DemoToken; tampered: DemoToken | null; wrongBar: DemoToken | null };
  const demoCacheRef = useRef(new Map<string, DemoSet>());
  const [demoAvail, setDemoAvail] = useState<boolean | null>(null);
  const loadDemo = useCallback(async (venueId: string): Promise<DemoSet | null> => {
    const got = await fetchDemoTokens(venueId);
    if (got) {
      demoCacheRef.current.set(venueId, got);
      for (const t of [got.valid, got.tampered, got.wrongBar]) {
        if (t?.shortCode) demoCodesRef.current.set(t.shortCode.toUpperCase(), t.qrPayload);
      }
      setDemoAvail(true);
    } else if (!demoCacheRef.current.size) {
      setDemoAvail(false);
    }
    return got;
  }, []);
  useEffect(() => {
    if (!demoCacheRef.current.has(bar)) void loadDemo(bar);
  }, [bar, loadDemo]);

  /** Take this bar's demo set and refill it in the background (a valid token is single-use). */
  const takeDemo = useCallback(
    async (venueId: string): Promise<DemoSet | null> => {
      const cached = demoCacheRef.current.get(venueId) ?? (await loadDemo(venueId));
      if (cached) {
        demoCacheRef.current.delete(venueId);
        void loadDemo(venueId);
      }
      return cached ?? null;
    },
    [loadDemo],
  );

  const demoValid = useCallback(async () => {
    const usedLocally = new Set(ledger.map((r) => r.voucherId));
    const live = state?.vouchers.find(
      (v) => v.venueId === bar && isClaimedLive(v, Date.now()) && !usedLocally.has(v.voucherId),
    );
    const demo = live ? null : await takeDemo(bar);
    const token = live?.qrPayload ?? demo?.valid.qrPayload;
    if (!token) {
      setDemoHint('Niciun voucher de test acum. Conectează-te o dată ca să descarci altele.');
      return;
    }
    const code = live?.shortCode ?? demo?.valid.shortCode;
    const verdict = await redeemToken(token, 'qr');
    if (verdict === 'ok') {
      lastValidRef.current = token;
      setDemoHint(code ? `Ultimul voucher: ${code}. Rescanează-l offline ca să vezi respingerea.` : null);
    }
  }, [ledger, state, bar, takeDemo, redeemToken]);

  const demoTampered = useCallback(async () => {
    const demo = demoCacheRef.current.get(bar) ?? (await loadDemo(bar));
    // Flipping a signature byte needs no key; prefer the server's own tampered sample when it sends one.
    const token = demo?.tampered?.qrPayload ?? (demo ? tamperSignature(demo.valid.qrPayload) : null);
    if (token) void redeemToken(token, 'qr');
  }, [bar, loadDemo, redeemToken]);

  const demoWrongBar = useCallback(async () => {
    const own = demoCacheRef.current.get(bar) ?? (await loadDemo(bar));
    let token = own?.wrongBar?.qrPayload ?? null;
    if (!token) {
      const other = STAFF_BARS.find((b) => b.id !== bar)!.id;
      token = (demoCacheRef.current.get(other) ?? (await loadDemo(other)))?.valid.qrPayload ?? null;
    }
    if (token) void redeemToken(token, 'qr');
  }, [bar, loadDemo, redeemToken]);

  const demoReplay = useCallback(async () => {
    setAirplane(true);
    if (lastValidRef.current) {
      await redeemToken(lastValidRef.current, 'qr');
      return;
    }
    // Nothing redeemed yet: redeem one now (offline), the next tap shows the rejection.
    const token = (await takeDemo(bar))?.valid.qrPayload;
    if (!token) {
      setDemoHint('Niciun voucher de test salvat. Conectează-te o dată ca să descarci.');
      return;
    }
    if ((await redeemToken(token, 'qr')) === 'ok') {
      lastValidRef.current = token;
      setDemoHint('Voucher folosit în Mod avion. Apasă din nou „Rescanează” ca să vezi respingerea.');
    }
  }, [setAirplane, takeDemo, bar, redeemToken]);

  // ── Manual Crockford Base32 entry (3 fails / 60 s → 15 s lockout) ─────────
  const [code, setCode] = useState('');
  const [fails, setFails] = useState<number[]>([]);
  const [lockUntil, setLockUntil] = useState(0);
  const [codeMsg, setCodeMsg] = useState<string | null>(null);
  const codeInputRef = useRef<HTMLInputElement | null>(null);

  const lockLeftMs = Math.max(0, lockUntil - now);
  const locked = lockLeftMs > 0;
  const recentFails = fails.filter((t) => now - t < FAIL_WINDOW_MS).length;

  const registerFail = useCallback((msg: string) => {
    const t = Date.now();
    setFails((prev) => {
      const next = [...prev.filter((x) => t - x < FAIL_WINDOW_MS), t];
      if (next.length >= MAX_FAILS) setLockUntil(t + LOCK_MS);
      return next;
    });
    setCodeMsg(msg);
    vibrate([120, 60, 120]);
  }, []);

  const submitCode = useCallback(async () => {
    if (locked) return;
    const chars = normaliseShortCode(code);
    if (chars.length !== 4) {
      setCodeMsg('Codul are 4 caractere după NIB-.');
      return;
    }
    const full = `NIB-${chars}`;
    const token =
      state?.vouchers.find((v) => v.shortCode?.toUpperCase() === full)?.qrPayload ?? demoCodesRef.current.get(full) ?? null;
    if (!token) {
      registerFail(`${full} nu există în lista salvată pe telefon.`);
      setCode('');
      return;
    }
    setCodeMsg(null);
    const verdict = await redeemToken(token, 'cod');
    if (verdict === 'bad') registerFail(`${full} nu a trecut verificarea.`);
    if (verdict !== 'busy') setCode('');
  }, [locked, code, state, registerFail, redeemToken]);

  useEffect(() => {
    if (!locked && lockUntil > 0) {
      setCodeMsg(null);
      setLockUntil(0);
    }
  }, [locked, lockUntil]);

  // ── Camera scanner: BarcodeDetector, else jsQR (iOS Safari) ──────────────
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sessionRef = useRef(0);
  const lastScanRef = useRef<{ text: string; at: number }>({ text: '', at: 0 });
  const redeemRef = useRef(redeemToken);
  redeemRef.current = redeemToken;
  const [cam, setCam] = useState<'off' | 'starting' | 'on'>('off');
  const [camError, setCamError] = useState<string | null>(null);
  const [engine, setEngine] = useState<'BarcodeDetector' | 'jsQR' | null>(null);

  const stopCamera = useCallback(() => {
    sessionRef.current += 1;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCam('off');
    setEngine(null);
  }, []);

  const startCamera = useCallback(async () => {
    setCamError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError('Camera nu merge aici (trebuie HTTPS). Folosește codul de mai jos.');
      return;
    }
    const session = ++sessionRef.current;
    setCam('starting');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (err) {
      if (session !== sessionRef.current) return;
      const name = err instanceof DOMException ? err.name : '';
      setCamError(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Acces la cameră refuzat. Permite camera din setări sau folosește codul de mai jos.'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? 'Nu am găsit nicio cameră. Folosește codul de mai jos.'
            : name === 'NotReadableError'
              ? 'Camera e ocupată de altă aplicație. Închide-o și reîncearcă.'
              : 'Camera nu a pornit. Reîncearcă sau folosește codul.',
      );
      setCam('off');
      return;
    }
    if (session !== sessionRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    streamRef.current = stream;
    const video = videoRef.current;
    if (!video) {
      stopCamera();
      return;
    }
    video.srcObject = stream;
    video.muted = true;
    video.setAttribute('playsinline', 'true');
    await video.play().catch(() => {});

    // Pick a decoder.
    let decode: ((v: HTMLVideoElement) => Promise<string | null>) | null = null;
    const BD = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (BD) {
      try {
        const formats = (await BD.getSupportedFormats?.()) ?? ['qr_code'];
        if (formats.includes('qr_code')) {
          const det = new BD({ formats: ['qr_code'] });
          decode = async (v) => (await det.detect(v))[0]?.rawValue ?? null;
          setEngine('BarcodeDetector');
        }
      } catch {
        decode = null;
      }
    }
    if (!decode) {
      try {
        const jsQR = (await import('jsqr')).default;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
        decode = async (v) => {
          const scale = Math.min(1, 640 / v.videoWidth);
          const w = Math.round(v.videoWidth * scale);
          const h = Math.round(v.videoHeight * scale);
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== h) canvas.height = h;
          ctx.drawImage(v, 0, 0, w, h);
          return jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data ?? null;
        };
        setEngine('jsQR');
      } catch {
        if (session === sessionRef.current) {
          stopCamera();
          setCamError('Cititorul QR nu s-a încărcat. Folosește codul de mai jos.');
        }
        return;
      }
    }
    if (session !== sessionRef.current) return;
    setCam('on');

    const loop = async () => {
      while (session === sessionRef.current) {
        await new Promise((r) => setTimeout(r, SCAN_INTERVAL_MS));
        if (session !== sessionRef.current) return;
        const v = videoRef.current;
        if (!v || v.readyState < 2 || v.videoWidth === 0 || flashOpenRef.current) continue;
        let text: string | null = null;
        try {
          text = await decode!(v);
        } catch {
          continue; // transient decode error
        }
        if (!text || session !== sessionRef.current || flashOpenRef.current) continue;
        const t = Date.now();
        if (text === lastScanRef.current.text && t - lastScanRef.current.at < SAME_CODE_IGNORE_MS) {
          lastScanRef.current.at = t; // still in view: keep ignoring it
          continue;
        }
        lastScanRef.current = { text, at: t };
        await redeemRef.current(text, 'qr');
      }
    };
    void loop();
  }, [stopCamera]);

  // Release the camera when hidden (battery, iOS) and on unmount.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden' && streamRef.current) stopCamera();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      sessionRef.current += 1;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [stopCamera]);

  // ── Pause kill switch + queue bands (optimistic, survive no signal) ──────
  const venue = state?.venues?.[bar];
  const [pauseUntil, setPauseUntil] = useState<Record<string, number>>(() => readLs(LS_PAUSE, {}));
  const [optimistic, setOptimistic] = useState<{ bar: string; paused?: boolean; band?: StaffOverrideBand; at: number } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const opt = optimistic && optimistic.bar === bar && now - optimistic.at < 10_000 ? optimistic : null;
  const serverPaused = venue?.opStatus?.startsWith('paused') ?? false;
  const isPaused = opt?.paused ?? serverPaused;
  const band: StaffOverrideBand = opt?.band ?? venue?.staffOverride ?? 'none';
  const myPauseLeft = Math.max(0, (pauseUntil[bar] ?? 0) - now);

  const pushStatus = useCallback(
    async (op: VenueOperationalStatus, override?: StaffOverrideBand) => {
      try {
        await radar.setStaffVenueStatus(bar, op, override);
        setStatusMsg(null);
      } catch {
        setStatusMsg('Fără semnal: schimbarea nu a ajuns încă la Ops. Reîncearcă când revine semnalul.');
      }
    },
    [radar, bar],
  );

  const setPauseFor = useCallback((id: string, until: number | null) => {
    setPauseUntil((prev) => {
      const next = { ...prev };
      if (until) next[id] = until;
      else delete next[id];
      writeLs(LS_PAUSE, next);
      return next;
    });
  }, []);

  const togglePause = useCallback(() => {
    const pausing = !isPaused;
    setOptimistic({ bar, paused: pausing, band: opt?.band, at: Date.now() });
    setPauseFor(bar, pausing ? Date.now() + PAUSE_MS : null);
    vibrate([60]);
    void pushStatus(pausing ? 'paused_manual' : 'open', band);
  }, [isPaused, bar, opt, band, setPauseFor, pushStatus]);

  // Auto-resume after the 10 minutes this phone asked for.
  useEffect(() => {
    const until = pauseUntil[bar];
    if (until && now >= until) {
      setPauseFor(bar, null);
      if (isPaused) {
        setOptimistic({ bar, paused: false, at: Date.now() });
        void pushStatus('open', band);
      }
    }
  }, [now, pauseUntil, bar, isPaused, band, setPauseFor, pushStatus]);

  const pickBand = useCallback(
    (b: StaffOverrideBand) => {
      const next: StaffOverrideBand = band === b ? 'none' : b;
      setOptimistic({ bar, paused: isPaused, band: next, at: Date.now() });
      vibrate([30]);
      void pushStatus(isPaused ? 'paused_manual' : 'open', next);
    },
    [band, bar, isPaused, pushStatus],
  );

  // Drop the optimistic override as soon as the server agrees.
  useEffect(() => {
    if (!optimistic || optimistic.bar !== bar || !venue) return;
    const pausedOk = optimistic.paused === undefined || optimistic.paused === serverPaused;
    const bandOk = optimistic.band === undefined || optimistic.band === venue.staffOverride;
    if (pausedOk && bandOk) setOptimistic(null);
  }, [optimistic, bar, venue, serverPaused]);

  // ── Pre-warm counter ──────────────────────────────────────────────────────
  const prewarm = useMemo(() => {
    const active = (state?.vouchers ?? []).filter(
      (v) => v.venueId === bar && isClaimedLive(v, now),
    );
    const fansFromClaims = active.length;
    const squadsFromClaims = new Set(active.filter((v) => v.squadId).map((v) => v.squadId)).size;
    const rallies = Object.values(state?.squads ?? {}).filter((s) => s.activeRally?.targetVenueId === bar).length;
    const total = Math.max(venue?.incomingPrewarmCount ?? 0, fansFromClaims);
    const soon = Math.min(total, venue?.incomingPrewarmUnder3m ?? 0);
    const squads = Math.max(venue?.incomingSquadsCount ?? 0, squadsFromClaims, rallies);
    let cue: string;
    let level: 'calm' | 'soon' | 'now';
    if (soon >= 6) {
      cue = 'Acum: gheață și pahare pe tejghea, încă un om la casă.';
      level = 'now';
    } else if (soon >= 2 || total >= 8) {
      cue = 'Pregătește gheață și pahare în următoarele 2 minute.';
      level = 'soon';
    } else if (total > 0) {
      cue = 'Val mic pe drum. Ritm normal.';
      level = 'calm';
    } else {
      cue = 'Nimeni pe drum acum. Ritm normal.';
      level = 'calm';
    }
    if (squads > 0) cue += ` ${squads === 1 ? 'Un grup vine' : `${squads} grupuri vin`} împreună: comenzi mari.`;
    return { total, soon, squads, cue, level };
  }, [state, bar, venue, now]);

  // ── Sync ──────────────────────────────────────────────────────────────────
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const pending = radar.pendingOutboxCount;

  const syncNow = useCallback(async () => {
    if (offline || syncing) return;
    setSyncing(true);
    setSyncMsg(null);
    try {
      const sent = await radar.flushOutboxNow();
      const left = (await listOutboxActions()).length;
      await reconcileLedger();
      setSyncMsg(left === 0 ? `Trimis: ${sent}. Totul e sincronizat.` : `Trimis: ${sent}. Rămase: ${left}, reîncerc mai târziu.`);
    } catch {
      setSyncMsg('Nu am putut trimite. Datele rămân salvate pe telefon.');
    } finally {
      setSyncing(false);
    }
  }, [offline, syncing, radar, reconcileLedger]);

  // ── Recent redemptions for this bar ───────────────────────────────────────
  const recent = useMemo(() => {
    const local = ledger
      .filter((r) => r.venueId === bar)
      .map((r) => ({
        key: `l-${r.voucherId}`,
        voucherId: r.voucherId,
        at: r.redeemedAtMs,
        discountPct: r.discountPct,
        method: meta[r.voucherId]?.method ?? 'qr',
        sync: (r.synced ? 'ok' : meta[r.voucherId]?.note === 'respins' ? 'rejected' : 'queued') as 'ok' | 'queued' | 'rejected',
      }));
    const localIds = new Set(local.map((r) => r.voucherId));
    const server = (state?.vouchers ?? [])
      .filter((v) => v.venueId === bar && isRedeemed(v) && !localIds.has(v.voucherId))
      .map((v) => ({
        key: `s-${v.voucherId}`,
        voucherId: v.voucherId,
        at: v.redeemedAtMs ?? v.issuedAtMs,
        discountPct: v.discountPct,
        method: (meta[v.voucherId]?.method ?? 'qr') as Method,
        sync: 'ok' as const,
      }));
    return [...local, ...server].sort((a, b) => b.at - a.at).slice(0, 8);
  }, [ledger, meta, state, bar]);

  const barName = STAFF_BARS.find((b) => b.id === bar)!.label;

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="sp-root" style={{ minHeight: '100dvh', background: 'var(--bg)', color: 'var(--ink)' }}>
      <style>{SCOPED_CSS}</style>
      <div style={{ maxWidth: 560, margin: '0 auto', paddingBottom: 'calc(200px + env(safe-area-inset-bottom, 0px))' }}>
        {/* ── 1. Top bar ─────────────────────────────────────────────────── */}
        <header style={{ padding: '16px 16px 18px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: '-0.02em' }}>Staff · {barName}</h1>
            <ConnBadge offline={offline} airplane={airplane} netOnline={netOnline} />
          </div>

          <div role="radiogroup" aria-label="Barul tău" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 14 }}>
            {STAFF_BARS.map((b) => {
              const active = b.id === bar;
              const vs = state?.venues?.[b.id];
              const paused = vs?.opStatus?.startsWith('paused');
              return (
                <button
                  key={b.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className="sp-btn"
                  onClick={() => setBar(b.id)}
                  style={{
                    ...btnBase,
                    minHeight: 60,
                    flexDirection: 'column',
                    alignItems: 'flex-start',
                    gap: 2,
                    textAlign: 'left',
                    fontSize: 14,
                    lineHeight: 1.2,
                    background: active ? 'var(--ink)' : 'var(--raised)',
                    color: active ? 'var(--bg)' : 'var(--ink)',
                    boxShadow: active ? 'none' : 'inset 0 0 0 1px var(--rule)',
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {active && <Check size={15} strokeWidth={3} aria-hidden />}
                    {b.label}
                  </span>
                  <span className="sp-num" style={{ fontSize: 12, fontWeight: 500, opacity: 0.7 }}>
                    {paused ? 'În pauză' : vs ? `~${Math.round(vs.waitMin)} min coadă` : '—'}
                  </span>
                </button>
              );
            })}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 8 }}>
            <button
              type="button"
              role="switch"
              aria-checked={airplane}
              className="sp-btn"
              onClick={() => setAirplane(!airplane)}
              style={{
                ...btnBase,
                minHeight: 64,
                justifyContent: 'flex-start',
                textAlign: 'left',
                background: airplane ? 'var(--build)' : 'var(--raised)',
                color: airplane ? '#1A1206' : 'var(--ink)',
                boxShadow: airplane ? 'none' : 'inset 0 0 0 1px var(--rule-strong)',
              }}
            >
              <Plane size={22} aria-hidden />
              <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
                <span>Mod avion</span>
                <span style={{ fontSize: 12, fontWeight: 600, opacity: 0.8 }}>{airplane ? 'PORNIT · demo' : 'Oprit'}</span>
              </span>
            </button>
            <button
              type="button"
              className="sp-btn"
              onClick={() => void syncNow()}
              disabled={offline || syncing || pending === 0}
              aria-label={`Sincronizează acum, ${pending} în coadă`}
              style={{ ...quietBtn, minHeight: 64, justifyContent: 'flex-start', textAlign: 'left' }}
            >
              <RefreshCw size={22} aria-hidden />
              <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
                <span>Sincronizează acum</span>
                <span className="sp-num" style={{ fontSize: 12, fontWeight: 600, color: pending > 0 ? 'var(--build)' : 'var(--muted)' }}>
                  {syncing ? 'Se trimite…' : `${pending} în coadă`}
                </span>
              </span>
            </button>
          </div>
          {(syncMsg || (offline && pending > 0)) && (
            <p style={{ margin: '10px 2px 0', fontSize: 13, color: 'var(--body)' }}>
              {offline && pending > 0
                ? airplane
                  ? 'Oprește Mod avion ca să trimiți coada.'
                  : 'Fără semnal. Coada pleacă singură când revine.'
                : syncMsg}
            </p>
          )}
        </header>

        {/* ── 2. Pre-warm counter ───────────────────────────────────────── */}
        <section className="sp-section" aria-labelledby="sp-prewarm">
          <h2 id="sp-prewarm" className="sp-kicker">
            <span>Vin spre tine</span>
            <span style={{ letterSpacing: '0.06em', textTransform: 'none' }}>vouchere luate, nefolosite</span>
          </h2>
          <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr 1fr', alignItems: 'end' }}>
            <Stat value={prewarm.total} label="fani pe drum" big />
            <Stat value={prewarm.soon} label="sub 3 min" note="estimat" icon={<Timer size={14} aria-hidden />} />
            <Stat value={prewarm.squads} label={prewarm.squads === 1 ? 'grup' : 'grupuri'} icon={<Users size={14} aria-hidden />} />
          </div>
          <p
            style={{
              margin: '14px 0 0',
              fontSize: 16,
              fontWeight: 600,
              lineHeight: 1.35,
              color: prewarm.level === 'now' ? 'var(--jam)' : prewarm.level === 'soon' ? 'var(--build)' : 'var(--body)',
              display: 'flex',
              gap: 8,
              alignItems: 'flex-start',
            }}
          >
            {prewarm.level !== 'calm' && <TriangleAlert size={18} style={{ flex: 'none', marginTop: 2 }} aria-hidden />}
            <span>{prewarm.cue}</span>
          </p>
        </section>

        {/* ── 3. Scanner ────────────────────────────────────────────────── */}
        <section className="sp-section" aria-labelledby="sp-scan">
          <h2 id="sp-scan" className="sp-kicker">
            <span>Scanează voucherul</span>
            {engine && <span style={{ letterSpacing: '0.04em', textTransform: 'none' }}>{engine}</span>}
          </h2>
          <div
            style={{
              position: 'relative',
              aspectRatio: '4 / 3',
              borderRadius: 14,
              overflow: 'hidden',
              background: '#000',
              boxShadow: 'inset 0 0 0 1px var(--rule)',
            }}
          >
            <video
              ref={videoRef}
              muted
              playsInline
              aria-label="Imagine cameră"
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: cam === 'on' ? 1 : 0 }}
            />
            {cam === 'on' ? (
              <div
                aria-hidden
                style={{
                  position: 'absolute',
                  inset: '14%',
                  borderRadius: 12,
                  boxShadow: '0 0 0 2px rgba(246,241,230,0.85), 0 0 0 999px rgba(0,0,0,0.35)',
                  pointerEvents: 'none',
                }}
              />
            ) : (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 12,
                  padding: 20,
                  textAlign: 'center',
                  background: 'var(--raised)',
                }}
              >
                {camError ? <CameraOff size={34} color="var(--jam)" aria-hidden /> : <QrCode size={34} color="var(--muted)" aria-hidden />}
                <p role={camError ? 'alert' : undefined} style={{ margin: 0, fontSize: 15, lineHeight: 1.4, color: camError ? 'var(--ink)' : 'var(--body)', maxWidth: 300 }}>
                  {camError ?? (cam === 'starting' ? 'Pornesc camera…' : 'Ține QR-ul clientului în cadru. Verificarea merge și fără semnal.')}
                </p>
              </div>
            )}
          </div>
          <button
            type="button"
            className="sp-btn"
            onClick={() => (cam === 'off' ? void startCamera() : stopCamera())}
            style={{
              ...btnBase,
              width: '100%',
              marginTop: 10,
              minHeight: 60,
              fontSize: 16,
              ...(cam === 'off'
                ? { background: 'var(--ink)', color: 'var(--bg)' }
                : { background: 'var(--raised)', color: 'var(--ink)', boxShadow: 'inset 0 0 0 1px var(--rule-strong)' }),
            }}
          >
            {cam === 'off' ? <Camera size={20} aria-hidden /> : <CameraOff size={20} aria-hidden />}
            {cam === 'off' ? (camError ? 'Reîncearcă camera' : 'Pornește camera') : cam === 'starting' ? 'Anulează' : 'Oprește camera'}
          </button>

          {/* Demo panel (hidden when the server offers no demo tokens) */}
          {demoAvail !== false && (
          <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px dashed var(--rule)' }}>
            <p className="sp-kicker" style={{ marginBottom: 10 }}>
              <span>Demo · testează fără telefon de client</span>
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <DemoBtn icon={<CircleCheck size={18} color="var(--clear)" aria-hidden />} label="Voucher valid" onClick={() => void demoValid()} />
              <DemoBtn icon={<CircleX size={18} color="var(--jam)" aria-hidden />} label="Semnătură falsă" onClick={() => void demoTampered()} />
              <DemoBtn icon={<TriangleAlert size={18} color="var(--build)" aria-hidden />} label="Voucher alt bar" onClick={() => void demoWrongBar()} />
              <DemoBtn icon={<Ban size={18} color="var(--jam)" aria-hidden />} label="Rescanează offline" onClick={() => void demoReplay()} />
            </div>
            {demoHint && (
              <p className="sp-num" style={{ margin: '10px 2px 0', fontSize: 13, color: 'var(--body)', lineHeight: 1.4 }}>
                {demoHint}
              </p>
            )}
          </div>
          )}
        </section>

        {/* ── 5. Manual Base32 code ─────────────────────────────────────── */}
        <section className="sp-section" aria-labelledby="sp-code">
          <h2 id="sp-code" className="sp-kicker">
            <span>Cod manual</span>
            <span style={{ letterSpacing: '0.04em', textTransform: 'none' }}>dacă QR-ul nu se citește</span>
          </h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitCode();
            }}
            style={{ display: 'flex', gap: 8 }}
          >
            <label
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 60,
                display: 'flex',
                alignItems: 'center',
                borderRadius: 12,
                background: 'var(--raised)',
                boxShadow: `inset 0 0 0 1px ${locked ? 'var(--jam)' : 'var(--rule-strong)'}`,
                padding: '0 14px',
                opacity: locked ? 0.6 : 1,
              }}
            >
              <span className="sp-num" aria-hidden style={{ fontSize: 22, color: 'var(--muted)', marginRight: 2 }}>
                NIB-
              </span>
              <input
                ref={codeInputRef}
                className="sp-input sp-num"
                value={code}
                onChange={(e) => {
                  setCode(normaliseShortCode(e.target.value));
                  if (codeMsg && !locked) setCodeMsg(null);
                }}
                disabled={locked}
                inputMode="text"
                autoCapitalize="characters"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                placeholder="7K4M"
                aria-label="Cod voucher, 4 caractere după NIB-"
                aria-describedby="sp-code-msg"
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 56,
                  border: 0,
                  outline: 'none',
                  background: 'transparent',
                  color: 'var(--ink)',
                  fontSize: 24,
                  fontWeight: 600,
                  letterSpacing: '0.18em',
                  padding: 0,
                }}
              />
            </label>
            <button
              type="submit"
              className="sp-btn"
              disabled={locked || code.length !== 4}
              style={{ ...btnBase, minHeight: 60, minWidth: 104, background: 'var(--ink)', color: 'var(--bg)', fontSize: 16 }}
            >
              <Keyboard size={18} aria-hidden />
              Verifică
            </button>
          </form>
          <div id="sp-code-msg" aria-live="polite" style={{ marginTop: 10, minHeight: 20 }}>
            {locked ? (
              <div
                role="alert"
                style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 16, fontWeight: 600, color: 'var(--jam)' }}
              >
                <Lock size={20} aria-hidden />
                <span>
                  Blocat <span className="sp-num">{Math.ceil(lockLeftMs / 1000)} s</span> · 3 coduri greșite într-un minut
                </span>
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: 13, color: codeMsg ? 'var(--ink)' : 'var(--muted)', display: 'flex', gap: 8 }}>
                {codeMsg && <CircleX size={16} color="var(--jam)" style={{ flex: 'none', marginTop: 1 }} aria-hidden />}
                <span>
                  {codeMsg ? `${codeMsg} ` : ''}
                  <span className="sp-num" style={{ color: 'var(--muted)' }}>
                    Greșite: {Math.min(recentFails, MAX_FAILS)}/{MAX_FAILS} în ultimul minut.
                  </span>
                </span>
              </p>
            )}
          </div>
        </section>

        {/* ── 7. Recent redemptions ─────────────────────────────────────── */}
        <section className="sp-section" aria-labelledby="sp-recent">
          <h2 id="sp-recent" className="sp-kicker">
            <span>Folosite recent · {barName}</span>
          </h2>
          {recent.length === 0 ? (
            <p style={{ margin: 0, fontSize: 14, color: 'var(--muted)' }}>Niciun voucher folosit încă la acest bar.</p>
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {recent.map((r, i) => (
                <li
                  key={r.key}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'auto 1fr auto',
                    alignItems: 'center',
                    columnGap: 12,
                    minHeight: 52,
                    borderTop: i === 0 ? 'none' : '1px solid var(--rule)',
                  }}
                >
                  <span className="sp-num" style={{ fontSize: 15, color: 'var(--ink)' }}>
                    {fmtClock(r.at)}
                  </span>
                  <span style={{ fontSize: 14, color: 'var(--body)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <span style={{ fontWeight: 600, color: 'var(--ink)' }}>{r.method === 'cod' ? 'Cod' : 'QR'}</span>
                    <span className="sp-num"> · −{r.discountPct}%</span>
                  </span>
                  <SyncTag sync={r.sync} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* ── 6. Sticky bottom strip ─────────────────────────────────────── */}
      <div
        style={{
          position: 'fixed',
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 50,
          background: 'var(--bg)',
          borderTop: '1px solid var(--rule-strong)',
          padding: '10px 12px calc(10px + env(safe-area-inset-bottom, 0px))',
        }}
      >
        <div style={{ maxWidth: 560, margin: '0 auto' }}>
          {statusMsg && (
            <p role="status" style={{ margin: '0 2px 8px', fontSize: 12.5, color: 'var(--build)', display: 'flex', gap: 6, alignItems: 'center' }}>
              <CloudOff size={14} aria-hidden /> {statusMsg}
            </p>
          )}
          <button
            type="button"
            className="sp-btn"
            onClick={togglePause}
            aria-pressed={isPaused}
            style={{
              ...btnBase,
              width: '100%',
              minHeight: 64,
              fontSize: 17,
              fontWeight: 600,
              background: isPaused ? 'var(--clear)' : 'var(--accent)',
              color: isPaused ? '#0E160C' : '#FFF8F2',
            }}
          >
            {isPaused ? <Play size={22} aria-hidden /> : <Pause size={22} aria-hidden />}
            {isPaused ? (
              <span>
                Pauză activă · Reia serviciul
                {myPauseLeft > 0 && <span className="sp-num" style={{ fontWeight: 600 }}> ({fmtMinSec(myPauseLeft)})</span>}
              </span>
            ) : (
              <span>Pauză 10 min (fără gheață / POS)</span>
            )}
          </button>
          <div role="radiogroup" aria-label="Coada acum la bar" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginTop: 8 }}>
            {(
              [
                { b: 'green', range: '0–5', word: 'Verde', color: 'var(--clear)', ink: '#0E160C' },
                { b: 'amber', range: '6–14', word: 'Galben', color: 'var(--build)', ink: '#1A1206' },
                { b: 'red', range: '15+', word: 'Roșu', color: 'var(--jam)', ink: '#1A0603' },
              ] as const
            ).map((x) => {
              const active = band === x.b;
              return (
                <button
                  key={x.b}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className="sp-btn"
                  onClick={() => pickBand(x.b)}
                  style={{
                    ...btnBase,
                    minHeight: 60,
                    padding: '0 6px',
                    flexDirection: 'column',
                    gap: 0,
                    lineHeight: 1.1,
                    background: active ? x.color : 'var(--raised)',
                    color: active ? x.ink : 'var(--ink)',
                    boxShadow: active ? 'none' : `inset 0 0 0 1px var(--rule-strong), inset 0 -3px 0 ${x.color}`,
                  }}
                >
                  <span className="sp-num" style={{ fontSize: 17, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                    {active && <Check size={15} strokeWidth={3} aria-hidden />}
                    {x.range}
                  </span>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{x.word}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* ── 4. Full-screen verdict ─────────────────────────────────────── */}
      {flash && <FlashOverlay flash={flash} onClose={closeFlash} />}
    </div>
  );
}

// ── Pieces ──────────────────────────────────────────────────────────────────

function ConnBadge({ offline, airplane, netOnline }: { offline: boolean; airplane: boolean; netOnline: boolean }) {
  const label = airplane ? 'Mod avion' : !netOnline ? 'Fără rețea' : offline ? 'Server offline' : 'Online';
  return (
    <span
      role="status"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 13,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        color: offline ? 'var(--build)' : 'var(--clear)',
      }}
    >
      {offline ? <WifiOff size={16} aria-hidden /> : <Wifi size={16} aria-hidden />}
      {label}
    </span>
  );
}

function Stat({ value, label, note, icon, big }: { value: number; label: string; note?: string; icon?: ReactNode; big?: boolean }) {
  return (
    <div>
      <div className="sp-num" style={{ fontSize: big ? 52 : 34, fontWeight: 600, lineHeight: 1, letterSpacing: '-0.03em' }}>
        {value}
      </div>
      <div style={{ marginTop: 6, fontSize: 13, color: 'var(--body)', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
        {icon}
        <span>{label}</span>
        {note && (
          <span className="sp-num" style={{ fontSize: 11, color: 'var(--muted)' }}>
            · {note}
          </span>
        )}
      </div>
    </div>
  );
}

function DemoBtn({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" className="sp-btn" onClick={onClick} style={{ ...quietBtn, justifyContent: 'flex-start', fontSize: 14, textAlign: 'left' }}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

function SyncTag({ sync }: { sync: 'ok' | 'queued' | 'rejected' }) {
  const cfg =
    sync === 'ok'
      ? { icon: <Check size={14} strokeWidth={3} aria-hidden />, text: 'Sincronizat', color: 'var(--clear)' }
      : sync === 'queued'
        ? { icon: <CloudOff size={14} aria-hidden />, text: 'Offline · în coadă', color: 'var(--build)' }
        : { icon: <CircleX size={14} aria-hidden />, text: 'Respins de server', color: 'var(--jam)' };
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 600, color: cfg.color, whiteSpace: 'nowrap' }}>
      {cfg.icon}
      {cfg.text}
    </span>
  );
}

function FlashOverlay({ flash, onClose }: { flash: Flash; onClose: () => void }) {
  const t = FLASH_THEME[flash.kind];
  const rows: Array<[string, string]> = [];
  if (flash.kind === 'ok') {
    if (flash.sponsor) rows.push(['Sponsor', flash.sponsor]);
    rows.push(['Verificare', `verificat offline · ${fmtMs(flash.verifyMs)}`]);
  } else {
    if (flash.venueName && flash.kind === 'wrongbar') rows.push(['Bar corect', flash.venueName]);
    rows.push(['Verificare', `pe telefon · ${fmtMs(flash.verifyMs)}`]);
  }
  rows.push(['Cheie', flash.keyFp]);
  rows.push(['Metodă', flash.method === 'cod' ? 'Cod manual' : 'QR']);

  return (
    <div
      className="sp-flash"
      role="alertdialog"
      aria-modal="true"
      aria-label={`${flash.word}. ${flash.reason}`}
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 200,
        background: t.bg,
        color: t.ink,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 20px calc(24px + env(safe-area-inset-bottom, 0px))',
        cursor: 'pointer',
      }}
    >
      <div className="sp-flash-body" style={{ width: '100%', maxWidth: 420, display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
        <FlashIcon kind={flash.kind} size={88} />
        <div style={{ marginTop: 12, fontSize: flash.word.length > 8 ? 46 : 64, fontWeight: 600, letterSpacing: '-0.03em', lineHeight: 1 }}>
          {flash.word}
        </div>
        {flash.kind === 'ok' && flash.discountPct != null && (
          <div className="sp-num" style={{ marginTop: 10, fontSize: 56, fontWeight: 600, lineHeight: 1, letterSpacing: '-0.04em' }}>
            −{flash.discountPct}%
          </div>
        )}
        <p style={{ margin: '14px 0 0', fontSize: 18, fontWeight: 600, lineHeight: 1.35 }}>{flash.reason}</p>

        <dl style={{ width: '100%', margin: '22px 0 0', borderTop: `1px solid ${t.rule}` }}>
          {rows.map(([k, v]) => (
            <div
              key={k}
              style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '9px 0', borderBottom: `1px solid ${t.rule}`, fontSize: 14 }}
            >
              <dt style={{ fontWeight: 500, opacity: 0.75 }}>{k}</dt>
              <dd className="sp-num" style={{ margin: 0, fontWeight: 600, textAlign: 'right' }}>
                {v}
              </dd>
            </div>
          ))}
        </dl>

        <button
          type="button"
          className="sp-btn"
          autoFocus
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          style={{
            ...btnBase,
            marginTop: 22,
            width: '100%',
            minHeight: 64,
            fontSize: 17,
            fontWeight: 600,
            background: t.ink,
            color: t.bg,
          }}
        >
          Următorul client
        </button>
      </div>
    </div>
  );
}
