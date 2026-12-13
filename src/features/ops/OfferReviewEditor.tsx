import { useMemo, useState } from 'react';
import { TARGET_BAR_IDS, VENUE_BY_ID } from '@/engine/nibiru-venues';
import {
  OFFER_FUNDERS,
  OFFER_LIMITS,
  diffOfferTerms,
  offerTermsErrors,
  offerTermsWarnings,
  projectedTargetWaitMin,
  requiredBudgetEur,
  termsFromCampaign,
  totalCapOf,
  type OfferTermsTarget,
  type ReviewedOfferTerms,
} from '@/engine/offer-review';
import { useRadar } from '@/lib/radar-client';
import { EstimatNote, fmtEur, fmtInt, fmtMin } from './ops-format';
import './offer-review.css';

/*
 * Ops review of a proposed offer (#41): open the suggestion as a draft, change any term,
 * see what changed and what it costs, then approve exactly that draft. Cancel and reset
 * never touch the server or a live campaign. The draft is frozen against the suggestion it
 * came from; live updates only refresh current waits. If the suggestion is replaced, the
 * draft stays on screen but cannot be approved.
 */

/** Every Target bar gets a row; bars the AI left out start at 0 */
function withAllTargets(t: ReviewedOfferTerms): ReviewedOfferTerms {
  const fallback = t.targets[0];
  const rows: OfferTermsTarget[] = TARGET_BAR_IDS.filter((id) => id !== t.originVenueId).map(
    (id) =>
      t.targets.find((x) => x.venueId === id) ?? {
        venueId: id,
        cap: 0,
        discountPct: fallback?.discountPct ?? 15,
        discountCapEur: fallback?.discountCapEur ?? 1.5,
        sponsorName: fallback?.sponsorName ?? OFFER_FUNDERS[0],
      },
  );
  return { ...t, targets: rows };
}

const num = (v: string) => (v.trim() === '' ? Number.NaN : Number(v));

export function OfferReviewEditor({
  sourceLabel,
  prefill,
  onClose,
  onApproved,
}: {
  /** Where the suggestion came from, e.g. "Plan AI" */
  sourceLabel: string;
  /** Change the suggestion before it opens (e.g. the intervention's euro tier) */
  prefill?: (t: ReviewedOfferTerms) => ReviewedOfferTerms;
  onClose: () => void;
  onApproved?: () => void;
}) {
  const { state, approveReviewedOffer, isOnline, connected } = useRadar();
  const live = state?.proposedCampaign?.status === 'proposed' ? state.proposedCampaign : null;
  // frozen at open: the suggestion as the AI made it, and the draft that starts from it
  const [base] = useState(() => (live ? withAllTargets(termsFromCampaign(live)) : null));
  const [start] = useState(() => (base && prefill ? withAllTargets(prefill(base)) : base));
  const [draft, setDraft] = useState(start);
  const [budgetAuto, setBudgetAuto] = useState(true);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const venues = state?.venues ?? {};
  const stale = !!base && (!live || live.campaignId !== base.baseCampaignId);
  const offline = !isOnline || !connected;

  // derived: budget follows the cost unless Ops typed one
  const terms = useMemo(() => {
    if (!draft || !base) return null;
    const t = { ...draft, targets: draft.targets.map((x) => ({ ...x })) };
    if (budgetAuto) t.budgetCeilingEur = Math.max(base.budgetCeilingEur, requiredBudgetEur(t));
    return t;
  }, [draft, base, budgetAuto]);

  const ctx = useMemo(() => ({ venues, fixedOriginVenueId: base?.originVenueId }), [venues, base?.originVenueId]);
  const errors = useMemo(() => (terms ? offerTermsErrors(terms, ctx) : []), [terms, ctx]);
  const warnings = useMemo(() => (terms ? offerTermsWarnings(terms, ctx) : []), [terms, ctx]);
  const changes = useMemo(() => (base && terms ? diffOfferTerms(base, terms) : []), [base, terms]);

  if (!base || !draft || !terms) {
    return (
      <section className="orv" aria-label="Revizuire ofertă">
        <p className="ops-note">Nu există o propunere de editat acum.</p>
        <button type="button" className="qr-btn" onClick={onClose}>
          Închide
        </button>
      </section>
    );
  }

  const edit = (patch: Partial<ReviewedOfferTerms>) => {
    setDraft((d) => (d ? { ...d, ...patch, revision: d.revision + 1 } : d));
    setConfirmed(false);
  };
  const editTarget = (venueId: string, patch: Partial<OfferTermsTarget>) =>
    edit({ targets: draft.targets.map((x) => (x.venueId === venueId ? { ...x, ...patch } : x)) });

  const total = totalCapOf(terms);
  const baseTotal = totalCapOf(base);
  const need = requiredBudgetEur(terms);
  const origin = VENUE_BY_ID[terms.originVenueId];
  const originMu = origin?.serviceRatePerMin ?? 0;
  // Modelled: each Voucher fewer/more than the suggestion leaves/moves one fan at the origin
  const originAfter =
    live && originMu > 0
      ? Math.max(0, live.originForecastCappedMin + (baseTotal - total) / originMu)
      : live?.originForecastCappedMin;
  const canApprove = !stale && !offline && errors.length === 0 && confirmed && !busy;

  const approve = async () => {
    setBusy(true);
    setErr(null);
    try {
      // send only the targets that carry Vouchers; 0 drops a bar
      await approveReviewedOffer({ ...terms, targets: terms.targets.filter((x) => x.cap > 0) });
      onApproved?.();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Aprobarea nu a ajuns la server.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="orv" aria-label="Revizuire ofertă">
      <div className="orv-hd">
        <div>
          <div className="kicker">Ciornă · {sourceLabel}</div>
          <h3 className="ops-h3 text-display">
            {fmtInt(total)} vouchere · max {fmtEur(need, 2)}
          </h3>
        </div>
        <span className="orv-rev num">rev. {terms.revision}</span>
      </div>

      {stale && (
        <p className="orv-alert" role="alert">
          ▲ Propunerea s-a schimbat sau a expirat. Ciorna ta rămâne aici, dar nu mai poate fi aprobată. Anulează și deschide propunerea nouă.
        </p>
      )}

      <dl className="orv-fixed">
        <div>
          <dt>Origine</dt>
          <dd>
            {origin?.shortName ?? terms.originVenueId} · {fmtMin(venues[terms.originVenueId]?.effectiveWaitMin)} acum
            <small>Fixă: barul cu coada mare. Nu se mută în această versiune.</small>
          </dd>
        </div>
        <div>
          <dt>Start</dt>
          <dd>
            La aprobare
            <small>Programarea în avans vine cu editorul de campanii manuale.</small>
          </dd>
        </div>
        <div>
          <dt>Eligibilitate</dt>
          <dd>
            Un pas activ per fan
            <small>Ofertele de la sponsori de alcool cer 18+. Regula se aplică automat la revendicare.</small>
          </dd>
        </div>
        <div>
          <dt>Fereastră răscumpărare</dt>
          <dd>
            Drumul pe jos + 10 min
            <small>Calculată pentru fiecare fan, de la locul lui la bar.</small>
          </dd>
        </div>
      </dl>

      <div className="orv-targets" role="table" aria-label="Baruri țintă">
        <div className="orv-row orv-row-hd" role="row">
          <span role="columnheader">Bar</span>
          <span role="columnheader">Vouchere</span>
          <span role="columnheader">Reducere %</span>
          <span role="columnheader">Plafon €</span>
          <span role="columnheader">Finanțator</span>
          <span role="columnheader">Coadă după</span>
        </div>
        {draft.targets.map((x) => {
          const v = venues[x.venueId];
          const off = !v || v.opStatus !== 'open' || v.severity === 'outage';
          const now = v?.effectiveWaitMin ?? 0;
          const after = projectedTargetWaitMin(x.venueId, now, Number.isFinite(x.cap) ? x.cap : 0);
          const name = VENUE_BY_ID[x.venueId]?.shortName ?? x.venueId;
          return (
            <div key={x.venueId} className={`orv-row ${x.cap > 0 ? '' : 'is-zero'}`} role="row">
              <span role="cell" className="orv-name">
                <b>{name}</b>
                {off && <span className="ops-flag">✕ indisponibil</span>}
              </span>
              <span role="cell" className="orv-cell">
              <input
                aria-label={`${name}: vouchere`}
                className="field num"
                type="number"
                min={0}
                max={OFFER_LIMITS.maxTargetCap}
                value={Number.isFinite(x.cap) ? x.cap : ''}
                onChange={(e) => editTarget(x.venueId, { cap: num(e.target.value) })}
              />
              </span>
              <span role="cell" className="orv-cell">
              <input
                aria-label={`${name}: reducere procent`}
                className="field num"
                type="number"
                min={0}
                max={OFFER_LIMITS.maxDiscountPct}
                value={Number.isFinite(x.discountPct) ? x.discountPct : ''}
                onChange={(e) => editTarget(x.venueId, { discountPct: num(e.target.value) })}
              />
              </span>
              <span role="cell" className="orv-cell">
              <input
                aria-label={`${name}: plafon reducere în euro`}
                className="field num"
                type="number"
                min={0}
                max={OFFER_LIMITS.maxDiscountCapEur}
                step={0.5}
                value={Number.isFinite(x.discountCapEur) ? x.discountCapEur : ''}
                onChange={(e) => editTarget(x.venueId, { discountCapEur: num(e.target.value) })}
              />
              </span>
              <span role="cell" className="orv-cell">
              <select
                aria-label={`${name}: finanțator`}
                className="field"
                value={x.sponsorName}
                onChange={(e) => editTarget(x.venueId, { sponsorName: e.target.value })}
              >
                {OFFER_FUNDERS.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
              </span>
              <span role="cell" className="num orv-after">
                {fmtMin(now)} → <b>{x.cap > 0 ? fmtMin(after) : '–'}</b>
              </span>
            </div>
          );
        })}
      </div>

      <div className="orv-grid">
        <label className="orv-field">
          <span>Taxă media / răscumpărare (€)</span>
          <input
            className="field num"
            type="number"
            min={0}
            max={OFFER_LIMITS.maxMediaFeeEur}
            step={0.05}
            value={Number.isFinite(draft.mediaFeePerRedeemEur) ? draft.mediaFeePerRedeemEur : ''}
            onChange={(e) => edit({ mediaFeePerRedeemEur: num(e.target.value) })}
          />
        </label>
        <label className="orv-field">
          <span>Valabilă (min)</span>
          <input
            className="field num"
            type="number"
            min={OFFER_LIMITS.minValidityMin}
            max={OFFER_LIMITS.maxValidityMin}
            value={Number.isFinite(draft.validityMin) ? draft.validityMin : ''}
            onChange={(e) => edit({ validityMin: num(e.target.value) })}
          />
        </label>
        <label className="orv-field">
          <span>Buget maxim (€)</span>
          <input
            className="field num"
            type="number"
            min={0}
            step={1}
            value={budgetAuto ? terms.budgetCeilingEur : Number.isFinite(draft.budgetCeilingEur) ? draft.budgetCeilingEur : ''}
            onChange={(e) => {
              setBudgetAuto(false);
              edit({ budgetCeilingEur: num(e.target.value) });
            }}
          />
          <label className="orv-check">
            <input
              type="checkbox"
              checked={budgetAuto}
              onChange={(e) => {
                setBudgetAuto(e.target.checked);
                if (!e.target.checked) edit({ budgetCeilingEur: terms.budgetCeilingEur });
              }}
            />
            urmează costul maxim
          </label>
        </label>
      </div>

      <label className="orv-field">
        <span>
          Text pentru fani ({terms.fanCopyRo.length}/{OFFER_LIMITS.maxFanCopy})
        </span>
        <textarea className="field" rows={3} value={draft.fanCopyRo} onChange={(e) => edit({ fanCopyRo: e.target.value })} />
      </label>

      <dl className="orv-sum">
        <div>
          <dt>Vouchere</dt>
          <dd className="num">
            {fmtInt(total)} <small>propus {fmtInt(baseTotal)}</small>
          </dd>
        </div>
        <div>
          <dt>Cost maxim</dt>
          <dd className="num">
            {fmtEur(need, 2)} <small>din {fmtEur(terms.budgetCeilingEur, 2)}</small>
          </dd>
        </div>
        <div>
          <dt>{origin?.shortName ?? 'Origine'} T+15</dt>
          <dd className="num">
            {fmtMin(originAfter)} <small>propus {fmtMin(live?.originForecastCappedMin)}</small>
          </dd>
        </div>
      </dl>
      <EstimatNote>Cozile „după” și prognoza originii sunt estimate de model, nu măsurate.</EstimatNote>

      {changes.length > 0 ? (
        <table className="ops-table orv-diff">
          <caption>Schimbări față de propunere</caption>
          <thead>
            <tr>
              <th>Termen</th>
              <th>Propus</th>
              <th>Ciornă</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((c) => (
              <tr key={c.field}>
                <td>{c.labelRo}</td>
                <td className="orv-was">{c.before}</td>
                <td>
                  <b>{c.after}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="ops-note">Nicio schimbare față de propunere.</p>
      )}

      {errors.length > 0 && (
        <ul className="orv-errors" role="alert">
          {errors.map((e, i) => (
            <li key={i}>▲ {e.messageRo}</li>
          ))}
        </ul>
      )}
      {warnings.map((w, i) => (
        <p key={i} className="ops-note">
          ⚠ {w}
        </p>
      ))}

      <label className="orv-check orv-confirm">
        <input type="checkbox" checked={confirmed} disabled={stale || errors.length > 0} onChange={(e) => setConfirmed(e.target.checked)} />
        Am verificat versiunea finală: {fmtInt(total)} vouchere, max {fmtEur(need, 2)}, {fmtMin(terms.validityMin)}.
      </label>
      <div className="orv-actions">
        <button type="button" className="qr-btn qr-btn-accent" disabled={!canApprove} onClick={() => void approve()}>
          {busy ? 'Se aprobă…' : 'Aprobă versiunea finală'}
        </button>
        <button
          type="button"
          className="qr-btn"
          disabled={busy || changes.length === 0}
          onClick={() => {
            // back to what this editor opened with (an Intervention tier stays a tier), not the AI's raw plan
            setDraft(start);
            setBudgetAuto(true);
            setConfirmed(false);
          }}
        >
          Resetează
        </button>
        <button type="button" className="qr-btn" disabled={busy} onClick={onClose}>
          Anulează
        </button>
      </div>
      {offline && <p className="ops-note">Fără conexiune la server · aprobarea e oprită până revine rețeaua.</p>}
      {err && (
        <p className="orv-alert" role="alert">
          ▲ {err}
        </p>
      )}
    </section>
  );
}
