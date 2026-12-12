import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Droplets, List, Map as MapIcon, Moon, Sun, Ticket, Users, X } from 'lucide-react';
import type { FrictionCode, SquadGroup, VenueKind } from '@/engine/types';
import { VENUE_BY_ID, walkMetersBetween } from '@/engine/nibiru-venues';
import { signPosterSig } from '@/engine/crypto-voucher';
import { useRadar } from '@/lib/radar-client';
import {
  detectHostContext,
  postToHost,
  registerNibiruHostHooks,
  type HostContext,
} from '@/lib/host-bridge';
import { NibiruMap2D, type SquadZoneBadge, type UserLocation } from './NibiruMap2D';
import { VenueBottomSheet } from './VenueBottomSheet';
import { QueueListTab } from './QueueListTab';
import { VoucherPassTab } from './VoucherPassTab';
import { SquadTab } from './SquadTab';
import { CheckinLanding } from './CheckinLanding';

type Tab = 'map' | 'queues' | 'vouchers' | 'squad';

const TABS: Array<{ id: Tab; label: string; Icon: typeof MapIcon }> = [
  { id: 'map', label: 'Hartă', Icon: MapIcon },
  { id: 'queues', label: 'Cozi', Icon: List },
  { id: 'vouchers', label: 'Vouchere', Icon: Ticket },
  { id: 'squad', label: 'Grup', Icon: Users },
];

const SQUAD_KEY = 'qr_my_squad_id';
const ZONE_KEY = 'qr_last_zone';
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

function parseZonePath(pathname: string): string | null {
  const m = /^\/z\/([^/?#]+)/.exec(pathname);
  return m ? decodeURIComponent(m[1]) : null;
}

function formatAge(sec: number): string {
  if (sec < 90) return `${sec} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  return `${Math.floor(sec / 3600)} h`;
}

function nearestWaterId(fromZoneId: string | null): string {
  const from = fromZoneId ?? 'bar-nord';
  return ['water-sud', 'water-center'].sort(
    (a, b) => walkMetersBetween(from, a) - walkMetersBetween(from, b),
  )[0];
}

const LAYOUT_CSS = `
.qa-root { position: fixed; inset: 0; display: flex; justify-content: center; overflow: hidden; }
.qa-col {
  --head-h: calc(env(safe-area-inset-top) + 68px);
  --dock-h: calc(env(safe-area-inset-bottom) + 96px);
  position: relative; width: 100%; max-width: 440px; height: 100%; overflow: hidden; color: var(--ink);
}
.qa-col[data-heat="1"] { --head-h: calc(env(safe-area-inset-top) + 120px); }
@media (min-width: 520px) {
  .qa-col { margin: 12px 0; height: calc(100% - 24px); border-radius: 44px; background: var(--bg);
    box-shadow: inset 0 0 0 0.5px var(--rule-strong), 0 40px 120px -40px rgba(0,0,0,.6); }
}
.qa-root[data-edge="1"] .qa-col { max-width: none; margin: 0; height: 100%; border-radius: 0; box-shadow: none; }
.qa-main { position: absolute; inset: 0; overflow: hidden; }

.qa-top { position: absolute; z-index: 15; top: 0; left: 0; right: 0; padding: calc(env(safe-area-inset-top) + 10px) 12px 0;
  display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
.qa-top > * { pointer-events: auto; }
.qa-head { display: flex; align-items: center; gap: 8px; }
.qa-status { flex: 1; min-width: 0; height: 48px; display: flex; align-items: center; gap: 10px; padding: 0 16px 0 14px; border-radius: 999px; }
.qa-round { width: 48px; height: 48px; padding: 0; flex-shrink: 0; color: var(--ink); }
.qa-heat { width: 100%; height: 44px; padding: 0 16px; justify-content: flex-start; font-size: 13.5px; font-weight: 600; text-align: left; }

/* Scroll edge effect: content fades out under the floating bars. */
.qa-edge { position: absolute; left: 0; right: 0; z-index: 9; pointer-events: none; }
.qa-edge-top { top: 0; height: calc(var(--head-h) + 8px); background: linear-gradient(var(--bg) 35%, color-mix(in srgb, var(--bg) 70%, transparent) 70%, transparent); }
.qa-edge-bot { bottom: 0; height: var(--dock-h); background: linear-gradient(transparent, color-mix(in srgb, var(--bg) 80%, transparent) 55%, var(--bg)); }

.qa-dock { position: absolute; z-index: 16; left: 50%; transform: translateX(-50%); bottom: calc(env(safe-area-inset-bottom) + 14px);
  width: calc(100% - 32px); max-width: 400px; height: 66px; padding: 5px; border-radius: 999px; }
.qa-tabs { position: relative; height: 100%; display: grid; grid-template-columns: repeat(4, 1fr); }
.qa-pill { position: absolute; top: 0; bottom: 0; left: 0; width: 25%; border-radius: 999px; background: var(--fill);
  box-shadow: inset 0 1px 0 var(--glass-rim-low), inset 0 0 0 0.5px var(--glass-border);
  transform: translateX(calc(var(--i) * 100%)); transition: transform 460ms var(--ease-spring), opacity 200ms ease; }
.qa-dock[data-none="1"] .qa-pill { opacity: 0; }
.qa-tab { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
  border: 0; background: transparent; color: var(--muted); font: 600 10.5px/1 var(--sans); letter-spacing: 0;
  cursor: pointer; border-radius: 999px; transition: color 200ms ease; -webkit-tap-highlight-color: transparent; }
.qa-tab[aria-selected="true"] { color: var(--accent-text); }
.qa-tab-inner { display: flex; flex-direction: column; align-items: center; gap: 3px; transition: transform 220ms var(--ease-spring); }
.qa-tab:active .qa-tab-inner { transform: scale(0.9); }
.qa-tab-count { position: absolute; top: 5px; left: calc(50% + 8px); min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  display: grid; place-items: center; background: var(--jam); color: #fff; font: 700 11px/1 var(--sans); font-variant-numeric: tabular-nums;
  box-shadow: 0 0 0 2px var(--bg); }

.qa-legend { position: absolute; z-index: 5; top: calc(var(--head-h) + 2px); left: 12px; height: 32px; padding: 0 12px;
  display: flex; align-items: center; gap: 12px; border-radius: 999px; font-size: 12px; font-weight: 600; color: var(--body); pointer-events: none; }
.qa-toast { position: absolute; top: calc(var(--head-h) + 2px); left: 12px; right: 12px; z-index: 20; display: flex; align-items: stretch; border-radius: 26px; }
`;

/** Attendee PWA: map, queues, voucher pass, squad, plus /z/:zoneId poster check-ins. */
export default function AttendeeApp() {
  const radar = useRadar();
  const {
    state,
    isOnline,
    offlineAgeSec,
    pendingOutboxCount,
    deviceId,
    myVouchers,
    activeToast,
    dismissToast,
    theme,
    toggleTheme,
    setBrand,
  } = radar;

  // ---- Routing (own pathname handling; App only decides "attendee") ----
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [search, setSearch] = useState(() => window.location.search);
  useEffect(() => {
    const onPop = () => {
      setPathname(window.location.pathname);
      setSearch(window.location.search);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((to: string) => {
    window.history.pushState(null, '', to);
    const u = new URL(to, window.location.origin);
    setPathname(u.pathname);
    setSearch(u.search);
  }, []);
  const zonePath = parseZonePath(pathname);
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const edgeToEdge = params.get('hostSim') === '1';

  // ---- Host context ----
  const [hostContext, setHostContext] = useState<HostContext>(() => detectHostContext());
  // Inside the Beach, Please! app the module wears the festival's look.
  useEffect(() => {
    if (hostContext.hostApp === 'beach-please') setBrand('beach-please');
  }, [hostContext.hostApp, setBrand]);

  // ---- UI state ----
  const initialJoin = useRef(new URLSearchParams(window.location.search).get('join') ?? '');
  const [tab, setTab] = useState<Tab>(() => {
    const p = new URLSearchParams(window.location.search);
    const t = p.get('tab');
    if (p.get('join')) return 'squad';
    return t === 'queues' || t === 'vouchers' || t === 'squad' ? t : 'map';
  });
  const [selectedVenueId, setSelectedVenueId] = useState<string | null>(null);
  const [routeTargetVenueId, setRouteTargetVenueId] = useState<string | null>(null);
  const [category, setCategory] = useState<'all' | VenueKind>('all');
  const [claiming, setClaiming] = useState(false);
  const [notice, setNotice] = useState<{ id: string; title: string; body: string; venueId?: string } | null>(
    null,
  );
  const [userZoneId, setUserZoneId] = useState<string | null>(
    () => hostContext.injectedZoneId ?? readLs(ZONE_KEY),
  );
  const [mySquadId, setMySquadId] = useState<string | null>(() => readLs(SQUAD_KEY));

  const setZone = useCallback((zoneId: string) => {
    if (!VENUE_BY_ID[zoneId]) return;
    setUserZoneId(zoneId);
    writeLs(ZONE_KEY, zoneId);
  }, []);

  const live = state?.venues ?? {};
  const activeCampaign = state?.activeCampaign ?? null;
  const heatFirst = Boolean(state?.heatwaveActive && (state?.ambientTempC ?? 0) > 30);

  // ---- My squad (ephemeral, wiped at 06:00) ----
  const mySquad: SquadGroup | null = useMemo(() => {
    if (!state) return null;
    const now = state.serverTimeMs || Date.now();
    const byId = mySquadId ? state.squads[mySquadId] : undefined;
    const found =
      byId ?? Object.values(state.squads).find((sq) => sq.members.some((m) => m.memberId === deviceId));
    if (!found || found.expiresAtMs <= now) return null;
    return found;
  }, [state, mySquadId, deviceId]);

  useEffect(() => {
    // Squad expired or left elsewhere: drop the local pointer too.
    if (state && mySquadId && !mySquad) {
      setMySquadId(null);
      writeLs(SQUAD_KEY, null);
    }
  }, [state, mySquadId, mySquad]);

  const squadAllowed = hostContext.ageBand !== 'under16';

  const squadZoneBadges: SquadZoneBadge[] = useMemo(() => {
    if (!mySquad || !squadAllowed) return [];
    const now = Date.now();
    const byZone = new Map<string, SquadZoneBadge>();
    for (const m of mySquad.members) {
      const secAgo = Math.max(0, Math.floor((now - m.checkedInAtMs) / 1000));
      if (secAgo >= 3 * 3600) continue;
      const cur = byZone.get(m.lastZoneId);
      const initial = (m.displayName.trim()[0] ?? '?').toUpperCase();
      if (cur) {
        cur.memberCount += 1;
        cur.memberInitials.push(initial);
        cur.freshestSecAgo = Math.min(cur.freshestSecAgo, secAgo);
      } else {
        byZone.set(m.lastZoneId, {
          zoneId: m.lastZoneId,
          zoneName: m.lastZoneName,
          memberCount: 1,
          memberInitials: [initial],
          freshestSecAgo: secAgo,
        });
      }
    }
    return [...byZone.values()];
    // offlineAgeSec ticks every second; reuse it to refresh staleness tiers
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mySquad, squadAllowed, Math.floor(offlineAgeSec / 30)]);

  const userLocation: UserLocation = useMemo(() => {
    const v = VENUE_BY_ID[userZoneId ?? 'bar-nord'] ?? VENUE_BY_ID['bar-nord'];
    // Sit just beside the venue marker so the dot never hides the wait figure.
    return { svgX: v.svgX + 16, svgY: v.svgY + 20, zoneId: userZoneId };
  }, [userZoneId]);

  // ---- Actions ----
  const showNotice = useCallback((title: string, body: string, venueId?: string) => {
    setNotice({ id: `${Date.now()}`, title, body, venueId });
  }, []);

  const selectVenue = useCallback(
    (venueId: string) => {
      const v = VENUE_BY_ID[venueId];
      if (!v) return;
      setSelectedVenueId(venueId);
      setTab('map');
      postToHost({
        type: 'selection',
        payload: {
          featureId: v.id,
          name: v.name,
          waitMin: Math.round(live[v.id]?.effectiveWaitMin ?? 0),
          category: v.kind,
        },
      });
    },
    [live],
  );

  const routeOnly = useCallback(
    (venueId: string) => {
      const from = userZoneId ?? 'bar-nord';
      const meters = walkMetersBetween(from, venueId);
      setRouteTargetVenueId(venueId);
      setSelectedVenueId(venueId);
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
    [userZoneId],
  );

  const claim = useCallback(
    async (venueId?: string) => {
      if (hostContext.ageBand === 'under16') {
        showNotice('Indisponibil', 'Voucherele pentru baruri nu sunt disponibile sub 16 ani.');
        return;
      }
      if (!isOnline) {
        showNotice('Fără semnal', 'Voucherul se emite doar online. Încearcă din nou când revine rețeaua.');
        return;
      }
      setClaiming(true);
      try {
        const res = await radar.claimVoucher(venueId);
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
          showNotice('Nu am putut emite voucherul', res.reason ?? 'Locurile s-au terminat. Încearcă alt bar.');
        }
      } catch {
        showNotice('Fără semnal', 'Voucherul se emite doar online. Încearcă din nou.');
      } finally {
        setClaiming(false);
      }
    },
    [hostContext.ageBand, isOnline, radar, showNotice],
  );

  const claimRally = useCallback(
    async (squadId: string, venueId: string) => {
      if (!squadAllowed) return;
      if (!isOnline) {
        showNotice('Fără semnal', 'Voucherul de grup se emite doar online.');
        return;
      }
      setClaiming(true);
      try {
        const res = await radar.claimSquadRally(squadId, venueId);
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
        } else {
          showNotice('Nu am putut strânge grupul', res.reason ?? 'Nu mai sunt destule locuri la barul ales.');
        }
      } catch {
        showNotice('Fără semnal', 'Voucherul de grup se emite doar online.');
      } finally {
        setClaiming(false);
      }
    },
    [isOnline, radar, showNotice, squadAllowed],
  );

  const sendFriction = useCallback(
    (venueId: string, code: FrictionCode) => {
      void radar.sendFrictionPulse(venueId, code);
    },
    [radar],
  );

  const walletOpen = useCallback(
    (venueId: string, shortCode: string) => {
      const sent = postToHost({
        type: 'qr:wallet-open',
        payload: { provider: 'btpay', reason: 'topup', venueId, shortCode },
      });
      if (!sent) showNotice('BT Pay', 'Alimentarea se deschide din aplicația Nibiru.');
    },
    [showNotice],
  );

  const changeCategory = useCallback((cat: 'all' | VenueKind) => {
    setCategory(cat);
    postToHost({ type: 'pin-filter', payload: { category: cat } });
  }, []);

  const openDemoPoster = useCallback(() => {
    const zone = selectedVenueId && VENUE_BY_ID[selectedVenueId]?.kind !== 'stage' ? selectedVenueId : 'bar-nord';
    const posterId = 'poster-demo';
    navigate(`/z/${encodeURIComponent(zone)}?p=${posterId}&s=${signPosterSig(zone, posterId)}`);
  }, [navigate, selectedVenueId]);

  const backToMap = useCallback(
    (focusVenueId?: string) => {
      navigate('/');
      setTab('map');
      if (focusVenueId) setSelectedVenueId(focusVenueId);
    },
    [navigate],
  );

  // ---- Host bridge wiring ----
  const selectVenueRef = useRef(selectVenue);
  selectVenueRef.current = selectVenue;
  useEffect(() => {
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
    postToHost({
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
  useEffect(() => {
    postToHost({
      type: 'logos',
      payload: { visible: sponsorKey !== '', sponsors: sponsorKey ? sponsorKey.split('|') : [] },
    });
  }, [sponsorKey]);

  // Ask the host for a native reminder when a Voucher has under 2 minutes left
  const remindedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const nowSec = Date.now() / 1000;
    for (const v of myVouchers) {
      const left = v.expiresAtSec - nowSec;
      if (v.state === 'active' && left > 0 && left < 120 && !remindedRef.current.has(v.voucherId)) {
        remindedRef.current.add(v.voucherId);
        postToHost({
          type: 'qr:notify-request',
          payload: {
            kind: 'voucher_expiring',
            title: `Voucherul expiră în ${Math.ceil(left / 60)} min`,
            body: `${v.venueName} · −${v.discountPct}% · cod ${v.shortCode}`,
            targetFeatureId: v.venueId,
          },
        });
      }
    }
  }, [myVouchers, offlineAgeSec]);

  // Incoming squad pings for me
  const seenPingsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!state || !mySquad) return;
    for (const p of state.pings) {
      if (p.squadId !== mySquad.squadId || p.targetMemberId !== deviceId) continue;
      if (seenPingsRef.current.has(p.id)) continue;
      seenPingsRef.current.add(p.id);
      if (Date.now() - p.sentAtMs > 60_000) continue;
      const title = `${p.fromName} te caută`;
      const body = 'Scanează posterul din zona ta ca să vadă unde ești.';
      if (!postToHost({ type: 'qr:notify-request', payload: { kind: 'squad_ping', title, body } })) {
        showNotice(title, body);
      }
    }
  }, [state, mySquad, deviceId, showNotice]);

  // ---- Toasts: server voucher push wins over local notices ----
  const toast = activeToast ?? notice;
  const closeToast = useCallback(() => {
    if (activeToast) dismissToast();
    else setNotice(null);
  }, [activeToast, dismissToast]);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(closeToast, 7000);
    return () => window.clearTimeout(t);
  }, [toast, closeToast]);

  // ---- Render ----
  const activeVoucherCount = myVouchers.filter(
    (v) => v.state === 'active' && v.expiresAtSec > Date.now() / 1000,
  ).length;
  const activeVoucherVenueIds = myVouchers.filter((v) => v.state === 'active').map((v) => v.venueId);
  const waterId = nearestWaterId(userZoneId);
  const water = VENUE_BY_ID[waterId];
  const waterWait = Math.round(live[waterId]?.effectiveWaitMin ?? 0);

  const liveLabel = !state
    ? 'Se conectează…'
    : isOnline
      ? `Live · ${state.simClockLabel}`
      : `Fără semnal · date de acum ${formatAge(offlineAgeSec)}`;

  const tabIndex = TABS.findIndex((t) => t.id === tab);
  const showEdges = Boolean(zonePath) || tab !== 'map' || !state;

  return (
    <div className="qa-root" data-edge={edgeToEdge ? '1' : '0'}>
      <style>{LAYOUT_CSS}</style>
      <div className="qa-col" data-heat={heatFirst && !zonePath ? '1' : '0'}>
        {/* Content layer: full-bleed, scrolls under the floating glass controls */}
        <main className="qa-main">
          {zonePath ? (
            <CheckinLanding
              zoneId={zonePath}
              posterId={params.get('p')}
              sig={params.get('s')}
              squadId={mySquad?.squadId ?? null}
              onCheckedIn={setZone}
              onBackToMap={backToMap}
            />
          ) : !state ? (
            <div style={{ padding: 'calc(var(--head-h) + 20px) 20px 0' }} className="animate-fade-up">
              <div className="text-title">Queue Radar</div>
              <p style={{ margin: '8px 0 0', fontSize: 15, color: 'var(--muted)', lineHeight: 1.45 }}>
                Se încarcă cozile din jurul tău…
              </p>
            </div>
          ) : (
            <>
              {tab === 'map' && (
                <>
                  <NibiruMap2D
                    live={live}
                    ambientTempC={state.ambientTempC}
                    heatwaveActive={state.heatwaveActive}
                    isOnline={isOnline}
                    offlineAgeSec={offlineAgeSec}
                    selectedVenueId={selectedVenueId}
                    onSelectVenue={selectVenue}
                    pinFilter={category}
                    userLocation={userLocation}
                    routeTargetVenueId={routeTargetVenueId}
                    activeVoucherVenueIds={activeVoucherVenueIds}
                    squadZoneBadges={squadZoneBadges}
                    onSquadZoneBadgeClick={selectVenue}
                  />
                  <div
                    className="qa-legend map-glass num"
                    aria-label="Legendă: cerc 0–5 min, triunghi 6–14 min, romb 15+ min"
                  >
                    <span>
                      <span style={{ color: 'var(--clear)' }}>●</span> 0–5
                    </span>
                    <span>
                      <span style={{ color: 'var(--build)' }}>▲</span> 6–14
                    </span>
                    <span>
                      <span style={{ color: 'var(--jam)' }}>◆</span> 15+ min
                    </span>
                  </div>
                  <VenueBottomSheet
                    selectedVenueId={selectedVenueId}
                    userZoneId={userZoneId}
                    live={live}
                    activeCampaign={activeCampaign}
                    heatwaveActive={state.heatwaveActive}
                    ambientTempC={state.ambientTempC}
                    squad={squadAllowed ? mySquad : null}
                    ageBand={hostContext.ageBand}
                    claiming={claiming}
                    onClaimVoucher={(id) => void claim(id)}
                    onClaimSquadRally={(sq, id) => void claimRally(sq, id)}
                    onRouteOnly={routeOnly}
                    onSendFriction={sendFriction}
                    onSelectVenue={selectVenue}
                  />
                </>
              )}
              {tab === 'queues' && (
                <QueueListTab
                  live={live}
                  activeCampaign={activeCampaign}
                  category={category}
                  onCategoryChange={changeCategory}
                  userZoneId={userZoneId}
                  isOnline={isOnline}
                  offlineAgeSec={offlineAgeSec}
                  pendingOutboxCount={pendingOutboxCount}
                  onSelectVenueOnMap={selectVenue}
                  onOpenDemoQrCheckin={openDemoPoster}
                  onFlushOutbox={() => void radar.flushOutboxNow()}
                />
              )}
              {tab === 'vouchers' && (
                <VoucherPassTab
                  vouchers={myVouchers}
                  live={live}
                  activeCampaign={activeCampaign}
                  userZoneId={userZoneId}
                  hostContext={hostContext}
                  claiming={claiming}
                  onClaimQuickVoucher={(id) => void claim(id)}
                  onOpenRouteOnMap={routeOnly}
                  onWalletOpen={walletOpen}
                  onBackToMap={() => setTab('map')}
                />
              )}
              {tab === 'squad' && (
                <SquadTab
                  squad={mySquad}
                  pings={state.pings}
                  live={live}
                  hostContext={hostContext}
                  deviceId={deviceId}
                  claiming={claiming}
                  userZoneId={userZoneId}
                  initialJoinCode={initialJoin.current}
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
                    setMySquadId(null);
                    writeLs(SQUAD_KEY, null);
                    await radar.leaveSquad(squadId);
                  }}
                  onPingMember={(squadId, target, from) => radar.pingSquadMember(squadId, target, from)}
                  onClaimSquadRally={(squadId, venueId) => claimRally(squadId, venueId)}
                  onSelectZoneOnMap={selectVenue}
                  onSelfCheckinZone={async (zoneId, squadId) => {
                    await radar.sendCheckin(zoneId, { squadId, source: 'self_confirm' });
                    setZone(zoneId);
                  }}
                />
              )}
            </>
          )}
        </main>

        {showEdges && (
          <>
            <div className="qa-edge qa-edge-top" aria-hidden="true" />
            <div className="qa-edge qa-edge-bot" aria-hidden="true" />
          </>
        )}

        {/* Floating glass header: live status, temperature, theme */}
        <div className="qa-top">
          <header className="qa-head">
            <div className="qa-status glass">
              <span
                className="live-dot"
                aria-hidden="true"
                style={
                  isOnline && state
                    ? undefined
                    : {
                        background: 'var(--build)',
                        boxShadow: '0 0 0 3px color-mix(in srgb, var(--build) 25%, transparent)',
                      }
                }
              />
              <div style={{ minWidth: 0, flex: 1, lineHeight: 1.15 }}>
                <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: '-0.02em' }}>
                  {hostContext.hostApp === 'beach-please' ? 'Beach, Please!' : 'Nibiru'}
                </div>
                <div
                  className="num"
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: 'var(--muted)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {liveLabel}
                  {pendingOutboxCount > 0 && (
                    <span style={{ color: 'var(--build)' }}> · {pendingOutboxCount} în așteptare</span>
                  )}
                </div>
              </div>
              {state && (
                <span
                  className="num"
                  style={{
                    fontSize: 15,
                    fontWeight: 600,
                    color: heatFirst ? 'var(--jam)' : 'var(--body)',
                    flexShrink: 0,
                  }}
                >
                  {Math.round(state.ambientTempC)}°
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={toggleTheme}
              className="qr-btn qr-btn-glass qa-round"
              aria-label={theme === 'night' ? 'Temă de zi' : 'Temă de noapte'}
            >
              {theme === 'night' ? <Sun size={19} strokeWidth={2} /> : <Moon size={19} strokeWidth={2} />}
            </button>
          </header>

          {/* Heatwave: free water first */}
          {heatFirst && !zonePath && (
            <button type="button" onClick={() => selectVenue(waterId)} className="qr-btn qr-btn-glass qa-heat">
              <Droplets size={17} style={{ color: 'var(--accent-text)', flexShrink: 0 }} />
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                Caniculă · apă gratuită la {water.shortName}{' '}
                <span className="num" style={{ color: 'var(--muted)', fontWeight: 500 }}>
                  {waterWait} min · {walkMetersBetween(userZoneId ?? 'bar-nord', waterId)} m
                </span>
              </span>
            </button>
          )}
        </div>

        {/* Voucher push / notices */}
        {toast && (
          <div key={toast.id} role="status" className="qa-toast glass-thick animate-toast-in">
            <button
              type="button"
              onClick={() => {
                if (toast.venueId) selectVenue(toast.venueId);
                closeToast();
              }}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: 64,
                textAlign: 'left',
                background: 'transparent',
                border: 0,
                padding: '12px 4px 12px 18px',
                color: 'inherit',
                font: 'inherit',
                cursor: toast.venueId ? 'pointer' : 'default',
              }}
            >
              <div style={{ fontSize: 15, fontWeight: 700, letterSpacing: '-0.015em', color: 'var(--ink)' }}>
                {toast.title}
              </div>
              <div style={{ fontSize: 13.5, lineHeight: 1.4, color: 'var(--body)', marginTop: 2 }}>{toast.body}</div>
            </button>
            <button
              type="button"
              onClick={closeToast}
              aria-label="Închide notificarea"
              className="qr-btn"
              style={{ width: 48, minHeight: 48, padding: 0, background: 'transparent', color: 'var(--muted)' }}
            >
              <X size={17} />
            </button>
          </div>
        )}

        {/* Floating Liquid Glass tab bar with a sliding selection pill */}
        <nav className="qa-dock glass" data-none={zonePath ? '1' : '0'} aria-label="Secțiuni">
          <div className="qa-tabs" role="tablist" style={{ ['--i' as string]: Math.max(0, tabIndex) }}>
            <span className="qa-pill" aria-hidden="true" />
            {TABS.map(({ id, label, Icon }) => {
              const on = !zonePath && tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  className="qa-tab"
                  onClick={() => {
                    if (zonePath) navigate('/');
                    setTab(id);
                  }}
                >
                  <span className="qa-tab-inner">
                    <Icon size={22} strokeWidth={on ? 2.3 : 1.9} />
                    {label}
                  </span>
                  {id === 'vouchers' && activeVoucherCount > 0 && (
                    <span className="qa-tab-count" aria-label={`${activeVoucherCount} active`}>
                      {activeVoucherCount}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    </div>
  );
}
