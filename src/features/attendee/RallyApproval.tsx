import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Clock, Users, Vote, X } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import './rally-approval.css';

/** Mirrors server/rally-consent.ts RallyView (counts + own consent only, never member IDs). */
interface RallyView {
  ok: boolean;
  reason?: string;
  state: 'none' | 'voting' | 'no_decision' | 'pending' | 'ready' | 'claimed';
  quoteId: string | null;
  venueId: string | null;
  venueName: string | null;
  approvals: number;
  needed: number;
  youConfirmed: boolean;
  yourFromZoneId: string | null;
  expiresAtMs: number | null;
  slowestWalkMin: number | null;
  vote: RallyVoteView | null;
  serverNowMs: number;
}

interface RallyVoteView {
  outcome: 'open' | 'winner' | 'tie' | 'no_votes';
  options: { venueId: string; venueName: string; votes: number; proposed: boolean }[];
  voted: number;
  needed: number;
  yourChoice: string | null;
  closesAtMs: number;
  winnerVenueId: string | null;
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
  NO_ACTIVE_CAMPAIGN: 'Nicio ofertă acum.',
  UNKNOWN_VENUE: 'Barul nu mai are ofertă.',
  SOLO: 'Ești singur în grup: folosește voucherul individual.',
  ALREADY_CLAIMED: 'Grupul are deja vouchere.',
  NOT_A_MEMBER: 'Nu mai faci parte din grup.',
  VOTE_OPEN: 'Votul e încă deschis. Votează întâi barul.',
  VOTE_CLOSED: 'Votul s-a închis.',
  NO_VOTE: 'Invitația nu mai are vot. Verifică din nou.',
};

export const CLAIM_REASON_RO: Record<string, string> = {
  MEMBER_HAS_PASS: 'Un membru are deja un voucher activ. Grupul poate rezerva după ce îl folosește sau expiră.',
  ACTIVE_PASS: 'Ai deja un voucher activ. Folosește-l sau lasă-l să expire, apoi poți lua altul.',
  WALK_TOO_LONG: 'Drumul e mai lung decât valabilitatea voucherului. Alegeți un bar mai aproape.',
  SOLD_OUT: 'S-au terminat locurile disponibile.',
  STORE_UNAVAILABLE: 'Nu am putut salva rezervarea. Încearcă din nou.',
  NOT_ENOUGH_SEATS: 'Nu mai sunt destule locuri la barul ales pentru tot grupul.',
  BUDGET_EXHAUSTED: 'S-au terminat voucherele.',
  NO_ACTIVE_CAMPAIGN: 'Nicio ofertă acum.',
  OFFLINE: 'Fără conexiune. Conectează-te ca să emiți voucherele.',
  SQUAD_NOT_READY: 'Nu au confirmat încă toți membrii grupului.',
  CONSENT_REQUIRED: 'Nu au confirmat încă toți membrii grupului.',
  AGE_GATE_18: 'Voucherele la bar cer 18+ (se servește alcool). Traseul gratuit rămâne pe hartă.',
};

export const CLAIM_REASON_EN: Record<string, string> = {
  MEMBER_HAS_PASS: 'A member already has an active voucher for this campaign.',
  WALK_TOO_LONG: 'The walk is longer than the voucher stays valid. Pick a closer bar.',
  SOLD_OUT: 'No spots left.',
  STORE_UNAVAILABLE: 'We could not save the booking. Try again.',
  NOT_ENOUGH_SEATS: 'Not enough spots left at this bar for the whole squad.',
  BUDGET_EXHAUSTED: 'Vouchers have run out.',
  NO_ACTIVE_CAMPAIGN: 'No offer right now.',
  OFFLINE: 'No connection. Go online to issue the vouchers.',
  SQUAD_NOT_READY: 'Not every squad member has confirmed yet.',
  CONSENT_REQUIRED: 'Not every squad member has confirmed yet.',
  AGE_GATE_18: 'Bar vouchers need 18+ (alcohol is served). The free route stays on the map.',
};

/** Claim refusal reason in the fan's language (Romanian when there is no English text). */
export function claimReason(reason: string | undefined, locale: 'ro' | 'en'): string | undefined {
  const k = reason ?? '';
  return (locale === 'en' ? CLAIM_REASON_EN[k] : undefined) ?? CLAIM_REASON_RO[k];
}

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
  /** Draft only: the next invite this fan sends goes to a vote first. Off keeps the old flow. */
  const [withVote, setWithVote] = useState(false);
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
  const voting = view?.state === 'voting';
  const closesAtMs = voting ? (view?.vote?.closesAtMs ?? null) : null;
  useEffect(() => {
    if (!open && !voting) return;
    const id = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, voting]);

  // the window ended with nobody polling: ask the server to close it
  const voteDue = voting && closesAtMs != null && tick + skewRef.current >= closesAtMs;
  useEffect(() => {
    if (voteDue) void refresh();
  }, [voteDue, refresh]);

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
        vote: !open && withVote,
      });
      accept(v);
      // the toggle belongs to the invite just sent; the next draft starts off again
      if (v?.ok && v.state === 'voting') setWithVote(false);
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

  const castBallot = async (ballot: string) => {
    if (busy || !isOnline || !view?.quoteId) return;
    setBusy(true);
    try {
      // same quote + same bar twice is a no-op on the server, so a retry can't double count
      accept(await post({ quoteId: view.quoteId, ballot }));
    } catch {
      setNotice('Fără conexiune. Votul nu a fost trimis.');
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

  if (state === 'voting' || state === 'no_decision') {
    const vt = view?.vote;
    const voteLeft = vt ? vt.closesAtMs - nowServer : 0;
    return (
      <div className="ra-box">
        {vt && (
          <div className="ra-row" role="status" aria-live="polite">
            <Vote size={18} aria-hidden="true" />
            <span className="num">
              <strong>
                {vt.voted}/{vt.needed}
              </strong>{' '}
              au votat
            </span>
            {state === 'voting' && (
              <span className="ra-timer num" aria-label="Votul se închide în">
                <Clock size={14} aria-hidden="true" /> {mmss(voteLeft)}
              </span>
            )}
          </div>
        )}
        <p className="ra-note">
          Câștigă barul cu cele mai multe voturi. Votul se închide când votează toți sau la final de timp.
          La egalitate sau fără voturi nu se alege nimic. Votul nu rezervă și nu folosește niciun voucher:
          după vot, fiecare confirmă barul câștigător.
        </p>
        {vt && (
          <div className="ra-vote" role={state === 'voting' ? 'radiogroup' : undefined} aria-label="Vot bar">
            {vt.options.map((o) => {
              const mine = vt.yourChoice === o.venueId;
              return (
                <button
                  key={o.venueId}
                  type="button"
                  role={state === 'voting' ? 'radio' : undefined}
                  aria-checked={state === 'voting' ? mine : undefined}
                  className={`ra-vote-opt num${mine ? ' is-mine' : ''}`}
                  disabled={state !== 'voting' || busy || !isOnline}
                  onClick={() => void castBallot(o.venueId)}
                >
                  <span className="ra-ellipsis">
                    {VENUE_BY_ID[o.venueId]?.shortName ?? o.venueName}
                    {o.proposed ? ' · propus' : ''}
                  </span>
                  <span className="ra-vote-count">
                    {mine && <Check size={14} aria-label="Votul tău" />} {o.votes}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {state === 'voting' && vt && !vt.yourChoice && <p className="ra-note">Nu ai votat încă.</p>}
        {state === 'no_decision' && (
          <>
            <p className="ra-note ra-warn" role="status">
              {vt?.outcome === 'tie'
                ? 'Egalitate: nu s-a ales niciun bar. Trimiteți o invitație nouă.'
                : 'Nimeni nu a votat: nu s-a ales niciun bar. Trimiteți o invitație nouă.'}
            </p>
            <button
              type="button"
              className="qr-btn qr-btn-quiet ra-secondary"
              disabled={busy || !isOnline}
              onClick={() => void withdraw()}
            >
              <X size={16} aria-hidden="true" /> Închide
            </button>
          </>
        )}
        {state === 'voting' && vt?.yourChoice && (
          <button
            type="button"
            className="qr-btn qr-btn-quiet ra-secondary"
            disabled={busy || !isOnline}
            onClick={() => void withdraw()}
          >
            <X size={16} aria-hidden="true" /> Retrage votul
          </button>
        )}
        {notice && (
          <p className="ra-note ra-warn" role="alert">
            {notice}
          </p>
        )}
        {!isOnline && <p className="ra-note">Fără conexiune: votul cere conexiune.</p>}
      </div>
    );
  }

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
      {open && view?.vote?.outcome === 'winner' ? (
        <p className="ra-note">
          Grupul a votat {barName} ({view.vote.options.find((o) => o.venueId === view.venueId)?.votes ?? 0} din{' '}
          {view.vote.voted} voturi). Confirmă ca să emiți voucherele.
        </p>
      ) : (
        otherProposal && <p className="ra-note">Un membru al grupului a propus {barName}.</p>
      )}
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

      {!open && (
        <label className="ra-toggle">
          <input type="checkbox" checked={withVote} onChange={(e) => setWithVote(e.target.checked)} disabled={busy} />
          <span>Vot pentru această invitație</span>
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
            {busy
              ? 'Se trimite…'
              : open
                ? `Confirm · ${barName}`
                : withVote
                  ? `Pune la vot · ${barName}`
                  : `Propune grupului · ${barName}`}
          </span>
        </button>
      )}

      {notice && (
        <p className="ra-note ra-warn" role="alert">
          {notice}
        </p>
      )}
      {!isOnline && <p className="ra-note">Fără conexiune: confirmarea cere conexiune.</p>}
      <p className="ra-note">
        Fiecare confirmă pentru sine. Nu se rezervă nimic până nu confirmă toți; oferta expiră în 3 min.
      </p>
    </div>
  );
}
