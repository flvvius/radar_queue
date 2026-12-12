import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Clock, Users, X } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import './rally-approval.css';

/** Mirrors server/rally-consent.ts RallyView (counts + own consent only, never member IDs). */
interface RallyView {
  ok: boolean;
  reason?: string;
  state: 'none' | 'pending' | 'ready' | 'claimed';
  quoteId: string | null;
  venueId: string | null;
  venueName: string | null;
  approvals: number;
  needed: number;
  youConfirmed: boolean;
  yourFromZoneId: string | null;
  expiresAtMs: number | null;
  slowestWalkMin: number | null;
  serverNowMs: number;
}

export interface RallyApprovalProps {
  squadId: string;
  /** Bar picked in SquadTab; proposed only when no live proposal exists */
  venueId: string;
  isOnline: boolean;
  /** Real group claim. Receives the agreed bar, which may be another member's proposal. */
  onClaim: (venueId: string) => Promise<unknown>;
  /** Optional: keep SquadTab's bar picker in step with a proposal another member made */
  onVenueChange?: (venueId: string) => void;
  /** Optional: prefill the private starting point from the fan's last known zone */
  defaultFromZoneId?: string | null;
}

const POLL_MS = 4000;
const DEFAULT_START = 'bar-nord';
const START_OPTIONS = NIBIRU_VENUES.map((v) => ({ id: v.id, name: v.shortName }));

const REASON_RO: Record<string, string> = {
  VENUE_MISMATCH: 'Grupul a ales deja alt bar. Confirmă barul propus sau retrage-te.',
  QUOTE_CHANGED: 'Propunerea s-a schimbat (cineva a intrat/ieșit sau a expirat). Verifică și confirmă din nou.',
  NO_ACTIVE_CAMPAIGN: 'Nicio campanie activă acum.',
  UNKNOWN_VENUE: 'Barul nu mai face parte din campanie.',
  SOLO: 'Ești singur în grup: folosește voucherul individual.',
  ALREADY_CLAIMED: 'Grupul are deja vouchere.',
  NOT_A_MEMBER: 'Nu mai faci parte din grup.',
};

export const CLAIM_REASON_RO: Record<string, string> = {
  MEMBER_HAS_PASS: 'Un membru are deja un voucher activ pentru această campanie.',
  WALK_TOO_LONG: 'Drumul e mai lung decât valabilitatea voucherului. Alegeți un bar mai aproape.',
  SOLD_OUT: 'S-au terminat locurile disponibile.',
  STORE_UNAVAILABLE: 'Nu am putut salva rezervarea. Încearcă din nou.',
  NOT_ENOUGH_SEATS: 'Nu mai sunt destule locuri la barul ales pentru tot grupul.',
  BUDGET_EXHAUSTED: 'Bugetul campaniei s-a epuizat.',
  NO_ACTIVE_CAMPAIGN: 'Nicio campanie activă acum.',
  OFFLINE: 'Fără conexiune. Conectează-te ca să emiți voucherele.',
  SQUAD_NOT_READY: 'Nu au confirmat încă toți membrii grupului.',
  CONSENT_REQUIRED: 'Nu au confirmat încă toți membrii grupului.',
  AGE_GATE_18: 'Voucherele la bar cer 18+ (se servește alcool). Traseul gratuit rămâne pe hartă.',
};

function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function RallyApproval({
  squadId,
  venueId,
  isOnline,
  onClaim,
  onVenueChange,
  defaultFromZoneId,
}: RallyApprovalProps) {
  const [view, setView] = useState<RallyView | null>(null);
  const [fromZoneId, setFromZoneId] = useState(() =>
    defaultFromZoneId && VENUE_BY_ID[defaultFromZoneId] ? defaultFromZoneId : DEFAULT_START,
  );
  const [busy, setBusy] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [tick, setTick] = useState(() => Date.now());
  const skewRef = useRef(0); // serverNow - clientNow
  const claimedQuoteRef = useRef<string | null>(null);

  const accept = useCallback((v: RallyView | null) => {
    if (!v || typeof v !== 'object') return;
    if (!('state' in v)) {
      // e.g. session expired: no view to show, but the fan must know nothing was confirmed
      const r = v as { ok?: boolean; reason?: string };
      if (!r.ok) setNotice(REASON_RO[r.reason ?? ''] ?? 'Nu s-a putut confirma. Încearcă din nou.');
      return;
    }
    skewRef.current = v.serverNowMs - Date.now();
    setView(v);
    setNotice(v.ok ? null : (REASON_RO[v.reason ?? ''] ?? 'Nu s-a putut confirma.'));
  }, []);

  const squadRef = useRef(squadId);
  squadRef.current = squadId;
  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/squads/rally?squadId=${encodeURIComponent(squadId)}`);
      const data = (await res.json()) as RallyView;
      // the fan switched squads while this was in flight: it belongs to the old one
      if (squadRef.current !== squadId) return;
      if (data && data.state) {
        skewRef.current = data.serverNowMs - Date.now();
        setView(data);
      }
    } catch {
      // offline or transient: keep the last view
    }
  }, [squadId]);

  // reset on Squad change (leave / rejoin)
  useEffect(() => {
    setView(null);
    setNotice(null);
    claimedQuoteRef.current = null;
  }, [squadId]);

  // poll only while visible and online
  useEffect(() => {
    if (!isOnline) return;
    const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    if (visible()) void refresh();
    const id = window.setInterval(() => {
      if (visible()) void refresh();
    }, POLL_MS);
    const onVis = () => {
      if (visible()) void refresh();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [isOnline, refresh]);

  // countdown only while a quote is open
  const open = view?.state === 'pending' || view?.state === 'ready';
  useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open]);

  // follow another member's proposed bar
  const proposedVenue = open ? view?.venueId ?? null : null;
  useEffect(() => {
    if (proposedVenue && proposedVenue !== venueId) onVenueChange?.(proposedVenue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposedVenue]);

  const post = useCallback(
    async (body: Record<string, unknown>): Promise<RallyView | null> => {
      const res = await fetch('/api/squads/rally', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ squadId, ...body }),
      });
      const data = (await res.json().catch(() => null)) as RallyView | null;
      if (!data) throw new Error('SERVER');
      return data;
    },
    [squadId],
  );

  const issue = useCallback(
    async (v: RallyView) => {
      if (!v.venueId || !v.quoteId || claimedQuoteRef.current === v.quoteId) return;
      claimedQuoteRef.current = v.quoteId;
      setIssuing(true);
      try {
        await onClaim(v.venueId);
      } catch (err) {
        claimedQuoteRef.current = null;
        const code = err instanceof Error ? err.message : '';
        setNotice(CLAIM_REASON_RO[code] ?? 'Voucherele nu s-au putut emite. Încearcă din nou.');
      } finally {
        setIssuing(false);
      }
      await refresh();
    },
    [onClaim, refresh],
  );

  const confirm = async () => {
    if (busy || !isOnline) return;
    setBusy(true);
    try {
      const target = open && view?.venueId ? view.venueId : venueId;
      const v = await post({
        venueId: target,
        fromZoneId,
        quoteId: open ? (view?.quoteId ?? undefined) : undefined,
      });
      accept(v);
      // last one in issues for the whole group; nothing is reserved before this
      if (v?.ok && v.state === 'ready') await issue(v);
    } catch (err) {
      setNotice(
        err instanceof Error && err.message === 'SERVER'
          ? 'Serverul nu răspunde. Confirmarea nu a fost trimisă, încearcă din nou.'
          : 'Fără conexiune. Confirmarea nu a fost trimisă.',
      );
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    if (busy || !isOnline) return;
    setBusy(true);
    try {
      accept(await post({ withdraw: true }));
    } catch {
      setNotice('Fără conexiune.');
    } finally {
      setBusy(false);
    }
  };

  const state = view?.state ?? 'none';
  const nowServer = tick + skewRef.current;
  const leftMs = open && view?.expiresAtMs ? view.expiresAtMs - nowServer : 0;
  const barId = open && view?.venueId ? view.venueId : venueId;
  const barName = VENUE_BY_ID[barId]?.shortName ?? view?.venueName ?? barId;
  const otherProposal = open && view?.venueId && view.venueId !== venueId && !view.youConfirmed;

  if (state === 'claimed') {
    return (
      <div className="ra-box" role="status">
        <div className="ra-row ra-ok">
          <Check size={18} aria-hidden="true" />
          <span>Vouchere emise pentru grup · {view?.venueName}. Le găsești în tab-ul Vouchere.</span>
        </div>
      </div>
    );
  }

  return (
    <div className="ra-box">
      {open && view && (
        <div className="ra-row" role="status" aria-live="polite">
          <Users size={18} aria-hidden="true" />
          <span className="num">
            <strong>
              {view.approvals}/{view.needed}
            </strong>{' '}
            au confirmat · {barName}
          </span>
          <span className="ra-timer num" aria-label="Expiră în">
            <Clock size={14} aria-hidden="true" /> {mmss(leftMs)}
          </span>
        </div>
      )}
      {otherProposal && <p className="ra-note">Un membru al grupului a propus {barName}.</p>}
      {state === 'ready' && view?.slowestWalkMin != null && (
        <p className="ra-note">Toți sunt gata. Cel mai lung drum: ~{view.slowestWalkMin} min pe jos.</p>
      )}

      {!view?.youConfirmed && (
        <label className="ra-field">
          <span>Pornesc de la (vizibil doar pentru tine)</span>
          <select value={fromZoneId} onChange={(e) => setFromZoneId(e.target.value)} disabled={busy}>
            {START_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
      )}

      {view?.youConfirmed ? (
        <div className="ra-actions">
          {state === 'ready' ? (
            <button
              type="button"
              className="qr-btn qr-btn-accent num ra-primary"
              disabled={busy || issuing || !isOnline}
              onClick={() => view && void issue(view)}
            >
              <Users size={18} aria-hidden="true" />{' '}
              {issuing ? 'Se emit voucherele…' : 'Emite voucherele grupului'}
            </button>
          ) : (
            <p className="ra-note">
              <Check size={14} aria-hidden="true" /> Ai confirmat. Așteptăm restul grupului.
            </p>
          )}
          <button
            type="button"
            className="qr-btn qr-btn-quiet ra-secondary"
            disabled={busy || issuing || !isOnline}
            onClick={() => void withdraw()}
          >
            <X size={16} aria-hidden="true" /> Retrage-mă
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="qr-btn qr-btn-accent num ra-primary"
          disabled={busy || !isOnline}
          onClick={() => void confirm()}
        >
          <Users size={18} aria-hidden="true" />
          <span className="ra-ellipsis">
            {busy ? 'Se trimite…' : open ? `Confirm · ${barName}` : `Propune grupului · ${barName}`}
          </span>
        </button>
      )}

      {notice && (
        <p className="ra-note ra-warn" role="alert">
          {notice}
        </p>
      )}
      {!isOnline && <p className="ra-note">Offline: confirmarea cere conexiune.</p>}
      <p className="ra-note">
        Fiecare confirmă pentru sine. Nu se rezervă nimic până nu confirmă toți; oferta expiră în 3 min.
      </p>
    </div>
  );
}
