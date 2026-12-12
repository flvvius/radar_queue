import { useFanPrefs } from '@/lib/fan-prefs';
import React, { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Bell,
  UserPlus,
  BellOff,
  EyeOff,
  LogOut,
  MapPin,
  QrCode,
  Users,
  Check,
} from 'lucide-react';
import type { SquadGroup, SquadPing, VenueLiveState, VoucherCampaign } from '@/engine/types';
import { VENUE_BY_ID, isMinorForAlcohol, walkMetersBetween } from '@/engine/nibiru-venues';
import { rallyDestinations } from '@/engine/rally-destinations';
import { QrSvg } from '@/components/QrSvg';
import { DemoTape } from '@/components/DemoTape';
import type { HostContext } from '@/lib/host-bridge';
import { zoneOfVenue } from './fan-format';
import { RallyApproval } from './RallyApproval';
import {
  CHECKIN_MAX_AGE_MS,
  clearSquadLocalState,
  isMemberLocationKnown,
  useSquadAlertsMuted,
} from './SquadActivity';
import './squad-activity.css';

/** Friends are shown per Zone, never per exact Venue (GLOSSARY: Zone). */
function zoneName(venueId: string, fallback: string): string {
  return zoneOfVenue(venueId)?.name ?? fallback;
}

export interface SquadTabProps {
  /** Rendered first inside the scroll area (offline status, flash card, alerts) so it never sits under the tab. */
  top?: ReactNode;
  squad: SquadGroup | null;
  pings: SquadPing[];
  live: Record<string, VenueLiveState>;
  /** Live voucher campaign: its venues (bars or not) are the group invitation destinations (#22) */
  activeCampaign?: VoucherCampaign | null;
  hostContext: HostContext;
  deviceId: string;
  isOnline?: boolean;
  claiming: boolean;
  onCreateSquad: (displayName: string) => Promise<void>;
  onJoinSquad: (joinCode: string, displayName: string) => Promise<void>;
  onLeaveSquad: (squadId: string) => Promise<void>;
  onPingMember: (squadId: string, targetMemberId: string, fromName: string) => Promise<void>;
  onClaimSquadRally: (squadId: string, venueId: string) => Promise<void>;
  onSelectZoneOnMap: (zoneId: string) => void;
  onSelfCheckinZone: (zoneId: string, squadId: string) => Promise<void>;
  /** Optional server timestamp for synchronized 30-min expiry checks. */
  serverTimeMs?: number;
  /** Optional override for POST /api/squads/stop-sharing { squadId }. */
  onStopSharing?: (squadId: string) => Promise<void>;
  /** Called when the fan self-declares an age band in the plain PWA. */
  onAgeAttest?: (band: '16+' | 'under16') => void;
  /** Zone of the fan's last poster check-in; used for "Confirmă zona" */
  userZoneId?: string | null;
  /** Bar preselected when navigated from VenueBottomSheet into the squad approval flow */
  preferredRallyVenueId?: string | null;
  /** Prefilled from an invite link (?join=CODE) */
  initialJoinCode?: string;
}

const AGE_ATTEST_KEY = 'qr_law190_age_attest';

function formatRelativeAge(secAgo: number): string {
  if (secAgo < 60) return `acum ${Math.max(1, secAgo)} s`;
  const min = Math.floor(secAgo / 60);
  if (min < 60) return `acum ${min} min`;
  const h = Math.floor(min / 60);
  const remM = min % 60;
  return remM > 0 ? `acum ${h}h ${remM}m` : `acum ${h}h`;
}

/* ---------- Presentation helpers ---------- */

const KIND_RO: Record<string, string> = { bar: 'bar', food: 'mâncare', water: 'apă', toilet: 'toalete', stage: 'scenă' };

const FOOTNOTE: CSSProperties = { fontSize: 13, lineHeight: 1.4, color: 'var(--muted)', margin: 0 };

/* Empty and gate states: left-aligned text on the page, no icon badge, no card around it. */
const HERO_CARD: CSSProperties = {
  marginTop: 28,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  textAlign: 'left',
};

const HERO_TITLE: CSSProperties = {
  margin: '0 0 8px',
  fontFamily: 'var(--sans)',
  fontSize: 22,
  fontWeight: 700,
  letterSpacing: '-0.02em',
  color: 'var(--ink)',
};

const HERO_BODY: CSSProperties = {
  margin: 0,
  fontSize: 16,
  lineHeight: 1.45,
  color: 'var(--body)',
  maxWidth: 420,
};

const PRIMARY_BTN: CSSProperties = { height: 54, fontSize: 17, padding: '0 20px' };
const SECONDARY_BTN: CSSProperties = { height: 48, fontSize: 15, padding: '0 20px' };

/* Queue state: colour + glyph + minutes, never colour alone. */
function queueMark(min: number): { glyph: string; color: string } {
  if (min <= 5) return { glyph: '●', color: 'var(--clear)' };
  if (min <= 14) return { glyph: '▲', color: 'var(--build)' };
  return { glyph: '◆', color: 'var(--jam)' };
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/* Find My-style avatar: tinted circle, initials in the member's colour (pulled toward ink for contrast). */
function Avatar({ name, swatch, dim = false }: { name: string; swatch?: string; dim?: boolean }) {
  const c = swatch || 'var(--accent)';
  return (
    <span
      aria-hidden="true"
      style={{
        width: 42,
        height: 42,
        borderRadius: '50%',
        flexShrink: 0,
        display: 'grid',
        placeItems: 'center',
        background: `color-mix(in srgb, ${c} 22%, var(--raised))`,
        boxShadow: `inset 0 0 0 0.5px color-mix(in srgb, ${c} 35%, transparent)`,
        color: `color-mix(in srgb, ${c} 70%, var(--ink))`,
        fontSize: 15,
        fontWeight: 700,
        letterSpacing: '-0.01em',
        opacity: dim ? 0.6 : 1,
      }}
    >
      {initialsOf(name)}
    </span>
  );
}

function SectionHeader({ title, detail }: { title: string; detail?: string }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 8,
        margin: '28px 4px 8px',
      }}
    >
      <h2 className="text-title" style={{ margin: 0, fontSize: 22, color: 'var(--ink)' }}>
        {title}
      </h2>
      {detail && <span className="kicker">{detail}</span>}
    </div>
  );
}

export function SquadTab({
  squad,
  pings,
  live,
  activeCampaign = null,
  hostContext,
  deviceId,
  isOnline = true,
  claiming,
  onCreateSquad,
  onJoinSquad,
  onLeaveSquad,
  onPingMember,
  onClaimSquadRally,
  onSelectZoneOnMap,
  onSelfCheckinZone,
  serverTimeMs,
  onStopSharing,
  userZoneId = null,
  preferredRallyVenueId = null,
  initialJoinCode = '',
  onAgeAttest,
  top,
}: SquadTabProps) {
  const t = useFanPrefs();
  const [selfAgeChoice, setSelfAgeChoice] = useState<'unknown' | '16+' | 'under16'>(() => {
    try {
      const saved = sessionStorage.getItem(AGE_ATTEST_KEY);
      if (saved === '16+' || saved === 'under16') return saved;
    } catch {
      // ignore
    }
    return 'unknown';
  });

  const [displayName, setDisplayName] = useState('');
  const [joinCodeInput, setJoinCodeInput] = useState(initialJoinCode.toUpperCase());
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [showInviteQr, setShowInviteQr] = useState(false);
  const rallySectionRef = useRef<HTMLDivElement | null>(null);
  // The fan's draft destination: set only by the fan (or the venue sheet they came from), never by a refresh
  const [selectedRallyVenue, setSelectedRallyVenue] = useState<string | null>(() =>
    preferredRallyVenueId && VENUE_BY_ID[preferredRallyVenueId] ? preferredRallyVenueId : null,
  );
  const [pingSentMap, setPingSentMap] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [mode, setMode] = useState<'create' | 'join'>(initialJoinCode ? 'join' : 'create');
  const [stoppingSharing, setStoppingSharing] = useState(false);
  const [checkingInSelf, setCheckingInSelf] = useState(false);
  const [locallyStoppedAtMs, setLocallyStoppedAtMs] = useState<number | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [stopNotice, setStopNotice] = useState<string | null>(null);
  const [addingFriends, setAddingFriends] = useState(false);
  const [friendsError, setFriendsError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  const clockAnchorRef = useRef<{ serverMs: number; clientMs: number } | null>(null);
  if (typeof serverTimeMs === 'number' && serverTimeMs > 0) {
    if (!clockAnchorRef.current || clockAnchorRef.current.serverMs !== serverTimeMs) {
      clockAnchorRef.current = { serverMs: serverTimeMs, clientMs: Date.now() };
    }
  }
  const effectiveNowMs = clockAnchorRef.current
    ? clockAnchorRef.current.serverMs + Math.max(0, nowMs - clockAnchorRef.current.clientMs)
    : nowMs;

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  // Apply squad expiry locally even while offline.
  const activeSquad = squad && squad.expiresAtMs > effectiveNowMs ? squad : null;
  const activeSquadId = activeSquad?.squadId ?? null;
  const [alertsMuted, setAlertsMuted] = useSquadAlertsMuted(activeSquadId);

  useEffect(() => {
    setLocallyStoppedAtMs(null);
    setStopError(null);
    setStopNotice(null);
  }, [activeSquadId]);

  const me = useMemo(
    () => activeSquad?.members.find((m) => m.memberId === deviceId) ?? null,
    [activeSquad, deviceId],
  );

  // Clear optimistic stop flag once server confirms checkedInAtMs===0 or a newer check-in arrives.
  useEffect(() => {
    if (locallyStoppedAtMs === null || !me) return;
    if (me.checkedInAtMs === 0 || me.checkedInAtMs > locallyStoppedAtMs) {
      setLocallyStoppedAtMs(null);
    }
  }, [me, locallyStoppedAtMs]);

  // Effective age gate: Host context ALWAYS overrides standalone attestation
  const effectiveAgeBand: '16+' | 'under16' | 'unknown' =
    hostContext.ageBand === 'under16'
      ? 'under16'
      : hostContext.ageBand === '16+' || hostContext.ageBand === '16-17'
        ? '16+'
        : selfAgeChoice;

  const setAgeAttest = (band: '16+' | 'under16') => {
    setSelfAgeChoice(band);
    onAgeAttest?.(band);
    try {
      sessionStorage.setItem(AGE_ATTEST_KEY, band);
    } catch {
      // ignore
    }
  };

  // Every destination of the live offer, in a stable order; a refresh only updates the details (#22)
  const minorForAlcohol = isMinorForAlcohol(hostContext.ageBand);
  const destinations = useMemo(
    () =>
      rallyDestinations(activeCampaign, live, effectiveNowMs).map((d) =>
        !d.unavailable && d.needs18 && minorForAlcohol ? { ...d, unavailable: 'Cere 18+ (se servește alcool).' } : d,
      ),
    [activeCampaign, live, effectiveNowMs, minorForAlcohol],
  );
  const selectedDestination = destinations.find((d) => d.venueId === selectedRallyVenue) ?? null;
  const selectionProblem = !selectedRallyVenue
    ? null
    : !selectedDestination
      ? `${VENUE_BY_ID[selectedRallyVenue]?.shortName ?? 'Destinația aleasă'} nu mai are ofertă. Alege altă destinație.`
      : selectedDestination.unavailable
        ? `${selectedDestination.name}: ${selectedDestination.unavailable} Alege altă destinație.`
        : null;

  useEffect(() => {
    if (preferredRallyVenueId && VENUE_BY_ID[preferredRallyVenueId]) {
      setSelectedRallyVenue(preferredRallyVenueId);
      rallySectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  }, [preferredRallyVenueId]);

  // Privacy staleness rule: known only when checkedInAtMs > 0 and age <= 30 min.
  // Anything with checkedInAtMs === 0 or older than 30 min renders as unknown location.
  const memberBuckets = useMemo(() => {
    if (!activeSquad) {
      return {
        active: [] as Array<{ m: SquadGroup['members'][number]; secAgo: number }>,
        unknown: [] as Array<{ m: SquadGroup['members'][number]; reason: 'not_sharing' | 'expired' }>,
      };
    }
    const active: Array<{ m: SquadGroup['members'][number]; secAgo: number }> = [];
    const unknown: Array<{ m: SquadGroup['members'][number]; reason: 'not_sharing' | 'expired' }> = [];

    for (const m of activeSquad.members) {
      const isMe = m.memberId === deviceId;
      const suppressedLocally =
        isMe && locallyStoppedAtMs !== null && m.checkedInAtMs <= locallyStoppedAtMs;

      if (suppressedLocally || !m.checkedInAtMs || m.checkedInAtMs <= 0 || !m.lastZoneId) {
        unknown.push({ m, reason: 'not_sharing' });
        continue;
      }

      const ageMs = effectiveNowMs - m.checkedInAtMs;
      if (ageMs > CHECKIN_MAX_AGE_MS) {
        unknown.push({ m, reason: 'expired' });
        continue;
      }

      const secAgo = Math.max(0, Math.floor(ageMs / 1000));
      active.push({ m, secAgo });
    }
    active.sort((a, b) => a.secAgo - b.secAgo);
    unknown.sort((a, b) => (a.m.memberId === deviceId ? -1 : b.m.memberId === deviceId ? 1 : 0));
    return { active, unknown };
  }, [activeSquad, deviceId, effectiveNowMs, locallyStoppedAtMs]);

  const recentSquadPings = useMemo(() => {
    if (!activeSquad) return [];
    return pings
      .filter((p) => p.squadId === activeSquad.squadId && effectiveNowMs - p.sentAtMs < 180000)
      .slice(-2);
  }, [pings, activeSquad, effectiveNowMs]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = displayName.trim();
    if (!clean) {
      setFormError('Introdu un prenume scurt (max 16 caractere).');
      return;
    }
    setFormError(null);
    setSubmitting(true);
    try {
      await onCreateSquad(clean.slice(0, 16));
    } catch {
      setFormError('Nu am putut crea grupul. Verifică conexiunea.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = displayName.trim() || 'Prieten';
    const cleanCode = joinCodeInput.trim().toUpperCase();
    if (cleanCode.length < 4) {
      setFormError('Introdu codul de 6 caractere primit de la prieteni.');
      return;
    }
    setFormError(null);
    setSubmitting(true);
    try {
      await onJoinSquad(cleanCode, cleanName.slice(0, 16));
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      setFormError(
        code === 'NOT_FOUND'
          ? 'Nu există un grup cu acest cod. Verifică literele.'
          : code === 'SQUAD_FULL'
            ? 'Grupul e deja complet (max 8).'
            : code === 'RATE_LIMITED'
              ? 'Prea multe încercări. Așteaptă un minut.'
              : /^[A-Z_]+$/.test(code)
                ? 'Nu am putut intra în grup. Încearcă din nou.'
                : 'Fără conexiune. Încearcă din nou când revine semnalul.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handlePing = async (memberId: string) => {
    if (!activeSquad) return;
    const myName = me?.displayName ?? (displayName.trim() || 'Un prieten');
    setFriendsError(null);
    try {
      await onPingMember(activeSquad.squadId, memberId, myName);
      setPingSentMap((prev) => ({ ...prev, [memberId]: Date.now() }));
    } catch {
      setFriendsError('Nu am putut trimite semnalul. Verifică conexiunea.');
    }
  };

  const handleStopSharing = async () => {
    if (!activeSquad || stoppingSharing) return;
    setStopError(null);
    setStopNotice(null);
    setStoppingSharing(true);
    try {
      if (onStopSharing) {
        await onStopSharing(activeSquad.squadId);
      } else {
        const res = await fetch('/api/squads/stop-sharing', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ squadId: activeSquad.squadId }),
        });
        if (!res.ok) {
          throw new Error(`HTTP_${res.status}`);
        }
        const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (data && data.ok === false) {
          throw new Error(data.error || 'STOP_SHARING_FAILED');
        }
      }
      setLocallyStoppedAtMs(effectiveNowMs);
      setStopNotice('Gata, prietenii nu te mai văd.');
    } catch {
      setStopError('Nu am putut opri partajarea. Verifică conexiunea și încearcă din nou.');
    } finally {
      setStoppingSharing(false);
    }
  };

  const handleManualCheckin = async (zoneId: string) => {
    if (!activeSquad || checkingInSelf) return;
    setStopError(null);
    setStopNotice(null);
    setCheckingInSelf(true);
    try {
      setLocallyStoppedAtMs(null);
      await onSelfCheckinZone(zoneId, activeSquad.squadId);
    } catch {
      setStopError('Nu am putut trimite check-in-ul. Încearcă din nou.');
    } finally {
      setCheckingInSelf(false);
    }
  };

  const handleAddDemoFriends = async () => {
    if (!activeSquad || addingFriends) return;
    setFriendsError(null);
    setAddingFriends(true);
    try {
      const res = await fetch('/api/squads/demo-friends', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ squadId: activeSquad.squadId }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (!res.ok || !data?.ok) throw new Error(`HTTP_${res.status}`);
    } catch {
      setFriendsError('Nu am putut adăuga prietenii demo.');
    } finally {
      setAddingFriends(false);
    }
  };

  const handleLeave = async () => {
    if (!activeSquad || leaving) return;
    setLeaveError(null);
    setLeaving(true);
    try {
      await onLeaveSquad(activeSquad.squadId);
      clearSquadLocalState(activeSquad.squadId);
    } catch {
      setLeaveError('Nu am putut ieși din grup. Verifică conexiunea și încearcă din nou.');
    } finally {
      setLeaving(false);
    }
  };

  const inviteUrl = activeSquad
    ? `${typeof window !== 'undefined' ? window.location.origin : 'https://nibiru.net'}/?join=${activeSquad.joinCode}`
    : '';

  const mySuppressed = Boolean(
    me && locallyStoppedAtMs !== null && me.checkedInAtMs <= locallyStoppedAtMs,
  );
  const mySharingActive = Boolean(
    me && !mySuppressed && isMemberLocationKnown(me, effectiveNowMs),
  );
  const myRemainingMin =
    mySharingActive && me
      ? Math.max(
          1,
          Math.ceil((CHECKIN_MAX_AGE_MS - Math.max(0, effectiveNowMs - me.checkedInAtMs)) / 60_000),
        )
      : 0;
  const activeMembers = memberBuckets.active;
  const unknownMembers = memberBuckets.unknown;
  const pingLabel = (name: string) => `Întreabă-l pe ${name} unde e`;

  const renderPingButton = (memberId: string, name: string, justPinged: boolean) => (
    <button
      type="button"
      onClick={() => void handlePing(memberId)}
      className="qr-btn qr-btn-quiet"
      aria-label={justPinged ? `Cerere trimisă către ${name}` : pingLabel(name)}
      title="Întreabă unde e"
      style={{
        width: 44,
        height: 44,
        padding: 0,
        flexShrink: 0,
        color: justPinged ? 'var(--clear)' : 'var(--accent)',
      }}
    >
      {justPinged ? <Check size={17} strokeWidth={2.5} /> : <Bell size={16} />}
    </button>
  );

  return (
    <div
      className="no-scrollbar qa-scroll"
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        background: 'var(--bg)',
        padding: 'calc(var(--head-h) + 12px) 16px calc(var(--dock-h) + 16px)',
      }}
    >
      {top ? <div style={{ marginBottom: 12 }}>{top}</div> : null}
      <div style={{ paddingTop: 4 }}>
        <h1 className="text-title" style={{ margin: 0, color: 'var(--ink)' }}>
          Grupul tău
        </h1>
      </div>

      {/* HARD BLOCK: Under-16 Romania Law 190/2018 Art. 8 */}
      {effectiveAgeBand === 'under16' ? (
        <div style={HERO_CARD}>
          <h2 style={HERO_TITLE}>Indisponibil sub 16 ani</h2>
          <p style={HERO_BODY}>
            Grupurile sunt doar pentru 16+ (Legea 190/2018). Harta și cozile merg în continuare.
          </p>
          <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 20 }}>
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => onSelectZoneOnMap('water-sud')}
              style={PRIMARY_BTN}
            >
              Vezi Apă Gratuită pe hartă
            </button>
            {hostContext.mode === 'standalone-pwa' && (
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                onClick={() => {
                  setSelfAgeChoice('unknown');
                  try {
                    sessionStorage.removeItem(AGE_ATTEST_KEY);
                  } catch {
                    // ignore
                  }
                }}
                style={SECONDARY_BTN}
              >
                Reverifică selecția de vârstă
              </button>
            )}
          </div>
        </div>
      ) : effectiveAgeBand === 'unknown' ? (
        /* Explicit 16+ gate in standalone PWA */
        <div style={HERO_CARD}>
          <h2 style={HERO_TITLE}>Ai cel puțin 16 ani?</h2>
          <p style={HERO_BODY}>
            Grupurile sunt doar pentru 16+.
          </p>
          <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 20 }}>
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => setAgeAttest('16+')}
              style={PRIMARY_BTN}
            >
              Da, am cel puțin 16 ani
            </button>
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              onClick={() => setAgeAttest('under16')}
              style={SECONDARY_BTN}
            >
              Am sub 16 ani
            </button>
          </div>
        </div>
      ) : !activeSquad ? (
        /* Create or join an ephemeral max-8 night squad */
        <div className="animate-fade-up">
          <div style={HERO_CARD}>
            <h2 style={HERO_TITLE}>Găsiți-vă în mulțime</h2>
            <p style={HERO_BODY}>
              Vezi în ce zonă sunt prietenii și mergeți împreună la un bar liber, cu voucher.
            </p>
          </div>

          <div style={{ display: 'flex', justifyContent: 'center', marginTop: 20 }}>
            <div className="seg" role="group" aria-label="Creează sau intră într-un grup" style={{ width: '100%' }}>
              <button
                type="button"
                aria-pressed={mode === 'create'}
                onClick={() => {
                  setMode('create');
                  setFormError(null);
                }}
                style={{ flex: 1, fontSize: 14 }}
              >
                Grup nou
              </button>
              <button
                type="button"
                aria-pressed={mode === 'join'}
                onClick={() => {
                  setMode('join');
                  setFormError(null);
                }}
                style={{ flex: 1, fontSize: 14 }}
              >
                Am un cod
              </button>
            </div>
          </div>

          <form
            onSubmit={mode === 'create' ? handleCreate : handleJoin}
            style={{ marginTop: 16, display: 'grid', gap: 14 }}
          >
            {mode === 'join' && (
              <div style={{ display: 'grid', gap: 6 }}>
                <label htmlFor="qr-squad-code" className="kicker" style={{ paddingLeft: 4 }}>
                  Codul primit de la un prieten
                </label>
                <input
                  id="qr-squad-code"
                  type="text"
                  maxLength={8}
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                  placeholder="ex. NIB42K"
                  autoCapitalize="characters"
                  autoComplete="off"
                  spellCheck={false}
                  className="field font-code"
                  style={{
                    width: '100%',
                    height: 52,
                    fontSize: 20,
                    fontWeight: 600,
                    letterSpacing: '0.14em',
                    textTransform: 'uppercase',
                    textAlign: 'center',
                  }}
                />
              </div>
            )}

            <div style={{ display: 'grid', gap: 6 }}>
              <label htmlFor="qr-squad-name" className="kicker" style={{ paddingLeft: 4 }}>
                Prenumele tău în grup
              </label>
              <input
                id="qr-squad-name"
                type="text"
                maxLength={16}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="ex. Andrei"
                autoComplete="given-name"
                className="field"
                style={{ width: '100%' }}
              />
            </div>

            {formError && (
              <div role="alert" style={{ fontSize: 13, color: 'var(--jam)', paddingLeft: 4 }}>
                {formError}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="qr-btn qr-btn-primary"
              style={{ ...PRIMARY_BTN, marginTop: 4 }}
            >
              <Users size={18} />
              {mode === 'create'
                ? submitting
                  ? 'Se creează…'
                  : 'Creează grup nou'
                : submitting
                  ? 'Se intră…'
                  : 'Intră în grup'}
            </button>
          </form>

          <p style={{ ...FOOTNOTE, margin: '14px 4px 0', textAlign: 'center' }}>
            Maxim 8 prieteni. Se șterge la 06:00.
          </p>
        </div>
      ) : (
        /* Active squad */
        <div className="animate-fade-up">
          {/* Invite card: join code, expiry, QR toggle */}
          <div className="card" style={{ marginTop: 20, padding: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div className="kicker">Cod invitație</div>
                <div
                  className="font-code"
                  style={{
                    fontSize: 26,
                    fontWeight: 600,
                    letterSpacing: '0.12em',
                    color: 'var(--ink)',
                    marginTop: 2,
                    lineHeight: 1.15,
                  }}
                >
                  {activeSquad.joinCode}
                </div>
                <div className="num" style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                  Se șterge la{' '}
                  {new Date(activeSquad.expiresAtMs).toLocaleTimeString('ro-RO', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowInviteQr((s) => !s)}
                aria-expanded={showInviteQr}
                className="qr-btn qr-btn-quiet"
                style={{ height: 44, padding: '0 14px', fontSize: 14, flexShrink: 0 }}
              >
                <QrCode size={15} />
                {showInviteQr ? 'Ascunde' : 'Invită'}
              </button>
            </div>

            {showInviteQr && (
              <div
                className="animate-fade-up"
                style={{
                  marginTop: 16,
                  paddingTop: 16,
                  boxShadow: 'inset 0 0.5px 0 var(--rule)',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 12,
                }}
              >
                <div
                  style={{
                    padding: 12,
                    borderRadius: 'var(--r-lg)',
                    background: 'var(--paper)',
                    color: 'var(--paper-ink)',
                    boxShadow: 'inset 0 0 0 1px var(--paper-rule)',
                  }}
                >
                  <QrSvg value={inviteUrl} size={152} fg="currentColor" bg="transparent" label="QR invitație grup" />
                </div>
                <div style={{ fontSize: 13, color: 'var(--body)', textAlign: 'center' }}>
                  Prietenii scanează QR-ul sau scriu codul.
                </div>
              </div>
            )}
          </div>

          {/* Incoming ping */}
          {recentSquadPings.length > 0 && (
            <div
              role="status"
              style={{
                marginTop: 16,
                padding: '12px 12px 12px 14px',
                borderRadius: 'var(--r-lg)',
                background: 'var(--build-bg)',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 20,
                  display: 'grid',
                  placeItems: 'center',
                  color: 'var(--build)',
                  flexShrink: 0,
                }}
              >
                <Bell size={16} />
              </span>
              <span style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: 1.35, color: 'var(--ink)' }}>
                <strong style={{ fontWeight: 600 }}>
                  {recentSquadPings[recentSquadPings.length - 1].fromName}
                </strong>{' '}
                vrea să știe unde ești.
              </span>
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                disabled={checkingInSelf}
                onClick={() => void handleManualCheckin(userZoneId ?? 'bar-nord')}
                style={{ height: 44, padding: '0 14px', fontSize: 14, flexShrink: 0 }}
              >
                Confirmă {zoneName(userZoneId ?? 'bar-nord', 'zona')}
              </button>
            </div>
          )}

          {/* My sharing state + alert mute */}
          <SectionHeader title="Unde ești" />
          <div className="group">
            <div className="sa-privacy-row">
              <div className="sa-privacy-head">
                <span
                  aria-hidden="true"
                  className={`sa-status-badge ${mySharingActive ? 'sa-status-badge--on' : 'sa-status-badge--off'}`}
                >
                  {mySharingActive ? <MapPin size={17} /> : <EyeOff size={17} />}
                </span>
                <div className="sa-privacy-text">
                  <div className="sa-privacy-title">
                    {mySharingActive && me
                      ? `Prietenii te văd în ${zoneName(me.lastZoneId, me.lastZoneName)}`
                      : 'Prietenii nu te văd'}
                  </div>
                  <div className="sa-privacy-sub num">
                    {mySharingActive
                      ? `Încă ${myRemainingMin} min, apoi dispare`
                      : 'Scanează un poster QR ca să le arăți zona'}
                  </div>
                </div>
              </div>

              {(mySharingActive || (userZoneId && VENUE_BY_ID[userZoneId])) && (
                <div className="sa-privacy-actions">
                  {mySharingActive ? (
                    <button
                      type="button"
                      onClick={() => void handleStopSharing()}
                      disabled={stoppingSharing}
                      className="qr-btn sa-stop-btn sa-stop-btn--active"
                    >
                      <EyeOff size={15} />
                      {stoppingSharing ? 'Se oprește…' : 'Ascunde-mă'}
                    </button>
                  ) : (
                    userZoneId && (
                      <button
                        type="button"
                        disabled={checkingInSelf}
                        onClick={() => void handleManualCheckin(userZoneId)}
                        className="qr-btn qr-btn-quiet sa-share-btn"
                      >
                        <MapPin size={15} />
                        {checkingInSelf
                          ? 'Se trimite…'
                          : `Arată-le ${zoneName(userZoneId, VENUE_BY_ID[userZoneId].shortName)}`}
                      </button>
                    )
                  )}
                </div>
              )}

              {stopError && (
                <div role="alert" className="sa-feedback-err">
                  {stopError}
                </div>
              )}
              {stopNotice && !stopError && (
                <div role="status" className="sa-feedback-ok">
                  {stopNotice}
                </div>
              )}
            </div>

            <div className="sa-mute-row">
              <span
                aria-hidden="true"
                className={`sa-mute-icon ${alertsMuted ? 'sa-mute-icon--muted' : ''}`}
              >
                {alertsMuted ? <BellOff size={16} /> : <Bell size={16} />}
              </span>
              <div className="sa-privacy-text">
                <div id="sa-mute-label" className="sa-privacy-title">
                  Anunță-mă când apare un prieten
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={!alertsMuted}
                aria-labelledby="sa-mute-label"
                onClick={() => setAlertsMuted(!alertsMuted)}
                className="sa-switch"
              >
                <span className="sa-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Group invitation: the fan picks a destination deliberately, then sends it (#22) */}
          <div ref={rallySectionRef}>
            <SectionHeader title="Mergeți împreună" detail="voucher pentru fiecare" />
            <div className="card" style={{ padding: 16 }}>
              <p style={{ ...FOOTNOTE, marginBottom: 10 }}>
                Alege unde vreți să mergeți. Alegerea rămâne a ta până trimiți invitația.
              </p>
              <div role="radiogroup" aria-label="Alege destinația" style={{ display: 'grid', gap: 8 }}>
                {destinations.map((d) => {
                  const active = selectedRallyVenue === d.venueId;
                  const mark = d.waitMin != null ? queueMark(d.waitMin) : null;
                  return (
                    <button
                      key={d.venueId}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setSelectedRallyVenue(d.venueId)}
                      style={{
                        display: 'grid',
                        gap: 2,
                        textAlign: 'left',
                        minHeight: 56,
                        padding: '10px 12px',
                        borderRadius: 'var(--r-lg)',
                        cursor: 'pointer',
                        background: active ? 'color-mix(in srgb, var(--accent) 12%, var(--raised))' : 'var(--raised)',
                        border: active ? '2px solid var(--accent)' : '1px solid var(--rule)',
                        color: 'var(--ink)',
                        opacity: d.unavailable ? 0.65 : 1,
                      }}
                    >
                      <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 15, fontWeight: 600 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                          {active && <Check size={14} aria-hidden="true" />}
                          {d.name}
                          <span style={{ fontWeight: 400, color: 'var(--muted)' }}> · {KIND_RO[d.kind] ?? d.kind}</span>
                        </span>
                        {mark && (
                          <span className="num" style={{ color: mark.color, fontSize: 14 }}>
                            {mark.glyph} {d.waitMin} min
                          </span>
                        )}
                      </span>
                      <span className="num" style={{ fontSize: 13, color: 'var(--body)' }}>
                        −{d.discountPct}% (max {d.discountCapRon} lei) · {d.sponsorName}
                      </span>
                      <span style={{ fontSize: 13, color: d.unavailable ? 'var(--jam)' : 'var(--muted)' }}>
                        {d.unavailable ??
                          [
                            d.placesLeft != null ? `${d.placesLeft} locuri cu voucher` : null,
                            d.needs18 ? 'doar 18+' : 'fără limită de vârstă',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                      </span>
                    </button>
                  );
                })}
              </div>
              {destinations.length === 0 && (
                <div style={{ ...FOOTNOTE }}>Nicio ofertă acum. Invitația se poate trimite când pornește una.</div>
              )}
              {selectionProblem && (
                <p role="alert" style={{ ...FOOTNOTE, color: 'var(--jam)', marginTop: 10 }}>
                  {selectionProblem}
                </p>
              )}
              {activeSquad.members.length > 1 ? (
                <RallyApproval
                  squadId={activeSquad.squadId}
                  venueId={selectedDestination && !selectionProblem ? selectedDestination.venueId : null}
                  venueName={selectedDestination?.name ?? null}
                  isOnline={isOnline}
                  defaultFromZoneId={userZoneId}
                  onClaim={(agreedVenueId) => onClaimSquadRally(activeSquad.squadId, agreedVenueId)}
                />
              ) : (
                <p style={{ ...FOOTNOTE, marginTop: 12 }}>
                  Invită prieteni în grup: după ce toți confirmă aceeași destinație, fiecare primește un voucher.
                </p>
              )}
            </div>
          </div>

          {/* Members: zone of the last check-in within 30 min, otherwise unknown */}
          <SectionHeader title="Membri" detail={`${activeSquad.members.length} din 8`} />
          <div className="group">
            {activeMembers.map(({ m, secAgo }) => {
              const isFaded = secAgo >= 900;
              const isMe = m.memberId === deviceId;
              const justPinged = Boolean(
                pingSentMap[m.memberId] && nowMs - pingSentMap[m.memberId] < 15000,
              );
              const distM =
                !isMe && userZoneId && VENUE_BY_ID[userZoneId] && VENUE_BY_ID[m.lastZoneId]
                  ? walkMetersBetween(userZoneId, m.lastZoneId)
                  : null;
              return (
                <div
                  key={m.memberId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '0 12px 0 0',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onSelectZoneOnMap(m.lastZoneId)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      minHeight: 64,
                      padding: '10px 4px 10px 16px',
                      textAlign: 'left',
                      background: 'transparent',
                      border: 0,
                      cursor: 'pointer',
                      color: 'inherit',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 12,
                    }}
                  >
                    <Avatar name={m.displayName} swatch={m.swatch} dim={isFaded} />
                    <span style={{ flex: 1, minWidth: 0, opacity: isFaded ? 0.65 : 1 }}>
                      <span
                        style={{
                          display: 'block',
                          fontSize: 16,
                          fontWeight: 600,
                          letterSpacing: '-0.015em',
                          color: 'var(--ink)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {m.displayName}
                        {isMe && (
                          <span style={{ fontWeight: 500, color: 'var(--muted)' }}> · Tu</span>
                        )}
                      </span>
                      <span
                        className="num"
                        style={{
                          display: 'block',
                          fontSize: 13,
                          color: 'var(--muted)',
                          marginTop: 2,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {zoneName(m.lastZoneId, m.lastZoneName)} · {formatRelativeAge(secAgo)}
                      </span>
                    </span>
                    {distM !== null && (
                      <span
                        className="num"
                        style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted)', flexShrink: 0 }}
                      >
                        {t.dist(distM)}
                      </span>
                    )}
                  </button>
                  {!isMe && renderPingButton(m.memberId, m.displayName, justPinged)}
                </div>
              );
            })}
            {unknownMembers.map(({ m }) => {
              const isMe = m.memberId === deviceId;
              const justPinged = Boolean(
                pingSentMap[m.memberId] && nowMs - pingSentMap[m.memberId] < 15000,
              );
              return (
                <div key={m.memberId} className="sa-unknown-row">
                  <Avatar name={m.displayName} swatch={m.swatch} dim />
                  <div className="sa-unknown-info">
                    <div className="sa-unknown-name">
                      {m.displayName}
                      {isMe && (
                        <span style={{ fontWeight: 500, color: 'var(--muted)' }}> · Tu</span>
                      )}
                    </div>
                    <div className="sa-unknown-sub num">Zonă necunoscută</div>
                  </div>
                  {!isMe && renderPingButton(m.memberId, m.displayName, justPinged)}
                </div>
              );
            })}
            {activeSquad.members.length === 1 && (
              <DemoTape className="sa-demo-friends">
              <button
                type="button"
                onClick={() => void handleAddDemoFriends()}
                disabled={addingFriends}
                className="sa-unknown-row"
                style={{ width: '100%', border: 0, background: 'transparent', cursor: 'pointer', color: 'var(--accent-text)', font: 'inherit', textAlign: 'left' }}
              >
                <span
                  aria-hidden="true"
                  style={{ width: 42, height: 42, display: 'grid', placeItems: 'center', flexShrink: 0 }}
                >
                  <UserPlus size={18} />
                </span>
                <span style={{ fontSize: 16, fontWeight: 600 }}>
                  {addingFriends ? 'Se adaugă…' : 'Adaugă 3 prieteni demo'}
                </span>
              </button>
              </DemoTape>
            )}
          </div>
          {friendsError && (
            <div role="alert" className="sa-feedback-err" style={{ marginTop: 8 }}>
              {friendsError}
            </div>
          )}

          {/* Leave and delete (destructive) */}
          <button
            type="button"
            onClick={() => void handleLeave()}
            disabled={leaving}
            className="qr-btn qr-btn-quiet"
            style={{ ...SECONDARY_BTN, width: '100%', marginTop: 28, color: 'var(--jam)' }}
          >
            <LogOut size={16} />
            {leaving ? 'Se iese…' : 'Ieși din grup'}
          </button>
          {leaveError && (
            <div role="alert" className="sa-feedback-err" style={{ marginTop: 8 }}>
              {leaveError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default SquadTab;
