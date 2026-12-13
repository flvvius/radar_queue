import { useEffect, useRef, useState } from 'react';
import { VENUE_BY_ID, walkMinBetween } from '@/engine/nibiru-venues';
import {
  DRAFT_MAX_DURATION_MIN,
  DRAFT_MIN_DURATION_MIN,
  capacityMax,
  festivalTimeToMs,
  fmtFestivalTime,
  type CampaignDraftInput,
  type DraftIssue,
  type DraftTerms,
} from '@/engine/campaign-drafts';
import { fmtEur } from './ops-format';
import { countRo } from '@/lib/ro-plural';

/*
 * Reusable voucher offer editor: a controlled form over CampaignDraftInput with the
 * server's live preview (exact terms, max cost, every problem approval would hit).
 * Forecast suggestions and the offer review can prefill `value` and reuse it as is.
 */

export interface DraftPreview {
  terms: DraftTerms;
  issues: DraftIssue[];
}

export interface DraftOptions {
  origins: string[];
  targets: string[];
  funders: string[];
}

const name = (id: string) => VENUE_BY_ID[id]?.shortName ?? id;

/**
 * Live server preview of `value` (debounced); `id` excludes that draft from its own conflicts.
 * `enabled` false (no editor open) sends nothing and clears the preview.
 */
export function useDraftPreview(value: CampaignDraftInput, id?: string, enabled = true): DraftPreview | null {
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const seq = useRef(0);
  const key = JSON.stringify(value);
  useEffect(() => {
    const n = ++seq.current;
    if (!enabled) {
      setPreview(null);
      return;
    }
    // A newer edit aborts the older request; only the latest reply is shown.
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/ops/campaign-drafts/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...value, id }),
          signal: ctrl.signal,
        });
        const d = (await res.json()) as { ok: boolean } & Partial<DraftPreview>;
        if (n === seq.current && !ctrl.signal.aborted && d.ok && d.terms) setPreview({ terms: d.terms, issues: d.issues ?? [] });
      } catch {
        // keep the last preview; the dashboard banner shows offline
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [key, id, enabled]); // eslint-disable-line react-hooks/exhaustive-deps
  return preview;
}

export function CampaignDraftEditor(props: {
  value: CampaignDraftInput;
  onChange: (next: CampaignDraftInput) => void;
  options: DraftOptions;
  preview: DraftPreview | null;
  serverNowMs: number;
  disabled?: boolean;
}) {
  const { value, onChange, options, preview, serverNowMs, disabled } = props;
  const set = (patch: Partial<CampaignDraftInput>) => onChange({ ...value, ...patch });
  const [hhmm, setHhmm] = useState(value.startAtMs ? fmtFestivalTime(value.startAtMs) : '');
  useEffect(() => {
    if (value.startAtMs === null) setHhmm('');
  }, [value.startAtMs]);

  const chosen = new Set(value.targets.map((t) => t.venueId));
  const toggleTarget = (id: string) =>
    set({
      targets: chosen.has(id)
        ? value.targets.filter((t) => t.venueId !== id)
        : [...value.targets, { venueId: id, quantity: Math.min(20, capacityMax(id)) }],
    });
  const setQty = (id: string, q: number) => set({ targets: value.targets.map((t) => (t.venueId === id ? { ...t, quantity: q } : t)) });
  const terms = preview?.terms;
  const issueFor = (id: string) => preview?.issues.filter((i) => i.venueId === id) ?? [];
  const general = preview?.issues.filter((i) => !i.venueId) ?? [];
  const startIn = value.startAtMs !== null ? Math.max(0, Math.round((value.startAtMs - serverNowMs) / 60_000)) : 0;
  const afterMidnight =
    value.startAtMs !== null && new Date(value.startAtMs).toLocaleDateString('ro-RO', { timeZone: 'Europe/Bucharest' }) !== new Date(serverNowMs).toLocaleDateString('ro-RO', { timeZone: 'Europe/Bucharest' });

  return (
    <fieldset className="cd-form" disabled={disabled}>
      <div className="cd-steps">
        <section className="cd-step" aria-labelledby="cd-step-1">
          <h4 className="cd-step-h" id="cd-step-1">
            <span className="cd-step-n" aria-hidden="true">1</span>De unde pleacă fanii și unde îi trimitem
          </h4>
          <label className="cd-field">
            <span>Coada de unde pleacă fanii</span>
            <select className="field" value={value.originVenueId} onChange={(e) => set({ originVenueId: e.target.value, targets: value.targets.filter((t) => t.venueId !== e.target.value) })}>
              {options.origins.map((id) => (
                <option key={id} value={id}>
                  {name(id)}
                </option>
              ))}
            </select>
          </label>

          <div className="cd-field">
            <span>Baruri țintă și câte pase la fiecare</span>
            <div className="cd-targets">
              {options.targets
                .filter((id) => id !== value.originVenueId)
                .map((id) => {
                  const t = value.targets.find((x) => x.venueId === id);
                  const walk = VENUE_BY_ID[value.originVenueId] && VENUE_BY_ID[id] ? walkMinBetween(value.originVenueId, id) : null;
                  return (
                    <div key={id} className="cd-target">
                      <label className="cd-check">
                        <input type="checkbox" checked={!!t} onChange={() => toggleTarget(id)} />
                        <span>
                          {name(id)}
                          {walk !== null && <small className="num"> · {walk} min pe jos</small>}
                        </span>
                      </label>
                      {t && (
                        <input
                          className="field num cd-qty"
                          type="number"
                          min={1}
                          max={capacityMax(id)}
                          aria-label={`Pase la ${name(id)}`}
                          value={Number.isFinite(t.quantity) ? t.quantity : ''}
                          onChange={(e) => setQty(id, Math.round(Number(e.target.value)))}
                        />
                      )}
                      {t && <small className="cd-sub num">max {capacityMax(id)}</small>}
                      {issueFor(id).map((i) => (
                        <p key={i.code} className="cd-issue">
                          {i.messageRo}
                        </p>
                      ))}
                    </div>
                  );
                })}
            </div>
          </div>
        </section>

        <section className="cd-step" aria-labelledby="cd-step-2">
          <h4 className="cd-step-h" id="cd-step-2">
            <span className="cd-step-n" aria-hidden="true">2</span>Reducerea și cine plătește
          </h4>
          <div className="cd-row">
            <label className="cd-field">
              <span>Reducere</span>
              <select
                className="field"
                value={value.benefitType}
                onChange={(e) => {
                  const fixed = e.target.value === 'fixed';
                  set({ benefitType: fixed ? 'fixed' : 'percent', benefitValue: fixed ? 1.5 : 15, discountCapEur: fixed ? 1.5 : value.discountCapEur });
                }}
              >
                <option value="percent">Procent</option>
                <option value="fixed">Sumă fixă (€)</option>
              </select>
            </label>
            <label className="cd-field">
              <span>{value.benefitType === 'fixed' ? 'Suma (€)' : 'Procent (%)'}</span>
              <input
                className="field num"
                type="number"
                step={value.benefitType === 'fixed' ? 0.5 : 1}
                value={Number.isFinite(value.benefitValue) ? value.benefitValue : ''}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  set(value.benefitType === 'fixed' ? { benefitValue: v, discountCapEur: v } : { benefitValue: v });
                }}
              />
            </label>
            {value.benefitType === 'percent' && (
              <label className="cd-field">
                <span>Plafon (€)</span>
                <input className="field num" type="number" step={0.5} value={Number.isFinite(value.discountCapEur) ? value.discountCapEur : ''} onChange={(e) => set({ discountCapEur: Number(e.target.value) })} />
              </label>
            )}
          </div>

          <div className="cd-row">
            <label className="cd-field">
              <span>Plătește</span>
              <select className="field" value={value.funder} onChange={(e) => set({ funder: e.target.value })}>
                {options.funders.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </label>
            <label className="cd-field">
              <span>Buget (€)</span>
              <input className="field num" type="number" min={0} value={Number.isFinite(value.budgetEur) ? value.budgetEur : ''} onChange={(e) => set({ budgetEur: Number(e.target.value) })} />
            </label>
          </div>

        </section>

        <section className="cd-step" aria-labelledby="cd-step-3">
          <h4 className="cd-step-h" id="cd-step-3">
            <span className="cd-step-n" aria-hidden="true">3</span>Când pornește
          </h4>
          <div className="cd-row">
            <label className="cd-field">
              <span>Start (ora festivalului)</span>
              <select
                className="field"
                value={value.startAtMs === null ? 'now' : 'at'}
                onChange={(e) => {
                  if (e.target.value === 'now') set({ startAtMs: null });
                  else {
                    const def = fmtFestivalTime(serverNowMs + 30 * 60_000);
                    setHhmm(def);
                    set({ startAtMs: festivalTimeToMs(def, serverNowMs) });
                  }
                }}
              >
                <option value="now">La aprobare</option>
                <option value="at">La o oră</option>
              </select>
            </label>
            {value.startAtMs !== null && (
              <label className="cd-field">
                <span>Ora</span>
                <input
                  className="field num"
                  type="time"
                  value={hhmm}
                  onChange={(e) => {
                    setHhmm(e.target.value);
                    const ms = festivalTimeToMs(e.target.value, serverNowMs);
                    if (ms !== null) set({ startAtMs: ms });
                  }}
                />
              </label>
            )}
            <label className="cd-field">
              <span>Durata (min)</span>
              <input
                className="field num"
                type="number"
                min={DRAFT_MIN_DURATION_MIN}
                max={DRAFT_MAX_DURATION_MIN}
                value={Number.isFinite(value.durationMin) ? value.durationMin : ''}
                onChange={(e) => set({ durationMin: Math.round(Number(e.target.value)) })}
              />
            </label>
          </div>
          {value.startAtMs !== null && (
            <p className="cd-sub num">
              Pornește la {fmtFestivalTime(value.startAtMs)}
              {afterMidnight ? ' (după miezul nopții)' : ''}, peste {Math.floor(startIn / 60)} h {startIn % 60} min · se oprește la{' '}
              {fmtFestivalTime(value.startAtMs + value.durationMin * 60_000)}
            </p>
          )}

        </section>

        <section className="cd-step" aria-labelledby="cd-step-4">
          <h4 className="cd-step-h" id="cd-step-4">
            <span className="cd-step-n" aria-hidden="true">4</span>Ce văd fanii
          </h4>
          <div className="cd-field">
            <textarea aria-labelledby="cd-step-4" className="field cd-copy" rows={2} maxLength={280} value={value.fanCopyRo} placeholder={terms?.suggestedFanCopyRo} onChange={(e) => set({ fanCopyRo: e.target.value })} />
            {!value.fanCopyRo && terms?.suggestedFanCopyRo && (
              <button type="button" className="qr-btn cd-link" onClick={() => set({ fanCopyRo: terms.suggestedFanCopyRo })}>
                Folosește propunerea
              </button>
            )}
          </div>
        </section>
      </div>

      <aside className="cd-side" aria-label="Rezumat">
        {!terms && <p className="cd-sub">Termenii exacți și costul maxim apar aici imediat ce răspunde serverul.</p>}
        {terms && (
          <section className="cd-terms" aria-label="Termenii ofertei">
            <div className="kicker">Termenii exacți</div>
            <p className="cd-sub">
              {terms.benefitRo} · {terms.validityRo} {terms.admissionRo}
            </p>
            <table className="cd-table num">
              <tbody>
                {terms.targets.map((t) => (
                  <tr key={t.venueId}>
                    <td>{t.venueName}</td>
                    <td>{countRo(t.quantity, 'pas', 'pase')}</td>
                    <td>max {fmtEur(t.maxCostEur, 2)}</td>
                  </tr>
                ))}
                <tr className="cd-total">
                  <td>Total</td>
                  <td>{countRo(terms.totalQuantity, 'pas', 'pase')}</td>
                  <td>max {fmtEur(terms.maxCostEur, 2)}</td>
                </tr>
              </tbody>
            </table>
            <p className="cd-sub num">
              Cost maxim pe pas: {fmtEur(terms.perPassMaxEur, 2)} (reducere max {fmtEur(terms.discountCapEur, 2)} + taxă media {fmtEur(terms.mediaFeeEur, 2)}).
            </p>
          </section>
        )}
        {general.length > 0 && (
          <ul className="cd-issues" role="status">
            {general.map((i) => (
              <li key={i.code + i.messageRo}>{i.messageRo}</li>
            ))}
          </ul>
        )}
      </aside>
    </fieldset>
  );
}
