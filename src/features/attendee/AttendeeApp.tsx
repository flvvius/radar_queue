import { claimReason } from './RallyApproval';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  Droplets,
  EyeOff,
  List,
  Map as MapIcon,
  MapPin,
  MessageCircle,
  Settings,
  ShieldCheck,
  Ticket,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import type { SquadGroup, VenueKind, VenueLiveState } from '@/engine/types';
import { VENUE_BY_ID, isMinorForAlcohol, servesAlcohol, walkMetersBetween } from '@/engine/nibiru-venues';
import { fetchDemoPosterPath } from './demo-poster';
import { displayWait, FAN_ZONES, formatAge, ronFor, voucherPhase, zoneCentroid, zoneOfVenue } from './fan-format';
import { placeLabel, zoneText } from '@/engine/place-label';
import { flashTitle } from './flash-text';
import { useTripReminderWatch } from './trip-reminder';
import { affectedPassText } from '@/engine/venue-health';
import { useRadar } from '@/lib/radar-client';
import {
  detectHostContext,
  postToHost,
  registerNibiruHostHooks,
  type HostAgeBand,
  type HostContext,
} from '@/lib/host-bridge';
import { NibiruMap2D, type SquadZoneBadge, type UserLocation } from './NibiruMap2D';
import { resolveUserZoneId, userLocationFor } from './user-location';
import { simBadSignalSinceMs, useSimBadSignal } from './sim-signal';
import { applyOfflineFallbackToSnapshot } from '@/engine/offline-forecast';
import { WalkNavCard } from './WalkNavCard';
import { VenueBottomSheet } from './VenueBottomSheet';
import { QueueListTab, type CoziView } from './QueueListTab';
import { mapFilterOf } from './map-filter';
import { checkinHistoryState, checkinOriginOf, homePath, initialSection, isEmbeddedHost, withSimulatorFlag } from './attendee-navigation';
import { ALREADY_THERE_M } from './map-route';
import './embedded-nav.css';
import { FanChat } from './FanChat';
import { VoucherPassTab } from './VoucherPassTab';
import { FlashActivationCard } from './FlashActivationCard';
import { useFlashAlert } from './use-flash-alert';
import { activePassOf, isActivePass } from '@/engine/active-pass';
import { SquadTab } from './SquadTab';
import { SocialPanel, SocialSwitch, type SocialSection } from './SocialPanel';
import { getNotificationHistory, recordNotification, useNotificationHistory } from './notification-history';
import { toast as sonnerToast } from 'sonner';
import { Toaster } from '@/components/ui/sonner';
import { SettingsTab } from './SettingsTab';
import { OfflineReadinessBanner } from '@/components/OfflineReadinessBanner';
import { CheckinLanding } from './CheckinLanding';
import {
  SquadActivity,
  clearSquadLocalState,
  isExplicitCheckinSource,
  isMemberLocationKnown,
} from './SquadActivity';
import { fanText, getFanPrefs, useFanPrefs } from '@/lib/fan-prefs';

/** Text for event handlers: reads the language at the moment the alert shows. */
const tr = (ro: string, en: string) => fanText(getFanPrefs()).L(ro, en);
/** A held pass's name in English: a flash title («Degustare gratuită · …») or a plain bar name. */
const heldPassNameEn = (name: string) => {
  const flash = flashTitle(name, fanText({ ...getFanPrefs(), locale: 'en' }));
  return flash !== name ? flash : placeLabel(name, 'en');
};

type Tab = 'map' | 'queues' | 'vouchers' | 'squad' | 'settings';

const TABS: Array<{ id: Tab; label: string; en: string; Icon: typeof MapIcon }> = [
  { id: 'map', label: 'Hartă', en: 'Map', Icon: MapIcon },
  { id: 'queues', label: 'Cozi', en: 'Queues', Icon: List },
  { id: 'vouchers', label: 'Vouchere', en: 'Vouchers', Icon: Ticket },
  { id: 'squad', label: 'Social', en: 'Social', Icon: Users },
  { id: 'settings', label: 'Setări', en: 'Settings', Icon: Settings },
];

/** Height of Radar's section switcher inside the festival app. */
const SECTIONS_H = 48;

const SQUAD_KEY = 'qr_my_squad_id';
const ZONE_KEY = 'qr_last_zone_v2';
/** Shared with SquadTab's one-tap age self-declaration (session only). */
const AGE_KEY = 'qr_law190_age_attest';
/** A remembered location goes stale fast at a festival; after this the fan is back near the Arena. */
const ZONE_TTL_MS = 20 * 60 * 1000;
const APP_VERSION = '1.0.0';

function readLs(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeLs(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

function readZone(): string | null {
  const raw = readLs(ZONE_KEY);
  if (!raw) return null;
  try {
    const { zoneId, ts } = JSON.parse(raw) as { zoneId?: string; ts?: number };
    if (!zoneId || !ts || Date.now() - ts > ZONE_TTL_MS || !VENUE_BY_ID[zoneId]) return null;
    return zoneId;
  } catch {
    return null;
  }
}

function parseZonePath(pathname: string): string | null {
  const m = /^\/z\/([^/?#]+)/.exec(pathname);
  return m ? decodeURIComponent(m[1]) : null;
}

const INSTALL_HINT_KEY = 'qr_install_hint_dismissed';

/** iPhone/iPad Safari tab (not the Home Screen app): Safari's bars stay on screen there. */
function isIosSafariTab(): boolean {
  try {
    const nav = navigator as Navigator & { standalone?: boolean };
    if (nav.standalone !== false) return false; // undefined off iOS, true when installed
    return !window.matchMedia('(display-mode: standalone)').matches;
  } catch {
    return false;
  }
}

/** Nearest water point that is open and has a reading; null when none can be advertised. */
function nearestWaterId(fromZoneId: string | null, live: Record<string, VenueLiveState | undefined>): string | null {
  const from = fromZoneId ?? 'bar-nord';
  const usable = ['water-sud', 'water-center'].filter((id) => {
    const st = live[id];
    return !!st && st.opStatus === 'open' && st.severity !== 'paused' && st.severity !== 'outage';
  });
  return usable.sort((a, b) => walkMetersBetween(from, a) - walkMetersBetween(from, b))[0] ?? null;
}

const LAYOUT_CSS = `
/* Pulling down at the top of a fan list should not refresh the app. */
html { overscroll-behavior-y: none; }
.qa-root { position: fixed; inset: 0; display: flex; justify-content: center; overflow: hidden; background: var(--bg); }
.qa-col {
  --head-h: calc(env(safe-area-inset-top) + 4px);
  --dock-h: calc(env(safe-area-inset-bottom) + 50px);
  position: relative; width: 100%; max-width: 440px; height: 100%; overflow: hidden; color: var(--ink); background: var(--bg);
}
@media (min-width: 520px) {
  .qa-col { margin: 16px 0; height: calc(100% - 32px); border-radius: 28px; box-shadow: inset 0 0 0 1px var(--rule-strong); }
}
.qa-root[data-edge="1"] .qa-col { max-width: none; margin: 0; height: 100%; border-radius: 0; box-shadow: none; }
.qa-main { position: absolute; inset: 0; overflow: hidden; }

/* No app header: the content starts under the status bar. Only state that needs action floats on top. */
.qa-top { position: absolute; z-index: 15; top: 0; left: 0; right: 0; display: flex; flex-direction: column; pointer-events: none; }
.qa-top > * { pointer-events: auto; }
.qa-hud { position: absolute; z-index: 15; top: calc(var(--head-h) + 4px); left: 12px; right: 12px; display: flex; align-items: center;
  gap: 8px; pointer-events: none; }
.qa-hud > * { pointer-events: auto; }
.qa-chip { display: inline-flex; align-items: center; gap: 6px; min-width: 0; height: 44px; min-height: 44px; padding: 0 14px;
  border-radius: var(--r-sm); font-size: 13px; font-weight: 600; white-space: nowrap; }
.qa-chip > span { overflow: hidden; text-overflow: ellipsis; }
.qa-hint { height: 44px; padding: 2px 2px 2px 12px; white-space: normal; font-size: 12px; line-height: 1.25; font-weight: 500; color: var(--body);
  box-shadow: inset 0 0 0 1px var(--rule-strong); }
/* At most two lines so the hud stays 44px tall and never runs into the queue picker below it. */
.qa-hint > span { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; }
.qa-round { width: 44px; height: 44px; min-height: 44px; padding: 0; flex-shrink: 0; margin-left: auto; border-radius: 50%; }
/* Status bar band so page content never scrolls under the clock. */
.qa-statusbar { position: fixed; z-index: 14; top: 0; left: 0; right: 0; height: env(safe-area-inset-top); background: var(--bg); pointer-events: none; }

/* Docked tab bar, iOS height (49pt): labels always shown, a 2px bar marks the selected tab. */
.qa-dock { position: absolute; z-index: 16; left: 0; right: 0; bottom: 0; height: var(--dock-h);
  padding-bottom: env(safe-area-inset-bottom); background: var(--bg); box-shadow: inset 0 1px 0 var(--rule); }
.qa-tabs { height: 50px; display: grid; grid-template-columns: repeat(5, 1fr); }
.qa-tab { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
  border: 0; background: transparent; color: var(--muted); font: 600 12px/1 var(--sans); letter-spacing: 0;
  cursor: pointer; transition: color 120ms ease; }
.qa-tab::before { content: ""; position: absolute; top: 0; left: 50%; width: 28px; height: 2px; margin-left: -14px;
  border-radius: 0 0 2px 2px; background: transparent; transition: background-color 120ms ease; }
.qa-tab[aria-current="page"] { color: var(--ink); }
.qa-tab[aria-current="page"]::before { background: var(--ink); }
.qa-tab:active { background: var(--fill-2); }
.qa-tab-count { position: absolute; top: 4px; left: calc(50% + 6px); min-width: 17px; height: 17px; padding: 0 5px; border-radius: 9px;
  display: grid; place-items: center; background: var(--accent); color: var(--accent-ink); font: 700 12px/1 var(--sans);
  font-variant-numeric: tabular-nums; box-shadow: 0 0 0 2px var(--bg); }

.qa-toast { width: 100%; display: flex; align-items: stretch;
  border-radius: var(--r-md); box-shadow: inset 0 0 0 1px var(--rule-strong), var(--lift); }

/*
 * Phones: list screens scroll the page itself, not an inner box. Safari only shrinks its
 * address bar and toolbar when the document scrolls, so this gives the screen back.
 * The map stays a fixed full-screen canvas.
 */
@media (max-width: 519px) {
  .qa-root[data-flow="doc"] { position: relative; inset: auto; display: block; min-height: 100%; overflow: visible; }
  .qa-root[data-flow="doc"] .qa-col { height: auto; min-height: 100dvh; overflow: visible; }
  .qa-root[data-flow="doc"] .qa-main { position: relative; inset: auto; overflow: visible; }
  .qa-root[data-flow="doc"] .qa-scroll { position: relative !important; inset: auto !important; overflow: visible !important;
    min-height: 100dvh; }
  .qa-root[data-flow="doc"] .qa-top,
  .qa-root[data-flow="doc"] .qa-hud,
  .qa-root[data-flow="doc"] .qa-dock { position: fixed; }
}
`;

/** Attendee PWA: map, queues, voucher pass, squad, plus /z/:zoneId poster check-ins. */
/** postClaim throws `HTTP 429` / `HTTP 5xx` when the server answered but is busy or failing. */
function serverBusy(err: unknown): boolean {
  return err instanceof Error && /^HTTP (429|5\d\d)$/.test(err.message);
}

export default function AttendeeApp() {
  const t = useFanPrefs();
  const radar = useRadar();
  // Screen readers and hyphenation follow the fan's language.
  useEffect(() => {
    document.documentElement.lang = t.locale;
  }, [t.locale]);
  const {
    state: radarState,
    isOnline: radarOnline,
    offlineAgeSec: radarOfflineAgeSec,
    pendingOutboxCount,
    deviceId,
    myVouchers,
    activeToast,
    dismissToast,
    theme,
    toggleTheme,
    setBrand,
  } = radar;

  // "Semnal slab" (Setări): this phone acts offline from the moment it is on. Waits come from the
  // view it had then, aged by the same offline forecast the real offline path uses; claims stay blocked.
  const simBad = useSimBadSignal();
  const simSince = simBad ? simBadSignalSinceMs() : 0;
  const simFrozenRef = useRef<{ since: number; state: typeof radarState } | null>(null);
  if (!simBad) simFrozenRef.current = null;
  else if (!simFrozenRef.current || simFrozenRef.current.since !== simSince || !simFrozenRef.current.state)
    simFrozenRef.current = { since: simSince, state: radarState };
  const simFrozen = simFrozenRef.current?.state ?? null;
  const simAgeSec = simBad ? Math.max(0, Math.floor((Date.now() - simSince) / 1000)) : 0;
  // The projection moves in 15 s steps (#79): rebuilt every 15 s, not on every 1 s snapshot.
  const simForecastAgeSec = Math.floor(simAgeSec / 15) * 15;
  const liveState = simBad ? null : radarState;
  const state = useMemo(
    () => (simBad && simFrozen ? applyOfflineFallbackToSnapshot(simFrozen, simForecastAgeSec) : liveState),
    [simBad, simFrozen, liveState, simForecastAgeSec],
  );
  const isOnline = radarOnline && !simBad;
  const offlineAgeSec = simBad ? Math.max(radarOfflineAgeSec, simAgeSec) : radarOfflineAgeSec;

  // First visit with no cached view: after a few seconds say why the map is not there yet
  const [slowBoot, setSlowBoot] = useState(false);
  const hasState = !!state;
  useEffect(() => {
    if (hasState) return;
    const t = window.setTimeout(() => setSlowBoot(true), 6000);
    return () => window.clearTimeout(t);
  }, [hasState]);

  // ---- Routing (own pathname handling; App only decides "attendee") ----
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [search, setSearch] = useState(() => window.location.search);
  /** Section a poster check-in was opened from inside the app (kept in history.state, so it survives a reload). */
  const [checkinFrom, setCheckinFrom] = useState<Tab | null>(() => checkinOriginOf(window.history.state));
  /** The poster entry this page pushed itself: leaving it goes Back instead of stacking another entry. */
  const pushedCheckinRef = useRef<string | null>(null);
  useEffect(() => {
    const onPop = () => {
      setConfirmedCheckin(null);
      setCheckinFrom(checkinOriginOf(window.history.state));
      setPathname(window.location.pathname);
      setSearch(window.location.search);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((to: string, historyState: Record<string, string> | null = null) => {
    window.history.pushState(historyState, '', to);
    const u = new URL(to, window.location.origin);
    setCheckinFrom(checkinOriginOf(historyState));
    setPathname(u.pathname);
    setSearch(u.search);
  }, []);
  const zonePath = parseZonePath(pathname);
  const params = useMemo(() => new URLSearchParams(search), [search]);

  // ---- Host context ----
  const [hostContext, setHostContext] = useState<HostContext>(() => detectHostContext());
  // Inside the festival app (WebView or the /bridge simulator) the host draws the header and the one
  // bottom bar. Read from the host context, not the URL, so a poster link inside the app stays embedded.
  const edgeToEdge = isEmbeddedHost(hostContext.mode);
  // Inside the Beach, Please! app the module wears the festival's look.
  useEffect(() => {
    if (hostContext.hostApp === 'beach-please') setBrand('beach-please');
  }, [hostContext.hostApp, setBrand]);

  // ---- UI state ----
  const initialJoin = useRef(new URLSearchParams(window.location.search).get('join') ?? '');
  const [tab, setTab] = useState<Tab>(() => initialSection(window.location.search, window.history.state));
  // ?tab= / ?join= are read once above: drop them from the address, or every reload (iOS reloads
  // closed tabs) reopens that tab with the old invite code over wherever the fan was.
  useEffect(() => {
    const u = new URL(window.location.href);
    if (!u.searchParams.has('tab') && !u.searchParams.has('join')) return;
    u.searchParams.delete('tab');
    u.searchParams.delete('join');
    window.history.replaceState(window.history.state, '', `${u.pathname}${u.search}${u.hash}`);
    setSearch(u.search);
  }, []);
  useEffect(() => {
    // Keep poster entries intact and avoid adding Back steps for tab changes.
    if (zonePath || window.history.state?.qrSection === tab) return;
    window.history.replaceState({ ...window.history.state, qrSection: tab }, '');
  }, [tab, zonePath]);
  const [selectedVenueId, setSelectedVenueId] = useState<string | null>(null);
  /** A map-only vendor the Cozi tab asked the map to open. */
  const [focusPlaceId, setFocusPlaceId] = useState<string | null>(null);
  /** Bumps on every venue tap, so tapping the already-selected pin reopens a collapsed sheet. */
  const [selectNonce, setSelectNonce] = useState(0);
  const [chatOpen, setChatOpen] = useState(false);
  const [routeTargetVenueId, setRouteTargetVenueId] = useState<string | null>(null);
  const [rallyVenueId, setRallyVenueId] = useState<string | null>(null);
  const [category, setCategory] = useState<'all' | VenueKind>('all');
  // Every chip picked in Cozi (Coffee, Rides, Activations…, several at once); the map applies them too.
  const [coziFilters, setCoziFilters] = useState<CoziView['filters']>([]);
  const mapFilter = useMemo(() => mapFilterOf(category, coziFilters), [category, coziFilters]);
  const [claiming, setClaiming] = useState(false);
  const [notice, setNotice] = useState<{ id: string; title: string; body: string; venueId?: string; tab?: Tab } | null>(
    null,
  );
  const [userZoneId, setUserZoneId] = useState<string | null>(
    () => hostContext.injectedZoneId ?? readZone(),
  );
  const [selfAge, setSelfAge] = useState<'16+' | 'under16' | null>(() => {
    try {
      // Kept across launches, like the squad itself: an installed PWA starts a new session each time.
      const v = localStorage.getItem(AGE_KEY) ?? sessionStorage.getItem(AGE_KEY);
      return v === '16+' || v === 'under16' ? v : null;
    } catch {
      return null;
    }
  });
  const [sheetPx, setSheetPx] = useState(96);
  /** Recommended bar whose walk the map previews while the sheet is expanded. */
  const [previewVenueId, setPreviewVenueId] = useState<string | null>(null);
  const [mySquadId, setMySquadId] = useState<string | null>(() => readLs(SQUAD_KEY));
  const [confirmedCheckin, setConfirmedCheckin] = useState<{
    key: string;
    shareSquadId: string | null;
  } | null>(null);

  const setZone = useCallback((zoneId: string) => {
    if (!VENUE_BY_ID[zoneId]) return;
    setUserZoneId(zoneId);
    writeLs(ZONE_KEY, JSON.stringify({ zoneId, ts: Date.now() }));
  }, []);

  const live = state?.venues ?? {};
  const activeCampaign = state?.activeCampaign ?? null;
  const heatFirst = Boolean(state?.heatwaveActive && (state?.ambientTempC ?? 0) > 30);

  // Server time adjusted to keep advancing offline (including across cached reloads via offlineAgeSec).
  const rawServerTimeMs = state?.serverTimeMs ?? 0;
  const serverClockAnchorRef = useRef<{ serverMs: number; clientMs: number; baseAgeSec: number } | null>(null);
  if (rawServerTimeMs > 0) {
    if (
      !serverClockAnchorRef.current ||
      serverClockAnchorRef.current.serverMs !== rawServerTimeMs ||
      offlineAgeSec < serverClockAnchorRef.current.baseAgeSec
    ) {
      serverClockAnchorRef.current = {
        serverMs: rawServerTimeMs,
        clientMs: Date.now(),
        baseAgeSec: offlineAgeSec,
      };
    }
  }
  const adjustedServerTimeMs = useMemo(() => {
    if (rawServerTimeMs <= 0) return 0;
    const anchor = serverClockAnchorRef.current;
    const elapsedFromOfflineAgeMs = Math.max(0, offlineAgeSec) * 1000;
    if (!anchor) return rawServerTimeMs + elapsedFromOfflineAgeMs;
    const elapsedFromWallMs =
      Math.max(0, Date.now() - anchor.clientMs) + Math.max(0, anchor.baseAgeSec) * 1000;
    return rawServerTimeMs + Math.max(elapsedFromOfflineAgeMs, elapsedFromWallMs);
  }, [rawServerTimeMs, offlineAgeSec]);
  const effectiveNowMs = adjustedServerTimeMs > 0 ? adjustedServerTimeMs : Date.now();

  // ---- My squad (ephemeral, wiped at 06:00) ----
  const mySquad: SquadGroup | null = useMemo(() => {
    if (!state) return null;
    const byId = mySquadId ? state.squads[mySquadId] : undefined;
    const byIdMember = byId && byId.members.some((m) => m.memberId === deviceId) ? byId : undefined;
    const found =
      byIdMember ?? Object.values(state.squads).find((sq) => sq.members.some((m) => m.memberId === deviceId));
    if (!found || found.expiresAtMs <= effectiveNowMs) return null;
    return found;
  }, [state, mySquadId, deviceId, effectiveNowMs]);

  useEffect(() => {
    // Squad expired or left elsewhere: drop the local pointer and cached activity state too.
    if (state && mySquadId && !mySquad) {
      clearSquadLocalState(mySquadId);
      setMySquadId(null);
      writeLs(SQUAD_KEY, null);
    }
  }, [state, mySquadId, mySquad]);

  // 16+: the host app's age band inside the festival app, or a one-tap self-declaration in the plain PWA.
  const squadAllowed =
    hostContext.ageBand === '16+' || hostContext.ageBand === '16-17' || (hostContext.ageBand === 'unknown' && selfAge === '16+');
  const onAgeAttest = useCallback((band: '16+' | 'under16') => setSelfAge(band), []);
  // The band every claim uses: the host's, or in the plain PWA a fan who said «under 16» in Social
  // (without it, «unknown» let them claim bar vouchers).
  const ageBand: HostAgeBand = hostContext.ageBand === 'unknown' && selfAge === 'under16' ? 'under16' : hostContext.ageBand;
  const passHostContext = useMemo(() => (ageBand === hostContext.ageBand ? hostContext : { ...hostContext, ageBand }), [hostContext, ageBand]);
  const activeSquad = squadAllowed ? mySquad : null;

  // Friends are shown per Zone (several Venues), never per exact bar.
  // Exclude checkedInAtMs === 0, check-ins older than 30 min, unknown / non-explicit sources, and expired squads.
  const squadZoneBadges: SquadZoneBadge[] = useMemo(() => {
    if (!activeSquad || activeSquad.expiresAtMs <= effectiveNowMs) return [];
    const byZone = new Map<string, SquadZoneBadge>();
    for (const m of activeSquad.members) {
      if (m.memberId === deviceId) continue;
      if (!isExplicitCheckinSource(m.source)) continue;
      if (!isMemberLocationKnown(m, effectiveNowMs)) continue;
      const zone = zoneOfVenue(m.lastZoneId);
      if (!zone) continue;
      const secAgo = Math.max(0, Math.floor((effectiveNowMs - m.checkedInAtMs) / 1000));
      const cur = byZone.get(zone.id);
      const initial = (m.displayName.trim()[0] ?? '?').toUpperCase();
      if (cur) {
        cur.memberCount += 1;
        cur.memberInitials.push(initial);
        cur.freshestSecAgo = Math.min(cur.freshestSecAgo, secAgo);
      } else {
        const c = zoneCentroid(zone);
        byZone.set(zone.id, {
          zoneId: zone.id,
          zoneName: zone.name,
          memberCount: 1,
          memberInitials: [initial],
          freshestSecAgo: secAgo,
          svgX: c.svgX,
          svgY: c.svgY,
          focusVenueId: zone.venueIds.find((id) => VENUE_BY_ID[id]?.kind !== 'stage') ?? zone.venueIds[0],
        });
      }
    }
    return [...byZone.values()];
  }, [activeSquad, deviceId, effectiveNowMs]);

  // Dot and distances share one zone (see user-location.ts).
  const userLocation: UserLocation = useMemo(() => userLocationFor(userZoneId), [userZoneId]);

  // ---- Actions ----
  const showNotice = useCallback((title: string, body: string, venueId?: string) => {
    setNotice({ id: `${Date.now()}`, title, body, venueId });
  }, []);
  // The trip planner's «tell me when to leave» still fires after the fan closed the planner.
  useTripReminderWatch(() =>
    showNotice(
      tr('E timpul să pleci', 'Time to go'),
      tr('Piesa s-a terminat. Verifică în Cozi ora de plecare înainte să pornești.', 'The song is over. Check the leave time in Queues before you set off.'),
    ),
  );

  // One active pass per fan (src/engine/active-pass.ts): while one is live, other offers, prompts
  // and alerts stay hidden on every tab; routes and queue browsing stay. Simulated demo passes don't count.
  const localActivePass = useMemo(() => activePassOf(myVouchers, effectiveNowMs) ?? null, [myVouchers, effectiveNowMs]);
  // a flash activation starting near the fan: one notice on any tab (+ host push request)
  const serverActivePass = useFlashAlert({ zoneId: userZoneId, isOnline, hasActivePass: !!localActivePass, onAlert: showNotice });
  const heldPass = useMemo(() => {
    if (localActivePass) return localActivePass;
    // the phone's own Voucher list is fresher than the poll for its own Vouchers (e.g. just redeemed)
    if (!serverActivePass || myVouchers.some((v) => v.voucherId === serverActivePass.voucherId)) return null;
    return isActivePass(serverActivePass, effectiveNowMs) ? serverActivePass : null;
  }, [localActivePass, serverActivePass, myVouchers, effectiveNowMs]);
  const offerCampaign = heldPass ? null : activeCampaign;
  const showHeldPass = useCallback(() => {
    if (!heldPass) return false;
    showNotice(
      tr('Ai deja un voucher activ', 'You already have an active voucher'),
      tr(
        // the title already says it: the body names the pass and what to do
        `${heldPass.venueName} · cod ${heldPass.shortCode}. Folosește-l sau lasă-l să expire, apoi poți lua altul.`,
        `${heldPassNameEn(heldPass.venueName)} · code ${heldPass.shortCode}. Use it or let it expire, then you can take another.`,
      ),
      heldPass.venueId,
    );
    setTab('vouchers');
    return true;
  }, [heldPass, showNotice]);

  // A started walk (Start drum) is reported by WalkNavCard. Browsing never ends it; it only drops a
  // route preview nobody started. Reset when the walk stops, arrives or the card unmounts.
  const walkingRef = useRef(false);
  const onWalkingChange = useCallback((walking: boolean) => {
    walkingRef.current = walking;
  }, []);
  /** Drop the route preview unless a walk is running (or it already points at `keepId`). */
  const dropPreview = useCallback(
    (keepId: string | null) => (cur: string | null) => (cur && cur !== keepId && !walkingRef.current ? null : cur),
    [],
  );

  // Read at tap time, so selectVenue (and the map's memoised backdrop under it) stays stable across live ticks.
  const liveRef = useRef(live);
  liveRef.current = live;
  const selectVenue = useCallback(
    (venueId: string) => {
      const v = VENUE_BY_ID[venueId];
      if (!v) return;
      // An ordinary browse to another venue must not keep showing the old route preview.
      setRouteTargetVenueId(dropPreview(venueId));
      setFocusPlaceId(null);
      setSelectedVenueId(venueId);
      setSelectNonce((n) => n + 1);
      setTab('map');
      postToHost({
        type: 'selection',
        payload: {
          featureId: v.id,
          name: v.name,
          waitMin: displayWait(liveRef.current[v.id]),
          category: v.kind,
        },
      });
    },
    [dropPreview],
  );

  const selectPlace = useCallback((placeId: string) => {
    // A place has its own route on the map: no venue preview alongside it.
    setRouteTargetVenueId(dropPreview(null));
    setSelectedVenueId(null);
    setFocusPlaceId(placeId);
    setTab('map');
  }, [dropPreview]);
  const clearFocusPlace = useCallback(() => setFocusPlaceId(null), []);

  // Route preview (sheet, redirect, chat, vouchers, planner). `fromZoneId` is the planner's start zone,
  // the same zone the map measures from; no location is set here and the live walk stays a separate tap.
  const routeOnly = useCallback(
    (venueId: string, fromZoneId?: string) => {
      if (!VENUE_BY_ID[venueId]) return;
      const from = resolveUserZoneId(fromZoneId ?? userZoneId);
      const meters = walkMetersBetween(from, venueId);
      if (meters < ALREADY_THERE_M) {
        // Already there: show the place, no zero-length route (a running walk keeps going).
        setRouteTargetVenueId(dropPreview(null));
        selectVenue(venueId);
        return;
      }
      setFocusPlaceId(null);
      setRouteTargetVenueId(venueId);
      setSelectedVenueId(venueId);
      setSelectNonce((n) => n + 1);
      setTab('map');
      postToHost({
        type: 'route-request',
        payload: {
          fromZoneId: userZoneId,
          toFeatureId: venueId,
          walkMeters: meters,
          walkMin: Math.max(1, Math.round(meters / 75)),
        },
      });
    },
    [userZoneId, selectVenue, dropPreview],
  );
  const clearRoute = useCallback(() => setRouteTargetVenueId(null), []);

  const claim = useCallback(
    async (venueId?: string) => {
      if (ageBand === 'under16') {
        showNotice(tr('Indisponibil', 'Unavailable'), tr('Voucherele pentru baruri nu sunt disponibile sub 16 ani.', 'Bar vouchers are not available under 16.'));
        return;
      }
      // 16-17: no voucher where alcohol is served, but the free route still works
      if (isMinorForAlcohol(ageBand) && (venueId ? servesAlcohol(venueId) : true)) {
        showNotice(tr('Doar 18+', '18+ only'), claimReason('AGE_GATE_18', getFanPrefs().locale) ?? '', venueId);
        if (venueId) routeOnly(venueId);
        return;
      }
      if (showHeldPass()) return;
      if (!isOnline) {
        showNotice(
          tr('Fără conexiune', 'No connection'),
          tr('Conectează-te ca să revendici. Revendicarea are nevoie de rețea; harta rămâne disponibilă.', 'Go online to claim. Claiming needs a connection; the map still works.'),
        );
        return;
      }
      setClaiming(true);
      try {
        const res = await radar.claimVoucher(venueId, ageBand);
        if (res.ok && res.voucher) {
          const v = res.voucher;
          postToHost({
            type: 'qr:voucher-claimed',
            payload: {
              voucherId: v.voucherId,
              venueId: v.venueId,
              discountPct: v.discountPct,
              expiresAtSec: v.expiresAtSec,
              partySize: v.partySize,
            },
          });
          setRouteTargetVenueId(v.venueId);
          setTab('vouchers');
        } else {
          showNotice(
            tr('Nu am putut revendica voucherul', 'Could not claim the voucher'),
            claimReason(res.reason, getFanPrefs().locale) ?? tr('Încearcă din nou sau alege alt bar.', 'Try again or pick another bar.'),
          );
        }
      } catch (err) {
        if (serverBusy(err)) showNotice(tr('Serverul e ocupat', 'Server busy'), tr('Nu s-a revendicat nimic. Reîncearcă în câteva secunde.', 'Nothing was claimed. Try again in a few seconds.'));
        else showNotice(tr('Fără conexiune', 'No connection'), tr('Conectează-te ca să revendici. Încearcă din nou.', 'Go online to claim. Try again.'));
      } finally {
        setClaiming(false);
      }
    },
    [ageBand, isOnline, radar, showNotice, routeOnly, showHeldPass],
  );

  const claimRally = useCallback(
    async (squadId: string, venueId: string) => {
      if (!squadAllowed) {
        throw new Error('SQUAD_NOT_ALLOWED');
      }
      if (showHeldPass()) throw new Error('ACTIVE_PASS');
      if (!isOnline) {
        showNotice(tr('Fără conexiune', 'No connection'), tr('Conectează-te ca să revendici pentru grup.', 'Go online to claim for the squad.'));
        throw new Error('OFFLINE');
      }
      setClaiming(true);
      let res: Awaited<ReturnType<typeof radar.claimSquadRally>>;
      try {
        res = await radar.claimSquadRally(squadId, venueId, ageBand);
      } catch (err) {
        if (serverBusy(err)) showNotice(tr('Serverul e ocupat', 'Server busy'), tr('Nu s-a revendicat nimic. Reîncearcă în câteva secunde.', 'Nothing was claimed. Try again in a few seconds.'));
        else showNotice(tr('Fără conexiune', 'No connection'), tr('Conectează-te ca să revendici pentru grup.', 'Go online to claim for the squad.'));
        throw err;
      } finally {
        setClaiming(false);
      }
      const v = res.voucher ?? res.vouchers?.[0];
      if (res.ok && v) {
        postToHost({
          type: 'qr:voucher-claimed',
          payload: {
            voucherId: v.voucherId,
            venueId: v.venueId,
            discountPct: v.discountPct,
            expiresAtSec: v.expiresAtSec,
            partySize: v.partySize,
          },
        });
        setRouteTargetVenueId(v.venueId);
        setTab('vouchers');
        return;
      }
      showNotice(
        tr('Rezervarea de grup a eșuat', 'Squad booking failed'),
        claimReason(res.reason, getFanPrefs().locale) ?? tr('Încearcă din nou sau alege alt bar.', 'Try again or pick another bar.'),
      );
      throw new Error(res.reason ?? 'CLAIM_FAILED');
    },
    [ageBand, isOnline, radar, showNotice, squadAllowed, showHeldPass],
  );

  const openSquadRally = useCallback((venueId: string) => {
    setRallyVenueId(VENUE_BY_ID[venueId] ? venueId : null);
    setTab('squad');
    // The rally lives in the Grup section; Chat or Notificări would hide it.
    setSocialSection('squad');
  }, []);

  const walletOpen = useCallback(
    (venueId: string, shortCode: string) => {
      const sent = postToHost({
        type: 'qr:wallet-open',
        payload: { provider: 'btpay', reason: 'topup', venueId, shortCode },
      });
      if (!sent) showNotice('BT Pay', tr('Alimentarea se deschide din aplicația Nibiru.', 'Top-up opens in the Nibiru app.'));
      return sent;
    },
    [showNotice],
  );

  const changeCategory = useCallback((cat: 'all' | VenueKind) => {
    setCategory(cat);
    postToHost({ type: 'pin-filter', payload: { category: cat } });
  }, []);

  // Demo poster: the server signs the /z/ link (the poster secret never ships to the client).
  // Probed when the Cozi tab opens; the button stays hidden if the route is missing.
  const [demoPosterOk, setDemoPosterOk] = useState(false);
  useEffect(() => {
    if (tab !== 'queues' || demoPosterOk) return;
    let alive = true;
    void fetchDemoPosterPath('bar-nord').then((p) => alive && setDemoPosterOk(Boolean(p)));
    return () => {
      alive = false;
    };
  }, [tab, demoPosterOk]);
  // Cozi remembers its filter, open sections and scroll position across a QR check-in.
  const coziViewRef = useRef<CoziView | undefined>(undefined);
  const saveCoziView = useCallback((v: CoziView) => {
    coziViewRef.current = v;
    setCoziFilters(v.filters);
  }, []);
  const coziScrollRef = useRef<{ win: number; box: number } | null>(null);
  const demoPosterBusyRef = useRef(false);
  const openDemoPoster = useCallback(async () => {
    // a double tap while the poster is being fetched opens it once
    if (demoPosterBusyRef.current) return;
    demoPosterBusyRef.current = true;
    const zone = selectedVenueId && VENUE_BY_ID[selectedVenueId]?.kind !== 'stage' ? selectedVenueId : 'bar-nord';
    const from = tab;
    const path = await fetchDemoPosterPath(zone).finally(() => {
      demoPosterBusyRef.current = false;
    });
    if (path) {
      coziScrollRef.current = {
        win: window.scrollY,
        box: document.querySelector<HTMLElement>('.qa-main .qa-scroll')?.scrollTop ?? 0,
      };
      setConfirmedCheckin(null);
      // The signed p/s stay exactly as the server returned them; the origin rides in history.state and
      // the /bridge simulator flag rides along so a reload of the poster page stays embedded.
      const to = withSimulatorFlag(path, hostContext.mode === 'iframe-simulator');
      navigate(to, checkinHistoryState(from));
      pushedCheckinRef.current = to;
    } else {
      setDemoPosterOk(false);
      showNotice(tr('Scanează posterul', 'Scan the poster'), tr('Scanează un poster QR din zona ta ca să faci check-in.', 'Scan a QR poster in your area to check in.'));
    }
  }, [navigate, selectedVenueId, showNotice, tab, hostContext.mode]);

  /** Leave a poster page for a section. A page this app pushed goes Back (no loop on the next Back);
   *  an outside link is replaced by the app's home, so Back never re-opens the check-in. */
  const leaveCheckin = useCallback(
    (to: Tab) => {
      setConfirmedCheckin(null);
      setTab(to);
      const here = `${window.location.pathname}${window.location.search}`;
      if (pushedCheckinRef.current === here && checkinOriginOf(window.history.state)) {
        pushedCheckinRef.current = null;
        window.history.back();
        return;
      }
      pushedCheckinRef.current = null;
      const home = homePath(hostContext.mode === 'iframe-simulator');
      window.history.replaceState(null, '', home);
      const u = new URL(home, window.location.origin);
      setCheckinFrom(null);
      setPathname(u.pathname);
      setSearch(u.search);
    },
    [hostContext.mode],
  );
  /** Normal return: the section the scan started in, or the map for a link opened from outside. */
  const checkinBackTarget: Tab = checkinFrom ?? 'map';
  const returnFromCheckin = useCallback(() => leaveCheckin(checkinBackTarget), [leaveCheckin, checkinBackTarget]);
  /** Explicit map action from a poster page (alternative venue, "see the queue"). */
  const showCheckinVenueOnMap = useCallback(
    (focusVenueId?: string) => {
      leaveCheckin('map');
      if (focusVenueId) selectVenue(focusVenueId);
    },
    [leaveCheckin, selectVenue],
  );

  const selectSquadZone = useCallback(
    (zoneOrVenueId: string) => {
      // Open the Zone, never the friend's exact venue.
      const z = zoneOfVenue(zoneOrVenueId) ?? FAN_ZONES.find((fz) => fz.id === zoneOrVenueId);
      const focusId = z?.venueIds.find((id) => VENUE_BY_ID[id]?.kind !== 'stage') ?? zoneOrVenueId;
      if (zonePath) leaveCheckin('map');
      selectVenue(focusId);
    },
    [zonePath, leaveCheckin, selectVenue],
  );

  /** Host selection, push tap or notice: reaches the map venue even from a poster page. */
  const openVenue = useCallback(
    (venueId: string) => {
      if (!VENUE_BY_ID[venueId]) return;
      if (zonePath) leaveCheckin('map');
      selectVenue(venueId);
    },
    [zonePath, leaveCheckin, selectVenue],
  );

  // ---- Host bridge wiring ----
  const selectVenueRef = useRef(openVenue);
  selectVenueRef.current = openVenue;
  // A tab toast tapped on a poster check-in page must leave that page, not only switch the hidden tab.
  const goTabRef = useRef((to: Tab) => setTab(to));
  goTabRef.current = (to: Tab) => (zonePath ? leaveCheckin(to) : setTab(to));
  useEffect(() => {
    // The handshake goes out once per page, even under StrictMode's double effect.
    const w = window as Window & { __qrReadySent?: boolean };
    const sendReady = !w.__qrReadySent;
    w.__qrReadySent = true;
    const off = registerNibiruHostHooks({
      onSelectFeature: (id) => selectVenueRef.current(id),
      onClearSelection: () => {
        setSelectedVenueId(null);
        setRouteTargetVenueId(null);
      },
      onPushLocation: (loc) => setZone(loc.zoneId),
      onHostContextUpdate: (ctx) => setHostContext((prev) => ({ ...prev, ...ctx })),
      onNativePushTap: (venueId) => selectVenueRef.current(venueId),
    });
    if (sendReady) postToHost({
      type: 'ready',
      payload: {
        module: 'queue-radar',
        version: APP_VERSION,
        capabilities: ['wait-markers', 'vouchers', 'squad-zones', 'poster-checkin', 'offline-pass'],
      },
    });
    return off;
  }, [setZone]);

  // Sponsor logos follow the live Campaign
  const sponsorKey = activeCampaign
    ? [...new Set(activeCampaign.allocations.map((a) => a.sponsorName))].join('|')
    : '';
  const lastLogosRef = useRef<string | null>(null);
  useEffect(() => {
    // wait for the first snapshot, then post only real changes
    if (!state) return;
    const w = window as Window & { __qrLastLogos?: string };
    if (lastLogosRef.current === sponsorKey || w.__qrLastLogos === sponsorKey) {
      lastLogosRef.current = sponsorKey;
      return;
    }
    lastLogosRef.current = sponsorKey;
    w.__qrLastLogos = sponsorKey;
    postToHost({
      type: 'logos',
      payload: { visible: sponsorKey !== '', sponsors: sponsorKey ? sponsorKey.split('|') : [] },
    });
  }, [sponsorKey, state]);

  // Ask the host for a native reminder when a Voucher has under 2 minutes left
  const remindedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const nowSec = effectiveNowMs / 1000; // server-anchored: the pass expires on the server's clock
    for (const v of myVouchers) {
      const left = v.expiresAtSec - nowSec;
      if (voucherPhase(v, nowSec) === 'claimed' && left > 0 && left < 120 && !remindedRef.current.has(v.voucherId)) {
        remindedRef.current.add(v.voucherId);
        postToHost({
          type: 'qr:notify-request',
          payload: {
            kind: 'voucher_expiring',
            // In the fan's language, like every other line the module writes.
            title: tr(`Voucherul expiră în ${Math.ceil(left / 60)} min`, `Voucher expires in ${Math.ceil(left / 60)} min`),
            body: tr(
              `${v.venueName} · −${v.discountPct}% · cod ${v.shortCode}`,
              `${placeLabel(v.venueName, 'en')} · −${v.discountPct}% · code ${v.shortCode}`,
            ),
            targetFeatureId: v.venueId,
          },
        });
      }
    }
  }, [myVouchers, offlineAgeSec, effectiveNowMs]);

  // Incoming squad pings for me
  const seenPingsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!state || !activeSquad) return;
    for (const p of state.pings) {
      if (p.squadId !== activeSquad.squadId || p.targetMemberId !== deviceId) continue;
      if (seenPingsRef.current.has(p.id)) continue;
      seenPingsRef.current.add(p.id);
      if (effectiveNowMs - p.sentAtMs > 60_000) continue;
      // already shown before a reload or relaunch: the history kept it, so don't pop it again
      if (getNotificationHistory().some((n) => n.id === p.id)) continue;
      // In the fan's language for the host push and the in-app fallback; the history keeps both.
      const ro = {
        title: `${p.fromName} te caută`,
        body: 'Deschide Social sau scanează posterul din zona ta ca să confirmi manual unde ești.',
      };
      const en = { title: `${p.fromName} is looking for you`, body: 'Open Social or scan the poster in your area to confirm where you are.' };
      const { title, body } = fanText(getFanPrefs()).locale === 'en' ? en : ro;
      recordNotification({ id: p.id, kind: 'squad', ...ro, en });
      if (!postToHost({ type: 'qr:notify-request', payload: { kind: 'squad_ping', title, body } })) {
        // Tapping it opens Squad, where the fan confirms the zone.
        setNotice({ id: p.id, title, body, tab: 'squad' });
      }
    }
  }, [state, activeSquad, deviceId, effectiveNowMs, showNotice]);

  // ---- Toasts: server voucher push wins over local notices ----
  // The server's voucher push is written in Romanian: English fans get it rebuilt from the campaign it announces.
  const pushEn = useMemo(() => {
    if (!activeToast || t.locale !== 'en' || !activeToast.venueId) return null;
    const alloc = activeCampaign?.allocations.find((a) => a.venueId === activeToast.venueId);
    const name = placeLabel(VENUE_BY_ID[activeToast.venueId]?.shortName ?? alloc?.venueName ?? '', 'en');
    const title = `Short queue at ${name}`;
    if (!alloc || !activeCampaign) return { ...activeToast, title, body: 'A shorter queue nearby, with a voucher. Tap to see it.' };
    const origin = placeLabel(VENUE_BY_ID[activeCampaign.originVenueId]?.shortName ?? '', 'en');
    const body = `${origin} is packed. At ${name} you wait ~${Math.max(1, Math.round(alloc.currentWaitMin))} min, a ${alloc.walkMin} min walk · −${alloc.discountPct}% (max ${ronFor(alloc.discountCapRon, 'en')} RON) from ${alloc.sponsorName}, valid for the walk + 10 min at the bar.`;
    return { ...activeToast, title, body };
    // the text is frozen per push: live waits must not rewrite it while it is on screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeToast, t.locale]);
  const toast = pushEn ?? activeToast ?? notice;
  /** A local notice may open a tab when tapped (a friend's ping opens Squad). */
  const toastTab = !activeToast ? notice?.tab : undefined;
  // A server push replaces any local notice; otherwise the old notice would come back once the push is dismissed.
  useEffect(() => {
    if (activeToast) setNotice(null);
  }, [activeToast]);
  // Every toast shown also lands in Social → Notificări, so it can be read again after it fades.
  useEffect(() => {
    if (!toast) return;
    recordNotification({
      id: activeToast ? `push-${toast.id}` : toast.id,
      kind: activeToast ? 'voucher' : notice?.tab === 'squad' ? 'squad' : 'info',
      title: toast.title,
      body: toast.body,
      venueId: toast.venueId,
    });
    // record once per toast id; the text is frozen while it is on screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast?.id]);
  const notifications = useNotificationHistory();
  const [socialSection, setSocialSection] = useState<SocialSection>('squad');
  const [alertsSeenAt, setAlertsSeenAt] = useState(() => Date.now());
  useEffect(() => {
    if (tab === 'squad' && socialSection === 'alerts') setAlertsSeenAt(Date.now());
  }, [tab, socialSection, notifications]);
  const unreadAlerts = notifications.filter((n) => n.atMs > alertsSeenAt).length;
  const closeToast = useCallback(() => {
    if (activeToast) dismissToast();
    else setNotice(null);
  }, [activeToast, dismissToast]);
  useEffect(() => {
    if (!toast) return;
    // a keyboard or screen-reader user inside the toast keeps it until they leave it
    let t = 0;
    const tick = () => {
      if (document.activeElement?.closest('.qa-toast')) t = window.setTimeout(tick, 2000);
      else closeToast();
    };
    t = window.setTimeout(tick, 7000);
    return () => window.clearTimeout(t);
  }, [toast, closeToast]);
  // Shown through the shadcn toaster (sonner). Timing stays ours (7 s, held while focused), so
  // sonner never auto-closes it; a swipe or our dismiss ends it. Only the toast still on screen
  // may close the state: dismissing an old id (a push replacing a notice) must not end the new one.
  const toastIdRef = useRef<string | null>(null);
  const closeToastRef = useRef(closeToast);
  closeToastRef.current = closeToast;
  const toastRef = useRef({ toast, toastTab });
  toastRef.current = { toast, toastTab };
  useEffect(() => {
    const prevId = toastIdRef.current;
    const id = toast ? `qa-${toast.id}` : null;
    toastIdRef.current = id;
    if (prevId && prevId !== id) sonnerToast.dismiss(prevId);
    if (!toast || !id) return;
    const tapTarget = toast.venueId || toastTab;
    sonnerToast.custom(
      () => (
        <div className="qa-toast surface-sheet">
          <button
            type="button"
            onClick={() => {
              const cur = toastRef.current;
              // through refs: the toast outlives the render that made it (a poster page opened since)
              if (cur.toast?.venueId) selectVenueRef.current(cur.toast.venueId);
              else if (cur.toastTab) {
                goTabRef.current(cur.toastTab);
                if (cur.toastTab === 'squad') setSocialSection('squad');
              }
              closeToastRef.current();
            }}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 64,
              textAlign: 'left',
              background: 'transparent',
              border: 0,
              padding: '12px 4px 12px 16px',
              color: 'inherit',
              font: 'inherit',
              cursor: tapTarget ? 'pointer' : 'default',
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.015em', color: 'var(--ink)' }}>{toast.title}</div>
            <div style={{ fontSize: 14, lineHeight: 1.4, color: 'var(--body)', marginTop: 2 }}>{toast.body}</div>
          </button>
          <button
            type="button"
            onClick={() => closeToastRef.current()}
            aria-label={t.L('Închide notificarea', 'Close notification')}
            className="qr-btn"
            style={{ width: 48, minHeight: 48, padding: 0, background: 'transparent', color: 'var(--muted)' }}
          >
            <X size={17} />
          </button>
        </div>
      ),
      {
        id,
        duration: Infinity,
        onDismiss: () => {
          if (toastIdRef.current === id) closeToastRef.current();
        },
      },
    );
    // openVenue/setTab are read when tapped; the card's text is frozen per toast
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast, toastTab, t.locale]);

  // ---- Render ----
  const activeVoucherCount = myVouchers.filter(
    (v) => voucherPhase(v, effectiveNowMs / 1000) === 'claimed',
  ).length;
  const activeVoucherKey = myVouchers
    .filter((v) => voucherPhase(v, effectiveNowMs / 1000) === 'claimed')
    .map((v) => v.venueId)
    .join('|');
  // Same array while the same passes are claimed, so the memoised map does not redraw every second.
  const activeVoucherVenueIds = useMemo(() => (activeVoucherKey ? activeVoucherKey.split('|') : []), [activeVoucherKey]);
  // The map stays mounted on every tab (no rebuild of the whole site on return); while hidden it keeps
  // the last data it showed instead of redrawing every live tick.
  const mapShown = tab === 'map';
  const mapDataRef = useRef({ live, crowd: state?.crowd ?? null, offlineAgeSec, squadZoneBadges });
  if (mapShown) mapDataRef.current = { live, crowd: state?.crowd ?? null, offlineAgeSec, squadZoneBadges };
  const mapData = mapDataRef.current;
  const squadBadgesRef = useRef(squadZoneBadges);
  squadBadgesRef.current = squadZoneBadges;
  const onSquadZoneBadgeClick = useCallback(
    (zoneId: string) => {
      const b = squadBadgesRef.current.find((x) => x.zoneId === zoneId);
      if (b?.focusVenueId) selectVenue(b.focusVenueId);
    },
    [selectVenue],
  );
  const clearRouteTarget = useCallback(() => setRouteTargetVenueId(null), []);
  // A hidden sheet measures 0 px; keep the last real height so the map does not re-fit behind another tab.
  const onSheetHeight = useCallback((px: number) => {
    if (px > 0) setSheetPx(px);
  }, []);
  const waterId = nearestWaterId(userZoneId, live);
  const water = waterId ? VENUE_BY_ID[waterId] : null;
  const waterWait = waterId ? displayWait(live[waterId]) : 0;

  const liveLabel = !state
    ? t.L('Se conectează…', 'Connecting…')
    : isOnline
      ? `Live · ${state.simClockLabel}`
      : t.L(`Fără conexiune · date de acum ${formatAge(offlineAgeSec)}`, `Offline · data from ${formatAge(offlineAgeSec)} ago`);


  // List screens and check-in scroll the page (Safari then shrinks its bars); the map stays fixed.
  const docFlow = Boolean(zonePath) || (Boolean(state) && tab !== 'map');
  // The map can't scroll, so Safari keeps its bars there; only the Home Screen app is full screen.
  const [installHint, setInstallHint] = useState(
    () => !edgeToEdge && isIosSafariTab() && readLs(INSTALL_HINT_KEY) !== '1',
  );
  const dismissInstallHint = useCallback(() => {
    setInstallHint(false);
    writeLs(INSTALL_HINT_KEY, '1');
  }, []);
  useEffect(() => {
    // Back in Cozi after a QR check-in: the list opens where the fan left it.
    const saved = coziScrollRef.current;
    if (!zonePath && tab === 'queues' && saved) {
      const raf = requestAnimationFrame(() => {
        coziScrollRef.current = null;
        window.scrollTo(0, saved.win);
        const box = document.querySelector<HTMLElement>('.qa-main .qa-scroll');
        if (box) box.scrollTop = saved.box;
      });
      return () => cancelAnimationFrame(raf);
    }
    if (!zonePath) coziScrollRef.current = null;
    window.scrollTo(0, 0);
  }, [tab, zonePath]);

  // Deliberate QR check-in gate: show who location is shared with before CheckinLanding sends POST /api/checkins.
  const checkinVenue = zonePath ? (VENUE_BY_ID[zonePath] ?? null) : null;
  const checkinPosterId = params.get('p');
  const checkinSig = params.get('s');
  const checkinSigPlausible = Boolean(
    checkinVenue && checkinPosterId && checkinSig && /^[A-Za-z0-9_-]{6,}$/.test(checkinSig),
  );
  const checkinKey = zonePath ? `${zonePath}|${checkinPosterId ?? ''}|${checkinSig ?? ''}` : null;
  const checkinConfirmed = Boolean(checkinKey && confirmedCheckin?.key === checkinKey);
  const checkinZone = zonePath ? zoneOfVenue(zonePath) : null;
  const awaitingSquadCheck = Boolean(!state && mySquadId && isOnline);
  const checkinAudienceMembers = activeSquad
    ? activeSquad.members.filter((m) => m.memberId !== deviceId)
    : [];

  // Page navigation, not an ARIA tablist (that promises arrow-key focus): aria-current marks the page.
  const sectionButtons = (className: 'qa-tab' | 'qa-section', iconSize: number) =>
    TABS.map(({ id, label, en, Icon }) => {
      const on = !zonePath && tab === id;
      return (
        <button
          key={id}
          type="button"
          aria-current={on ? 'page' : undefined}
          className={className}
          onClick={() => {
            setRallyVenueId(null);
            if (zonePath) leaveCheckin(id);
            else setTab(id);
          }}
        >
          <Icon size={iconSize} strokeWidth={on ? 2.25 : 1.75} aria-hidden="true" />
          <span>{t.L(label, en)}</span>
          {id === 'vouchers' && activeVoucherCount > 0 && (
            <span
              className={className === 'qa-tab' ? 'qa-tab-count' : 'qa-section-count'}
              aria-label={t.count(activeVoucherCount, ['voucher activ', 'vouchere active'], ['active voucher', 'active vouchers'])}
            >
              {activeVoucherCount}
            </span>
          )}
        </button>
      );
    });

  return (
    <div className="qa-root" data-edge={edgeToEdge ? '1' : '0'} data-flow={docFlow ? 'doc' : 'fixed'}>
      <style>{LAYOUT_CSS}</style>
      <div
        className="qa-col"
        style={{
          // No app header: content starts under the status bar. Inside the festival app an
          // offline strip can still sit on top.
          ['--head-h' as string]: `calc(env(safe-area-inset-top) + ${
            edgeToEdge ? (isOnline ? 0 : 40) + SECTIONS_H : 4
          }px)`,
          // The host's own tab bar sits below the WebView: no second dock, no second safe-area inset.
          ...(edgeToEdge ? { ['--dock-h' as string]: '0px' } : null),
        }}
      >
        {/* Content layer: full-bleed, scrolls under the docked bars */}
        <main className="qa-main">
          {zonePath ? (
            !checkinSigPlausible || checkinConfirmed ? (
              <CheckinLanding
                zoneId={zonePath}
                posterId={checkinPosterId}
                sig={checkinSig}
                squadId={checkinConfirmed ? (confirmedCheckin?.shareSquadId ?? null) : null}
                onCheckedIn={setZone}
                backTarget={checkinBackTarget === 'queues' ? 'queues' : 'map'}
                onBack={returnFromCheckin}
                onShowOnMap={showCheckinVenueOnMap}
              />
            ) : (
              <div
                className="no-scrollbar qa-scroll"
                style={{
                  position: 'absolute',
                  inset: 0,
                  overflowY: 'auto',
                  background: 'transparent',
                  padding: 'calc(var(--head-h) + 12px) 16px calc(var(--dock-h) + 16px)',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <div>
                  <button
                    type="button"
                    onClick={returnFromCheckin}
                    className="qr-btn qr-btn-quiet"
                    style={{ height: 44, padding: '0 14px 0 8px', fontSize: 15, color: 'var(--accent-text)' }}
                  >
                    <ChevronLeft size={20} strokeWidth={2.4} aria-hidden="true" />
                    {checkinBackTarget === 'queues' ? t.L('Cozi', 'Queues') : t.L('Hartă', 'Map')}
                  </button>
                </div>

                {/* Gate layout (DESIGN.md rule 9): left-aligned facts, no decorative icon */}
                <div className="animate-fade-up" style={{ padding: '20px 0 0' }}>
                  <div className="kicker">
                    {t.L('Cod QR de check-in', 'Check-in QR code')} · {zoneText(checkinZone?.name ?? checkinVenue?.zoneLabel ?? zonePath ?? '', t.locale)}
                  </div>
                  <h1
                    className="text-display"
                    style={{ margin: '6px 0 0', fontSize: 36, color: 'var(--ink)', textWrap: 'balance' }}
                  >
                    {checkinVenue ? placeLabel(checkinVenue.shortName, t.locale) : zonePath}
                  </h1>
                  <p style={{ margin: '10px 0 0', maxWidth: 360, fontSize: 15, lineHeight: 1.45, color: 'var(--body)' }}>
                    {awaitingSquadCheck
                      ? t.L('Verificăm dacă ești într-un grup înainte să trimitem check-in-ul.', 'Checking whether you are in a group before sending the check-in.')
                      : activeSquad
                        ? t.L('Confirmă manual dacă vrei să partajezi zona cu grupul tău.', 'Confirm by hand if you want to share the zone with your group.')
                        : t.L('Confirmă check-in-ul pentru a actualiza poziția ta pe hartă.', 'Confirm the check-in to update your position on the map.')}
                  </p>
                </div>

                <div className="group" style={{ marginTop: 24, flexShrink: 0 }}>
                  <div style={{ padding: '14px 16px', display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                    <span
                      aria-hidden="true"
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: '50%',
                        display: 'grid',
                        placeItems: 'center',
                        flexShrink: 0,
                        color: activeSquad ? 'var(--clear)' : 'var(--muted)',
                      }}
                    >
                      {activeSquad ? <Users size={16} /> : <EyeOff size={16} />}
                    </span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="kicker">{t.L('Cine vede locația', 'Who sees your location')}</div>
                      <div style={{ marginTop: 3, fontSize: 15.5, fontWeight: 600, color: 'var(--ink)', lineHeight: 1.35 }}>
                        {awaitingSquadCheck
                          ? t.L('Se verifică grupul tău…', 'Checking your group…')
                          : activeSquad
                            ? checkinAudienceMembers.length === 0
                              ? t.L(`Grupul tău (niciun prieten acum · cod ${activeSquad.joinCode})`, `Your group (no friends right now · code ${activeSquad.joinCode})`)
                              : t.L(
                                  `${t.count(checkinAudienceMembers.length, ['prieten', 'prieteni'], ['friend', 'friends'])} din grup: ${checkinAudienceMembers.map((m) => m.displayName).join(', ')}`,
                                  `${t.count(checkinAudienceMembers.length, ['prieten', 'prieteni'], ['friend', 'friends'])} from your group: ${checkinAudienceMembers.map((m) => m.displayName).join(', ')}`,
                                )
                            : t.L('Nimeni (doar pe acest telefon)', 'Nobody (this phone only)')}
                      </div>
                      <div className="num" style={{ marginTop: 3, fontSize: 13, color: 'var(--muted)', lineHeight: 1.4 }}>
                        {activeSquad
                          ? t.L(
                              `Se trimite doar zona „${checkinZone?.name ?? checkinVenue?.zoneLabel ?? zonePath}” (nu barul exact), vizibilă 30 min.`,
                              `Only the zone “${zoneText(checkinZone?.name ?? checkinVenue?.zoneLabel ?? zonePath ?? '', 'en')}” is sent (not the exact bar), visible for 30 min.`,
                            )
                          : t.L('Nu ești într-un grup activ; check-in-ul rămâne privat.', 'You are not in an active group; the check-in stays private.')}
                      </div>
                    </div>
                  </div>
                  <div
                    style={{
                      padding: '12px 16px 14px',
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 10,
                      fontSize: 13,
                      lineHeight: 1.45,
                      color: 'var(--muted)',
                    }}
                  >
                    <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
                    <span>
                      {t.L(
                        'Partajare strict manuală, fără GPS. Revendicarea sau scanarea voucherelor nu publică unde ești. Poți opri partajarea oricând din tab-ul Social.',
                        'Sharing is manual only, no GPS. Claiming or scanning vouchers never publishes where you are. You can stop sharing any time from the Social tab.',
                      )}
                    </span>
                  </div>
                </div>

                <div style={{ flex: 1, minHeight: 20 }} />

                <div style={{ display: 'grid', gap: 10, flexShrink: 0 }}>
                  <button
                    type="button"
                    disabled={awaitingSquadCheck}
                    className="qr-btn qr-btn-accent"
                    onClick={() => {
                      if (!checkinKey) return;
                      setConfirmedCheckin({
                        key: checkinKey,
                        shareSquadId: activeSquad?.squadId ?? null,
                      });
                    }}
                    style={{ width: '100%', height: 52, fontSize: 16 }}
                  >
                    {activeSquad
                      ? t.L('Confirmă check-in și partajează cu grupul', 'Confirm check-in and share with group')
                      : t.L('Confirmă check-in privat', 'Confirm private check-in')}
                  </button>
                  <button
                    type="button"
                    className="qr-btn qr-btn-quiet"
                    onClick={() => (activeSquad ? showCheckinVenueOnMap(checkinVenue?.id) : returnFromCheckin())}
                    style={{ width: '100%', height: 48, fontSize: 15 }}
                  >
                    {activeSquad
                      ? t.L('Vezi coada fără să partajezi', 'See the queue without sharing')
                      : checkinBackTarget === 'queues'
                        ? t.L('Înapoi la Cozi', 'Back to Queues')
                        : t.L('Înapoi la hartă', 'Back to the map')}
                  </button>
                </div>
              </div>
            )
          ) : !state ? (
            <div style={{ padding: 'calc(var(--head-h) + 20px) 20px 0' }} className="animate-fade-up">
              <div className="text-title">Queue Radar</div>
              <p role="status" style={{ margin: '8px 0 0', fontSize: 15, color: 'var(--muted)', lineHeight: 1.45 }}>
                {!slowBoot
                  ? t.L('Se încarcă cozile din jurul tău…', 'Loading the queues around you…')
                  : typeof navigator !== 'undefined' && navigator.onLine === false
                    ? t.L('Nu ai semnal. Harta apare imediat ce telefonul prinde net.', 'No signal. The map appears as soon as your phone is back online.')
                    : t.L('Serverul nu răspunde încă. Reîncercăm automat.', 'The server is not answering yet. Retrying automatically.')}
              </p>
              {slowBoot && (
                <button
                  type="button"
                  className="qr-btn qr-btn-quiet"
                  onClick={() => window.location.reload()}
                  style={{ marginTop: 16, height: 44, padding: '0 16px', fontSize: 15 }}
                >
                  {t.L('Reîncarcă pagina', 'Reload page')}
                </button>
              )}
            </div>
          ) : (
            <>
              <div style={{ display: mapShown ? 'contents' : 'none' }}>
                  <NibiruMap2D
                    festival={state.mode === 'surge'}
                    live={mapData.live}
                    ambientTempC={state.ambientTempC}
                    heatwaveActive={state.heatwaveActive}
                    isOnline={isOnline}
                    offlineAgeSec={mapData.offlineAgeSec}
                    selectedVenueId={selectedVenueId}
                    onSelectVenue={selectVenue}
                    pinFilter={mapFilter}
                    userLocation={userLocation}
                    routeTargetVenueId={routeTargetVenueId}
                    onRoutePlace={clearRouteTarget}
                    previewVenueId={previewVenueId}
                    activeVoucherVenueIds={activeVoucherVenueIds}
                    squadZoneBadges={mapData.squadZoneBadges}
                    onSquadZoneBadgeClick={onSquadZoneBadgeClick}
                    topInsetPx={44}
                    bottomInsetPx={sheetPx}
                    crowd={mapData.crowd}
                    focusPlaceId={focusPlaceId}
                    onFocusPlaceDone={clearFocusPlace}
                  />
                  <VenueBottomSheet
                    selectedVenueId={selectedVenueId}
                    openRequest={selectNonce}
                    userZoneId={userZoneId}
                    live={live}
                    activeCampaign={offerCampaign}
                    heatwaveActive={state.heatwaveActive}
                    ambientTempC={state.ambientTempC}
                    squad={squadAllowed ? mySquad : null}
                    ageBand={ageBand}
                    isOnline={isOnline}
                    claiming={claiming}
                    onHeightChange={onSheetHeight}
                    onClaimVoucher={(id) => void claim(id)}
                    onClaimSquadRally={(sq, id) => {
                      void claimRally(sq, id).catch(() => {});
                    }}
                    onOpenSquadRally={openSquadRally}
                    onRouteOnly={routeOnly}
                    onSelectVenue={selectVenue}
                    onPreviewRoute={setPreviewVenueId}
                  />
              </div>
              {/* Mounted on every tab, shown on the map: a started walk keeps its GPS and progress while the fan browses. */}
              <div style={{ display: tab === 'map' ? 'contents' : 'none' }}>
                <WalkNavCard
                  routeTargetVenueId={routeTargetVenueId}
                  userZoneId={userZoneId}
                  isOnline={isOnline}
                  bottomInsetPx={sheetPx}
                  onSetZone={setZone}
                  onClearRoute={clearRoute}
                  onWalkingChange={onWalkingChange}
                />
              </div>
              {tab === 'queues' && (
                <>
                  <QueueListTab
                  top={<>
                    <FlashActivationCard userZoneId={userZoneId} isOnline={isOnline} heldPass={heldPass} />
                  </>}
                  live={live}
                  activeCampaign={offerCampaign}
                  category={category}
                  onCategoryChange={changeCategory}
                  userZoneId={userZoneId}
                  onSetUserZone={setZone}
                  isOnline={isOnline}
                  offlineAgeSec={offlineAgeSec}
                  pendingOutboxCount={pendingOutboxCount}
                  onSelectVenueOnMap={selectVenue}
                  onSelectPlaceOnMap={selectPlace}
                  festival={state.mode === 'surge'}
                  onRouteOnMap={routeOnly}
                  view={coziViewRef.current}
                  onViewChange={saveCoziView}
                  onOpenDemoQrCheckin={demoPosterOk ? () => void openDemoPoster() : undefined}
                  onFlushOutbox={radar.flushOutboxNow}
                />
                </>
              )}
              {tab === 'vouchers' && (
                <>
                  <VoucherPassTab
                  clockSkewMs={adjustedServerTimeMs > 0 ? Math.round((effectiveNowMs - Date.now()) / 1000) * 1000 : 0}
                  top={<>
                    <FlashActivationCard userZoneId={userZoneId} isOnline={isOnline} heldPass={heldPass} />
                    {/* Only this fan's passes: a demo/ops session also receives everyone else's alerts. */}
                    {(state.affectedPassAlerts ?? []).filter((al) => myVouchers.some((v) => v.voucherId === al.voucherId)).map((al) => (
                      <div
                        key={al.voucherId}
                        role="alert"
                        style={{
                          marginTop: 8,
                          padding: '10px 12px',
                          borderRadius: 10,
                          border: '1px solid var(--jam)',
                          background: 'var(--jam-bg)',
                          color: 'var(--ink)',
                          fontSize: 13,
                          fontWeight: 600,
                        }}
                      >
                        ▲ {affectedPassText(al.shortCode, al.venueStatus, t.locale)}
                      </div>
                    ))}
                  </>}
                  vouchers={myVouchers}
                  live={live}
                  activeCampaign={heldPass && !myVouchers.includes(heldPass) ? null : activeCampaign}
                  userZoneId={userZoneId}
                  hostContext={passHostContext}
                  isOnline={isOnline}
                  claiming={claiming}
                  onClaimQuickVoucher={(id) => void claim(id)}
                  onOpenRouteOnMap={routeOnly}
                  onWalletOpen={walletOpen}
                  onBackToMap={() => setTab('map')}
                />
                </>
              )}
              {tab === 'settings' && (
                <SettingsTab
                  theme={theme}
                  onToggleTheme={toggleTheme}
                  offlineStatus={
                    <OfflineReadinessBanner
                      surface="fan"
                      offline={!isOnline}
                      lastSyncMs={state ? Date.now() - offlineAgeSec * 1000 : null}
                      cachedPassCount={myVouchers.length}
                      pendingCount={pendingOutboxCount}
                      estimatedFromSchedule={Object.values(live).some((v) => v.isOfflineEstimate)}
                      compact
                    />
                  }
                />
              )}
              {tab === 'squad' && socialSection !== 'squad' && (
                <SocialPanel
                  section={socialSection}
                  onOpenVenue={openVenue}
                  hasSquad={!!activeSquad}
                  userZoneId={userZoneId}
                  top={<SocialSwitch value={socialSection} onChange={setSocialSection} unread={unreadAlerts} />}
                />
              )}
              {tab === 'squad' && socialSection === 'squad' && (
                <>
                  <SquadTab
                  top={<SocialSwitch value={socialSection} onChange={setSocialSection} unread={unreadAlerts} />}
                  squad={mySquad}
                  pings={state.pings}
                  live={live}
                  activeCampaign={activeCampaign}
                  hostContext={hostContext}
                  deviceId={deviceId}
                  isOnline={isOnline}
                  claiming={claiming}
                  serverTimeMs={adjustedServerTimeMs}
                  userZoneId={userZoneId}
                  preferredRallyVenueId={rallyVenueId}
                  initialJoinCode={initialJoin.current}
                  onAgeAttest={onAgeAttest}
                  onCreateSquad={async (name) => {
                    const sq = await radar.createSquad(name);
                    if (!sq) throw new Error('create failed');
                    setMySquadId(sq.squadId);
                    writeLs(SQUAD_KEY, sq.squadId);
                  }}
                  onJoinSquad={async (code, name) => {
                    const sq = await radar.joinSquad(code, name);
                    if (!sq) throw new Error('join failed');
                    setMySquadId(sq.squadId);
                    writeLs(SQUAD_KEY, sq.squadId);
                  }}
                  onLeaveSquad={async (squadId) => {
                    // Server first: if it fails, the fan is still a member and the group must stay on screen.
                    await radar.leaveSquad(squadId);
                    clearSquadLocalState(squadId);
                    setMySquadId(null);
                    writeLs(SQUAD_KEY, null);
                  }}
                  onPingMember={(squadId, target, from) => radar.pingSquadMember(squadId, target, from)}
                  onClaimSquadRally={(squadId, venueId) => claimRally(squadId, venueId)}
                  onSelectZoneOnMap={selectSquadZone}
                  onOpenVenue={openVenue}
                  onSelfCheckinZone={async (zoneId, squadId) => {
                    if (!activeSquad || activeSquad.squadId !== squadId) {
                      throw new Error('no active squad');
                    }
                    const res = await radar.sendCheckin(zoneId, { squadId, source: 'self_confirm' });
                    if (!res.ok) throw new Error(res.error ?? 'checkin failed');
                    setZone(zoneId);
                    if (res.queuedOffline) {
                      showNotice(
                        tr('Check-in în așteptare', 'Check-in pending'),
                        tr(
                          'Fără conexiune — zona se va partaja cu grupul când revine conexiunea.',
                          'No connection: your area will be shared with the squad when the connection returns.',
                        ),
                      );
                    }
                  }}
                />
                </>
              )}
            </>
          )}
        </main>

        {/* Inside the festival app: offline strip only (the native header replaces ours) */}
        <div className="qa-top">
          {edgeToEdge && !isOnline && (
            <div
              className="num"
              role="status"
              style={{
                height: 40,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '0 16px',
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--on-status)',
                background: 'var(--build-fill)',
              }}
            >
              <WifiOff size={15} strokeWidth={2.4} aria-hidden="true" />
              {liveLabel}
            </div>
          )}
          {/* Inside the festival app: Radar's sections as one compact switcher; the host keeps the only bottom bar. */}
          {edgeToEdge && (
            <nav className="qa-sections" aria-label={t.L('Secțiuni Radar', 'Radar sections')}>
              {sectionButtons('qa-section', 16)}
            </nav>
          )}
        </div>

        {docFlow && <div className="qa-statusbar" aria-hidden="true" />}

        {/* Inside the festival app the native header replaces ours: only the chat button floats. */}
        {state && !zonePath && edgeToEdge && tab === 'map' && (
          <div className="qa-hud">
            <button
              type="button"
              onClick={() => setChatOpen(true)}
              className="qr-btn qr-btn-float qa-round"
              aria-label={t.L('Întreabă unde e coadă mică sau cum ajungi', 'Ask where the queue is short or how to get there')}
            >
              <MessageCircle size={18} strokeWidth={2} />
            </button>
          </div>
        )}

        {/* Floating controls: only what needs the fan's attention, never a standing header. */}
        {/* Offline, Queues / Vouchers / Squad say so in the readiness banner at the top of the tab, and the map in its own chip. */}
        {state && !zonePath && !edgeToEdge && tab === 'map' && (
          <div className="qa-hud">
            {!isOnline ? null : tab === 'map' && !heatFirst && installHint ? (
              <div className="qa-chip qa-hint surface-sheet" role="note">
                <span>{t.L('Ecran complet: ⋯ → Partajează → Adaugă pe ecranul principal', 'Full screen: ⋯ → Share → Add to Home Screen')}</span>
                <button
                  type="button"
                  className="qr-btn"
                  onClick={dismissInstallHint}
                  aria-label={t.L('Ascunde sfatul', 'Hide tip')}
                  style={{ width: 40, height: 40, minHeight: 40, padding: 0, flexShrink: 0, background: 'transparent', color: 'var(--muted)' }}
                >
                  <X size={15} />
                </button>
              </div>
            ) : (
              tab === 'map' &&
              heatFirst &&
              water &&
              waterId && (
                <button
                  type="button"
                  onClick={() => selectVenue(waterId)}
                  className="qr-btn qr-btn-float qa-chip num"
                  aria-label={t.L(
                    `Caniculă ${t.count(Math.round(state.ambientTempC), ['grad', 'grade'], ['degree', 'degrees'])}: apă gratuită la ${water.shortName}, ${t.count(waterWait, ['minut', 'minute'], ['minute', 'minutes'])}`,
                    `Heatwave ${t.count(Math.round(state.ambientTempC), ['grad', 'grade'], ['degree', 'degrees'])}: free water at ${water.shortName}, ${t.count(waterWait, ['minut', 'minute'], ['minute', 'minutes'])}`,
                  )}
                >
                  <Droplets size={15} style={{ color: 'var(--accent-text)', flexShrink: 0 }} aria-hidden="true" />
                  <span>
                    {t.L('Apă gratuită', 'Free water')} · {waterWait} min · {t.dist(walkMetersBetween(userZoneId ?? 'bar-nord', waterId))}
                  </span>
                </button>
              )
            )}
            {/* offline too: the chat answers from the last cached waits */}
            {tab === 'map' && (
              <button
                type="button"
                onClick={() => setChatOpen(true)}
                className="qr-btn qr-btn-float qa-round"
                aria-label={t.L('Întreabă unde e coadă mică sau cum ajungi', 'Ask where the queue is short or how to get there')}
              >
                <MessageCircle size={18} strokeWidth={2} />
              </button>
            )}
          </div>
        )}

        {chatOpen && (
          <FanChat
            userZoneId={userZoneId}
            isOnline={isOnline}
            live={live}
            onClose={() => setChatOpen(false)}
            onShowVenue={(id) => {
              setChatOpen(false);
              routeOnly(id);
            }}
          />
        )}

        {/* Voucher push / notices and friend check-ins: the shadcn toaster (always mounted, so screen readers hear each new toast) */}
        <Toaster
          theme={theme === 'paper' ? 'light' : 'dark'}
          position="top-center"
          expand
          visibleToasts={3}
          gap={8}
          offset={{ top: 'calc(var(--head-h) + 8px)', left: 8, right: 8 }}
          mobileOffset={{ top: 'calc(var(--head-h) + 8px)', left: 8, right: 8 }}
          containerAriaLabel={t.L('Notificări', 'Notifications')}
        />

        {/* Foreground Squad friend check-in alerts across all tabs */}
        <SquadActivity
          squad={squadAllowed ? mySquad : null}
          deviceId={deviceId}
          serverTimeMs={adjustedServerTimeMs}
          onSelectZone={selectSquadZone}
        />

        {/* Docked tab bar: the standalone app only (inside the festival app the host owns the bottom bar) */}
        {!edgeToEdge && (
          <nav className="qa-dock" aria-label={t.L('Secțiuni', 'Sections')}>
            <div className="qa-tabs">{sectionButtons('qa-tab', 22)}</div>
          </nav>
        )}
      </div>
    </div>
  );
}
