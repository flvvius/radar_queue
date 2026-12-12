import React, { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Bell,
  BellOff,
  EyeOff,
  LogOut,
  MapPin,
  QrCode,
  ShieldAlert,
  ShieldCheck,
  Users,
  Check,
  Clock,
} from 'lucide-react';
import type { SquadGroup, SquadPing, VenueLiveState } from '@/engine/types';
import { TARGET_BAR_IDS, VENUE_BY_ID, walkMetersBetween } from '@/engine/nibiru-venues';
import { QrSvg } from '@/components/QrSvg';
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
  squad: SquadGroup | null;
  pings: SquadPing[];
  live: Record<string, VenueLiveState>;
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

const FOOTNOTE: CSSProperties = { fontSize: 13, lineHeight: 1.4, color: 'var(--muted)', margin: 0 };

const HERO_CARD: CSSProperties = {
  marginTop: 20,
  padding: '28px 20px 20px',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  textAlign: 'center',
};

const HERO_TITLE: CSSProperties = { margin: '18px 0 8px', fontSize: 24, color: 'var(--ink)' };

const HERO_BODY: CSSProperties = {
  margin: 0,
  fontSize: 15,
  lineHeight: 1.45,
  color: 'var(--body)',
  maxWidth: 330,
};

const PRIMARY_BTN: CSSProperties = { height: 52, fontSize: 17, padding: '0 20px' };
const SECONDARY_BTN: CSSProperties = { height: 48, fontSize: 15, padding: '0 20px' };

/* Queue state: colour + glyph + minutes, never colour alone. */
function queueMark(min: number): { glyph: string; color: string } {
  if (min <= 5) return { glyph: '●', color: 'var(--clear)' };
  if (min <= 14) return { glyph: '▲', color: 'var(--build)' };
  return { glyph: '◆', color: 'var(--jam)' };
}

function formatDistance(m: number): string {
  if (m < 1000) return `${m} m`;
  return `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function HeroGlyph({ tint, children }: { tint: string; children: ReactNode }) {
  return (
    <div
      aria-hidden="true"
      style={{
        width: 76,
        height: 76,
        borderRadius: '50%',
        display: 'grid',
        placeItems: 'center',
        background: `color-mix(in srgb, ${tint} 16%, transparent)`,
        color: tint,
      }}
    >
      {children}
    </div>
  );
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
}: SquadTabProps) {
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
  const [selectedRallyVenue, setSelectedRallyVenue] = useState<string>(() =>
    preferredRallyVenueId && VENUE_BY_ID[preferredRallyVenueId] ? preferredRallyVenueId : 'sunset-bar',
  );
  const [pingSentMap, setPingSentMap] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [mode, setMode] = useState<'create' | 'join'>(initialJoinCode ? 'join' : 'create');
  const [stoppingSharing, setStoppingSharing] = useState(false);
  const [checkingInSelf, setCheckingInSelf] = useState(false);
  const [locallyStoppedAtMs, setLocallyStoppedAtMs] = useState<number | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [stopNotice, setStopNotice] = useState<string | null>(null);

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
      : hostContext.ageBand === '16+'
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

  // Pick default rally venue as the quietest open target bar
  const openTargetBars = useMemo(() => {
    return TARGET_BAR_IDS.map((id) => ({
      id,
      venue: VENUE_BY_ID[id],
      st: live[id],
    }))
      .filter((x) => x.st && x.st.opStatus === 'open' && x.st.severity !== 'paused')
      .sort((a, b) => (a.st?.effectiveWaitMin ?? 20) - (b.st?.effectiveWaitMin ?? 20));
  }, [live]);

  useEffect(() => {
    if (preferredRallyVenueId && VENUE_BY_ID[preferredRallyVenueId]) {
      setSelectedRallyVenue(preferredRallyVenueId);
      rallySectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  }, [preferredRallyVenueId]);

  useEffect(() => {
    if (
      openTargetBars.length > 0 &&
      !openTargetBars.some((b) => b.id === selectedRallyVenue)
    ) {
      setSelectedRallyVenue(openTargetBars[0].id);
    }
  }, [openTargetBars, selectedRallyVenue]);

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
    } catch {
      setFormError('Cod invalid sau grup deja complet (max 8).');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePing = async (memberId: string) => {
    if (!activeSquad) return;
    const myName = me?.displayName ?? (displayName.trim() || 'Un prieten');
    await onPingMember(activeSquad.squadId, memberId, myName);
    setPingSentMap((prev) => ({ ...prev, [memberId]: Date.now() }));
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
      setStopNotice('Partajarea a fost oprită. Zona ta apare acum ca necunoscută.');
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

  const handleLeave = async () => {
    if (!activeSquad) return;
    clearSquadLocalState(activeSquad.squadId);
    await onLeaveSquad(activeSquad.squadId);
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
  const mySecAgo =
    mySharingActive && me ? Math.max(0, Math.floor((effectiveNowMs - me.checkedInAtMs) / 1000)) : 0;
  const myRemainingMin =
    mySharingActive && me
      ? Math.max(
          1,
          Math.ceil((CHECKIN_MAX_AGE_MS - Math.max(0, effectiveNowMs - me.checkedInAtMs)) / 60_000),
        )
      : 0;
  const otherMemberCount = activeSquad
    ? activeSquad.members.filter((m) => m.memberId !== deviceId).length
    : 0;
  const audienceText = mySharingActive
    ? otherMemberCount === 0
      ? 'Audiență: grupul tău (0 alți prieteni acum)'
      : otherMemberCount === 1
        ? 'Audiență: 1 prieten din grup · doar zona'
        : `Audiență: ${otherMemberCount} prieteni din grup · doar zona`
    : otherMemberCount === 0
      ? 'Audiență: nimeni · doar tu în grup'
      : otherMemberCount === 1
        ? 'Audiență: nimeni (1 prieten în grup)'
        : `Audiență: nimeni (${otherMemberCount} prieteni în grup)`;

  const activeMembers = memberBuckets.active;
  const unknownMembers = memberBuckets.unknown;
  const pingLabel = (name: string) => `Cere check-in de la ${name}`;

  const renderPingButton = (memberId: string, name: string, justPinged: boolean) => (
    <button
      type="button"
      onClick={() => void handlePing(memberId)}
      className="qr-btn qr-btn-quiet"
      aria-label={justPinged ? `Cerere trimisă către ${name}` : pingLabel(name)}
      title="Cere check-in"
      style={{
        width: 36,
        height: 36,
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
      className="no-scrollbar"
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        background: 'transparent',
        padding: 'calc(var(--head-h) + 12px) 16px calc(var(--dock-h) + 16px)',
      }}
    >
      <div style={{ padding: '4px 4px 0' }}>
        <h1 className="text-title" style={{ margin: 0, color: 'var(--ink)' }}>
          Grupul tău
        </h1>
        <div className="num" style={{ ...FOOTNOTE, marginTop: 4 }}>
          Grup efemer · Legea 190/2018 · 16+
        </div>
      </div>

      {/* HARD BLOCK: Under-16 Romania Law 190/2018 Art. 8 */}
      {effectiveAgeBand === 'under16' ? (
        <div className="card animate-fade-up" style={HERO_CARD}>
          <HeroGlyph tint="var(--build)">
            <ShieldAlert size={34} />
          </HeroGlyph>
          <h2 className="text-title" style={HERO_TITLE}>Indisponibil sub 16 ani</h2>
          <p style={HERO_BODY}>
            Conform Art. 8 din Legea nr. 190/2018 (GDPR România), partajarea prezenței pe zone în grupuri și ofertele pentru baruri nu sunt activate pentru participanții sub 16 ani.
          </p>
          <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 20 }}>
            <button
              type="button"
              className="qr-btn qr-btn-accent"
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
          <p style={{ ...FOOTNOTE, margin: '16px 0 0' }}>
            {hostContext.mode !== 'standalone-pwa'
              ? 'Vârsta este transmisă direct de aplicația gazdă Nibiru / Beach, Please! și nu poate fi modificată din modulul web.'
              : 'Poți folosi în continuare harta live a cozilor, Food Court, Toalete și punctele de Apă Gratuită.'}
          </p>
        </div>
      ) : effectiveAgeBand === 'unknown' ? (
        /* Explicit 16+ gate in standalone PWA */
        <div className="card animate-fade-up" style={HERO_CARD}>
          <HeroGlyph tint="var(--accent)">
            <Users size={34} />
          </HeroGlyph>
          <h2 className="text-title" style={HERO_TITLE}>Ai cel puțin 16 ani?</h2>
          <p style={HERO_BODY}>
            Grupul de noapte afișează doar zona ultimului check-in QR, fără GPS continuu, și acceptă maxim 8 prieteni.
          </p>
          <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 20 }}>
            <button
              type="button"
              className="qr-btn qr-btn-accent"
              onClick={() => setAgeAttest('16+')}
              style={PRIMARY_BTN}
            >
              Confirm că am 16+ ani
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
          <p style={{ ...FOOTNOTE, margin: '16px 0 0' }}>
            Se șterge automat la 06:00. În România (Legea 190/2018), funcția este disponibilă exclusiv pentru 16+.
          </p>
        </div>
      ) : !activeSquad ? (
        /* Create or join an ephemeral max-8 night squad */
        <div className="animate-fade-up">
          <div className="card" style={{ ...HERO_CARD, paddingBottom: 24 }}>
            <HeroGlyph tint="var(--accent)">
              <Users size={34} />
            </HeroGlyph>
            <h2 className="text-title" style={HERO_TITLE}>Găsiți-vă în mulțime</h2>
            <p style={HERO_BODY}>
              Vezi în ce zonă au făcut check-in manual prietenii tăi și strângeți-vă la un bar liber cu un voucher de grup.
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
              className="qr-btn qr-btn-accent"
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
            Maxim 8 prieteni. Partajarea pornește oprită — fără GPS, fără chat. Totul se șterge la 06:00.
          </p>
        </div>
      ) : (
        /* Active squad */
        <div className="animate-fade-up">
          {/* Invite card: join code, size, QR toggle */}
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
                  {activeSquad.members.length} din 8 membri
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowInviteQr((s) => !s)}
                aria-expanded={showInviteQr}
                className="qr-btn qr-btn-quiet"
                style={{ height: 36, padding: '0 14px', fontSize: 14, flexShrink: 0 }}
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
                <div style={{ fontSize: 13, lineHeight: 1.45, color: 'var(--body)', textAlign: 'center', maxWidth: 280 }}>
                  Prietenii scanează QR-ul sau introduc codul{' '}
                  <strong className="font-code" style={{ color: 'var(--ink)' }}>
                    {activeSquad.joinCode}
                  </strong>
                  . Maxim 8 membri; datele dispar la 06:00.
                </div>
              </div>
            )}
          </div>

          <div
            className="num"
            style={{ ...FOOTNOTE, display: 'flex', alignItems: 'center', gap: 5, margin: '8px 4px 0' }}
          >
            <Clock size={12} aria-hidden="true" />
            <span>
              Se șterge la{' '}
              {new Date(activeSquad.expiresAtMs).toLocaleTimeString('ro-RO', {
                hour: '2-digit',
                minute: '2-digit',
              })}{' '}
              · doar zone, fără GPS
            </span>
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
                  width: 32,
                  height: 32,
                  borderRadius: '50%',
                  display: 'grid',
                  placeItems: 'center',
                  background: 'color-mix(in srgb, var(--build) 22%, transparent)',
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
                cere un check-in rapid de zonă.
              </span>
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                disabled={checkingInSelf}
                onClick={() => void handleManualCheckin(userZoneId ?? 'bar-nord')}
                style={{ height: 36, padding: '0 14px', fontSize: 14, flexShrink: 0 }}
              >
                Confirmă {zoneName(userZoneId ?? 'bar-nord', 'zona')}
              </button>
            </div>
          )}

          {/* Privacy, audience, stop-sharing, local alert mute, manual sharing explanation */}
          <SectionHeader title="Confidențialitate și alerte" detail="doar manual" />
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
                      ? `Partajezi: ${zoneName(me.lastZoneId, me.lastZoneName)}`
                      : 'Locația ta: zonă necunoscută'}
                  </div>
                  <div className="sa-privacy-sub num">
                    {mySharingActive
                      ? `Check-in ${formatRelativeAge(mySecAgo)} · expiră în ${myRemainingMin} min`
                      : 'Partajarea este oprită · vizibilă doar după check-in manual'}
                  </div>
                  <div className="sa-audience-line num">
                    <Users size={13} aria-hidden="true" />
                    <span>{audienceText}</span>
                  </div>
                </div>
              </div>

              <div className="sa-privacy-actions">
                <button
                  type="button"
                  onClick={() => void handleStopSharing()}
                  disabled={!mySharingActive || stoppingSharing}
                  className={`qr-btn sa-stop-btn ${mySharingActive ? 'sa-stop-btn--active' : 'qr-btn-quiet'}`}
                >
                  <EyeOff size={15} />
                  {stoppingSharing
                    ? 'Se oprește…'
                    : mySharingActive
                      ? 'Oprește partajarea'
                      : 'Partajare oprită'}
                </button>
                {!mySharingActive && userZoneId && VENUE_BY_ID[userZoneId] && (
                  <button
                    type="button"
                    disabled={checkingInSelf}
                    onClick={() => void handleManualCheckin(userZoneId)}
                    className="qr-btn qr-btn-quiet sa-share-btn"
                  >
                    <MapPin size={15} />
                    {checkingInSelf
                      ? 'Se trimite…'
                      : `Partajează ${zoneName(userZoneId, VENUE_BY_ID[userZoneId].shortName)}`}
                  </button>
                )}
              </div>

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
                  Alerte check-in prieteni
                </div>
                <div id="sa-mute-desc" className="sa-privacy-sub">
                  {alertsMuted
                    ? 'Pe silențios local · fără notificări pe acest telefon'
                    : 'Notificări pe ecran când un prieten face check-in'}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={!alertsMuted}
                aria-labelledby="sa-mute-label"
                aria-describedby="sa-mute-desc"
                onClick={() => setAlertsMuted(!alertsMuted)}
                className="sa-switch"
              >
                <span className="sa-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            <div className="sa-explain-row">
              <ShieldCheck size={16} className="sa-explain-icon" aria-hidden="true" />
              <span>
                Partajare strict manuală: locația pornește oprită, fără GPS. Cumpărăturile și voucherele nu publică unde ești. Zona apare prietenilor doar după un check-in manual (poster QR sau confirmare) și devine necunoscută după 30 min.
              </span>
            </div>
          </div>

          {/* Squad rally voucher */}
          <div ref={rallySectionRef}>
            <SectionHeader
              title="Strânge grupul"
              detail={activeSquad.members.length > 1 ? 'confirmare de grup' : 'voucher pentru toți'}
            />
            <div className="card" style={{ padding: 16 }}>
              <div
                className="no-scrollbar"
                role="group"
                aria-label="Alege barul"
                style={{ display: 'flex', gap: 8, overflowX: 'auto', margin: '0 -16px', padding: '0 16px' }}
              >
                {openTargetBars.map(({ id, venue, st }) => {
                  const active = selectedRallyVenue === id;
                  const wait = Math.round(st?.effectiveWaitMin ?? 3);
                  const mark = queueMark(wait);
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setSelectedRallyVenue(id)}
                      aria-pressed={active}
                      className="chip num"
                      style={{ flex: 'none', height: 36, padding: '0 14px', fontSize: 14, cursor: 'pointer' }}
                    >
                      {venue.shortName}
                      <span style={{ color: active ? 'inherit' : mark.color, opacity: active ? 0.85 : 1 }}>
                        {mark.glyph} {wait} min
                      </span>
                    </button>
                  );
                })}
              </div>
              {openTargetBars.length === 0 && (
                <div style={{ ...FOOTNOTE }}>Niciun bar liber deschis acum.</div>
              )}
              {activeSquad.members.length > 1 ? (
                <RallyApproval
                  squadId={activeSquad.squadId}
                  venueId={selectedRallyVenue}
                  isOnline={isOnline}
                  defaultFromZoneId={userZoneId}
                  onClaim={(agreedVenueId) => onClaimSquadRally(activeSquad.squadId, agreedVenueId)}
                  onVenueChange={setSelectedRallyVenue}
                />
              ) : (
                <button
                  type="button"
                  disabled={claiming || openTargetBars.length === 0}
                  onClick={() => {
                    void onClaimSquadRally(activeSquad.squadId, selectedRallyVenue).catch(() => {});
                  }}
                  className="qr-btn qr-btn-accent num"
                  style={{ ...PRIMARY_BTN, width: '100%', marginTop: 14 }}
                >
                  <Users size={18} />
                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {claiming
                      ? 'Se rezervă locurile…'
                      : `Strânge grupul · ${VENUE_BY_ID[selectedRallyVenue]?.shortName ?? 'Sunset Bar'} · ${Math.min(8, activeSquad.members.length)} loc`}
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* People: known locations within last 30 min */}
          <SectionHeader title="Activi pe hartă" detail="ultimele 30 min" />
          <div className="group">
            {activeMembers.length === 0 ? (
              <div style={{ padding: '16px', fontSize: 15, color: 'var(--muted)' }}>
                Niciun check-in manual în ultimele 30 min.
              </div>
            ) : (
              activeMembers.map(({ m, secAgo }) => {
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
                          {formatDistance(distM)}
                        </span>
                      )}
                    </button>
                    {!isMe && renderPingButton(m.memberId, m.displayName, justPinged)}
                  </div>
                );
              })
            )}
          </div>

          {/* Unknown location: checkedInAtMs === 0 or older than 30 min */}
          {unknownMembers.length > 0 && (
            <>
              <SectionHeader
                title="Zonă necunoscută"
                detail={`${unknownMembers.length} ${unknownMembers.length === 1 ? 'membru' : 'membri'}`}
              />
              <div className="group">
                {unknownMembers.map(({ m, reason }) => {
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
                        <div className="sa-unknown-sub num">
                          {reason === 'expired'
                            ? 'Zonă necunoscută · check-in expirat (>30 min)'
                            : 'Zonă necunoscută · nu partajează acum'}
                        </div>
                      </div>
                      {!isMe && renderPingButton(m.memberId, m.displayName, justPinged)}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* Leave and delete (destructive) */}
          <button
            type="button"
            onClick={() => void handleLeave()}
            className="qr-btn qr-btn-quiet"
            style={{ ...SECONDARY_BTN, width: '100%', marginTop: 28, color: 'var(--jam)' }}
          >
            <LogOut size={16} />
            Ieși și șterge
          </button>
        </div>
      )}
    </div>
  );
}

export default SquadTab;
