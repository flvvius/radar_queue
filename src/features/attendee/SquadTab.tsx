import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import { timeoutSignal } from '@/lib/timeout-signal';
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
import { ronFor, zoneOfVenue } from './fan-format';
import { RallyApproval } from './RallyApproval';
import {
  CHECKIN_MAX_AGE_MS,
  clearSquadLocalState,
  isMemberLocationKnown,
  useSquadAlertsMuted,
} from './SquadActivity';
import './squad-activity.css';
import { placeLabel, zoneText } from '@/engine/place-label';

/** Friends are shown per Zone, never per exact Venue (GLOSSARY: Zone). */
function zoneName(venueId: string, fallback: string, t: FanText): string {
  return zoneText(zoneOfVenue(venueId)?.name ?? fallback, t.locale);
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
  /** Opens one exact venue (a water point, never a friend's spot). */
  onOpenVenue?: (venueId: string) => void;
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

function formatRelativeAge(secAgo: number, t: FanText): string {
  const ago = (x: string) => t.L(`acum ${x}`, `${x} ago`);
  if (secAgo < 60) return ago(`${Math.max(1, secAgo)} s`);
  const min = Math.floor(secAgo / 60);
  if (min < 60) return ago(`${min} min`);
  const h = Math.floor(min / 60);
  const remM = min % 60;
  return remM > 0 ? ago(`${h}h ${remM}m`) : ago(`${h}h`);
}

/* ---------- Presentation helpers ---------- */

const KIND_RO: Record<string, string> = { bar: 'bar', food: 'mâncare', water: 'apă', toilet: 'toalete', stage: 'scenă' };
const KIND_EN: Record<string, string> = { bar: 'bar', food: 'food', water: 'water', toilet: 'toilets', stage: 'stage' };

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
        background: `color-mix(in srgb, ${c} ${dim ? 10 : 22}%, var(--raised))`,
        boxShadow: `inset 0 0 0 0.5px color-mix(in srgb, ${c} 35%, transparent)`,
        color: `color-mix(in srgb, ${c} 55%, var(--ink))`,
        fontSize: 15,
        fontWeight: 700,
        letterSpacing: '-0.01em',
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

/** English for the Romanian reasons rally-destinations gives. */
const UNAVAILABLE_EN: Record<string, string> = {
  'Nu mai are locuri cu voucher.': 'No voucher places left.',
  'Oferta s-a oprit aici.': 'The offer has stopped here.',
  'E închis sau în pauză acum.': 'Closed or paused right now.',
};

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
  onOpenVenue,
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
      const saved = localStorage.getItem(AGE_ATTEST_KEY) ?? sessionStorage.getItem(AGE_ATTEST_KEY);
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
  /** Members with a ping still in flight: a second tap sends nothing. */
  const [pingPending, setPingPending] = useState<ReadonlySet<string>>(() => new Set());
  const pingPendingRef = useRef<Set<string>>(new Set());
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
  // create / join / leave swap the view under the pressed button: land on the title
  const titleRef = useRef<HTMLHeadingElement>(null);
  useFocusIfLost(titleRef, [activeSquadId]);
  const [alertsMuted, setAlertsMuted] = useSquadAlertsMuted(activeSquadId);

  // A new (or no) squad starts clean: no alert or «pinged» mark carried over from the last one.
  const activeSquadIdRef = useRef(activeSquadId);
  activeSquadIdRef.current = activeSquadId;
  useEffect(() => {
    setLocallyStoppedAtMs(null);
    setStopError(null);
    setStopNotice(null);
    setFriendsError(null);
    setLeaveError(null);
    setPingSentMap({});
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
      // visible again after a newer check-in: «Gata, prietenii nu te mai văd» is no longer true
      if (me.checkedInAtMs > locallyStoppedAtMs) setStopNotice(null);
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
      localStorage.setItem(AGE_ATTEST_KEY, band);
    } catch {
      // ignore
    }
  };

  // Every destination of the live offer, in a stable order; a refresh only updates the details (#22)
  const minorForAlcohol = isMinorForAlcohol(hostContext.ageBand);
  const destinations = useMemo(
    () =>
      rallyDestinations(activeCampaign, live, effectiveNowMs).map((d) =>
        !d.unavailable && d.needs18 && minorForAlcohol
          ? { ...d, unavailable: t.L('Cere 18+ (se servește alcool).', 'Needs 18+ (alcohol is served).') }
          : d.unavailable && t.locale === 'en'
            ? { ...d, unavailable: UNAVAILABLE_EN[d.unavailable] ?? d.unavailable }
            : d,
      ),
    [activeCampaign, live, effectiveNowMs, minorForAlcohol, t],
  );
  const selectedDestination = destinations.find((d) => d.venueId === selectedRallyVenue) ?? null;
  const selectionProblem = !selectedRallyVenue
    ? null
    : !selectedDestination
      ? t.L(
          `${VENUE_BY_ID[selectedRallyVenue] ? placeLabel(VENUE_BY_ID[selectedRallyVenue].shortName, 'ro') : 'Destinația aleasă'} nu mai are ofertă. Alege altă destinație.`,
          `${VENUE_BY_ID[selectedRallyVenue] ? placeLabel(VENUE_BY_ID[selectedRallyVenue].shortName, 'en') : 'Your pick'} has no offer anymore. Pick another place.`,
        )
      : selectedDestination.unavailable
        ? `${placeLabel(selectedDestination.name, t.locale)}: ${selectedDestination.unavailable} ${t.L('Alege altă destinație.', 'Pick another place.')}`
        : null;

  useEffect(() => {
    if (preferredRallyVenueId && VENUE_BY_ID[preferredRallyVenueId]) {
      setSelectedRallyVenue(preferredRallyVenueId);
      rallySectionRef.current?.scrollIntoView?.({ behavior: (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'), block: 'center' });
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
      // a check-in after the ping answers it: the banner goes away
      .filter((p) => p.squadId === activeSquad.squadId && effectiveNowMs - p.sentAtMs < 180000 && !(me && me.checkedInAtMs >= p.sentAtMs))
      .slice(-2);
  }, [pings, activeSquad, effectiveNowMs, me]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = displayName.trim();
    if (!clean) {
      setFormError(t.L('Introdu un prenume scurt (max 16 caractere).', 'Enter a short first name (max 16 characters).'));
      return;
    }
    setFormError(null);
    setSubmitting(true);
    try {
      await onCreateSquad(clean.slice(0, 16));
    } catch {
      setFormError(t.L('Nu am putut crea grupul. Verifică conexiunea.', 'Could not create the squad. Check your connection.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = displayName.trim() || t.L('Prieten', 'Friend');
    const cleanCode = joinCodeInput.trim().toUpperCase();
    if (cleanCode.length < 6) {
      setFormError(t.L('Introdu codul de 6 caractere primit de la prieteni.', 'Enter the 6-character code your friends sent you.'));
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
          ? t.L('Nu există un grup cu acest cod. Verifică literele.', 'No squad has this code. Check the letters.')
          : code === 'SQUAD_FULL'
            ? t.L('Grupul e deja complet (max 8).', 'This squad is already full (max 8).')
            : code === 'RATE_LIMITED'
              ? t.L('Prea multe încercări. Așteaptă un minut.', 'Too many tries. Wait a minute.')
              : /^[A-Z_]+$/.test(code)
                ? t.L('Nu am putut intra în grup. Încearcă din nou.', 'Could not join the squad. Try again.')
                : t.L('Fără conexiune. Încearcă din nou când revine semnalul.', 'No connection. Try again when you have signal.'),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handlePing = async (memberId: string) => {
    if (!activeSquad || pingPendingRef.current.has(memberId)) return;
    const myName = me?.displayName ?? (displayName.trim() || t.L('Un prieten', 'A friend'));
    setFriendsError(null);
    pingPendingRef.current.add(memberId);
    setPingPending(new Set(pingPendingRef.current));
    try {
      await onPingMember(activeSquad.squadId, memberId, myName);
      setPingSentMap((prev) => ({ ...prev, [memberId]: Date.now() }));
    } catch {
      setFriendsError(t.L('Nu am putut trimite semnalul. Verifică conexiunea.', 'Could not send the ping. Check your connection.'));
    } finally {
      pingPendingRef.current.delete(memberId);
      setPingPending(new Set(pingPendingRef.current));
    }
  };

  const handleStopSharing = async () => {
    if (!activeSquad || stoppingSharing) return;
    actedAtRef.current = Date.now();
    const squadId = activeSquad.squadId;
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
          signal: timeoutSignal(12_000),
        });
        if (!res.ok) {
          throw new Error(`HTTP_${res.status}`);
        }
        const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
        if (data && data.ok === false) {
          throw new Error(data.error || 'STOP_SHARING_FAILED');
        }
      }
      if (activeSquadIdRef.current !== squadId) return; // switched squad meanwhile: not about this one
      setLocallyStoppedAtMs(effectiveNowMs);
      setStopNotice(t.L('Gata, prietenii nu te mai văd.', 'Done, your friends can’t see you now.'));
    } catch {
      if (activeSquadIdRef.current !== squadId) return;
      setStopError(t.L('Nu am putut opri partajarea. Verifică conexiunea și încearcă din nou.', 'Could not stop sharing. Check your connection and try again.'));
    } finally {
      setStoppingSharing(false);
    }
  };

  const handleManualCheckin = async (zoneId: string) => {
    if (!activeSquad || checkingInSelf) return;
    actedAtRef.current = Date.now();
    setStopError(null);
    setStopNotice(null);
    setCheckingInSelf(true);
    try {
      await onSelfCheckinZone(zoneId, activeSquad.squadId);
      // only now: a failed send must keep showing the fan as hidden
      setLocallyStoppedAtMs(null);
    } catch {
      setStopError(t.L('Nu am putut trimite check-in-ul. Încearcă din nou.', 'Could not send the check-in. Try again.'));
    } finally {
      setCheckingInSelf(false);
    }
  };

  const handleAddDemoFriends = async () => {
    if (!activeSquad || addingFriends) return;
    actedAtRef.current = Date.now();
    setFriendsError(null);
    setAddingFriends(true);
    try {
      const res = await fetch('/api/squads/demo-friends', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ squadId: activeSquad.squadId }),
        signal: timeoutSignal(12_000),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (!res.ok || !data?.ok) throw new Error(`HTTP_${res.status}`);
    } catch {
      setFriendsError(t.L('Nu am putut adăuga prietenii demo.', 'Could not add the demo friends.'));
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
      setLeaveError(t.L('Nu am putut ieși din grup. Verifică conexiunea și încearcă din nou.', 'Could not leave the squad. Check your connection and try again.'));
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
  // «Ascunde-mă» / «Arată-le…» swap each other, the ping banner's «Confirmă» closes it, and
  // «Adaugă 3 prieteni demo» goes once friends join: keep focus on what changed, not on the page.
  const privacyRef = useRef<HTMLDivElement>(null);
  const membersRef = useRef<HTMLDivElement>(null);
  // only right after the fan pressed one of those: a friend joining or the 30 min running out
  // while nothing has focus must not move it
  const actedAtRef = useRef(0);
  const justActed = () => Date.now() - actedAtRef.current < 15_000;
  useFocusIfLost(privacyRef, [mySharingActive, recentSquadPings.length], justActed);
  useFocusIfLost(membersRef, [activeSquad?.members.length ?? 0], justActed);
  const activeMembers = memberBuckets.active;
  const unknownMembers = memberBuckets.unknown;
  const pingLabel = (name: string) => t.L(`Întreabă-l pe ${name} unde e`, `Ask ${name} where they are`);

  const renderPingButton = (memberId: string, name: string, justPinged: boolean) => (
    <button
      type="button"
      onClick={() => void handlePing(memberId)}
      disabled={pingPending.has(memberId)}
      aria-busy={pingPending.has(memberId) || undefined}
      className="qr-btn qr-btn-quiet"
      aria-label={justPinged ? t.L(`Cerere trimisă către ${name}`, `Request sent to ${name}`) : pingLabel(name)}
      title={t.L('Întreabă unde e', 'Ask where they are')}
      style={{
        width: 44,
        height: 44,
        padding: 0,
        flexShrink: 0,
        color: justPinged ? 'var(--clear)' : 'var(--accent-text)',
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
        <h1 ref={titleRef} tabIndex={-1} className="text-title" style={{ margin: 0, color: 'var(--ink)', outline: 'none' }}>
          {t.L('Grupul tău', 'Your squad')}
        </h1>
      </div>

      {/* HARD BLOCK: Under-16 Romania Law 190/2018 Art. 8 */}
      {effectiveAgeBand === 'under16' ? (
        <div style={HERO_CARD}>
          <h2 style={HERO_TITLE}>{t.L('Indisponibil sub 16 ani', 'Not available under 16')}</h2>
          <p style={HERO_BODY}>
            {t.L(
              'Grupurile sunt doar pentru 16+ (Legea 190/2018). Harta și cozile merg în continuare.',
              'Squads are for 16+ only (Romanian Law 190/2018). The map and queues still work.',
            )}
          </p>
          <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 20 }}>
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => (onOpenVenue ?? onSelectZoneOnMap)('water-sud')}
              style={PRIMARY_BTN}
            >
              {t.L('Vezi Apă Gratuită pe hartă', 'See Free Water on the map')}
            </button>
            {hostContext.mode === 'standalone-pwa' && (
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                onClick={() => {
                  setSelfAgeChoice('unknown');
                  try {
                    localStorage.removeItem(AGE_ATTEST_KEY);
                    sessionStorage.removeItem(AGE_ATTEST_KEY);
                  } catch {
                    // ignore
                  }
                }}
                style={SECONDARY_BTN}
              >
                {t.L('Reverifică selecția de vârstă', 'Change my age answer')}
              </button>
            )}
          </div>
        </div>
      ) : effectiveAgeBand === 'unknown' ? (
        /* Explicit 16+ gate in standalone PWA */
        <div style={HERO_CARD}>
          <h2 style={HERO_TITLE}>{t.L('Ai cel puțin 16 ani?', 'Are you 16 or older?')}</h2>
          <p style={HERO_BODY}>
            {t.L('Grupurile sunt doar pentru 16+.', 'Squads are for 16+ only.')}
          </p>
          <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 20 }}>
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => setAgeAttest('16+')}
              style={PRIMARY_BTN}
            >
              {t.L('Da, am cel puțin 16 ani', 'Yes, I’m 16 or older')}
            </button>
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              onClick={() => setAgeAttest('under16')}
              style={SECONDARY_BTN}
            >
              {t.L('Am sub 16 ani', 'I’m under 16')}
            </button>
          </div>
        </div>
      ) : !activeSquad ? (
        /* Create or join an ephemeral max-8 night squad */
        <div className="animate-fade-up">
          <div style={HERO_CARD}>
            <h2 style={HERO_TITLE}>{t.L('Găsiți-vă în mulțime', 'Find each other in the crowd')}</h2>
            <p style={HERO_BODY}>
              {t.L(
                'Vezi în ce zonă sunt prietenii și mergeți împreună la un bar liber, cu voucher.',
                'See which zone your friends are in and go together to a quiet bar, with a voucher.',
              )}
            </p>
          </div>

          <div style={{ display: 'flex', justifyContent: 'center', marginTop: 20 }}>
            <div className="seg" role="group" aria-label={t.L('Creează sau intră într-un grup', 'Create or join a squad')} style={{ width: '100%' }}>
              <button
                type="button"
                aria-pressed={mode === 'create'}
                onClick={() => {
                  setMode('create');
                  setFormError(null);
                }}
                style={{ flex: 1, fontSize: 14 }}
              >
                {t.L('Grup nou', 'New squad')}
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
                {t.L('Am un cod', 'I have a code')}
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
                  {t.L('Codul primit de la un prieten', 'Code from a friend')}
                </label>
                <input
                  id="qr-squad-code"
                  type="text"
                  maxLength={8}
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                  placeholder={t.L('ex. NIB42K', 'e.g. NIB42K')}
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
                {t.L('Prenumele tău în grup', 'Your first name in the squad')}
              </label>
              <input
                id="qr-squad-name"
                type="text"
                maxLength={16}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={t.L('ex. Andrei', 'e.g. Andrei')}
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
                  ? t.L('Se creează…', 'Creating…')
                  : t.L('Creează grup nou', 'Create new squad')
                : submitting
                  ? t.L('Se intră…', 'Joining…')
                  : t.L('Intră în grup', 'Join squad')}
            </button>
          </form>

          <p style={{ ...FOOTNOTE, margin: '14px 4px 0', textAlign: 'center' }}>
            {t.L('Maxim 8 prieteni. Se șterge la 06:00.', 'Up to 8 friends. The squad ends at 06:00.')}
          </p>
        </div>
      ) : (
        /* Active squad */
        <div className="animate-fade-up">
          {/* Invite card: join code, expiry, QR toggle */}
          <div className="card" style={{ marginTop: 20, padding: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div className="kicker">{t.L('Cod invitație', 'Invite code')}</div>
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
                  {t.L('Se șterge la', 'Squad ends at')}{' '}
                  {new Date(activeSquad.expiresAtMs).toLocaleTimeString('ro-RO', {
                    hour: '2-digit',
                    minute: '2-digit',
                    // festival time, whatever zone the phone is set to
                    timeZone: 'Europe/Bucharest',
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
                {showInviteQr ? t.L('Ascunde', 'Hide') : t.L('Invită', 'Invite')}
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
                  <QrSvg value={inviteUrl} size={152} fg="currentColor" bg="transparent" label={t.L('QR invitație grup', 'Squad invite QR')} />
                </div>
                <div style={{ fontSize: 13, color: 'var(--body)', textAlign: 'center' }}>
                  {t.L('Prietenii scanează QR-ul sau scriu codul.', 'Friends scan the QR or type the code.')}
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
                flexWrap: 'wrap',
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
              <span style={{ flex: '1 1 150px', minWidth: 0, fontSize: 14, lineHeight: 1.35, color: 'var(--ink)' }}>
                <strong style={{ fontWeight: 600 }}>
                  {recentSquadPings[recentSquadPings.length - 1].fromName}
                </strong>{' '}
                {t.L('vrea să știe unde ești.', 'wants to know where you are.')}
              </span>
              {userZoneId ? (
                <button
                  type="button"
                  className="qr-btn qr-btn-quiet"
                  disabled={checkingInSelf}
                  onClick={() => void handleManualCheckin(userZoneId)}
                  style={{ height: 44, padding: '0 14px', fontSize: 14, flexShrink: 0, marginLeft: 'auto' }}
                >
                  {t.L('Confirmă', 'Confirm')} {zoneName(userZoneId, t.L('zona', 'zone'), t)}
                </button>
              ) : (
                // No zone known: confirming would send a made-up spot to friends.
                <span style={{ flex: '1 1 100%', fontSize: 13, color: 'var(--body)' }}>
                  {t.L('Scanează un poster QR ca să le răspunzi cu zona ta.', 'Scan a QR poster to answer with your zone.')}
                </span>
              )}
            </div>
          )}

          {/* My sharing state + alert mute */}
          <SectionHeader title={t.L('Unde ești', 'Where you are')} />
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
                  <div className="sa-privacy-title" ref={privacyRef} tabIndex={-1} style={{ outline: 'none' }}>
                    {mySharingActive && me
                      ? t.L(
                          `Prietenii te văd în ${zoneName(me.lastZoneId, me.lastZoneName, t)}`,
                          `Friends see you in ${zoneName(me.lastZoneId, me.lastZoneName, t)}`,
                        )
                      : t.L('Prietenii nu te văd', 'Friends can’t see you')}
                  </div>
                  <div className="sa-privacy-sub num">
                    {mySharingActive
                      ? t.L(`Încă ${myRemainingMin} min, apoi dispare`, `${myRemainingMin} more min, then it disappears`)
                      : t.L('Scanează un poster QR ca să le arăți zona', 'Scan a QR poster to show them your zone')}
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
                      {stoppingSharing ? t.L('Se oprește…', 'Stopping…') : t.L('Ascunde-mă', 'Hide me')}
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
                          ? t.L('Se trimite…', 'Sending…')
                          : t.L(
                              `Arată-le ${zoneName(userZoneId, placeLabel(VENUE_BY_ID[userZoneId].shortName, t.locale), t)}`,
                              `Show them ${zoneName(userZoneId, placeLabel(VENUE_BY_ID[userZoneId].shortName, t.locale), t)}`,
                            )}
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
                  {t.L('Anunță-mă când apare un prieten', 'Tell me when a friend shows up')}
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
            <SectionHeader title={t.L('Mergeți împreună', 'Go together')} detail={t.L('voucher pentru fiecare', 'a voucher each')} />
            <div className="card" style={{ padding: 16 }}>
              {destinations.length > 0 && (
                <p style={{ ...FOOTNOTE, marginBottom: 10 }}>
                  {t.L(
                    'Alege unde vreți să mergeți. Alegerea rămâne a ta până trimiți invitația.',
                    'Pick where you want to go. Only you see your pick until you send the invite.',
                  )}
                </p>
              )}
              <div role="radiogroup" aria-label={t.L('Alege destinația', 'Pick a place')} style={{ display: destinations.length ? 'grid' : 'none', gap: 8 }}>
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
                        // unavailable: flat, no fill (opacity made its reason text unreadable)
                        background: active ? 'color-mix(in srgb, var(--accent) 12%, var(--raised))' : d.unavailable ? 'transparent' : 'var(--raised)',
                        border: active ? '2px solid var(--accent)' : '1px solid var(--rule)',
                        color: 'var(--ink)',
                      }}
                    >
                      <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 15, fontWeight: 600 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                          {active && <Check size={14} aria-hidden="true" />}
                          {placeLabel(d.name, t.locale)}
                          <span style={{ fontWeight: 400, color: 'var(--muted)' }}> · {(t.locale === 'en' ? KIND_EN : KIND_RO)[d.kind] ?? d.kind}</span>
                        </span>
                        {mark && (
                          <span className="num" style={{ color: mark.color, fontSize: 14, flexShrink: 0, whiteSpace: 'nowrap' }}>
                            {mark.glyph} {d.waitMin} min
                          </span>
                        )}
                      </span>
                      <span className="num" style={{ fontSize: 13, color: 'var(--body)' }}>
                        −{d.discountPct}% (max {ronFor(d.discountCapRon, t.locale)} RON) · {d.sponsorName}
                      </span>
                      <span style={{ fontSize: 13, color: d.unavailable ? 'var(--jam)' : 'var(--muted)' }}>
                        {d.unavailable ??
                          [
                            d.placesLeft != null ? `${t.count(d.placesLeft, ['loc', 'locuri'], ['spot', 'spots'])} ${t.L('cu voucher', 'with a voucher')}` : null,
                            d.needs18 ? t.L('doar 18+', '18+ only') : t.L('fără limită de vârstă', 'all ages'),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                      </span>
                    </button>
                  );
                })}
              </div>
              {destinations.length === 0 && (
                <div style={{ ...FOOTNOTE }}>{t.L('Nicio ofertă acum. Invitația se poate trimite când pornește una.', 'No offer right now. You can send an invite once one starts.')}</div>
              )}
              {selectionProblem && (
                <p role="alert" style={{ ...FOOTNOTE, color: 'var(--jam)', marginTop: 10 }}>
                  {selectionProblem}
                </p>
              )}
              {activeSquad.members.length > 1 ? (
                <RallyApproval
                  noOffer={destinations.length === 0}
                  hideSendHint={!!selectionProblem}
                  squadId={activeSquad.squadId}
                  venueId={selectedDestination && !selectionProblem ? selectedDestination.venueId : null}
                  venueName={selectedDestination ? placeLabel(selectedDestination.name, t.locale) : null}
                  isOnline={isOnline}
                  defaultFromZoneId={userZoneId}
                  onClaim={(agreedVenueId) => onClaimSquadRally(activeSquad.squadId, agreedVenueId)}
                />
              ) : (
                <p style={{ ...FOOTNOTE, marginTop: 12 }}>
                  {t.L(
                    'Invită prieteni în grup: după ce toți confirmă aceeași destinație, fiecare primește un voucher.',
                    'Invite friends to the squad: once everyone confirms the same place, each of you gets a voucher.',
                  )}
                </p>
              )}
            </div>
          </div>

          {/* Members: zone of the last check-in within 30 min, otherwise unknown */}
          <SectionHeader title={t.L('Membri', 'Members')} detail={t.L(`${activeSquad.members.length} din 8`, `${activeSquad.members.length} of 8`)} />
          <div className="group" ref={membersRef} tabIndex={-1} style={{ outline: 'none' }}>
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
                          <span style={{ fontWeight: 500, color: 'var(--muted)' }}> · {t.L('Tu', 'You')}</span>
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
                        {zoneName(m.lastZoneId, m.lastZoneName, t)} · {formatRelativeAge(secAgo, t)}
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
                        <span style={{ fontWeight: 500, color: 'var(--muted)' }}> · {t.L('Tu', 'You')}</span>
                      )}
                    </div>
                    <div className="sa-unknown-sub num">{t.L('Zonă necunoscută', 'Unknown zone')}</div>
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
                  {addingFriends ? t.L('Se adaugă…', 'Adding…') : t.L('Adaugă 3 prieteni demo', 'Add 3 demo friends')}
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
            {leaving ? t.L('Se iese…', 'Leaving…') : t.L('Ieși din grup', 'Leave squad')}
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
