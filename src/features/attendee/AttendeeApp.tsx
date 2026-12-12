import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Droplets, List, Map as MapIcon, Moon, Sun, Ticket, Users, X } from 'lucide-react';
import type { FrictionCode, SquadGroup, VenueKind } from '@/engine/types';
import { VENUE_BY_ID, walkMetersBetween } from '@/engine/nibiru-venues';
import { fetchDemoPosterPath } from './demo-poster';
import { displayWait, voucherPhase, zoneCentroid, zoneOfVenue } from './fan-format';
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
.qa-root { position: fixed; inset: 0; display: flex; justify-content: center; background: var(--bg); overflow: hidden; }
.qa-col { position: relative; width: 100%; max-width: 430px; height: 100%; display: flex; flex-direction: column; overflow: hidden; background: var(--bg); color: var(--ink); }
@media (min-width: 520px) { .qa-col { border-left: 1px solid var(--rule); border-right: 1px solid var(--rule); } }
.qa-root[data-edge="1"] .qa-col { max-width: none; border: 0; }
.qa-tabbar { flex-shrink: 0; display: grid; grid-template-columns: repeat(4, 1fr); border-top: 1px solid var(--rule); background: var(--bg); padding-bottom: env(safe-area-inset-bottom); }
.qa-tab { position: relative; height: 56px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; border: 0; background: transparent; color: var(--muted); font: 500 11px/1 var(--sans); cursor: pointer; transition: color 150ms ease-out; -webkit-tap-highlight-color: transparent; }
.qa-tab[aria-selected="true"] { color: var(--ink); font-weight: 600; }
.qa-tab-inner { display: flex; flex-direction: column; align-items: center; gap: 3px; transition: transform 140ms var(--ease-out); }
.qa-tab:active .qa-tab-inner { transform: scale(0.97); }
.qa-tab-ind { position: absolute; top: -1px; left: 28%; right: 28%; height: 2px; background: var(--ink); transform: scaleX(0); transition: transform 200ms var(--ease-out); }
.qa-tab[aria-selected="true"] .qa-tab-ind { transform: scaleX(1); }
.qa-tab-count { position: absolute; top: 7px; left: calc(50% + 9px); font: 600 10px/1 var(--mono); font-variant-numeric: tabular-nums; color: var(--ink); }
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
    () => hostContext.injectedZoneId ?? readZone(),
  );
  const [selfDeclared16, setSelfDeclared16] = useState(() => {
    try {
      return sessionStorage.getItem(AGE_KEY) === '16+';
    } catch {
      return false;
    }
  });
  const [sheetPx, setSheetPx] = useState(96);
  const [mySquadId, setMySquadId] = useState<string | null>(() => readLs(SQUAD_KEY));

  const setZone = useCallback((zoneId: string) => {
    if (!VENUE_BY_ID[zoneId]) return;
    setUserZoneId(zoneId);
    writeLs(ZONE_KEY, JSON.stringify({ zoneId, ts: Date.now() }));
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

  // 16+: the host app's age band inside the festival app, or a one-tap self-declaration in the plain PWA.
  const squadAllowed =
    hostContext.ageBand === '16+' || (hostContext.ageBand === 'unknown' && selfDeclared16);
  const onAgeAttest = useCallback((band: '16+' | 'under16') => setSelfDeclared16(band === '16+'), []);

  // Friends are shown per Zone (several Venues), never per exact bar.
  const squadZoneBadges: SquadZoneBadge[] = useMemo(() => {
    if (!mySquad || !squadAllowed) return [];
    const now = Date.now();
    const byZone = new Map<string, SquadZoneBadge>();
    for (const m of mySquad.members) {
      if (m.memberId === deviceId) continue;
      const secAgo = Math.max(0, Math.floor((now - m.checkedInAtMs) / 1000));
      if (secAgo >= 3 * 3600) continue;
      const zone = zoneOfVenue(m.lastZoneId);
      if (!zone) continue;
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
    // offlineAgeSec ticks every second; reuse it to refresh staleness tiers
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mySquad, squadAllowed, deviceId, Math.floor(offlineAgeSec / 30)]);

  const userLocation: UserLocation = useMemo(() => {
    const id = userZoneId && VENUE_BY_ID[userZoneId] ? userZoneId : 'bar-nord';
    // Default: the post-set crowd between Nibiru Arena and Bar Nord.
    if (id === 'bar-nord') return { svgX: 76, svgY: 226, zoneId: userZoneId };
    const v = VENUE_BY_ID[id];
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
          waitMin: displayWait(live[v.id]),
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
        showNotice('Fără semnal', 'Conectează-te ca să revendici. Claim-ul are nevoie de rețea; harta rămâne disponibilă.');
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
          showNotice('Nu am putut revendica voucherul', res.reason ?? 'Locurile s-au terminat. Încearcă alt bar.');
        }
      } catch {
        showNotice('Fără semnal', 'Conectează-te ca să revendici. Încearcă din nou.');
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
        showNotice('Fără semnal', 'Conectează-te ca să revendici pentru Squad.');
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
          showNotice('Squad Rally nereușit', res.reason ?? 'Nu mai sunt destule locuri la barul ales.');
        }
      } catch {
        showNotice('Fără semnal', 'Conectează-te ca să revendici pentru Squad.');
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
  const openDemoPoster = useCallback(async () => {
    const zone = selectedVenueId && VENUE_BY_ID[selectedVenueId]?.kind !== 'stage' ? selectedVenueId : 'bar-nord';
    const path = await fetchDemoPosterPath(zone);
    if (path) navigate(path);
    else {
      setDemoPosterOk(false);
      showNotice('Scanează posterul', 'Scanează un poster QR din zona ta ca să faci Check-in.');
    }
  }, [navigate, selectedVenueId, showNotice]);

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
    const nowSec = Date.now() / 1000;
    for (const v of myVouchers) {
      const left = v.expiresAtSec - nowSec;
      if (voucherPhase(v) === 'claimed' && left > 0 && left < 120 && !remindedRef.current.has(v.voucherId)) {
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
    (v) => voucherPhase(v) === 'claimed',
  ).length;
  const activeVoucherVenueIds = myVouchers.filter((v) => voucherPhase(v) === 'claimed').map((v) => v.venueId);
  const waterId = nearestWaterId(userZoneId);
  const water = VENUE_BY_ID[waterId];
  const waterWait = displayWait(live[waterId]);

  const liveLabel = !state
    ? 'Se conectează…'
    : isOnline
      ? `Live · ${state.simClockLabel}`
      : `Fără semnal · date de acum ${formatAge(offlineAgeSec)}`;

  return (
    <div className="qa-root" data-edge={edgeToEdge ? '1' : '0'}>
      <style>{LAYOUT_CSS}</style>
      <div className="qa-col">
        {/* Header: live state, temperature, theme. Inside the festival app the native header replaces it. */}
        {!edgeToEdge && (
        <header
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            minHeight: 48,
            padding: 'env(safe-area-inset-top) 8px 0 18px',
            borderBottom: '1px solid var(--rule)',
            backgroundColor: 'var(--bg)',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              fontSize: 9,
              color: isOnline && state ? 'var(--clear)' : 'var(--build)',
              flexShrink: 0,
            }}
          >
            {isOnline && state ? '●' : '▲'}
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontSize: 14,
                fontWeight: 600,
                letterSpacing: '-0.01em',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {hostContext.hostApp === 'beach-please' ? 'Beach, Please!' : 'Nibiru'}{' '}
              <span className="font-mono-tabular" style={{ fontSize: 12, fontWeight: 400, color: 'var(--muted)' }}>
                · {liveLabel}
              </span>
            </div>
          </div>
          {pendingOutboxCount > 0 && (
            <span className="font-mono-tabular" style={{ fontSize: 11, color: 'var(--build)', flexShrink: 0 }}>
              {pendingOutboxCount} în așteptare
            </span>
          )}
          {state && (
            <span
              className="font-mono-tabular"
              style={{ fontSize: 12.5, color: heatFirst ? 'var(--jam)' : 'var(--muted)', flexShrink: 0 }}
            >
              {Math.round(state.ambientTempC)} °C
            </span>
          )}
          <button
            type="button"
            onClick={toggleTheme}
            className="qr-btn"
            aria-label={theme === 'night' ? 'Temă de zi' : 'Temă de noapte'}
            style={{ width: 44, height: 44, padding: 0, background: 'transparent', color: 'var(--body)', flexShrink: 0 }}
          >
            {theme === 'night' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
        </header>
        )}
        {edgeToEdge && !isOnline && (
          <div
            className="font-mono-tabular"
            style={{ flexShrink: 0, padding: '6px 18px', fontSize: 11.5, color: 'var(--build)', borderBottom: '1px solid var(--rule)' }}
          >
            ▲ {liveLabel}
          </div>
        )}

        {/* Heatwave: free water first */}
        {heatFirst && !zonePath && (
          <button
            type="button"
            onClick={() => selectVenue(waterId)}
            className="qr-btn"
            style={{
              flexShrink: 0,
              justifyContent: 'flex-start',
              width: '100%',
              minHeight: 44,
              padding: '0 18px',
              borderRadius: 0,
              borderBottom: '1px solid var(--rule)',
              background: 'var(--bg)',
              color: 'var(--ink)',
              fontSize: 13,
              fontWeight: 500,
              textAlign: 'left',
            }}
          >
            <Droplets size={16} style={{ color: 'var(--clear)', flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              Caniculă · întâi apă gratuită: {water.shortName}{' '}
              <span className="font-mono-tabular" style={{ color: 'var(--muted)' }}>
                {waterWait} min · {walkMetersBetween(userZoneId ?? 'bar-nord', waterId)} m
              </span>
            </span>
          </button>
        )}

        {/* Content */}
        <main style={{ position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden' }}>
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
            <div style={{ padding: '24px 20px' }}>
              <div className="kicker">Queue Radar</div>
              <p style={{ margin: '8px 0 0', fontSize: 14, color: 'var(--body)', lineHeight: 1.5 }}>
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
                    onSquadZoneBadgeClick={(zoneId) => {
                      const b = squadZoneBadges.find((x) => x.zoneId === zoneId);
                      if (b?.focusVenueId) selectVenue(b.focusVenueId);
                    }}
                    topInsetPx={52}
                    bottomInsetPx={sheetPx}
                  />
                  <div
                    className="map-glass font-mono-tabular"
                    aria-label="Legendă: cerc 0–5 min, triunghi 6–14 min, romb 15+ min"
                    style={{
                      position: 'absolute',
                      top: 12,
                      left: 12,
                      zIndex: 5,
                      height: 30,
                      padding: '0 10px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      borderRadius: 10,
                      fontSize: 11,
                      color: 'var(--body)',
                      pointerEvents: 'none',
                    }}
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
                    isOnline={isOnline}
                    claiming={claiming}
                    onHeightChange={setSheetPx}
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
                  onOpenDemoQrCheckin={demoPosterOk ? () => void openDemoPoster() : undefined}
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
                  isOnline={isOnline}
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
                    setMySquadId(null);
                    writeLs(SQUAD_KEY, null);
                    await radar.leaveSquad(squadId);
                  }}
                  onPingMember={(squadId, target, from) => radar.pingSquadMember(squadId, target, from)}
                  onClaimSquadRally={(squadId, venueId) => claimRally(squadId, venueId)}
                  onSelectZoneOnMap={(venueId) => {
                    // open the Zone, not the friend's exact bar
                    const z = zoneOfVenue(venueId);
                    selectVenue(z?.venueIds.find((id) => VENUE_BY_ID[id]?.kind !== 'stage') ?? venueId);
                  }}
                  onSelfCheckinZone={async (zoneId, squadId) => {
                    await radar.sendCheckin(zoneId, { squadId, source: 'self_confirm' });
                    setZone(zoneId);
                  }}
                />
              )}
            </>
          )}

          {/* Voucher push / notices */}
          {toast && (
            <div
              key={toast.id}
              role="status"
              className="animate-toast-in"
              style={{
                position: 'absolute',
                top: 10,
                left: 12,
                right: 12,
                zIndex: 20,
                display: 'flex',
                alignItems: 'stretch',
                backgroundColor: 'var(--raised)',
                borderRadius: 14,
                boxShadow: 'inset 0 0 0 1px var(--rule-strong), var(--panel-shadow)',
              }}
            >
              <button
                type="button"
                onClick={() => {
                  if (toast.venueId) selectVenue(toast.venueId);
                  closeToast();
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  minHeight: 56,
                  textAlign: 'left',
                  background: 'transparent',
                  border: 0,
                  padding: '10px 4px 10px 14px',
                  color: 'inherit',
                  cursor: toast.venueId ? 'pointer' : 'default',
                }}
              >
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--ink)' }}>{toast.title}</div>
                <div style={{ fontSize: 12.5, lineHeight: 1.4, color: 'var(--body)', marginTop: 2 }}>
                  {toast.body}
                </div>
              </button>
              <button
                type="button"
                onClick={closeToast}
                aria-label="Închide notificarea"
                className="qr-btn"
                style={{ width: 44, minHeight: 44, padding: 0, background: 'transparent', color: 'var(--muted)' }}
              >
                <X size={16} />
              </button>
            </div>
          )}
        </main>

        {/* Flat full-width tab bar */}
        <nav className="qa-tabbar" role="tablist" aria-label="Secțiuni">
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
                <span className="qa-tab-ind" aria-hidden="true" />
                <span className="qa-tab-inner">
                  <Icon size={21} strokeWidth={on ? 2.2 : 1.7} />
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
        </nav>
      </div>
    </div>
  );
}
