import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Clock, Send, Users, Vote, X } from 'lucide-react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { placeLabel } from '@/engine/place-label';
import { useFanPrefs } from '@/lib/fan-prefs';
import { timeoutSignal } from '@/lib/timeout-signal';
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
  /** The fan's draft destination from SquadTab (null = none chosen or no longer available). Sent only on tap. */
  venueId: string | null;
  venueName?: string | null;
  isOnline: boolean;
  /** Real group claim. Receives the agreed destination, which may be another member's invitation. */
  onClaim: (venueId: string) => Promise<unknown>;
  /** Optional: prefill the private starting point from the fan's last known zone */
  defaultFromZoneId?: string | null;
  /** No live offer: with no open invite or vote there is nothing to show. */
  noOffer?: boolean;
  /** The parent already says why the pick can't be sent. */
  hideSendHint?: boolean;
}

const POLL_MS = 4000;
const DEFAULT_START = 'bar-nord';
const START_OPTIONS = NIBIRU_VENUES.map((v) => ({ id: v.id, name: v.shortName }));
const venueLabel = (id: string | null | undefined, locale: 'ro' | 'en') => (id && VENUE_BY_ID[id] ? placeLabel(VENUE_BY_ID[id].shortName, locale) : '');

const REASON_RO: Record<string, string> = {
  VENUE_MISMATCH: 'Grupul are deja o invitație la altă destinație. Accept-o sau așteaptă să expire.',
  QUOTE_CHANGED: 'Propunerea s-a schimbat (cineva a intrat/ieșit sau a expirat). Verifică și confirmă din nou.',
  NO_ACTIVE_CAMPAIGN: 'Nicio ofertă acum.',
  UNKNOWN_VENUE: 'Destinația nu mai are ofertă. Alege alta.',
  SOLO: 'Ești singur în grup: folosește voucherul individual.',
  ALREADY_CLAIMED: 'Grupul are deja vouchere.',
  NOT_A_MEMBER: 'Nu mai faci parte din grup.',
  VOTE_OPEN: 'Votul e încă deschis. Votează întâi destinația.',
  VOTE_CLOSED: 'Votul s-a închis.',
  NO_VOTE: 'Invitația nu mai are vot. Verifică din nou.',
};

const REASON_EN: Record<string, string> = {
  VENUE_MISMATCH: 'The squad already has an invite to another place. Accept it or wait for it to expire.',
  QUOTE_CHANGED: 'The proposal changed (someone joined, left or it expired). Check and confirm again.',
  NO_ACTIVE_CAMPAIGN: 'No offer right now.',
  UNKNOWN_VENUE: 'This place has no offer anymore. Pick another.',
  SOLO: 'You are alone in the squad: use the single voucher.',
  ALREADY_CLAIMED: 'The squad already has vouchers.',
  NOT_A_MEMBER: 'You are no longer in this squad.',
  VOTE_OPEN: 'The vote is still open. Vote for a place first.',
  VOTE_CLOSED: 'The vote has closed.',
  NO_VOTE: 'This invite has no vote anymore. Check again.',
};

/** Rally refusal reason in the fan's language (Romanian when there is no English text). */
function rallyReason(reason: string | undefined, locale: 'ro' | 'en'): string | undefined {
  const k = reason ?? '';
  return (locale === 'en' ? REASON_EN[k] : undefined) ?? REASON_RO[k];
}

export const CLAIM_REASON_RO: Record<string, string> = {
  MEMBER_HAS_PASS: 'Un membru are deja un voucher activ. Grupul poate rezerva după ce îl folosește sau expiră.',
  ACTIVE_PASS: 'Ai deja un voucher activ. Folosește-l sau lasă-l să expire, apoi poți lua altul.',
  WALK_TOO_LONG: 'Drumul e mai lung decât valabilitatea voucherului. Alegeți o destinație mai aproape.',
  SOLD_OUT: 'S-au terminat locurile disponibile.',
  STORE_UNAVAILABLE: 'Nu am putut salva rezervarea. Încearcă din nou.',
  NOT_ENOUGH_SEATS: 'Nu mai sunt destule locuri la destinația aleasă pentru tot grupul.',
  BUDGET_EXHAUSTED: 'S-au terminat voucherele.',
  NO_ACTIVE_CAMPAIGN: 'Nicio ofertă acum.',
  OFFLINE: 'Fără conexiune. Conectează-te ca să emiți voucherele.',
  SQUAD_NOT_READY: 'Nu au confirmat încă toți membrii grupului.',
  CONSENT_REQUIRED: 'Nu au confirmat încă toți membrii grupului.',
  AGE_GATE_18: 'Voucherele la bar cer 18+ (se servește alcool). Traseul gratuit rămâne pe hartă.',
};

export const CLAIM_REASON_EN: Record<string, string> = {
  MEMBER_HAS_PASS: 'A member already has an active voucher for this campaign.',
  ACTIVE_PASS: 'You already have an active voucher. Use it or let it expire, then you can get another.',
  WALK_TOO_LONG: 'The walk is longer than the voucher stays valid. Pick a closer place.',
  SOLD_OUT: 'No spots left.',
  STORE_UNAVAILABLE: 'We could not save the booking. Try again.',
  NOT_ENOUGH_SEATS: 'Not enough spots left at this place for the whole squad.',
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
  venueName,
  isOnline,
  onClaim,
  defaultFromZoneId,
  noOffer = false,
  hideSendHint = false,
}: RallyApprovalProps) {
  const t = useFanPrefs();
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
  /** Guards duplicate taps before React re-renders the disabled button */
  const sendingRef = useRef(false);
  /** Quote of the invitation this fan sent, for the "sent" confirmation */
  const [sentQuoteId, setSentQuoteId] = useState<string | null>(null);
  /** Last send failed: the button offers a retry of the same reviewed choice */
  const [sendFailed, setSendFailed] = useState(false);

  const accept = useCallback((v: RallyView | null) => {
    if (!v || typeof v !== 'object') return;
    if (!('state' in v)) {
      // e.g. session expired: no view to show, but the fan must know nothing was confirmed
      const r = v as { ok?: boolean; reason?: string };
      if (!r.ok) setNotice(rallyReason(r.reason, t.locale) ?? t.L('Nu s-a putut confirma. Încearcă din nou.', 'Could not confirm. Try again.'));
      return;
    }
    skewRef.current = v.serverNowMs - Date.now();
    setView(v);
    setNotice(v.ok ? null : (rallyReason(v.reason, t.locale) ?? t.L('Nu s-a putut confirma.', 'Could not confirm.')));
  }, [t]);

  const squadRef = useRef(squadId);
  squadRef.current = squadId;
  // A poll started before a send/vote must not overwrite what that mutation returned.
  const mutationSeqRef = useRef(0);
  const pollingRef = useRef(false);
  const refresh = useCallback(async () => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    const seq = mutationSeqRef.current;
    try {
      const res = await fetch(`/api/squads/rally?squadId=${encodeURIComponent(squadId)}`, { signal: timeoutSignal(8_000) });
      const data = (await res.json()) as RallyView;
      // the fan switched squads while this was in flight: it belongs to the old one
      if (squadRef.current !== squadId || seq !== mutationSeqRef.current) return;
      if (data && data.state) {
        skewRef.current = data.serverNowMs - Date.now();
        setView(data);
      }
    } catch {
      // offline, timed out or transient: keep the last view
    } finally {
      pollingRef.current = false;
    }
  }, [squadId]);

  // reset on Squad change (leave / rejoin)
  useEffect(() => {
    setView(null);
    setNotice(null);
    setSentQuoteId(null);
    setSendFailed(false);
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

  // An incoming invitation never rewrites the fan's draft: it is shown separately below (#22)

  const post = useCallback(
    async (body: Record<string, unknown>): Promise<RallyView | null> => {
      mutationSeqRef.current += 1;
      // A stalled request must not lock the buttons until reload.
      const res = await fetch('/api/squads/rally', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ squadId, ...body }),
        signal: timeoutSignal(12_000),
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
        setNotice(claimReason(code, t.locale) ?? t.L('Voucherele nu s-au putut emite. Încearcă din nou.', 'Could not issue the vouchers. Try again.'));
      } finally {
        setIssuing(false);
      }
      await refresh();
    },
    [onClaim, refresh, t],
  );

  /** Send the reviewed draft as a new invitation, or accept the open one. One request per tap. */
  const confirm = async (mode: 'send' | 'accept') => {
    if (sendingRef.current || busy || !isOnline) return;
    const target = mode === 'accept' ? view?.venueId : venueId;
    if (!target) return;
    sendingRef.current = true;
    setBusy(true);
    setSendFailed(false);
    try {
      const v = await post({
        venueId: target,
        fromZoneId,
        quoteId: mode === 'accept' ? (view?.quoteId ?? undefined) : undefined,
        vote: mode === 'send' && withVote,
      });
      accept(v);
      if (mode === 'send') {
        if (v?.ok && v.quoteId) setSentQuoteId(v.quoteId);
        if (!v?.ok) setSendFailed(true);
      }
      // the toggle belongs to the invite just sent; the next draft starts off again
      if (v?.ok && v.state === 'voting') setWithVote(false);
      // last one in issues for the whole group; nothing is reserved before this
      if (v?.ok && v.state === 'ready') await issue(v);
    } catch (err) {
      setSendFailed(true);
      // A 12 s timeout may have reached the server: don't promise "nothing was sent", re-read instead.
      const slow = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      setNotice(
        slow
          ? t.L('Serverul răspunde greu. Verificăm ce a ajuns; încearcă din nou dacă nu apare.', 'The server is slow. Checking what arrived; try again if it doesn’t show.')
          : err instanceof Error && err.message === 'SERVER'
            ? t.L('Serverul nu răspunde. Nimic nu a fost trimis, încearcă din nou.', 'The server is not answering. Nothing was sent, try again.')
            : t.L('Fără conexiune. Nimic nu a fost trimis.', 'No connection. Nothing was sent.'),
      );
      if (slow) void refresh();
    } finally {
      sendingRef.current = false;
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
      setNotice(t.L('Fără conexiune. Votul nu a fost trimis.', 'No connection. Your vote was not sent.'));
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
      setNotice(t.L('Fără conexiune.', 'No connection.'));
    } finally {
      setBusy(false);
    }
  };

  const state = view?.state ?? 'none';
  const nowServer = tick + skewRef.current;
  const leftMs = open && view?.expiresAtMs ? view.expiresAtMs - nowServer : 0;
  const barId = open && view?.venueId ? view.venueId : null;
  const barName = venueLabel(barId, t.locale) || view?.venueName || barId || '';
  const draftName = (venueId && (venueName || venueLabel(venueId, t.locale))) || venueId || '';
  /** An open invitation this fan has not accepted yet, from another member or a vote */
  const incoming = open && !!view?.venueId && !view.youConfirmed;
  const sentByMe = open && !!view?.quoteId && view.quoteId === sentQuoteId;

  // no live offer and nothing open: the parent already says «No offer right now»
  if (noOffer && state === 'none') return null;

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
              {t.L('au votat', 'voted')}
            </span>
            {state === 'voting' && (
              <span className="ra-timer num" aria-hidden="true">
                <Clock size={14} aria-hidden="true" /> {mmss(voteLeft)}
              </span>
            )}
          </div>
        )}
        {state === 'voting' && (
          <p className="ra-note">
            {t.L(
              'Câștigă locul cu cele mai multe voturi. Votul nu rezervă nimic: după vot, fiecare confirmă câștigătorul.',
              'The place with the most votes wins. Voting books nothing: after the vote, each of you confirms the winner.',
            )}
          </p>
        )}
        {vt && (
          <div className="ra-vote" role="group" aria-label={t.L('Vot destinație', 'Place vote')}>
            {vt.options.map((o) => {
              const mine = vt.yourChoice === o.venueId;
              return (
                <button
                  key={o.venueId}
                  type="button"
                  aria-pressed={state === 'voting' ? mine : undefined}
                  className={`ra-vote-opt num${mine ? ' is-mine' : ''}`}
                  disabled={state !== 'voting' || busy || !isOnline}
                  onClick={() => void castBallot(o.venueId)}
                >
                  <span className="ra-ellipsis">
                    {venueLabel(o.venueId, t.locale) || o.venueName}
                    {o.proposed ? t.L(' · propus', ' · proposed') : ''}
                  </span>
                  <span className="ra-vote-count">
                    {mine && <Check size={14} aria-label={t.L('Votul tău', 'Your vote')} />} {o.votes}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        {state === 'voting' && vt && !vt.yourChoice && <p className="ra-note">{t.L('Nu ai votat încă.', 'You haven’t voted yet.')}</p>}
        {state === 'no_decision' && (
          <>
            <p className="ra-note ra-warn" role="status">
              {vt?.outcome === 'tie'
                ? t.L('Egalitate: nu s-a ales nicio destinație. Trimiteți o invitație nouă.', 'Tie: no place was picked. Send a new invite.')
                : t.L('Nimeni nu a votat: nu s-a ales nicio destinație. Trimiteți o invitație nouă.', 'Nobody voted: no place was picked. Send a new invite.')}
            </p>
            <button
              type="button"
              className="qr-btn qr-btn-quiet ra-secondary"
              disabled={busy || !isOnline}
              onClick={() => void withdraw()}
            >
              <X size={16} aria-hidden="true" /> {t.L('Închide', 'Close')}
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
            <X size={16} aria-hidden="true" /> {t.L('Retrage votul', 'Take back my vote')}
          </button>
        )}
        {notice && (
          <p className="ra-note ra-warn" role="alert">
            {notice}
          </p>
        )}
        {!isOnline && <p className="ra-note">{t.L('Fără conexiune: votul cere conexiune.', 'No connection: voting needs a connection.')}</p>}
      </div>
    );
  }

  if (state === 'claimed') {
    return (
      <div className="ra-box" role="status">
        <div className="ra-row ra-ok">
          <Check size={18} aria-hidden="true" />
          <span>
            {t.L('Vouchere emise pentru grup', 'Squad vouchers issued')} · {venueLabel(view?.venueId, t.locale) || view?.venueName}.{' '}
            {t.L('Le găsești în tab-ul Vouchere.', 'Find them in the Vouchers tab.')}
          </span>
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
            {t.L('au confirmat', 'confirmed')} · {barName}
          </span>
          <span className="ra-timer num" aria-hidden="true">
            <Clock size={14} aria-hidden="true" /> {mmss(leftMs)}
          </span>
        </div>
      )}
      {open && view?.vote?.outcome === 'winner' ? (
        <p className="ra-note">
          {t.L(
            `Grupul a votat ${barName} (${view.vote.options.find((o) => o.venueId === view.venueId)?.votes ?? 0} din ${t.count(view.vote.voted, ['vot', 'voturi'], ['vote', 'votes'])}). Confirmă ca să emiți voucherele.`,
            `The squad voted ${barName} (${view.vote.options.find((o) => o.venueId === view.venueId)?.votes ?? 0} of ${t.count(view.vote.voted, ['vot', 'voturi'], ['vote', 'votes'])}). Confirm to issue the vouchers.`,
          )}
        </p>
      ) : incoming ? (
        <p className="ra-note ra-prose">
          <strong>{t.L('Invitație primită:', 'Invite received:')}</strong>{' '}
          {t.L(`un membru al grupului propune ${barName}.`, `a squad member suggests ${barName}.`)}
        </p>
      ) : null}
      {incoming && venueId && venueId !== view?.venueId && (
        <p className="ra-note">
          {t.L(
            `Alegerea ta (${draftName}) rămâne salvată. O poți trimite după ce invitația aceasta expiră sau este retrasă.`,
            `Your pick (${draftName}) stays saved. You can send it after this invite expires or is withdrawn.`,
          )}
        </p>
      )}
      {state === 'ready' && view?.slowestWalkMin != null && (
        <p className="ra-note">
          {t.L(
            `Toți sunt gata. Cel mai lung drum: ~${view.slowestWalkMin} min pe jos.`,
            `Everyone is ready. Longest walk: ~${view.slowestWalkMin} min.`,
          )}
        </p>
      )}

      {!view?.youConfirmed && (open || venueId) && (
        <label className="ra-field">
          <span>{t.L('Pornesc de la (vizibil doar pentru tine)', 'I’m starting from (only you see this)')}</span>
          <select value={fromZoneId} onChange={(e) => setFromZoneId(e.target.value)} disabled={busy}>
            {START_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {placeLabel(o.name, t.locale)}
              </option>
            ))}
          </select>
        </label>
      )}

      {!open && (
        <label className="ra-toggle">
          <input type="checkbox" checked={withVote} onChange={(e) => setWithVote(e.target.checked)} disabled={busy} />
          <span>{t.L('Lasă grupul să voteze destinația', 'Let the squad vote on the place')}</span>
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
              {issuing ? t.L('Se emit voucherele…', 'Issuing vouchers…') : t.L('Emite voucherele grupului', 'Issue squad vouchers')}
            </button>
          ) : (
            <p className="ra-note">
              <Check size={14} aria-hidden="true" />{' '}
              {sentByMe
                ? t.L(`Invitație trimisă pentru ${barName}. Așteptăm restul grupului.`, `Invite sent for ${barName}. Waiting for the rest of the squad.`)
                : t.L('Ai confirmat. Așteptăm restul grupului.', 'You confirmed. Waiting for the rest of the squad.')}
            </p>
          )}
          <button
            type="button"
            className="qr-btn qr-btn-quiet ra-secondary"
            disabled={busy || issuing || !isOnline}
            onClick={() => void withdraw()}
          >
            <X size={16} aria-hidden="true" /> {t.L('Retrage-mă', 'Count me out')}
          </button>
        </div>
      ) : incoming ? (
        <button
          type="button"
          className="qr-btn qr-btn-accent num ra-primary"
          disabled={busy || !isOnline}
          onClick={() => void confirm('accept')}
        >
          <Check size={18} aria-hidden="true" />
          <span className="ra-ellipsis">{busy ? t.L('Se trimite…', 'Sending…') : t.L(`Accept invitația · ${barName}`, `Accept invite · ${barName}`)}</span>
        </button>
      ) : (
        <>
          <button
            type="button"
            className="qr-btn qr-btn-accent num ra-primary"
            disabled={busy || !isOnline || !venueId}
            aria-describedby={!venueId && !hideSendHint ? 'ra-send-hint' : undefined}
            onClick={() => void confirm('send')}
          >
            <Send size={18} aria-hidden="true" />
            <span className="ra-ellipsis">
              {busy
                ? t.L('Se trimite invitația…', 'Sending invite…')
                : `${sendFailed ? t.L('Încearcă din nou', 'Try again') : withVote ? t.L('Trimite invitația cu vot', 'Send invite with vote') : t.L('Trimite invitația', 'Send invite')}${venueId ? ` · ${draftName}` : ''}`}
            </span>
          </button>
          {!venueId && !hideSendHint && (
            <p id="ra-send-hint" className="ra-note">
              {t.L('Alege mai întâi o destinație disponibilă din listă.', 'First pick an available place from the list.')}
            </p>
          )}
        </>
      )}

      {notice && (
        <p className="ra-note ra-warn" role="alert">
          {notice}
        </p>
      )}
      {!isOnline && <p className="ra-note">{t.L('Fără conexiune: invitația și confirmarea cer conexiune.', 'No connection: inviting and confirming need a connection.')}</p>}
      {!open && (
        <p className="ra-note">
          {t.L(
            'Nu se rezervă nimic până nu confirmă toți; invitația expiră în 3 min.',
            'Nothing is booked until everyone confirms; the invite expires in 3 min.',
          )}
        </p>
      )}
    </div>
  );
}
