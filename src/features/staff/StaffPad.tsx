import { currentFestivalDay, DEFAULT_FESTIVAL_DAY, festivalDayOf } from '@/engine/festival-day';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { StationRewards, authorizedStations } from '@/features/rewards/Rewards';
import { DemoTape } from '@/components/DemoTape';
import {
  Ban,
  Camera,
  CameraOff,
  Check,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleX,
  CloudOff,
  Delete,
  Keyboard,
  Lock,
  Plane,
  QrCode,
  RefreshCw,
  Timer,
  TriangleAlert,
  Users,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import type { IssuedVoucher, StaffOverrideBand } from '@/engine/types';
import { verifyVoucherOffline } from '@/engine/crypto-voucher';
import { effectiveExpiresAtSec } from '@/engine/arrival-pause';
import type { OfflineVerifyResult } from '@/engine/crypto-voucher';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { useRadar } from '@/lib/radar-client';
import {
  listLocalRedeemed,
  listOutboxActions,
  loadCachedPublicKeyHex,
  recordLocalRedeemed,
  recordScanAtomically,
  scanDisplayStatus,
  ScanAlreadyUsedError,
  type LocalRedeemedRecord,
  type ScanSyncStatus,
} from '@/lib/outbox-db';
import { setOutboxHold } from '@/lib/scanner-sync';
import { cachedSessionView } from '@/features/session/session-client';
import { OfflineReadinessBanner } from '@/components/OfflineReadinessBanner';
import { ArrivalsPanel } from './ArrivalsPanel';
import { countRo, nounRo } from '@/lib/ro-plural';
import { StaffPauseControl } from './StaffPauseControl';
import { postStaffStatus } from './staff-status-api';
import { StaffNav } from './StaffNav';
import {
  placeNoun,
  STAFF_VENUES,
  staffPath,
  staffVenuesFor,
  taskForVenue,
  taskFromPath,
  venueFromSearch,
  type StaffTask,
} from './staff-tasks';

// ─────────────────────────────────────────────────────────────────────────────
// StaffPad (/staff): bar staff redeem vouchers on a phone, one-handed, wet
// hands, dark bar, often with no signal. Every verdict is computed on the
// phone (Ed25519 + local single-use ledger); the server only hears about it
// later through the outbox.
//
// Shell for the staff workspace: one page per task (/staff/scanare, /staff/coada,
// /staff/activitate, see staff-tasks.ts). The shell stays mounted across pages so the
// verifier, ledger, outbox and pending scans never reset; only the page body changes.
// ─────────────────────────────────────────────────────────────────────────────

const StaffCounter = lazy(() => import('@/features/vision/StaffCounter'));

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const FAIL_WINDOW_MS = 60_000;
const MAX_FAILS = 3;
const LOCK_MS = 15_000;
const SCAN_INTERVAL_MS = 140;
const SAME_CODE_IGNORE_MS = 6_000;
const LS_BAR = 'qr_staff_bar';
const LS_META = 'qr_staff_redeem_meta';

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
  /** The server looked it up (a typed code online); otherwise the phone checked the signed token. */
  serverChecked?: boolean;
}

// 'unsaved': the phone could not store the scan; nothing was decided, so the same code may be tried again.
type Verdict = FlashKind | 'busy' | 'unsaved';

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

/** Server review flags (server/store.ts RedeemReview) in staff words. */
function reviewLabel(code?: string): string {
  return code === 'OVER_CAP' ? 'peste plafon' : code === 'OVER_BUDGET' ? 'peste buget' : code && code !== 'REVIEW' ? code : 'de reconciliat';
}
/** Outbox errors that mean the staff session must log in again (the item stays queued). */
const AUTH_ERRORS = new Set(['HTTP_401', 'HTTP_403', 'NO_SESSION', 'FORBIDDEN', 'VENUE_FORBIDDEN']);

// Festival time, whatever zone the staff phone is set to.
const CLOCK_FMT = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function fmtClock(ms: number): string {
  return CLOCK_FMT.format(ms);
}


function keyFingerprint(hex: string): string {
  const h = hex.toUpperCase();
  return `${h.slice(0, 4)} ${h.slice(4, 8)} ${h.slice(8, 12)} ${h.slice(12, 16)}`;
}

/** Normalise what staff type: drop "NIB-", map Crockford look-alikes (O→0, I/L→1). */
/** Manual wait report options; the estimator maps each to a wait inside its label (src/engine/imm-ekf.ts). */
const WAIT_BANDS = [
  { b: 'green', range: '0–5', word: 'Scurtă', glyph: '●', color: 'var(--clear)', bg: 'var(--clear-bg)' },
  { b: 'amber', range: '6–14', word: 'Medie', glyph: '▲', color: 'var(--build)', bg: 'var(--build-bg)' },
  { b: 'red', range: '15+', word: 'Lungă', glyph: '◆', color: 'var(--jam)', bg: 'var(--jam-bg)' },
] as const;

function normaliseShortCode(input: string): string {
  let s = input.toUpperCase().replace(/[^0-9A-Z]/g, '');
  // Typed key by key, «NIB» has already become «N1B» by the 4th key: strip that form too once
  // the text is longer than a code (a real code like N1B7 typed alone is kept).
  if (s.startsWith('NIB') || (s.length > 4 && /^N[I1L]B/.test(s))) s = s.slice(3);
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

// ── Scoped styles (Glass): viewfinder, inset groups, keypad, dock, verdict ──

const SCOPED_CSS = `
.sp-root { font-family: var(--sans); min-height: 100dvh; color: var(--ink); }
.sp-col { max-width: 600px; margin: 0 auto; padding-bottom: calc(272px + env(safe-area-inset-bottom, 0px)); }
/* the fixed dock (pause + band picker, up to ~250px) must never cover the last card */
.sp-btn {
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  user-select: none;
  -webkit-user-select: none;
  cursor: pointer;
  border: 0;
  transition: transform 180ms var(--ease-spring), background-color 180ms ease, color 180ms ease, box-shadow 180ms ease, opacity 180ms ease;
}
/* Plain buttons inherit type and colour; .qr-btn variants keep their own. */
.sp-btn:not(.qr-btn) { font: inherit; color: inherit; }
/* Tailwind v4 preflight zeroes button padding: give labelled buttons their side room back */
.sp-btn.qr-btn { padding-left: 18px; padding-right: 18px; }
.sp-btn:active:not(:disabled) { transform: scale(0.96); }
.sp-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.sp-btn:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }

/* Header: large title over a scroll-edge fade, solid status capsule on the right */
.sp-head {
  position: sticky; top: 0; z-index: 40;
  padding: calc(env(safe-area-inset-top, 0px) + 12px) 16px 16px;
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  background: var(--bg);
  box-shadow: inset 0 -1px 0 var(--rule);
}
.sp-title { margin: 0; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sp-title-sub { font: 600 13px/1.2 var(--sans); color: var(--muted); }
.sp-title-main { font-family: var(--display); font-size: 28px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.1;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Small phones: the place name gets its own line instead of shrinking to «Ursu…» */
/* Stats link: a real 44px tap target, quiet fill */
.sp-head-link { margin-left: auto; min-height: 44px; padding: 0 14px; display: inline-flex; align-items: center; flex-shrink: 0;
  border-radius: var(--r-pill); background: var(--fill); color: var(--ink); font: 600 15px/1 var(--sans); text-decoration: none; }
@media (max-width: 400px) {
  .sp-head { flex-wrap: wrap; row-gap: 8px; }
  .sp-title { flex-basis: 100%; }
  .sp-title-main { font-size: 24px; }
}
.sp-conn { height: 40px; padding: 0 14px 0 12px; display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0;
  border-radius: var(--r-pill); font: 600 14px/1 var(--sans); white-space: nowrap; }
.sp-dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex-shrink: 0;
  box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 25%, transparent); }

/* Sections */
.sp-section { padding: 0 16px; margin-top: 28px; }
.sp-section:first-of-type { margin-top: 4px; }
.sp-h2 { margin: 0 4px 10px; display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.sp-h2-main { font-family: var(--display); font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: var(--ink); }
.sp-h2-sub { font-size: 13px; font-weight: 500; color: var(--muted); text-align: right; }
.sp-foot { margin: 8px 16px 0; font-size: 13px; line-height: 1.4; color: var(--muted); }

/* Bar picker */
.sp-bars { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.sp-bar {
  min-height: 76px; padding: 12px 14px; border-radius: var(--r-lg); text-align: left;
  display: flex; flex-direction: column; align-items: flex-start; justify-content: space-between; gap: 6px;
  background: var(--raised); box-shadow: inset 0 0 0 0.5px var(--rule), var(--card-shadow);
}
.sp-bar[aria-pressed="true"] {
  background: linear-gradient(color-mix(in srgb, var(--accent) 14%, transparent), color-mix(in srgb, var(--accent) 14%, transparent)), var(--raised);
  box-shadow: inset 0 0 0 2px var(--accent), var(--card-shadow);
}
.sp-bar-name { font: 600 16px/1.2 var(--sans); letter-spacing: -0.012em; color: var(--ink); display: flex; align-items: flex-start; gap: 6px; }
.sp-bar-meta { font-size: 13px; font-weight: 500; color: var(--muted); }
.sp-check { width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; flex-shrink: 0;
  background: var(--accent); color: var(--accent-ink); }

/* Inset-grouped rows (Settings style) */
.sp-row { width: 100%; min-height: 64px; padding: 10px 16px; display: flex; align-items: center; gap: 14px;
  text-align: left; background: transparent; border-radius: 0; }
.sp-tile { width: 28px; height: 34px; display: grid; place-items: center; flex-shrink: 0; color: var(--body); }
.sp-row-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.sp-row-title { font: 600 17px/1.2 var(--sans); letter-spacing: -0.015em; color: var(--ink); }
.sp-row-sub { font-size: 13px; font-weight: 500; color: var(--muted); }
.sp-switch { position: relative; width: 51px; height: 31px; border-radius: var(--r-pill); flex-shrink: 0;
  background: var(--fill); transition: background-color 220ms ease; }
.sp-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 27px; height: 27px; border-radius: 50%;
  background: #fff; box-shadow: 0 3px 8px rgba(0,0,0,0.15), 0 1px 1px rgba(0,0,0,0.16);
  transition: transform 360ms var(--ease-spring); }
.sp-switch[data-on="1"] { background: var(--clear); }
.sp-switch[data-on="1"]::after { transform: translateX(20px); }
.sp-count { min-width: 28px; height: 28px; padding: 0 10px; border-radius: var(--r-pill); display: inline-grid; place-items: center;
  font: 700 14px/1 var(--num); font-variant-numeric: tabular-nums; background: var(--fill-2); color: var(--muted); }
.sp-count[data-on="1"] { background: var(--build-bg); color: var(--build); }

/* Pre-warm card */
.sp-stats { padding: 18px 18px 14px; display: grid; grid-template-columns: 1.3fr 1fr 1fr; align-items: end; gap: 8px; }
.sp-quiet { margin: 0; padding: 14px 18px; font-size: 15px; line-height: 1.4; color: var(--muted); }

/* Viewfinder (iOS code scanner) */
.sp-vf { position: relative; width: 100%; aspect-ratio: 4 / 5; max-height: 64vh; min-height: 340px; border-radius: var(--r-xl);
  overflow: hidden; isolation: isolate; background: var(--raised); box-shadow: inset 0 0 0 0.5px var(--rule), var(--card-shadow); }
.sp-vf[data-live="1"] { background: #000; }
.sp-vf video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transition: opacity 240ms ease; }
.sp-frame { position: absolute; left: 50%; top: 40%; width: min(64%, 300px, 38vh); aspect-ratio: 1; transform: translate(-50%, -50%);
  border-radius: var(--r-xl); box-shadow: 0 0 0 100vmax rgba(0,0,0,0.45); pointer-events: none;
  animation: spFrameIn 420ms var(--ease-spring) both; }
.sp-corner { position: absolute; width: 46px; height: 46px; border: 0 solid rgba(255,255,255,0.95);
  filter: drop-shadow(0 1px 6px rgba(0,0,0,0.35)); }
.sp-corner[data-c="tl"] { top: 0; left: 0; border-top-width: 5px; border-left-width: 5px; border-top-left-radius: var(--r-xl); }
.sp-corner[data-c="tr"] { top: 0; right: 0; border-top-width: 5px; border-right-width: 5px; border-top-right-radius: var(--r-xl); }
.sp-corner[data-c="bl"] { bottom: 0; left: 0; border-bottom-width: 5px; border-left-width: 5px; border-bottom-left-radius: var(--r-xl); }
.sp-corner[data-c="br"] { bottom: 0; right: 0; border-bottom-width: 5px; border-right-width: 5px; border-bottom-right-radius: var(--r-xl); }
.sp-hint { position: absolute; left: 50%; bottom: 88px; transform: translateX(-50%); z-index: 2; width: max-content;
  max-width: calc(100% - 32px); padding: 10px 16px; border-radius: var(--r-pill); text-align: center;
  font: 600 14px/1.25 var(--sans); color: var(--ink); }
.sp-hud { position: absolute; top: 14px; left: 14px; z-index: 2; height: 34px; padding: 0 12px; border-radius: var(--r-pill);
  display: inline-flex; align-items: center; gap: 8px; font: 600 13px/1 var(--sans); color: var(--ink); }
.sp-empty { position: absolute; inset: 0; padding: 24px 28px 100px; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 16px; text-align: center; }
.sp-empty-icon { width: 80px; height: 80px; border-radius: 50%; display: grid; place-items: center; }
.sp-cta { position: absolute; left: 14px; right: 14px; bottom: 14px; z-index: 2; height: 60px; padding: 0 20px; font-size: 17px; }
/* Short screens (720p, landscape): smaller frame high up, hint and button stay clear of it */
@media (max-height: 760px) {
  .sp-vf { min-height: 300px; }
  .sp-frame { top: 34%; width: min(56%, 220px, 30vh); }
  .sp-hint { bottom: 82px; padding: 8px 14px; font-size: 13px; }
  .sp-cta { height: 52px; }
}

/* Demo */
.sp-tape { margin-top: 22px; padding: 16px 8px 8px; border-radius: var(--r-lg); }
.sp-tape > .group { margin: 0; }
.sp-demo { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.sp-demo > button { height: 56px; padding: 0 18px; justify-content: flex-start; font-size: 15px; text-align: left; }

/* Manual code: passcode slots + keypad */
.sp-slots { position: relative; display: flex; align-items: center; gap: 10px; padding: 12px; border-radius: var(--r-xl);
  background: var(--raised); box-shadow: inset 0 0 0 0.5px var(--rule), var(--card-shadow); transition: box-shadow 160ms ease; }
.sp-slots:focus-within { box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent-text) 60%, transparent), var(--card-shadow); }
.sp-slots[data-locked="1"] { box-shadow: inset 0 0 0 2px var(--jam), var(--card-shadow); opacity: 0.6; }
.sp-prefix { padding: 0 4px 0 8px; font-size: 22px; font-weight: 600; color: var(--muted); }
.sp-slot { flex: 1; min-width: 0; height: 64px; border-radius: var(--r-md); display: grid; place-items: center;
  background: var(--fill-2); font-size: 32px; font-weight: 700; color: var(--ink);
  transition: box-shadow 160ms ease, background-color 160ms ease; }
.sp-slot[data-ph="1"] { color: var(--muted); opacity: 0.4; }
.sp-slots:focus-within .sp-slot[data-next="1"] { box-shadow: inset 0 0 0 2px var(--accent-text); background: var(--raised); }
.sp-slot-char { animation: spCharIn 260ms var(--ease-spring) both; }
.sp-input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; border: 0; padding: 0; margin: 0;
  font-size: 28px; background: transparent; color: transparent; caret-color: transparent; cursor: text; }
.sp-input:disabled { cursor: not-allowed; }
.sp-padbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin: 14px 0 10px; }
.sp-padbar .seg > button { height: 40px; padding: 0 18px; font-size: 15px; }
.sp-keys { display: grid; gap: 8px; }
.sp-keys[data-pad="123"] { grid-template-columns: repeat(3, 1fr); }
.sp-keys[data-pad="ABC"] { grid-template-columns: repeat(6, 1fr); }
.sp-key { height: 60px; border-radius: var(--r-lg); display: grid; place-items: center; background: var(--raised);
  box-shadow: inset 0 0 0 0.5px var(--rule), 0 1px 0 var(--rule-strong); color: var(--ink); font-size: 26px; font-weight: 600; }
.sp-keys[data-pad="ABC"] .sp-key { height: 56px; font-size: 20px; border-radius: var(--r-md); }
.sp-key[data-fn="1"] { background: var(--fill-2); box-shadow: none; color: var(--body); }
.sp-key:active:not(:disabled) { background: var(--fill); }
.sp-submit { width: 100%; height: 60px; margin-top: 12px; padding: 0 20px; font-size: 17px; }
.sp-lock { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-radius: var(--r-md);
  background: var(--jam-bg); color: var(--jam); font-size: 16px; font-weight: 600; }

/* Redemption log (Wallet transactions) */
.sp-tx { display: flex; align-items: center; gap: 12px; min-height: 64px; padding: 10px 16px; }
.sp-tx-amt { font-family: var(--display); font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: var(--ink); }

/* Floating dock */
.sp-dock { position: fixed; z-index: 50; left: 12px; right: 12px; bottom: calc(env(safe-area-inset-bottom, 0px) + 12px);
  max-width: 576px; margin: 0 auto; padding: 10px; border-radius: var(--r-sheet); }
.sp-pause { width: 100%; height: 60px; font-size: 17px; }
.sp-pause[data-paused="0"] { background: var(--jam-fill); color: var(--on-status); }
.sp-pause[data-paused="1"] { background: var(--clear-bg); color: var(--clear);
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--clear) 45%, transparent); }
.sp-wait > summary { list-style: none; }
.sp-wait > summary::-webkit-details-marker { display: none; }
.sp-wait-chev { flex-shrink: 0; color: var(--muted); transition: transform 180ms ease; }
.sp-wait[open] .sp-wait-chev { transform: rotate(180deg); }
.sp-wait-body { padding: 4px 12px 14px; }
.sp-wait-clear { margin-top: 10px; width: 100%; height: 48px; padding: 0 16px; font-size: 15px; }
.sp-bands { margin-top: 0; display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; padding: 4px; border-radius: var(--r-sm); background: var(--fill-2); }
.sp-band { height: 56px; border-radius: var(--r-xs); display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 2px; line-height: 1.1; background: transparent; color: var(--ink); }
.sp-band[aria-pressed="true"] { background: linear-gradient(var(--sp-tint), var(--sp-tint)), var(--raised); color: var(--sp-c);
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--sp-c) 55%, transparent); }

/* Verdict (Apple Pay-style) */
.sp-flash { position: fixed; inset: 0; z-index: 200; overflow-y: auto; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  padding: calc(env(safe-area-inset-top, 0px) + 16px) 16px calc(env(safe-area-inset-bottom, 0px) + 16px);
  background: color-mix(in srgb, var(--sp-c) 26%, var(--bg)); animation: spFlashIn 160ms ease-out both; }
.sp-flash-card { width: 100%; max-width: 460px; padding: 30px 20px 20px; border-radius: var(--r-sheet);
  display: flex; flex-direction: column; align-items: center; text-align: center;
  background: linear-gradient(var(--sp-tint), var(--sp-tint)), var(--raised);
  box-shadow: inset 0 0 0 0.5px var(--rule), var(--panel-shadow); animation: spFlashPop 380ms var(--ease-spring) both; }
.sp-flash-icon { width: 112px; height: 112px; border-radius: 50%; display: grid; place-items: center;
  background: var(--sp-fill, var(--sp-c)); color: var(--on-status);
  animation: spIconIn 620ms var(--ease-spring) 60ms both; }
.sp-flash-icon > svg { animation: spGlyphIn 420ms var(--ease-spring) 240ms both; }
.sp-flash-word { margin-top: 22px; font-family: var(--display); font-weight: 700; letter-spacing: -0.035em; line-height: 1.05; color: var(--ink); }
.sp-flash-amt { margin-top: 8px; font-size: 80px; color: var(--sp-c); }
.sp-flash-reason { margin: 12px 0 0; font-size: 17px; font-weight: 600; line-height: 1.4; color: var(--body); }
.sp-flash-dl { width: 100%; margin: 22px 0 0; border-radius: var(--r-md); overflow: hidden; background: var(--fill-2); text-align: left; }
.sp-flash-dl > div { display: flex; justify-content: space-between; gap: 12px; padding: 12px 16px; font-size: 15px; }
.sp-flash-dl > div + div { box-shadow: inset 0 0.5px 0 var(--rule); }
.sp-flash-next { width: 100%; height: 60px; margin-top: 16px; font-size: 17px; }

@keyframes spFlashIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes spFlashPop { from { opacity: 0; transform: translateY(24px) scale(0.94); } to { opacity: 1; transform: none; } }
@keyframes spIconIn { from { opacity: 0; transform: scale(0.4); } to { opacity: 1; transform: scale(1); } }
@keyframes spGlyphIn { from { opacity: 0; transform: scale(0.3) rotate(-12deg); } to { opacity: 1; transform: none; } }
@keyframes spFrameIn { from { opacity: 0; transform: translate(-50%, -50%) scale(1.12); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
@keyframes spCharIn { from { opacity: 0; transform: scale(0.6); } to { opacity: 1; transform: none; } }

@media (max-width: 380px) {
  .sp-keys[data-pad="ABC"] { grid-template-columns: repeat(5, 1fr); }
  .sp-demo > button { padding: 0 14px; font-size: 14px; }
}
`;

/** Verdict colours: tokens only, so both themes stay legible. */
const FLASH_TONE: Record<FlashKind, { c: string; tint: string; fill: string }> = {
  ok: { c: 'var(--clear)', tint: 'var(--clear-bg)', fill: 'var(--clear-fill)' },
  wrongbar: { c: 'var(--build)', tint: 'var(--build-bg)', fill: 'var(--build-fill)' },
  expired: { c: 'var(--build)', tint: 'var(--build-bg)', fill: 'var(--build-fill)' },
  replay: { c: 'var(--jam)', tint: 'var(--jam-bg)', fill: 'var(--jam-fill)' },
  bad: { c: 'var(--jam)', tint: 'var(--jam-bg)', fill: 'var(--jam-fill)' },
};

function FlashIcon({ kind, size }: { kind: FlashKind; size: number }) {
  const props = { size, strokeWidth: 3, 'aria-hidden': true } as const;
  if (kind === 'ok') return <Check {...props} strokeWidth={3.5} />;
  if (kind === 'replay') return <Ban {...props} />;
  if (kind === 'expired') return <Timer {...props} />;
  if (kind === 'wrongbar') return <TriangleAlert {...props} />;
  return <X {...props} strokeWidth={3.5} />;
}

/** Crockford Base32 letters (no I, L, O, U) for the on-screen keypad. */
const PAD_LETTERS = CROCKFORD.slice(10).split('');
const PAD_DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** Lets a style object carry CSS custom properties (--sp-c, --sp-tint). */
type VarStyle = React.CSSProperties & Record<`--${string}`, string>;

// ─────────────────────────────────────────────────────────────────────────────

export default function StaffPad() {
  const radar = useRadar();
  const state = radar.state;
  // Phone clock vs server clock, measured when a snapshot arrives (offline age counted for a
  // cached one). Offline pass expiry is judged on server time, so a phone whose clock is off by
  // minutes neither refuses a valid pass nor accepts an expired one.
  const clockSkewRef = useRef<{ serverMs: number; skewMs: number } | null>(null);
  const snapServerMs = state?.serverTimeMs ?? 0;
  if (snapServerMs > 0 && clockSkewRef.current?.serverMs !== snapServerMs) {
    clockSkewRef.current = { serverMs: snapServerMs, skewMs: snapServerMs + radar.offlineAgeSec * 1000 - Date.now() };
  }

  // ── Bar + connectivity ────────────────────────────────────────────────────
  // The server session decides which bars this phone may scan: a staff login for one bar
  // pins the pad to it (demo / operator / '*' logins may pick any bar).
  const [sessionView, setSessionView] = useState(() => cachedSessionView());
  useEffect(() => {
    const reread = () => setSessionView(cachedSessionView());
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => {
      window.removeEventListener('focus', reread);
      document.removeEventListener('visibilitychange', reread);
    };
  }, []);
  // No cached session (prepared offline cold load): show every place; the server still
  // checks each write. A session with no staff place gets the empty state below.
  const barOptions = useMemo(() => (sessionView ? staffVenuesFor(sessionView) : [...STAFF_VENUES]), [sessionView]);
  const [savedBar, setBar] = useState<string>(() => {
    const fromUrl = venueFromSearch(window.location.search);
    if (fromUrl) return fromUrl;
    const saved = readLs<unknown>(LS_BAR, null);
    return typeof saved === 'string' ? saved : 'sunset-bar';
  });
  const bar = barOptions.some((b) => b.id === savedBar) ? savedBar : (barOptions[0]?.id ?? '');
  useEffect(() => {
    if (bar) writeLs(LS_BAR, bar);
  }, [bar]);
  const place = barOptions.find((b) => b.id === bar);
  const noun = placeNoun(place?.kind);

  // ── Page (task) ↔ URL: /staff/<task>?loc=<venue>. Back/forward move between pages. ──
  const [wantedTask, setWantedTask] = useState<StaffTask | null>(() => taskFromPath(window.location.pathname));
  const task = taskForVenue(place, wantedTask);
  useEffect(() => {
    if (!bar) return;
    const want = staffPath(task, bar);
    if (window.location.pathname + window.location.search !== want) window.history.replaceState(window.history.state, '', want);
  }, [task, bar]);
  useEffect(() => {
    const onPop = () => {
      setWantedTask(taskFromPath(window.location.pathname));
      const v = venueFromSearch(window.location.search);
      if (v) setBar(v);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const goTask = useCallback(
    (t: StaffTask) => {
      setWantedTask(t);
      if (bar) window.history.pushState(null, '', staffPath(t, bar));
      window.scrollTo(0, 0);
    },
    [bar],
  );
  const [counterOpen, setCounterOpen] = useState(false);
  // Close and unmount the queue counter when switching bars so camera tracks and worker release immediately.
  useEffect(() => {
    setCounterOpen(false);
  }, [bar]);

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
  const serverOffline = !radar.isOnline;
  const setAirplane = useCallback((on: boolean) => {
    setAirplaneState(on);
    setOutboxHold('staff-airplane', on);
    // Recompute from the real inputs so turning Mod avion off clears it in the same tap.
    offlineRef.current = on || !navigator.onLine || serverOffline;
  }, [serverOffline]);
  // Airplane mode keeps the queue on the phone; turning it off sends it.
  const flushOutboxNow = radar.flushOutboxNow;
  useEffect(() => {
    setOutboxHold('staff-airplane', airplane);
    if (!airplane) void flushOutboxNow();
  }, [airplane, flushOutboxNow]);
  useEffect(() => () => setOutboxHold('staff-airplane', false), []);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // 1 s is enough for the lock / pause countdowns (whole seconds); 500 ms doubled the re-renders (#82).
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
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

  /** outboxId -> last retryable error (network, 5xx, STORE_UNAVAILABLE, 401/403 while re-login). */
  const [outboxErr, setOutboxErr] = useState<Record<string, string>>({});
  const refreshLedger = useCallback(async () => {
    try {
      setLedger(await listLocalRedeemed());
      const errs: Record<string, string> = {};
      for (const it of await listOutboxActions()) if (it.lastError) errs[it.id] = it.lastError;
      setOutboxErr(errs);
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

  // Row status comes only from the server's answer recorded by the outbox flusher
  // (synced / duplicate / conflict / rejected); a row leaving the queue is not proof of sync.
  useEffect(() => {
    void refreshLedger();
  }, [radar.pendingOutboxCount, refreshLedger]);
  // Background flushes that fail keep the count unchanged: re-read so their errors show.
  useEffect(() => {
    if (!radar.pendingOutboxCount) return;
    const id = window.setInterval(() => void refreshLedger(), 5_000);
    return () => window.clearInterval(id);
  }, [radar.pendingOutboxCount, refreshLedger]);

  // ── Flash overlay ─────────────────────────────────────────────────────────
  const [flash, setFlash] = useState<Flash | null>(null);
  const flashOpenRef = useRef(false);
  const flashReturnRef = useRef<HTMLElement | null>(null);
  const showFlash = useCallback((f: Flash) => {
    // focus goes back where it was (the code field after a typed code), not to <body>;
    // never to the input after a camera scan, which would pop the keyboard
    if (!flashOpenRef.current) flashReturnRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    flashOpenRef.current = true;
    setFlash(f);
    vibrate(f.kind === 'ok' ? [40, 30, 40] : [120, 60, 120]);
  }, []);
  const closeFlash = useCallback(() => {
    flashOpenRef.current = false;
    setFlash(null);
    const back = flashReturnRef.current;
    flashReturnRef.current = null;
    // No saved element = a camera scan: leave focus alone.
    if (!back || !back.isConnected || back === document.body) return;
    // «Verifică» is disabled once the code is cleared: fall back to a keypad key (the text field would open the phone keyboard).
    window.setTimeout(() => ((back as HTMLButtonElement).disabled ? document.querySelector<HTMLButtonElement>('.sp-key:not(:disabled)') : back)?.focus(), 0);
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
    async (token: string, method: Method, shortCodeHint?: string): Promise<Verdict> => {
      if (verifyingRef.current) return 'busy';
      verifyingRef.current = true;
      try {
        const t0 = performance.now();
        const srvNowMs = Date.now() + (clockSkewRef.current?.skewMs ?? 0);
        let res: OfflineVerifyResult;
        try {
          res = verifyVoucherOffline(token, bar, pubKeyHex, Math.floor(srvNowMs / 1000));
        } catch {
          res = { valid: false, code: 'BAD_FORMAT', messageRo: 'INVALID · Cod QR ilizibil' };
        }
        // Arrival pause (#21): the signed expiry is the issued one; the last server snapshot
        // may show the fan waited at this counter, which moves the deadline (server-confirmed only).
        const paused = res.code === 'EXPIRED' && res.payload
          ? state?.vouchers.find((v) => v.voucherId === res.payload!.voucherId)
          : undefined;
        if (paused?.arrivalPause && res.payload && (effectiveExpiresAtSec(paused, srvNowMs) + 30) * 1000 >= srvNowMs) {
          res = verifyVoucherOffline(token, bar, pubKeyHex, res.payload.expiresAtSec);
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
            showFlash({ ...base, kind: 'wrongbar', word: 'Alt loc', reason: `Voucherul e pentru ${p?.venueName ?? 'alt loc'}. Trimite clientul acolo.` });
            return 'wrongbar';
          }
          if (res.code === 'EXPIRED') {
            showFlash({ ...base, kind: 'expired', word: 'Expirat', reason: 'Voucherul a expirat. Nu aplica reducerea.' });
            return 'expired';
          }
          showFlash({
            ...base,
            kind: 'bad',
            word: 'Invalid',
            reason:
              res.code === 'BAD_SIGNATURE'
                ? 'Semnătura nu se potrivește. Voucher falsificat sau modificat.'
                : 'Nu e un voucher Queue Radar.',
          });
          return 'bad';
        }

        const replay = (at: number | null) => {
          showFlash({
            ...base,
            kind: 'replay',
            word: 'Deja folosit',
            reason: at ? `Folosit la ${fmtClock(at)}. Un voucher merge o singură dată.` : 'Un voucher merge o singură dată.',
          });
          return 'replay' as const;
        };

        // Single use: the last server snapshot, then the atomic local write below (works in airplane mode).
        const serverV = state?.vouchers.find((v) => v.voucherId === p.voucherId);
        if (serverV && isRedeemed(serverV)) return replay(serverV.redeemedAtMs ?? null);

        const observedAtMs = Date.now();
        const goOffline = offlineRef.current;
        const shortCode = serverV?.shortCode ?? shortCodeHint;
        // Used mark + signed evidence + sequential outbox event (scannerSeq, eventId) in ONE
        // IndexedDB transaction, before any "Validat". No fallback store: a failed write is a failed scan.
        try {
          await recordScanAtomically({
            voucherId: p.voucherId,
            venueId: bar,
            discountPct: p.discountPct,
            shortCode,
            token,
            method: method === 'cod' ? 'short_code' : 'ed25519_qr',
            observedAtMs,
            scannerId: radar.deviceId,
            timeAnchorId: state ? `srv-${state.serverTimeMs}` : null,
          });
        } catch (err) {
          if (err instanceof ScanAlreadyUsedError) return replay(err.existing?.redeemedAtMs ?? null);
          showFlash({
            ...base,
            kind: 'bad',
            word: 'Nesalvat',
            reason: 'Telefonul nu a putut salva scanarea. NU aplica reducerea. Reîncearcă.',
          });
          return 'unsaved';
        }
        patchMeta(p.voucherId, { method });
        void refreshLedger();

        showFlash({
          ...base,
          kind: 'ok',
          word: 'Validat',
          reason: goOffline
            ? 'Provizoriu · salvat pe telefon, se trimite când revine semnalul'
            : 'Provizoriu · salvat pe telefon, se confirmă cu serverul',
        });

        // Deliver in the background (shared, de-duplicated flush); the row shows the server's answer.
        if (!goOffline) void radar.flushOutboxNow().finally(() => void refreshLedger());
        return 'ok';
      } finally {
        verifyingRef.current = false;
      }
    },
    [bar, pubKeyHex, keyFp, sponsorFor, showFlash, state, patchMeta, radar, refreshLedger],
  );

  /**
   * A short code this phone has no signed token for (snapshots no longer list other fans'
   * vouchers): only the server can resolve it, so it needs signal and is never accepted offline.
   */
  const redeemShortCodeOnline = useCallback(
    async (full: string): Promise<Verdict | 'unknown' | 'nosignal' | 'retry' | 'unavailable' | 'auth'> => {
      if (verifyingRef.current) return 'busy';
      if (offlineRef.current) return 'nosignal';
      verifyingRef.current = true;
      try {
        const t0 = performance.now();
        const redeemedAtMs = Date.now();
        let r: {
          ok: boolean;
          error?: string;
          voucher?: IssuedVoucher;
          duplicate?: boolean;
          queued?: boolean;
          outcome?: 'accepted' | 'duplicate' | 'review' | 'rejected' | 'retry';
          review?: string;
        };
        try {
          r = await radar.syncStaffRedemption({ shortCode: full, venueId: bar, method: 'short_code', redeemedAtMs });
        } catch {
          return 'nosignal';
        }
        if (r.queued) return 'nosignal';
        // Nothing was recorded: never a "Validat", never counted as a bad code.
        if (r.error === 'RATE_LIMITED') return 'retry';
        if (r.outcome === 'retry' || r.error === 'STORE_UNAVAILABLE') return 'unavailable';
        if (r.error && AUTH_ERRORS.has(r.error)) return 'auth';
        const v = r.voucher;
        const base = {
          verifyMs: performance.now() - t0,
          keyFp,
          method: 'cod' as Method,
          serverChecked: true,
          venueName: v ? (VENUE_BY_ID[v.venueId]?.name ?? null) : null,
          discountPct: v?.discountPct ?? null,
          sponsor: v ? sponsorFor(v.voucherId, v.venueId) : null,
        };
        if (r.ok && !r.duplicate) {
          const voucherId = v?.voucherId ?? `code:${full}`;
          const review = r.review || (r.outcome === 'review' ? 'REVIEW' : undefined);
          await recordLocalRedeemed({
            voucherId,
            venueId: bar,
            discountPct: v?.discountPct ?? 0,
            shortCode: full,
            redeemedAtMs: v?.redeemedAtMs ?? redeemedAtMs,
            synced: true,
            status: review ? 'review' : 'accepted',
            reason: review,
          }).catch(() => {});
          patchMeta(voucherId, { method: 'cod' });
          void refreshLedger();
          showFlash({
            ...base,
            kind: 'ok',
            word: 'Validat',
            reason: review
              ? `Verificat de server după cod · marcat pentru verificare (${reviewLabel(review)}).`
              : 'Verificat de server după cod.',
          });
          return 'ok';
        }
        if (r.ok && r.duplicate) {
          const at = v?.redeemedAtMs ?? null;
          showFlash({ ...base, kind: 'replay', word: 'Deja folosit', reason: at ? `Folosit la ${fmtClock(at)}. Un voucher merge o singură dată.` : 'Un voucher merge o singură dată.' });
          return 'replay';
        }
        if (r.error === 'WRONG_VENUE') {
          showFlash({ ...base, kind: 'wrongbar', word: 'Alt loc', reason: `Voucherul e pentru ${base.venueName ?? 'alt loc'}. Trimite clientul acolo.` });
          return 'wrongbar';
        }
        if (r.error === 'EXPIRED') {
          showFlash({ ...base, kind: 'expired', word: 'Expirat', reason: 'Voucherul a expirat. Nu aplica reducerea.' });
          return 'expired';
        }
        // Only a code the server looked up and didn't find counts toward the lockout;
        // anything else (a 500, an error we don't know) means nothing was decided.
        if (r.error === 'NOT_FOUND' || r.error === 'MISSING_VOUCHER') return 'unknown';
        // Final refusals: retrying won't change them, so say so instead of «server down».
        if (r.error === 'SYNC_WINDOW_CLOSED') {
          showFlash({ ...base, kind: 'expired', word: 'Expirat', reason: 'Voucherul a expirat de mult. Nu aplica reducerea.' });
          return 'expired';
        }
        if (r.error === 'ALREADY_REDEEMED') {
          const at = v?.redeemedAtMs ?? null;
          showFlash({ ...base, kind: 'replay', word: 'Deja folosit', reason: at ? `Folosit la ${fmtClock(at)}. Un voucher merge o singură dată.` : 'Un voucher merge o singură dată.' });
          return 'replay';
        }
        if (r.outcome === 'rejected' && r.error) {
          showFlash({ ...base, kind: 'bad', word: 'Refuzat', reason: r.error === 'BAD_SCAN_TIME' ? 'Ora scanării nu se potrivește cu voucherul. Nu aplica reducerea.' : 'Serverul a refuzat voucherul. Nu aplica reducerea.' });
          return 'bad';
        }
        return 'unavailable';
      } finally {
        verifyingRef.current = false;
      }
    },
    [radar, bar, keyFp, sponsorFor, showFlash, patchMeta, refreshLedger],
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
    if (bar && place?.kind === 'bar' && !demoCacheRef.current.has(bar)) void loadDemo(bar);
  }, [bar, place?.kind, loadDemo]);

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
    // Only the server's staff-demo vouchers: a test tap must never spend a fan's live pass.
    const demo = await takeDemo(bar);
    const token = demo?.valid.qrPayload;
    if (!token) {
      setDemoHint('Niciun voucher de test acum. Conectează-te o dată ca să descarci altele.');
      return;
    }
    const code = demo?.valid.shortCode;
    const verdict = await redeemToken(token, 'qr');
    if (verdict === 'ok') {
      lastValidRef.current = token;
      setDemoHint(code ? `Ultimul voucher: ${code}. Rescanează-l offline ca să vezi respingerea.` : null);
    }
  }, [bar, takeDemo, redeemToken]);

  const demoTampered = useCallback(async () => {
    const demo = demoCacheRef.current.get(bar) ?? (await loadDemo(bar));
    // Flipping a signature byte needs no key; prefer the server's own tampered sample when it sends one.
    const token = demo?.tampered?.qrPayload ?? (demo ? tamperSignature(demo.valid.qrPayload) : null);
    if (token) void redeemToken(token, 'qr');
    else setDemoHint('Niciun voucher de test salvat. Conectează-te o dată ca să descarci.');
  }, [bar, loadDemo, redeemToken]);

  const demoWrongBar = useCallback(async () => {
    const own = demoCacheRef.current.get(bar) ?? (await loadDemo(bar));
    let token = own?.wrongBar?.qrPayload ?? null;
    if (!token) {
      const other = STAFF_VENUES.find((b) => b.kind === 'bar' && b.id !== bar)!.id;
      token = (demoCacheRef.current.get(other) ?? (await loadDemo(other)))?.valid.qrPayload ?? null;
    }
    if (token) void redeemToken(token, 'qr');
    else setDemoHint('Niciun voucher de test salvat. Conectează-te o dată ca să descarci.');
  }, [bar, loadDemo, redeemToken]);

  const demoReplay = useCallback(async () => {
    if (lastValidRef.current) {
      setAirplane(true);
      await redeemToken(lastValidRef.current, 'qr');
      return;
    }
    // Nothing redeemed yet: redeem one now (offline), the next tap shows the rejection.
    // Mod avion turns on only once a test voucher is in hand, so a failed fetch never strands staff offline.
    const token = (await takeDemo(bar))?.valid.qrPayload;
    if (!token) {
      setDemoHint('Niciun voucher de test salvat. Conectează-te o dată ca să descarci.');
      return;
    }
    setAirplane(true);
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
  const [codeBusy, setCodeBusy] = useState(false);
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
    if (locked || codeBusy) return;
    const chars = normaliseShortCode(code);
    if (chars.length !== 4) {
      setCodeMsg('Codul are 4 caractere după NIB-.');
      return;
    }
    const full = `NIB-${chars}`;
    const token =
      state?.vouchers.find((v) => v.shortCode?.toUpperCase() === full)?.qrPayload ?? demoCodesRef.current.get(full) ?? null;
    if (!token) {
      setCodeBusy(true);
      const out = await redeemShortCodeOnline(full).finally(() => setCodeBusy(false));
      if (out === 'busy') return;
      if (out === 'nosignal') setCodeMsg(`${full} nu e salvat pe telefon și nu e semnal. Scanează QR-ul clientului.`);
      else if (out === 'retry') setCodeMsg('Prea multe coduri într-un minut. Așteaptă puțin sau scanează QR-ul.');
      else if (out === 'unavailable') setCodeMsg(`Serverul nu a putut salva ${full}. Nu aplica reducerea; reîncearcă sau scanează QR-ul.`);
      else if (out === 'auth') setCodeMsg('Sesiunea de staff a expirat sau nu are acces la acest loc. Autentifică-te din nou.');
      else if (out === 'unknown') registerFail(`${full} nu e un voucher valid.`);
      else setCodeMsg(null);
      setCode('');
      return;
    }
    setCodeMsg(null);
    const verdict = await redeemToken(token, 'cod', full);
    if (verdict === 'bad') registerFail(`${full} nu a trecut verificarea.`);
    if (verdict !== 'busy' && verdict !== 'unsaved') setCode('');
  }, [locked, codeBusy, code, state, registerFail, redeemToken, redeemShortCodeOnline]);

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
  const qrWorkerRef = useRef<Worker | null>(null);
  const stopQrWorker = useCallback(() => {
    qrWorkerRef.current?.terminate();
    qrWorkerRef.current = null;
  }, []);

  const stopCamera = useCallback(() => {
    sessionRef.current += 1;
    stopQrWorker();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCam('off');
    setEngine(null);
  }, [stopQrWorker]);

  const startCamera = useCallback(async () => {
    setCamError(null);
    setCounterOpen(false);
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
    // The OS can take the camera away (another app, permission pulled, cable out): say so
    // instead of leaving a frozen picture that looks live.
    for (const track of stream.getVideoTracks()) {
      track.addEventListener(
        'ended',
        () => {
          if (session !== sessionRef.current) return;
          stopCamera();
          setCamError('Camera s-a oprit (altă aplicație sau permisiune retrasă). Pornește-o din nou sau folosește codul.');
        },
        { once: true },
      );
    }
    const video = videoRef.current;
    if (!video) {
      stopCamera();
      return;
    }
    video.srcObject = stream;
    video.muted = true;
    video.setAttribute('playsinline', 'true');
    await video.play().catch(() => {});
    if (session !== sessionRef.current) return;

    // Pick a decoder.
    let decode: ((v: HTMLVideoElement) => Promise<string | null>) | null = null;
    const BD = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (BD) {
      try {
        const formats = (await BD.getSupportedFormats?.()) ?? ['qr_code'];
        if (session !== sessionRef.current) return;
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
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no 2d context');
        const grab = (v: HTMLVideoElement) => {
          const scale = Math.min(1, 640 / v.videoWidth);
          const w = Math.round(v.videoWidth * scale);
          const h = Math.round(v.videoHeight * scale);
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== h) canvas.height = h;
          ctx.drawImage(v, 0, 0, w, h);
          return ctx.getImageData(0, 0, w, h);
        };
        // jsQR runs in a worker so keypad taps and scrolling stay smooth (#82); main thread only if workers fail.
        let worker: Worker | null = null;
        try {
          worker = new Worker(new URL('./qr-decode.worker.ts', import.meta.url), { type: 'module' });
        } catch {
          worker = null;
        }
        if (worker && session !== sessionRef.current) {
          worker.terminate();
          return;
        }
        if (worker) {
          stopQrWorker();
          qrWorkerRef.current = worker;
          const w = worker;
          let seq = 0;
          decode = (v) =>
            new Promise<string | null>((resolve, reject) => {
              const img = grab(v);
              const id = ++seq;
              const onMsg = (e: MessageEvent<{ id: number; text: string | null }>) => {
                if (e.data.id !== id) return;
                w.removeEventListener('message', onMsg);
                w.removeEventListener('error', onErr);
                resolve(e.data.text);
              };
              const onErr = () => {
                w.removeEventListener('message', onMsg);
                w.removeEventListener('error', onErr);
                reject(new Error('qr worker failed'));
              };
              w.addEventListener('message', onMsg);
              w.addEventListener('error', onErr);
              w.postMessage({ id, data: img.data.buffer, width: img.width, height: img.height }, [img.data.buffer]);
            });
        } else {
          const jsQR = (await import('jsqr')).default;
          if (session !== sessionRef.current) return;
          decode = async (v) => {
            const img = grab(v);
            return jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
          };
        }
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
        // A check already running (e.g. a typed code waiting on the server): don't mark this QR as seen,
        // so it is read again once the check ends instead of being ignored while it stays in view (#82).
        if (verifyingRef.current) continue;
        const t = Date.now();
        if (text === lastScanRef.current.text && t - lastScanRef.current.at < SAME_CODE_IGNORE_MS) {
          lastScanRef.current.at = t; // still in view: keep ignoring it
          continue;
        }
        lastScanRef.current = { text, at: t };
        const verdict = await redeemRef.current(text, 'qr');
        if (verdict === 'busy' || verdict === 'unsaved') lastScanRef.current = { text: '', at: 0 };
      }
    };
    void loop();
  }, [stopCamera, stopQrWorker]);

  // Release the camera when hidden (battery, iOS) and on unmount.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'hidden' && streamRef.current) stopCamera();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      sessionRef.current += 1;
      stopQrWorker();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [stopCamera, stopQrWorker]);

  const toggleCounter = useCallback(() => {
    setCounterOpen((open) => {
      const next = !open;
      if (next && streamRef.current) stopCamera();
      return next;
    });
  }, [stopCamera]);

  // ── Queue bands (optimistic). The pause lives in StaffPauseControl (issue #44). ──
  const venue = state?.venues?.[bar];
  const [optimistic, setOptimistic] = useState<{ bar: string; band: StaffOverrideBand; at: number } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const opt = optimistic && optimistic.bar === bar && now - optimistic.at < 10_000 ? optimistic : null;
  const band: StaffOverrideBand = opt?.band ?? venue?.staffOverride ?? 'none';

  const bandSeqRef = useRef(0);
  const pickBand = useCallback(
    async (b: StaffOverrideBand) => {
      if (!venue) {
        setStatusMsg('Starea locului nu e încă încărcată. Reîncearcă după sincronizare.');
        return;
      }
      // Mod avion / no signal: never send a live change the staffer thinks is simulated.
      if (offline) {
        setStatusMsg('Fără semnal: coada NU s-a schimbat. Reîncearcă când revine semnalul.');
        return;
      }
      const next: StaffOverrideBand = band === b ? 'none' : b;
      setOptimistic({ bar, band: next, at: Date.now() });
      vibrate([30]);
      // No opStatus: the server keeps the current status, so a band tap never reopens or pauses the bar.
      const seq = ++bandSeqRef.current;
      const r = await postStaffStatus({ venueId: bar, staffOverride: next });
      if (seq !== bandSeqRef.current) return; // a newer tap or a bar switch owns the screen now
      setStatusMsg(r.ok ? null : r.message);
      if (!r.ok) setOptimistic(null);
    },
    [band, bar, venue, offline],
  );

  // Drop the optimistic override as soon as the server agrees.
  useEffect(() => {
    if (!optimistic || optimistic.bar !== bar || !venue) return;
    if (optimistic.band === venue.staffOverride) setOptimistic(null);
  }, [optimistic, bar, venue]);

  // ── Pre-warm counter (#43): server estimate only, so the totals match the list ──
  const prewarm = useMemo(
    () => (state && venue
      ? { total: venue.incomingPrewarmCount ?? 0, soon: venue.incomingPrewarmUnder3m ?? 0, groups: venue.incomingSquadsCount ?? 0 }
      : null),
    [state, venue],
  );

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
      const rest = await listOutboxActions();
      const left = rest.length;
      const needLogin = rest.filter((x) => x.lastError && AUTH_ERRORS.has(x.lastError)).length;
      await refreshLedger();
      setSyncMsg(
        left === 0
          ? `Acceptate: ${sent}. Coada e goală.`
          : needLogin
            ? `Acceptate: ${sent}. Rămase: ${left} · sesiunea a expirat, autentifică-te din nou (rămân salvate).`
            : `Acceptate: ${sent}. Rămase: ${left}, reîncerc mai târziu.`,
      );
    } catch {
      setSyncMsg('Nu am putut trimite. Datele rămân salvate pe telefon.');
    } finally {
      setSyncing(false);
    }
  }, [offline, syncing, radar, refreshLedger]);

  /** Redemptions the server refused or saw as already used elsewhere: not counted, staff must look. */
  const issues = useMemo(
    () =>
      ledger.filter(
        (r) => {
          const st = scanDisplayStatus(r);
          return st === 'rejected' || st === 'conflict' || st === 'review' || meta[r.voucherId]?.note === 'respins';
        },
      ).length,
    [ledger, meta],
  );

  // ── Recent redemptions for this bar ───────────────────────────────────────
  const recent = useMemo(() => {
    // The short code tells rows apart (several scans can share the same second and discount).
    const codeOf = new Map((state?.vouchers ?? []).map((v) => [v.voucherId, v.shortCode]));
    const local = ledger
      .filter((r) => r.venueId === bar)
      .map((r) => ({
        key: `l-${r.voucherId}`,
        voucherId: r.voucherId,
        code: codeOf.get(r.voucherId) || '',
        at: r.redeemedAtMs,
        discountPct: r.discountPct,
        method: meta[r.voucherId]?.method ?? 'qr',
        sync: toSyncState(meta[r.voucherId]?.note === 'respins' && !r.status && !r.syncStatus ? 'rejected' : scanDisplayStatus(r)),
        reason:
          scanDisplayStatus(r) === 'pending'
            ? outboxErr[r.eventId ?? r.outboxId ?? '']
            : (r.reason ?? r.syncReason),
      }));
    const localIds = new Set(local.map((r) => r.voucherId));
    const server = (state?.vouchers ?? [])
      .filter((v) => v.venueId === bar && isRedeemed(v) && !localIds.has(v.voucherId))
      .map((v) => ({
        key: `s-${v.voucherId}`,
        voucherId: v.voucherId,
        code: v.shortCode || '',
        at: v.redeemedAtMs ?? v.issuedAtMs,
        discountPct: v.discountPct,
        method: (meta[v.voucherId]?.method ?? 'qr') as Method,
        sync: 'ok' as SyncState,
        reason: undefined as string | undefined,
      }));
    const all = [...local, ...server].sort((a, b) => b.at - a.at);
    // Rejected/conflict/review scans stay visible even when newer scans push them past the top 8.
    return [...all.slice(0, 8), ...all.slice(8).filter((r) => r.sync === 'rejected' || r.sync === 'conflict' || r.sync === 'review')];
  }, [ledger, meta, state, bar, outboxErr]);

  const barName = place?.label ?? VENUE_BY_ID[bar]?.name ?? bar;

  // ── Leaving a tool releases its camera; the scanner and the counter never share one. ──
  useEffect(() => {
    if (task !== 'scan') stopCamera();
    if (task !== 'queue') setCounterOpen(false);
  }, [task, stopCamera]);

  // ── Switching place clears what belonged to the old one (typed code, hints, status
  // messages, verdict, cameras). The local ledger and outbox stay: they hold every place's scans.
  const prevBarRef = useRef(bar);
  useEffect(() => {
    if (prevBarRef.current === bar) return;
    prevBarRef.current = bar;
    stopCamera();
    setCode('');
    setCodeMsg(null);
    setDemoHint(null);
    lastValidRef.current = null;
    setStatusMsg(null);
    setOptimistic(null);
    bandSeqRef.current += 1;
    setSyncMsg(null);
    closeFlash();
  }, [bar, stopCamera, closeFlash]);

  // On-screen keypad (wet hands: big keys instead of the tiny native keyboard).
  const [pad, setPad] = useState<'123' | 'ABC'>('123');
  // The 4th key disables the whole keypad, focused key included: hand focus to «Verifică».
  const submitRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (code.length !== 4) return;
    const id = requestAnimationFrame(() => {
      const a = document.activeElement as HTMLButtonElement | null;
      if (!a || a === document.body || (a.classList.contains('sp-key') && a.disabled)) submitRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [code]);
  const typeKey = useCallback(
    (ch: string) => {
      if (locked) return;
      setCode((c) => normaliseShortCode(c + ch));
      if (codeMsg) setCodeMsg(null);
    },
    [locked, codeMsg],
  );
  const backspace = useCallback(() => {
    if (locked) return;
    setCode((c) => c.slice(0, -1));
  }, [locked]);

  // Tonight's vouchers at this place: the phone keeps older nights and refused scans too.
  // Memoized: festivalDayOf (Intl) per row ran on every keypad tap and clock tick (#82).
  const today = currentFestivalDay(now, DEFAULT_FESTIVAL_DAY);
  const myScans = useMemo(
    () =>
      ledger.filter(
        (r) =>
          r.venueId === bar &&
          r.status !== 'rejected' &&
          r.status !== 'conflict' &&
          festivalDayOf(r.redeemedAtMs, DEFAULT_FESTIVAL_DAY) === today,
      ),
    [ledger, bar, today],
  );

  // ─────────────────────────────────────────────────────────────────────────
  if (!barOptions.length) {
    return (
      <div className="sp-root" role="main">
        <style>{SCOPED_CSS}</style>
        <div className="sp-col">
          <StationRewards />
          {/* refill / photo staff work in the station card above; no access error under it */}
          {authorizedStations(sessionView).length === 0 && (
          <section className="sp-section" aria-label="Fără loc de staff">
            <p className="sp-quiet group" role="note">
              Sesiunea ta nu are acces la niciun bar, stand sau punct de serviciu. Ieși și intră cu codul primit pentru locul tău.
            </p>
          </section>
          )}
        </div>
      </div>
    );
  }
  // Airplane mode sits with the scanner (voucher places), the queue counter, and the overview elsewhere;
  // only voucher places queue scans, so only they get «Sincronizează acum».
  const showConn = task === 'queue' || task === (place?.vouchers ? 'scan' : 'activity');
  const showSync = !!place?.vouchers && task === 'scan';
  return (
    <div className="sp-root" role="main">
      <style>{SCOPED_CSS}</style>
      <div className="sp-col">
        {/* ── 1. Top bar ─────────────────────────────────────────────────── */}
        <div className="sp-head">
          <h1 className="sp-title">
            <span className="sp-title-sub">Staff</span>
            <span className="sp-title-main">{barName}</span>
          </h1>
          {/* the stats page covers bars only */}
          {place?.kind === 'bar' ? (
            <a className="sp-btn sp-head-link" href={`/staff/stats?venue=${encodeURIComponent(bar)}`}>
              Statistici
            </a>
          ) : (
            <span style={{ marginLeft: 'auto' }} />
          )}
          <ConnBadge offline={offline} airplane={airplane} netOnline={netOnline} />
        </div>

        <div style={{ margin: '8px 0 12px', padding: '0 16px' }}>
          <OfflineReadinessBanner
            surface="staff"
            offline={offline}
            lastSyncMs={state ? Date.now() - radar.offlineAgeSec * 1000 : null}
            keysReady={Boolean(pubKeyHex)}
            pendingCount={pending}
            compact
          />
        </div>

        <StaffNav venues={barOptions} venueId={bar} task={task} pending={pending} onTask={goTask} onVenue={setBar} />

        {showConn && (
        <section className="sp-section" aria-label="Conexiune și sincronizare">
          <DemoTape label="simulare" className="sp-tape">
            <div className="group">
              <button
                type="button"
                role="switch"
                aria-checked={airplane}
                className="sp-btn sp-row"
                onClick={() => setAirplane(!airplane)}
              >
                <span className="sp-tile" aria-hidden>
                  <Plane size={19} />
                </span>
                <span className="sp-row-text">
                  <span className="sp-row-title">Mod avion</span>
                  <span className="sp-row-sub">{airplane ? 'Pornit · deconectare simulată' : 'Simulează pierderea semnalului'}</span>
                </span>
                <span className="sp-switch" data-on={airplane ? '1' : '0'} aria-hidden />
              </button>
            </div>
          </DemoTape>

          {showSync && (
          <div className="group" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="sp-btn sp-row"
              onClick={() => void syncNow()}
              disabled={offline || syncing || pending === 0}
            >
              <span className="sp-tile" aria-hidden>
                <RefreshCw size={18} />
              </span>
              <span className="sp-row-text">
                <span className="sp-row-title">Sincronizează acum</span>
                <span className="sp-row-sub num">
                  {syncing ? 'Se trimite…' : pending > 0 ? 'Scanări salvate pe telefon' : 'Totul e trimis'}
                  {issues > 0 && <span style={{ color: 'var(--jam)' }}>{` · ${issues} respinse/conflict`}</span>}
                </span>
              </span>
              <span className="sp-count" data-on={pending > 0 ? '1' : '0'} aria-hidden>
                {pending}
              </span>
            </button>
          </div>
          )}
          {showSync && (
          <div role="status" aria-live="polite">
          {/* the offline banner above already says scans wait on the phone; only airplane needs a hint */}
          {(syncMsg || (airplane && pending > 0) || issues > 0) && (
            <p className="sp-foot">
              {airplane && pending > 0
                ? 'Oprește Mod avion ca să trimiți coada.'
                : (syncMsg ??
                  `${countRo(issues, 'validare respinsă', 'validări respinse')} de server. Nu sunt contabilizate; verifică lista de mai jos.`)}
            </p>
          )}
          </div>
          )}
        </section>
        )}

        {/* ── 1b. Manual wait report ───────────────────────────────────── */}
        {task === 'queue' && (
        <section className="sp-section" aria-label="Timp de așteptare raportat">
          <details className="group sp-wait">
            <summary className="sp-btn sp-row">
              <span className="sp-tile" aria-hidden>
                <Timer size={19} />
              </span>
              <span className="sp-row-text">
                <span className="sp-row-title">Raportează timpul de așteptare</span>
                <span className="sp-row-sub">
                  {band === 'none' ? 'Automat · nu ai raportat nimic' : `Raportat de tine: ${WAIT_BANDS.find((x) => x.b === band)?.range} min`}
                </span>
              </span>
              <ChevronDown size={18} className="sp-wait-chev" aria-hidden />
            </summary>
            <div className="sp-wait-body">
              <p className="sp-foot" style={{ margin: '0 4px 10px' }}>
                Cât așteaptă acum un client la coadă? Răspunsul tău se combină cu celelalte măsurători în timpul afișat fanilor.
              </p>
              <div role="group" aria-label="Timp de așteptare la coadă" className="sp-bands">
                {WAIT_BANDS.map((x) => {
                  const active = band === x.b;
                  const vars: VarStyle = { '--sp-c': x.color, '--sp-tint': x.bg };
                  return (
                    <button
                      key={x.b}
                      type="button"
                      aria-pressed={active}
                      className="sp-btn sp-band"
                      onClick={() => void pickBand(x.b)}
                      style={vars}
                    >
                      <span className="num" style={{ fontSize: 16, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                        {active ? <Check size={14} strokeWidth={3.5} aria-hidden /> : <span aria-hidden style={{ color: x.color, fontSize: 11 }}>{x.glyph}</span>}
                        {x.range} min
                      </span>
                      <span style={{ fontSize: 13, fontWeight: 600, opacity: active ? 1 : 0.75 }}>{x.word}</span>
                    </button>
                  );
                })}
              </div>
              {band !== 'none' && (
                <button type="button" className="sp-btn qr-btn qr-btn-quiet sp-wait-clear" onClick={() => void pickBand(band)}>
                  <RefreshCw size={16} aria-hidden />
                  <span>Revino la estimarea automată</span>
                </button>
              )}
            </div>
          </details>
        </section>
        )}

        {/* ── 2. Venue activity: live numbers, then arrivals (voucher places) ── */}
        {task === 'activity' && (
        <section className="sp-section" aria-labelledby="sp-now">
          <h2 id="sp-now" className="sp-h2">
            <span className="sp-h2-main">Acum</span>
            <span className="sp-h2-sub">{venue?.isOfflineEstimate ? 'Estimare offline' : 'Estimare live'}</span>
          </h2>
          <div className="card">
            {!venue ? (
              <p className="sp-quiet">Încă nu am date de la server.</p>
            ) : (
              <div className="sp-stats">
                <Stat value={Math.round(venue.effectiveWaitMin)} label="min așteptare" big />
                <Stat value={Math.round(venue.queueLengthEst)} label={nounRo(Math.round(venue.queueLengthEst), 'persoană la coadă', 'persoane la coadă')} note="estimat" icon={<Users size={14} aria-hidden />} />
                {place?.vouchers ? (
                  <Stat value={myScans.length} label={nounRo(myScans.length, 'voucher folosit', 'vouchere folosite')} note="pe telefon" icon={<QrCode size={14} aria-hidden />} />
                ) : (
                  <Stat value={Math.round(venue.arrivalRatePerMin)} label="sosiri / min" note="estimat" icon={<Timer size={14} aria-hidden />} />
                )}
              </div>
            )}
          </div>
          {venue?.opStatus?.startsWith('paused') && <p className="sp-foot">{noun[0].toUpperCase() + noun.slice(1)} e în pauză. Reia serviciul din pagina Coadă.</p>}
        </section>
        )}
        {/* refill / photo stamps live with the place overview, not inside the voucher scanner */}
        {task === 'activity' && <StationRewards />}
        {task === 'activity' && place?.vouchers && (
        <section className="sp-section" aria-labelledby="sp-prewarm">
          <h2 id="sp-prewarm" className="sp-h2">
            <span className="sp-h2-main">Vin spre tine</span>
          </h2>
          <ArrivalsPanel
            venueId={bar}
            offline={offline}
            aggregate={prewarm}
            lastUpdatedMs={state ? Date.now() - radar.offlineAgeSec * 1000 : null}
          />
        </section>
        )}

        {/* ── 3. Scanner ────────────────────────────────────────────────── */}
        {task === 'scan' && (
        <section className="sp-section" aria-labelledby="sp-scan">
          <h2 id="sp-scan" className="sp-h2">
            <span className="sp-h2-main">Scanează voucherul</span>
          </h2>
          <div className="sp-vf" data-live={cam === 'off' ? '0' : '1'}>
            <video ref={videoRef} muted playsInline aria-label="Imagine cameră" style={{ opacity: cam === 'on' ? 1 : 0 }} />
            {cam === 'on' ? (
              <>
                <div className="sp-frame" aria-hidden>
                  <span className="sp-corner" data-c="tl" />
                  <span className="sp-corner" data-c="tr" />
                  <span className="sp-corner" data-c="bl" />
                  <span className="sp-corner" data-c="br" />
                </div>
                <p className="sp-hint map-chip" style={{ margin: 0 }}>
                  Ține QR-ul clientului în cadru.
                </p>
              </>
            ) : cam === 'starting' ? (
              <div className="sp-empty" style={{ color: 'rgba(255,255,255,0.85)' }}>
                <RefreshCw size={30} className="animate-spin" aria-hidden />
                <p style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Pornesc camera…</p>
              </div>
            ) : (
              <div className="sp-empty">
                <span
                  className="sp-empty-icon"
                  style={camError ? { color: 'var(--jam)' } : { color: 'var(--muted)' }}
                >
                  {camError ? <CameraOff size={36} aria-hidden /> : <QrCode size={36} aria-hidden />}
                </span>
                <p
                  role={camError ? 'alert' : undefined}
                  style={{ margin: 0, fontSize: 17, fontWeight: 600, lineHeight: 1.4, color: camError ? 'var(--ink)' : 'var(--body)', maxWidth: 320 }}
                >
                  {camError ?? 'Ține QR-ul clientului în cadru. Verificarea merge și fără semnal.'}
                </p>
              </div>
            )}
            {engine && (
              <span className="sp-hud map-chip">
                <span className="sp-dot" style={{ color: 'var(--clear)' }} aria-hidden />
                <span>Scanez</span>
              </span>
            )}
            <button
              type="button"
              className={`sp-btn qr-btn sp-cta ${cam === 'off' ? 'qr-btn-accent' : 'qr-btn-float'}`}
              onClick={() => (cam === 'off' ? void startCamera() : stopCamera())}
            >
              {cam === 'off' ? <Camera size={21} aria-hidden /> : <CameraOff size={21} aria-hidden />}
              {cam === 'off' ? (camError ? 'Reîncearcă camera' : 'Pornește camera') : cam === 'starting' ? 'Anulează' : 'Oprește camera'}
            </button>
          </div>

          {/* Demo panel (hidden when the server offers no demo tokens) */}
          {/* the server signs demo vouchers for bars only (food-court has none) */}
          {demoAvail !== false && place?.kind === 'bar' && (
          <DemoTape label="scanări test" className="sp-tape">
            <p className="sp-foot" style={{ margin: '0 4px 10px' }}>
              Vouchere de test semnate de server. Nu folosesc voucherele fanilor.
            </p>
            <div className="sp-demo">
              <DemoBtn icon={<CircleCheck size={20} color="var(--clear)" aria-hidden />} label="Voucher valid" onClick={() => void demoValid()} />
              <DemoBtn icon={<CircleX size={20} color="var(--jam)" aria-hidden />} label="Semnătură falsă" onClick={() => void demoTampered()} />
              <DemoBtn icon={<TriangleAlert size={20} color="var(--build)" aria-hidden />} label="Voucher alt bar" onClick={() => void demoWrongBar()} />
              <DemoBtn icon={<Ban size={20} color="var(--jam)" aria-hidden />} label="Rescanează offline" onClick={() => void demoReplay()} />
            </div>
            {demoHint && <p className="sp-foot">{demoHint}</p>}
          </DemoTape>
          )}
        </section>
        )}

        {/* ── 5. Manual Base32 code ─────────────────────────────────────── */}
        {task === 'scan' && (
        <section className="sp-section" aria-labelledby="sp-code">
          <h2 id="sp-code" className="sp-h2">
            <span className="sp-h2-main">Cod manual</span>
            <span className="sp-h2-sub">Dacă QR-ul nu se citește</span>
          </h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitCode();
            }}
          >
            <label className="sp-slots" data-locked={locked ? '1' : '0'}>
              <span className="sp-prefix font-code" aria-hidden>
                NIB-
              </span>
              {[0, 1, 2, 3].map((i) => {
                const ch = code[i];
                return (
                  <span
                    key={i}
                    className="sp-slot font-code"
                    data-ph={!code && !ch ? '1' : '0'}
                    data-next={i === Math.min(code.length, 3) ? '1' : '0'}
                    aria-hidden
                  >
                    {ch ? (
                      <span key={ch + i} className="sp-slot-char">
                        {ch}
                      </span>
                    ) : code ? (
                      ''
                    ) : (
                      '7K4M'[i]
                    )}
                  </span>
                );
              })}
              <input
                ref={codeInputRef}
                className="sp-input font-code"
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
              />
            </label>

            <div className="sp-padbar">
              <div className="seg" role="group" aria-label="Tastatură">
                <button type="button" aria-pressed={pad === '123'} onClick={() => setPad('123')}>
                  123
                </button>
                <button type="button" aria-pressed={pad === 'ABC'} onClick={() => setPad('ABC')}>
                  ABC
                </button>
              </div>
              <span className="kicker num">
                Greșite: {Math.min(recentFails, MAX_FAILS)}/{MAX_FAILS} în ultimul minut.
              </span>
            </div>

            <div className="sp-keys" data-pad={pad}>
              {(pad === '123' ? PAD_DIGITS : PAD_LETTERS).map((k) => (
                <button
                  key={k}
                  type="button"
                  className="sp-btn sp-key font-code"
                  disabled={locked || code.length >= 4}
                  onClick={() => typeKey(k)}
                >
                  {k}
                </button>
              ))}
              {pad === '123' ? (
                <>
                  <button type="button" className="sp-btn sp-key" data-fn="1" disabled={locked || !code} onClick={() => setCode('')} aria-label="Șterge tot">
                    <X size={24} aria-hidden />
                  </button>
                  <button type="button" className="sp-btn sp-key font-code" disabled={locked || code.length >= 4} onClick={() => typeKey('0')}>
                    0
                  </button>
                  <button type="button" className="sp-btn sp-key" data-fn="1" disabled={locked || !code} onClick={backspace} aria-label="Șterge ultimul caracter">
                    <Delete size={24} aria-hidden />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="sp-btn sp-key"
                  data-fn="1"
                  disabled={locked || !code}
                  onClick={backspace}
                  aria-label="Șterge ultimul caracter"
                  style={{ gridColumn: 'span 2' }}
                >
                  <Delete size={22} aria-hidden />
                </button>
              )}
            </div>

            <button
              ref={submitRef}
              type="submit"
              className="sp-btn qr-btn qr-btn-accent sp-submit"
              disabled={locked || codeBusy || code.length !== 4}
              aria-busy={codeBusy}
            >
              <Keyboard size={20} aria-hidden />
              {codeBusy ? 'Se verifică…' : 'Verifică'}
            </button>
          </form>
          <div id="sp-code-msg" aria-live="polite" style={{ marginTop: 10, minHeight: 20 }}>
            {locked ? (
              <div role="alert" className="sp-lock">
                <Lock size={20} aria-hidden />
                <span>
                  Blocat <span className="num" aria-hidden="true">{Math.ceil(lockLeftMs / 1000)} s</span> · 3 coduri greșite într-un minut
                </span>
              </div>
            ) : (
              codeMsg && (
                <p
                  style={{
                    margin: 0,
                    padding: '12px 16px',
                    borderRadius: 'var(--r-md)',
                    background: 'var(--jam-bg)',
                    fontSize: 15,
                    fontWeight: 500,
                    color: 'var(--ink)',
                    display: 'flex',
                    gap: 10,
                  }}
                >
                  <CircleX size={18} color="var(--jam)" style={{ flex: 'none', marginTop: 1 }} aria-hidden />
                  <span>{codeMsg}</span>
                </p>
              )
            )}
          </div>
        </section>
        )}

        {/* ── 6. Optional queue counter (any place, lazy-loaded; never with the scanner) ── */}
        {task === 'queue' && (
          <section className="sp-section" aria-labelledby="sp-counter">
            <h2 id="sp-counter" className="sp-h2">
              <span className="sp-h2-main">Numărător coadă</span>
              <span className="sp-h2-sub">Opțional · local pe telefon</span>
            </h2>
            <div className="group">
              <button
                type="button"
                className="sp-btn sp-row"
                aria-expanded={counterOpen}
                aria-controls="sp-counter-panel"
                onClick={toggleCounter}
              >
                <span
                  className="sp-tile"
                  style={counterOpen ? { color: 'var(--clear)' } : undefined}
                  aria-hidden
                >
                  <Camera size={19} />
                </span>
                <span className="sp-row-text">
                  <span className="sp-row-title">{counterOpen ? 'Închide numărătorul' : `Deschide pentru ${barName}`}</span>
                  <span className="sp-row-sub">
                    {counterOpen ? 'Închiderea oprește camera' : 'Cameră locală sau cifră manuală · trimiți doar după aprobare'}
                  </span>
                </span>
                {counterOpen ? <ChevronUp size={20} color="var(--muted)" aria-hidden /> : <ChevronDown size={20} color="var(--muted)" aria-hidden />}
              </button>
            </div>
            {counterOpen && (
              <div id="sp-counter-panel">
                <Suspense
                  fallback={
                    <div className="group" style={{ marginTop: 10, padding: '16px', fontSize: 14, color: 'var(--muted)' }}>
                      Se încarcă numărătorul local…
                    </div>
                  }
                >
                  <StaffCounter
                    key={bar}
                    venueId={bar}
                    venueName={barName}
                    sourceId={`staff-${radar.deviceId || 'pad'}-${bar}`.slice(0, 128)}
                    offline={offline}
                    airplane={airplane}
                    onClose={() => setCounterOpen(false)}
                  />
                </Suspense>
              </div>
            )}
          </section>
        )}

        {/* ── 7. Recent redemptions ─────────────────────────────────────── */}
        {task === 'scan' && (
        <section className="sp-section" aria-labelledby="sp-recent">
          <h2 id="sp-recent" className="sp-h2">
            <span className="sp-h2-main">Folosite recent</span>
            <span className="sp-h2-sub">{barName}</span>
          </h2>
          {recent.length === 0 ? (
            <div className="group" style={{ padding: '18px 16px', fontSize: 15, color: 'var(--muted)' }}>
              Niciun voucher folosit încă aici.
            </div>
          ) : (
            <ul className="group" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {recent.map((r) => (
                <li key={r.key} className="sp-tx">
                  <span className="sp-tile" aria-hidden>
                    {r.method === 'cod' ? <Keyboard size={18} /> : <QrCode size={18} />}
                  </span>
                  <span className="sp-row-text">
                    <span className="sp-row-title" style={{ fontSize: 16 }}>
                      {r.method === 'cod' ? 'Cod' : 'QR'}
                      <span className="num" style={{ fontWeight: 500, color: 'var(--muted)' }}>
                        {' '}
                        · {fmtClock(r.at)}
                        {r.code && (
                          <>
                            {' '}· <span style={{ whiteSpace: 'nowrap' }}>{r.code}</span>
                          </>
                        )}
                      </span>
                    </span>
                    <SyncTag sync={r.sync} reason={r.reason} />
                  </span>
                  <span className="sp-tx-amt num">−{r.discountPct}%</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        )}
      </div>

      {/* ── 6. Floating dock: service status, on the Coadă page ─────────── */}
      {task === 'queue' && (
      <div className="sp-dock surface-sheet">
        {statusMsg && (
          <p
            role="status"
            style={{ margin: '2px 8px 8px', fontSize: 13, fontWeight: 600, color: 'var(--build)', display: 'flex', gap: 6, alignItems: 'center' }}
          >
            <CloudOff size={15} style={{ flex: 'none' }} aria-hidden /> {statusMsg}
          </p>
        )}
        <StaffPauseControl bar={bar} venue={venue} now={now} skewMs={clockSkewRef.current?.skewMs ?? 0} offline={offline} />
      </div>
      )}

      {/* ── 4. Full-screen verdict ─────────────────────────────────────── */}
      {flash && <FlashOverlay flash={flash} onClose={closeFlash} />}
    </div>
  );
}

// ── Pieces ──────────────────────────────────────────────────────────────────

function ConnBadge({ offline, airplane, netOnline }: { offline: boolean; airplane: boolean; netOnline: boolean }) {
  const label = airplane ? 'Mod avion · demo' : !netOnline ? 'Fără rețea' : offline ? 'Server offline' : 'Online';
  return (
    <span role="status" className="sp-conn map-chip" style={{ color: offline ? 'var(--build)' : 'var(--clear)' }}>
      <span className="sp-dot" aria-hidden />
      <span style={{ color: 'var(--ink)' }}>{label}</span>
      {offline ? <WifiOff size={16} aria-hidden /> : <Wifi size={16} aria-hidden />}
    </span>
  );
}

function Stat({ value, label, note, icon, big }: { value: number; label: string; note?: string; icon?: ReactNode; big?: boolean }) {
  return (
    <div>
      <div className="text-display num" style={{ fontSize: big ? 56 : 36 }}>
        {value}
      </div>
      <div style={{ marginTop: 8, fontSize: 13, fontWeight: 500, color: 'var(--body)', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
        {icon}
        <span>{label}</span>
        {note && <span style={{ color: 'var(--muted)' }}>· {note}</span>}
      </div>
    </div>
  );
}

function DemoBtn({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" className="sp-btn qr-btn qr-btn-quiet" onClick={onClick}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

type SyncState = 'ok' | 'queued' | 'rejected' | 'conflict' | 'review';

function toSyncState(st: ScanSyncStatus): SyncState {
  return st === 'accepted' || st === 'duplicate' ? 'ok' : st === 'pending' ? 'queued' : st;
}

function SyncTag({ sync, reason }: { sync: SyncState; reason?: string }) {
  const cfg =
    sync === 'ok'
      ? { icon: <Check size={13} strokeWidth={3} aria-hidden />, text: 'Acceptat de server', color: 'var(--clear)' }
      : sync === 'queued'
        ? {
            icon: <CloudOff size={13} aria-hidden />,
            text: !reason
              ? 'În coadă · netrimis'
              : AUTH_ERRORS.has(reason)
                ? 'În coadă · autentifică-te din nou'
                : reason === 'STORE_UNAVAILABLE'
                  ? 'În coadă · server indisponibil'
                  : reason === 'NETWORK'
                    ? 'În coadă · fără semnal'
                  : `În coadă · ${reason}`,
            color: 'var(--build)',
          }
        : sync === 'review'
          ? { icon: <TriangleAlert size={13} aria-hidden />, text: `De verificat · ${reviewLabel(reason)}`, color: 'var(--build)' }
        : sync === 'conflict'
          ? { icon: <TriangleAlert size={13} aria-hidden />, text: 'Conflict · folosit deja', color: 'var(--jam)' }
          : { icon: <CircleX size={13} aria-hidden />, text: reason ? `Respins de server · ${reason}` : 'Respins de server', color: 'var(--jam)' };
  return (
    <span title={reason} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 600, color: cfg.color, whiteSpace: 'nowrap', minWidth: 0, maxWidth: '100%' }}>
      {cfg.icon}
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{cfg.text}</span>
    </span>
  );
}

function FlashOverlay({ flash, onClose }: { flash: Flash; onClose: () => void }) {
  const tone = FLASH_TONE[flash.kind];
  const vars: VarStyle = { '--sp-c': tone.c, '--sp-tint': tone.tint, '--sp-fill': tone.fill };
  const rows: Array<[string, string]> = [];
  // QR codes are checked on this phone with no network; manual codes are always looked up by the server.
  const checkedBy = flash.serverChecked ? 'de server' : 'pe telefon, offline';
  if (flash.kind === 'ok') {
    if (flash.sponsor) rows.push(['Sponsor', flash.sponsor]);
  } else if (flash.venueName && flash.kind === 'wrongbar') {
    rows.push(['Loc corect', flash.venueName]);
  }
  rows.push(['Verificare', checkedBy]);
  rows.push(['Metodă', flash.method === 'cod' ? 'Cod manual' : 'QR']);

  return (
    <div
      className="sp-flash"
      role="alertdialog"
      aria-modal="true"
      aria-label={`${flash.word}. ${flash.reason}`}
      onClick={onClose}
      style={vars}
    >
      <div className="sp-flash-card">
        <span className="sp-flash-icon">
          <FlashIcon kind={flash.kind} size={56} />
        </span>
        <div className="sp-flash-word" style={{ fontSize: flash.word.length > 8 ? 36 : 44 }}>
          {flash.word}
        </div>
        {flash.kind === 'ok' && flash.discountPct != null && <div className="sp-flash-amt text-display num">−{flash.discountPct}%</div>}
        <p className="sp-flash-reason">{flash.reason}</p>

        <dl className="sp-flash-dl">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt style={{ fontWeight: 500, color: 'var(--muted)' }}>{k}</dt>
              <dd className="num" style={{ margin: 0, fontWeight: 600, textAlign: 'right', color: 'var(--ink)' }}>
                {v}
              </dd>
            </div>
          ))}
        </dl>

        <button
          type="button"
          className="sp-btn qr-btn qr-btn-primary sp-flash-next"
          autoFocus
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        >
          Următorul client
        </button>
      </div>
    </div>
  );
}
