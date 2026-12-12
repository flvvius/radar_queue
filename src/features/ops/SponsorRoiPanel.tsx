import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Printer } from 'lucide-react';
import { computeWaveEconomics, type WaveEconomicsOutput } from '@/engine/economics';
import type { OperatingMode, RadarWorldState } from '@/engine/types';
import { useRadar } from '@/lib/radar-client';
import { EstimatNote, fmtEur, fmtInt, fmtMin, fmtX } from './ops-format';

/*
 * Sponsor ROI: live Claims / Redemptions per Sponsor, the 1-hour surge accounting
 * from engine/economics.ts, and a one-page paper report printed via window.print().
 */

// Inputs per mode, as documented on WaveEconomicsInput in engine/economics.ts.
const MODE_INPUTS: Record<OperatingMode, { aovEur: number; discountCapEur: number; mediaFeePerRedeemEur: number }> = {
  surge: { aovEur: 12, discountCapEur: 1.5, mediaFeePerRedeemEur: 0.5 },
  promenade: { aovEur: 15, discountCapEur: 2, mediaFeePerRedeemEur: 0.75 },
};
const DISCOUNT_RATE = 0.15;
const ORIGIN_DEMAND_PER_HOUR = 680;
const ORIGIN_CAPACITY_PER_HOUR = 420;
const PROJECTED_REDEEM_RATE = 0.8; // 176 of 220, the economics.ts example

interface SponsorRow {
  name: string;
  category: string;
  budget: number;
  spend: number;
  claims: number;
  redemptions: number;
  cpa: number | null;
}

function sponsorRows(state: RadarWorldState | null): SponsorRow[] {
  if (!state) return [];
  return state.sponsorAuction.map((b) => {
    const mine = state.vouchers.filter((v) => v.sponsorName === b.sponsorName);
    // One Voucher = one Claim (GLOSSARY), whatever the party size.
    const claims = mine.length;
    const redemptions = mine.filter((v) => (v.status ? v.status === 'redeemed' : v.state?.startsWith('redeemed'))).length;
    const spend = Math.max(0, b.budgetTotalEur - b.budgetRemainingEur);
    return {
      name: b.sponsorName,
      category: b.category,
      budget: b.budgetTotalEur,
      spend,
      claims,
      redemptions,
      cpa: redemptions > 0 ? spend / redemptions : null,
    };
  });
}

export function useSurgeEconomics(state: RadarWorldState | null) {
  return useMemo(() => {
    const mode: OperatingMode = state?.mode ?? 'surge';
    const camp = state?.activeCampaign ?? state?.proposedCampaign ?? null;
    const capSlots = camp?.totalCap ?? 220;
    const originId = camp?.originVenueId ?? 'bar-nord';
    const origin = state?.venues[originId];
    const targets = (camp?.allocations ?? []).map((a) => a.expectedWaitAfterMin).filter((n) => n > 0);
    const base = {
      capSlots,
      discountRate: DISCOUNT_RATE,
      ...MODE_INPUTS[mode],
      originDemandPerHour: ORIGIN_DEMAND_PER_HOUR,
      originCapacityPerHour: ORIGIN_CAPACITY_PER_HOUR,
      originWaitMin: origin?.waitForecastT15NoAction ?? origin?.effectiveWaitMin ?? 26,
      destWaitMin: targets.length ? Math.max(...targets) : 7,
      mode,
    };
    const live = computeWaveEconomics({ ...base, redeemedCount: state?.kpis.verifiedRedemptions ?? 0 });
    const projected = computeWaveEconomics({ ...base, redeemedCount: Math.round(capSlots * PROJECTED_REDEEM_RATE) });
    return { mode, capSlots, base, live, projected, projectedRedeems: Math.round(capSlots * PROJECTED_REDEEM_RATE) };
  }, [state]);
}

const ACCOUNT_ROWS: { label: string; get: (e: WaveEconomicsOutput) => string; modelled?: boolean }[] = [
  { label: 'Reducere per voucher', get: (e) => fmtEur(e.discountPerRedeemEur, 2) },
  { label: 'Cost total per răscumpărare (CPA)', get: (e) => fmtEur(e.allInCpaEur, 2) },
  { label: 'Plafon buget campanie', get: (e) => fmtEur(e.maxTotalBudgetCeilingEur, 2) },
  { label: 'Cheltuială sponsor (reduceri + taxă)', get: (e) => fmtEur(e.totalSponsorSpendEur, 2) },
  { label: 'din care taxă media (venit Queue Radar)', get: (e) => fmtEur(e.mediaFeeRevenueEur, 2) },
  { label: 'GMV verificat la casă', get: (e) => fmtEur(e.directVerifiedGmvEur) },
  { label: 'Rată de incrementalitate', get: (e) => `${Math.round(e.incrementalityRate * 100)}%`, modelled: true },
  { label: 'GMV net incremental', get: (e) => fmtEur(e.netIncrementalDirectGmvEur), modelled: true },
  { label: 'ROAS direct (tot inclus)', get: (e) => fmtX(e.directRoasAllIn), modelled: true },
  { label: 'ROAS net incremental', get: (e) => fmtX(e.netIncrementalRoasAllIn), modelled: true },
  { label: 'Vânzări în risc la origine / h', get: (e) => fmtEur(e.atRiskOriginGmvPerHourEur), modelled: true },
];

/* ---------------------------------------------------------------- report */

const PRINT_CSS = `
.qr-report-root{position:fixed;inset:0;z-index:10000;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:32px 16px;
  background:color-mix(in srgb,#000 48%,transparent);-webkit-backdrop-filter:blur(14px) saturate(140%);backdrop-filter:blur(14px) saturate(140%);
  animation:fadeUp 260ms var(--ease-out) both}
.qr-report-sheet{width:min(794px,100%);background:var(--paper);color:var(--paper-ink);padding:48px 52px 40px;border-radius:var(--r-xl);
  font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;font-size:13.5px;line-height:1.45;letter-spacing:-.006em;
  -webkit-font-smoothing:antialiased;box-shadow:0 30px 80px -24px rgba(0,0,0,.55),0 2px 8px rgba(0,0,0,.12);animation:sheetIn 420ms var(--ease-drawer) both}
.qr-report-sheet h1{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Inter",system-ui,sans-serif;font-weight:700;font-size:34px;
  line-height:1.05;letter-spacing:-.03em;margin:8px 0 10px;text-transform:none}
.qr-report-sheet h2{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Inter",system-ui,sans-serif;font-weight:700;font-size:18px;
  letter-spacing:-.02em;margin:26px 0 8px;text-transform:none}
.qr-report-sheet .k{font-size:12.5px;font-weight:600;letter-spacing:-.005em;color:var(--paper-muted)}
.qr-report-sheet .lede{margin:0;color:var(--paper-body)}
.qr-report-sheet table{width:100%;border-collapse:separate;border-spacing:0;font-variant-numeric:tabular-nums;
  border:1px solid var(--paper-rule);border-radius:14px;overflow:hidden}
.qr-report-sheet th,.qr-report-sheet td{text-align:left;padding:7px 12px;font-weight:400;vertical-align:baseline}
.qr-report-sheet td{border-top:1px solid color-mix(in srgb,var(--paper-rule) 60%,var(--paper))}
.qr-report-sheet th{font-size:11.5px;font-weight:600;color:var(--paper-muted);background:var(--paper-raised);padding-top:8px;padding-bottom:6px}
.qr-report-sheet .num{text-align:right;white-space:nowrap}
.qr-report-sheet .muted{color:var(--paper-muted)}
.qr-report-sheet .est{display:inline-block;font-size:10.5px;font-weight:600;line-height:1;color:var(--paper-muted);background:var(--paper-raised);
  border-radius:999px;padding:3px 7px;margin-left:6px;vertical-align:1px;white-space:nowrap}
.qr-report-sheet .hero{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:20px 0 6px}
.qr-report-sheet .hero>div{padding:12px 14px 13px;background:var(--paper-raised);border-radius:16px;color:var(--paper-muted);font-size:12px;font-weight:500}
.qr-report-sheet .hero b{display:block;color:var(--paper-ink);font-weight:700;font-size:26px;line-height:1.1;letter-spacing:-.03em;
  font-variant-numeric:tabular-nums;margin-bottom:3px}
.qr-report-sheet .foot{margin-top:18px;font-size:12px;color:var(--paper-muted)}
.qr-report-actions{display:flex;gap:8px;justify-content:flex-end;margin-bottom:16px}
.qr-report-actions button{height:40px;padding:0 18px;font-size:14px}
@media print{
  @page{size:A4;margin:12mm}
  body>*:not(.qr-report-root){display:none!important}
  body::after{display:none!important}
  html,body{background:#FFFFFF!important;background-image:none!important;height:auto!important}
  .qr-report-root{position:static;background:none;padding:0;display:block;overflow:visible;-webkit-backdrop-filter:none;backdrop-filter:none;animation:none}
  .qr-report-sheet{box-shadow:none;width:auto;padding:0;border-radius:0;animation:none}
  .qr-report-sheet .hero>div,.qr-report-sheet th{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .qr-report-sheet table,.qr-report-sheet .hero{break-inside:avoid}
  .qr-report-actions{display:none!important}
}
`;

function SponsorReport({ onClose }: { onClose: () => void }) {
  const { state } = useRadar();
  const rows = sponsorRows(state);
  const econ = useSurgeEconomics(state);
  const k = state?.kpis;
  const date = new Date().toLocaleDateString('ro-RO', { day: 'numeric', month: 'long', year: 'numeric' });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="qr-report-root" role="dialog" aria-modal="true" aria-label="Raport Sponsor ROI">
      <style>{PRINT_CSS}</style>
      <div style={{ width: 'min(794px,100%)' }}>
        <div className="qr-report-actions">
          <button type="button" className="qr-btn qr-btn-glass" onClick={onClose}>
            Închide
          </button>
          <button type="button" className="qr-btn qr-btn-accent" onClick={() => window.print()}>
            <Printer size={16} strokeWidth={2.4} aria-hidden="true" />
            Tipărește / salvează PDF
          </button>
        </div>
        <article className="qr-report-sheet">
          <div className="k">Queue Radar · Raport sponsori · {state?.mode === 'promenade' ? 'Nibiru Promenadă' : 'Val după set'}</div>
          <h1>Ce a cumpărat bugetul de sponsorizare.</h1>
          <p className="lede">
            {date} · ora festivalului {state?.simClockLabel ?? '–'} · fereastra {econ.live.windowLabel}. Cifrele „live” sunt numărate din
            Claim-uri și răscumpărări la casă. Estimat (modelat de simulator): incrementalitatea, GMV-ul net, ROAS-ul, vânzările în
            risc și toată coloana de proiecție.
          </p>

          <div className="hero">
            <div><b>{fmtInt(k?.verifiedRedemptions)}</b>răscumpărări verificate</div>
            <div><b>{fmtEur(k?.directVerifiedGmvEur)}</b>GMV verificat</div>
            <div><b>{fmtEur(k?.totalSponsorSpendEur)}</b>cheltuială sponsori</div>
            <div><b>{fmtX(k?.netRoasAllIn)}</b>ROAS net</div>
          </div>

          <h2>Pe sponsor</h2>
          <table>
            <thead>
              <tr><th>Sponsor</th><th className="num">Buget</th><th className="num">Cheltuit</th><th className="num">Claim-uri</th><th className="num">Răscump.</th><th className="num">CPA</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.name}>
                  <td>{r.name} <span className="muted">· {r.category}</span></td>
                  <td className="num">{fmtEur(r.budget)}</td>
                  <td className="num">{fmtEur(r.spend, 2)}</td>
                  <td className="num">{fmtInt(r.claims)}</td>
                  <td className="num">{fmtInt(r.redemptions)}</td>
                  <td className="num">{r.cpa === null ? '–' : fmtEur(r.cpa, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Contabilitatea valului de 1 oră</h2>
          <table>
            <thead>
              <tr><th>Indicator</th><th className="num">Live acum</th><th className="num">Proiecție {econ.projectedRedeems}/{econ.capSlots}</th></tr>
            </thead>
            <tbody>
              {ACCOUNT_ROWS.map((r) => (
                <tr key={r.label}>
                  <td>{r.label}</td>
                  <td className="num">{r.get(econ.live)}</td>
                  <td className="num">{r.get(econ.projected)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="foot">
            Barul încasează prețul întreg; sponsorul plătește reducerea plus o taxă per voucher răscumpărat. Incrementalitatea
            pornește de la capacitatea saturată a barului de origine ({ORIGIN_DEMAND_PER_HOUR} sosiri/h față de{' '}
            {ORIGIN_CAPACITY_PER_HOUR} comenzi/h) și curba de abandon Barclaycard (36% pleacă la 9 min).
          </p>
        </article>
      </div>
    </div>,
    document.body,
  );
}

/* ---------------------------------------------------------------- panel */

export function SponsorRoiPanel() {
  const { state } = useRadar();
  const [reportOpen, setReportOpen] = useState(false);
  const rows = sponsorRows(state);
  const econ = useSurgeEconomics(state);

  return (
    <div className="ops-panel-scroll">
      <div className="ops-sec-head">
        <h2 className="ops-h2 text-display">Sponsori</h2>
        <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" onClick={() => setReportOpen(true)}>
          <Printer size="1.05em" strokeWidth={2.3} aria-hidden="true" />
          Generează raport PDF
        </button>
      </div>

      <table className="ops-table">
        <thead>
          <tr>
            <th>Sponsor</th>
            <th className="num">Buget</th>
            <th className="num">Cheltuit</th>
            <th className="num">Claim</th>
            <th className="num">Răscump.</th>
            <th className="num">CPA</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={6} className="ops-empty">Aștept licitația sponsorilor de la server.</td>
            </tr>
          )}
          {rows.map((r) => (
            <tr key={r.name}>
              <td>
                <span style={{ fontWeight: 600 }}>{r.name}</span>
                <div className="ops-subtle">{r.category}</div>
                <span
                  className="ops-meter"
                  style={{ maxWidth: '9em', marginLeft: 0 }}
                  aria-label={`${fmtEur(r.spend)} din ${fmtEur(r.budget)} cheltuiți`}
                >
                  <i style={{ transform: `scaleX(${r.budget > 0 ? Math.min(1, r.spend / r.budget) : 0})` }} />
                </span>
              </td>
              <td className="num">{fmtEur(r.budget)}</td>
              <td className="num">{fmtEur(r.spend)}</td>
              <td className="num">{fmtInt(r.claims)}</td>
              <td className="num">{fmtInt(r.redemptions)}</td>
              <td className="num">{r.cpa === null ? '–' : fmtEur(r.cpa, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="ops-sec-head" style={{ marginTop: 22 }}>
        <h3 className="ops-h3 text-display">Valul de 1 oră · {econ.live.windowLabel}</h3>
      </div>
      <table className="ops-table">
        <thead>
          <tr>
            <th>Indicator</th>
            <th className="num">Live</th>
            <th className="num">
              Proiecție {econ.projectedRedeems}/{econ.capSlots}
            </th>
          </tr>
        </thead>
        <tbody>
          {ACCOUNT_ROWS.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td className="num">{r.get(econ.live)}</td>
              <td className="num">{r.get(econ.projected)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="ops-note">
        Coada de la origine în calcul: {fmtMin(econ.base.originWaitMin)} fără acțiune, {fmtMin(econ.base.destWaitMin)} la ținte.
      </p>
      <EstimatNote>
        incrementalitatea, GMV-ul net, ROAS-ul, vânzările în risc și coloana Proiecție. Claim-urile și răscumpărările sunt live.
      </EstimatNote>
      {reportOpen && <SponsorReport onClose={() => setReportOpen(false)} />}
    </div>
  );
}

export default SponsorRoiPanel;
