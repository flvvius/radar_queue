import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  ChevronDown,
  ChevronUp,
  LogOut,
  QrCode,
  ShieldAlert,
  Users,
  Check,
  Clock,
} from 'lucide-react';
import type { SquadGroup, SquadPing, VenueLiveState } from '@/engine/types';
import { TARGET_BAR_IDS, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { QrSvg } from '@/components/QrSvg';
import type { HostContext } from '@/lib/host-bridge';
import { zoneOfVenue } from './fan-format';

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
  claiming: boolean;
  onCreateSquad: (displayName: string) => Promise<void>;
  onJoinSquad: (joinCode: string, displayName: string) => Promise<void>;
  onLeaveSquad: (squadId: string) => Promise<void>;
  onPingMember: (squadId: string, targetMemberId: string, fromName: string) => Promise<void>;
  onClaimSquadRally: (squadId: string, venueId: string) => Promise<void>;
  onSelectZoneOnMap: (zoneId: string) => void;
  onSelfCheckinZone: (zoneId: string, squadId: string) => Promise<void>;
  /** Called when the fan self-declares an age band in the plain PWA. */
  onAgeAttest?: (band: '16+' | 'under16') => void;
  /** Zone of the fan's last poster check-in; used for "Confirmă zona" */
  userZoneId?: string | null;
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

export function SquadTab({
  squad,
  pings,
  live,
  hostContext,
  deviceId,
  claiming,
  onCreateSquad,
  onJoinSquad,
  onLeaveSquad,
  onPingMember,
  onClaimSquadRally,
  onSelectZoneOnMap,
  onSelfCheckinZone,
  userZoneId = null,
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
  const [showEarlierDrawer, setShowEarlierDrawer] = useState(false);
  const [selectedRallyVenue, setSelectedRallyVenue] = useState<string>('sunset-bar');
  const [pingSentMap, setPingSentMap] = useState<Record<string, number>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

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
    if (
      openTargetBars.length > 0 &&
      !openTargetBars.some((b) => b.id === selectedRallyVenue)
    ) {
      setSelectedRallyVenue(openTargetBars[0].id);
    }
  }, [openTargetBars, selectedRallyVenue]);

  // 4-tier staleness decay classification:
  // <15m: active full opacity | 15-60m: faded | 1-3h: drawer-only | >3h: hidden
  const memberTiers = useMemo(() => {
    if (!squad) {
      return { fresh: [], faded: [], earlier: [], hiddenCount: 0 };
    }
    const fresh: Array<{ m: SquadGroup['members'][number]; secAgo: number }> = [];
    const faded: Array<{ m: SquadGroup['members'][number]; secAgo: number }> = [];
    const earlier: Array<{ m: SquadGroup['members'][number]; secAgo: number }> = [];
    let hiddenCount = 0;

    for (const m of squad.members) {
      const secAgo = Math.max(0, Math.floor((nowMs - m.checkedInAtMs) / 1000));
      if (secAgo < 900) {
        fresh.push({ m, secAgo });
      } else if (secAgo < 3600) {
        faded.push({ m, secAgo });
      } else if (secAgo < 10800) {
        earlier.push({ m, secAgo });
      } else {
        hiddenCount++;
      }
    }
    fresh.sort((a, b) => a.secAgo - b.secAgo);
    faded.sort((a, b) => a.secAgo - b.secAgo);
    earlier.sort((a, b) => a.secAgo - b.secAgo);
    return { fresh, faded, earlier, hiddenCount };
  }, [squad, nowMs]);

  const recentSquadPings = useMemo(() => {
    if (!squad) return [];
    return pings
      .filter((p) => p.squadId === squad.squadId && nowMs - p.sentAtMs < 180000)
      .slice(-2);
  }, [pings, squad, nowMs]);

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
    if (!squad) return;
    const me = squad.members.find((m) => m.memberId === deviceId);
    const myName = me?.displayName ?? (displayName.trim() || 'Un prieten');
    await onPingMember(squad.squadId, memberId, myName);
    setPingSentMap((prev) => ({ ...prev, [memberId]: Date.now() }));
  };

  const inviteUrl = squad
    ? `${typeof window !== 'undefined' ? window.location.origin : 'https://nibiru.net'}/?join=${squad.joinCode}`
    : '';

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        backgroundColor: 'var(--bg)',
        padding: '18px 20px 24px',
      }}
    >
      <div className="kicker">Grup efemer · Legea 190/2018 · 16+</div>
      <h1
        style={{
          margin: '4px 0 0',
          fontSize: 30,
          lineHeight: 1.08,
          fontWeight: 600,
          letterSpacing: '-0.025em',
          color: 'var(--ink)',
        }}
      >
        Grupul tău
      </h1>

      {/* HARD BLOCK: Under-16 Romania Law 190/2018 Art. 8 */}
      {effectiveAgeBand === 'under16' ? (
        <div
          style={{
            marginTop: 18,
            paddingTop: 16,
            borderTop: '1px solid var(--rule)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              color: 'var(--build)',
              fontSize: 13,
              fontWeight: 600,
              marginBottom: 8,
            }}
          >
            <ShieldAlert size={16} />
            <span>Indisponibil sub 16 ani (Legea 190/2018)</span>
          </div>
          <p
            style={{
              margin: '0 0 14px',
              fontSize: 14,
              lineHeight: 1.55,
              color: 'var(--body)',
            }}
          >
            Conform Art. 8 din Legea nr. 190/2018 (GDPR România), partajarea prezenței pe zone în grupuri și ofertele pentru baruri nu sunt activate pentru participanții sub 16 ani.
          </p>
          <p
            style={{
              margin: '0 0 18px',
              fontSize: 13,
              lineHeight: 1.5,
              color: 'var(--muted)',
            }}
          >
            {hostContext.mode !== 'standalone-pwa'
              ? 'Vârsta este transmisă direct de aplicația gazdă Nibiru / Beach, Please! și nu poate fi modificată din modulul web.'
              : 'Poți folosi în continuare harta live a cozilor, Food Court, Toalete și punctele de Apă Gratuită.'}
          </p>
          <div style={{ display: 'grid', gap: 10 }}>
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => onSelectZoneOnMap('water-sud')}
              style={{ height: 46, fontSize: 14.5 }}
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
                style={{ height: 44, fontSize: 13, fontWeight: 500 }}
              >
                Reverifică selecția de vârstă
              </button>
            )}
          </div>
        </div>
      ) : effectiveAgeBand === 'unknown' ? (
        /* Explicit 16+ Gate in standalone PWA */
        <div
          style={{
            marginTop: 18,
            paddingTop: 16,
            borderTop: '1px solid var(--rule)',
          }}
        >
          <div
            style={{
              fontSize: 16,
              fontWeight: 600,
              color: 'var(--ink)',
              marginBottom: 6,
            }}
          >
            Confirmare vârstă · minim 16 ani
          </div>
          <p
            style={{
              margin: '0 0 14px',
              fontSize: 13.5,
              lineHeight: 1.55,
              color: 'var(--body)',
            }}
          >
            Grupul de noapte afișează doar zona ultimului check-in QR (fără GPS continuu), acceptă maxim 8 prieteni și se șterge automat la 06:00. În România (Legea 190/2018), funcția este disponibilă exclusiv pentru 16+.
          </p>
          <div style={{ display: 'grid', gap: 10 }}>
            <button
              type="button"
              className="qr-btn qr-btn-primary"
              onClick={() => setAgeAttest('16+')}
              style={{ height: 46, fontSize: 14.5 }}
            >
              Confirm că am 16+ ani · Continuă
            </button>
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              onClick={() => setAgeAttest('under16')}
              style={{ height: 44, fontSize: 13.5, fontWeight: 500 }}
            >
              Am sub 16 ani
            </button>
          </div>
        </div>
      ) : !squad ? (
        /* Create or Join an ephemeral max-8 night squad */
        <div style={{ marginTop: 16 }}>
          <p
            style={{
              margin: '0 0 16px',
              fontSize: 13.5,
              lineHeight: 1.5,
              color: 'var(--body)',
            }}
          >
            Vezi în ce zonă au scanat ultima dată prietenii tăi și strângeți-vă la un bar liber cu un voucher de grup. Fără chat, fără GPS. Totul se șterge la 06:00.
          </p>

          <form
            onSubmit={handleCreate}
            style={{
              paddingTop: 14,
              paddingBottom: 18,
              borderTop: '1px solid var(--rule)',
            }}
          >
            <label
              htmlFor="qr-squad-name"
              className="kicker"
              style={{ display: 'block', marginBottom: 6 }}
            >
              Prenumele tău în grup
            </label>
            <input
              id="qr-squad-name"
              type="text"
              maxLength={16}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="ex. Andrei"
              style={{
                width: '100%',
                height: 44,
                padding: '0 12px',
                borderRadius: 10,
                border: '1px solid var(--rule-strong)',
                backgroundColor: 'var(--raised)',
                color: 'var(--ink)',
                fontSize: 15,
                marginBottom: 10,
                outline: 'none',
              }}
            />
            <button
              type="submit"
              disabled={submitting}
              className="qr-btn qr-btn-primary"
              style={{ width: '100%', height: 46, fontSize: 15 }}
            >
              <Users size={16} />
              {submitting ? 'Se creează…' : 'Creează grup nou (max 8)'}
            </button>
          </form>

          <form
            onSubmit={handleJoin}
            style={{
              paddingTop: 16,
              borderTop: '1px solid var(--rule)',
            }}
          >
            <label
              htmlFor="qr-squad-code"
              className="kicker"
              style={{ display: 'block', marginBottom: 6 }}
            >
              Sau intră cu codul primit de la un prieten
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
              <input
                id="qr-squad-code"
                type="text"
                maxLength={8}
                value={joinCodeInput}
                onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                placeholder="ex. NIB42K"
                className="font-mono-tabular"
                style={{
                  height: 44,
                  padding: '0 12px',
                  borderRadius: 10,
                  border: '1px solid var(--rule-strong)',
                  backgroundColor: 'var(--raised)',
                  color: 'var(--ink)',
                  fontSize: 15,
                  letterSpacing: '0.1em',
                  textTransform: 'uppercase',
                  outline: 'none',
                }}
              />
              <button
                type="submit"
                disabled={submitting}
                className="qr-btn qr-btn-quiet"
                style={{ height: 44, padding: '0 16px', fontSize: 14, fontWeight: 600 }}
              >
                Intră
              </button>
            </div>
          </form>

          {formError && (
            <div style={{ marginTop: 10, fontSize: 12.5, color: 'var(--jam)' }}>
              {formError}
            </div>
          )}
        </div>
      ) : (
        /* Active Squad View */
        <div style={{ marginTop: 14 }}>
          {/* Meta strip: join code, size, auto-wipe 06:00, QR invite toggle */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 0',
              borderTop: '1px solid var(--rule)',
              borderBottom: '1px solid var(--rule)',
              gap: 10,
            }}
          >
            <div>
              <div className="kicker">Cod invitație · {squad.members.length}/8</div>
              <div
                className="font-mono-tabular"
                style={{
                  fontSize: 21,
                  fontWeight: 600,
                  letterSpacing: '0.08em',
                  color: 'var(--ink)',
                  marginTop: 2,
                }}
              >
                {squad.joinCode}
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  marginTop: 2,
                }}
              >
                <Clock size={11} />
                <span>
                  Se șterge la{' '}
                  {new Date(squad.expiresAtMs).toLocaleTimeString('ro-RO', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}{' '}
                  · doar zone, fără GPS
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowInviteQr((s) => !s)}
              className="qr-btn qr-btn-quiet"
              style={{ height: 44, padding: '0 12px', fontSize: 12.5, fontWeight: 500 }}
            >
              <QrCode size={14} />
              {showInviteQr ? 'Ascunde QR' : 'Invită QR'}
            </button>
          </div>

          {showInviteQr && (
            <div
              style={{
                padding: '14px 0',
                borderBottom: '1px solid var(--rule)',
                display: 'flex',
                alignItems: 'center',
                gap: 14,
              }}
            >
              <div
                style={{
                  padding: 6,
                  backgroundColor: 'var(--paper)',
                  borderRadius: 8,
                  flexShrink: 0,
                }}
              >
                <QrSvg value={inviteUrl} size={92} fg="#1A1613" bg="#F2EDE1" label="QR invitație grup" />
              </div>
              <div style={{ fontSize: 12.5, lineHeight: 1.45, color: 'var(--body)' }}>
                Prietenii scanează QR-ul sau introduc codul{' '}
                <strong className="font-mono-tabular" style={{ color: 'var(--ink)' }}>
                  {squad.joinCode}
                </strong>
                . Maxim 8 membri; datele dispar la 06:00.
              </div>
            </div>
          )}

          {/* Incoming ping notification */}
          {recentSquadPings.length > 0 && (
            <div
              style={{
                padding: '10px 0',
                borderBottom: '1px solid var(--rule)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                fontSize: 12.5,
                color: 'var(--build)',
              }}
            >
              <span>
                <Bell size={13} style={{ display: 'inline', marginRight: 6, verticalAlign: '-2px' }} />
                {recentSquadPings[recentSquadPings.length - 1].fromName} cere un check-in rapid de zonă.
              </span>
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                onClick={() => void onSelfCheckinZone(userZoneId ?? 'bar-nord', squad.squadId)}
                style={{ height: 44, padding: '0 12px', fontSize: 12, flexShrink: 0 }}
              >
                Confirmă zona
              </button>
            </div>
          )}

          {/* Prominent Squad Rally Voucher CTA */}
          <div
            style={{
              padding: '14px 0',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <div className="kicker" style={{ marginBottom: 6 }}>
              Strânge grupul · voucher pentru toți
            </div>
            <div style={{ display: 'flex', gap: 6, marginBottom: 10, overflowX: 'auto' }}>
              {openTargetBars.map(({ id, venue, st }) => {
                const active = selectedRallyVenue === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setSelectedRallyVenue(id)}
                    className="qr-btn"
                    style={{
                      flex: 'none',
                      height: 44,
                      padding: '0 12px',
                      borderRadius: 10,
                      fontSize: 12.5,
                      fontWeight: active ? 600 : 500,
                      backgroundColor: active ? 'var(--ink)' : 'transparent',
                      color: active ? 'var(--bg)' : 'var(--body)',
                      boxShadow: active ? 'none' : 'inset 0 0 0 1px var(--rule-strong)',
                    }}
                  >
                    {venue.shortName} · {Math.round(st?.effectiveWaitMin ?? 3)} min
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              disabled={claiming || openTargetBars.length === 0}
              onClick={() => void onClaimSquadRally(squad.squadId, selectedRallyVenue)}
              className="qr-btn qr-btn-primary"
              style={{
                width: '100%',
                height: 48,
                fontSize: 14.5,
                padding: '0 14px',
              }}
            >
              <Users size={16} />
              <span>
                {claiming
                  ? 'Se rezervă locurile…'
                  : `Strânge grupul · ${VENUE_BY_ID[selectedRallyVenue]?.shortName ?? 'Sunset Bar'} · ${Math.min(8, squad.members.length)} locuri`}
              </span>
            </button>
          </div>

          {/* Active & Faded Members (<15m full opacity, 15-60m faded) */}
          <div style={{ marginTop: 14 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                marginBottom: 4,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 600, color: 'var(--ink)' }}>
                Activi pe hartă
              </h3>
              <span className="kicker" style={{ fontSize: 10 }}>
                &lt;60 min
              </span>
            </div>

            {[...memberTiers.fresh, ...memberTiers.faded].length === 0 ? (
              <div
                style={{
                  padding: '12px 0',
                  fontSize: 13,
                  color: 'var(--muted)',
                  borderBottom: '1px solid var(--rule)',
                }}
              >
                Niciun check-in recent în ultima oră.
              </div>
            ) : (
              [...memberTiers.fresh, ...memberTiers.faded].map(({ m, secAgo }) => {
                const isFaded = secAgo >= 900;
                const justPinged = Boolean(
                  pingSentMap[m.memberId] && nowMs - pingSentMap[m.memberId] < 15000,
                );
                return (
                  <div
                    key={m.memberId}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1fr auto',
                      alignItems: 'center',
                      gap: 10,
                      padding: '11px 0',
                      borderBottom: '1px solid var(--rule)',
                      opacity: isFaded ? 0.55 : 1,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectZoneOnMap(m.lastZoneId)}
                      style={{
                        textAlign: 'left',
                        background: 'transparent',
                        border: 0,
                        padding: 0,
                        cursor: 'pointer',
                        color: 'inherit',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        minWidth: 0,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 9,
                          height: 9,
                          borderRadius: '50%',
                          backgroundColor: m.swatch || 'var(--clear)',
                          flexShrink: 0,
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--ink)' }}>
                          {m.displayName}
                        </div>
                        <div
                          className="font-mono-tabular"
                          style={{ fontSize: 12, color: 'var(--muted)', marginTop: 1 }}
                        >
                          {zoneName(m.lastZoneId, m.lastZoneName)} · {formatRelativeAge(secAgo)}
                        </div>
                      </div>
                    </button>

                    {m.memberId === deviceId ? (
                      <span className="kicker">Tu</span>
                    ) : (
                    <button
                      type="button"
                      onClick={() => void handlePing(m.memberId)}
                      className="qr-btn qr-btn-quiet"
                      style={{
                        height: 44,
                        padding: '0 12px',
                        borderRadius: 10,
                        fontSize: 12,
                        fontWeight: 500,
                      }}
                    >
                      {justPinged ? (
                        <>
                          <Check size={12} />
                          Trimis
                        </>
                      ) : (
                        <>
                          <Bell size={12} />
                          Cere check-in
                        </>
                      )}
                    </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Tier 3: 1-3h drawer-only "Văzuți mai devreme" */}
          {memberTiers.earlier.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <button
                type="button"
                onClick={() => setShowEarlierDrawer((s) => !s)}
                style={{
                  width: '100%',
                  background: 'transparent',
                  border: 0,
                  borderBottom: '1px solid var(--rule)',
                  minHeight: 44,
                  padding: '10px 0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  color: 'var(--muted)',
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                <span>Văzuți mai devreme (1–3 h · {memberTiers.earlier.length})</span>
                {showEarlierDrawer ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>

              {showEarlierDrawer &&
                memberTiers.earlier.map(({ m, secAgo }) => (
                  <div
                    key={m.memberId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 0',
                      borderBottom: '1px solid var(--rule)',
                      opacity: 0.48,
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--body)' }}>
                        {m.displayName}
                      </div>
                      <div className="font-mono-tabular" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {zoneName(m.lastZoneId, m.lastZoneName)} · {formatRelativeAge(secAgo)} (ascuns de pe hartă)
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handlePing(m.memberId)}
                      className="qr-btn qr-btn-quiet"
                      style={{ height: 44, padding: '0 12px', fontSize: 12 }}
                    >
                      Cere check-in
                    </button>
                  </div>
                ))}
            </div>
          )}

          {memberTiers.hiddenCount > 0 && (
            <div style={{ marginTop: 10, fontSize: 11.5, color: 'var(--muted)' }}>
              {memberTiers.hiddenCount}{' '}
              {memberTiers.hiddenCount === 1 ? 'membru fără' : 'membri fără'} check-in de peste 3h (ascuns automat).
            </div>
          )}

          {/* Instant Leave & Delete button */}
          <div style={{ marginTop: 22 }}>
            <button
              type="button"
              onClick={() => void onLeaveSquad(squad.squadId)}
              className="qr-btn qr-btn-quiet"
              style={{
                width: '100%',
                height: 44,
                fontSize: 13.5,
                fontWeight: 500,
                color: 'var(--jam)',
                boxShadow: 'inset 0 0 0 1px var(--rule-strong)',
              }}
            >
              <LogOut size={14} />
              Ieși și șterge
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default SquadTab;
