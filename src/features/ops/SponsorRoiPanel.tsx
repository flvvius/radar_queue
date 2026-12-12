import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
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
.qr-report-root{position:fixed;inset:0;z-index:10000;background:rgba(18,16,13,.72);display:flex;
  align-items:flex-start;justify-content:center;overflow:auto;padding:32px 16px}
.qr-report-sheet{width:min(794px,100%);background:#F2EDE1;color:#1A1613;padding:44px 52px;
  font-family:var(--sans);font-size:13.5px;line-height:1.45;box-shadow:0 24px 60px -24px rgba(0,0,0,.6)}
.qr-report-sheet h1{font-family:var(--serif);font-weight:400;font-size:40px;line-height:1;letter-spacing:-.02em;margin:6px 0 8px}
.qr-report-sheet h2{font-family:var(--serif);font-weight:400;font-size:22px;margin:22px 0 6px}
.qr-report-sheet .k{font-family:var(--mono);font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:#6F6556}
.qr-report-sheet table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.qr-report-sheet th,.qr-report-sheet td{text-align:left;padding:5px 0;border-bottom:1px solid #D5CCB8;font-weight:400}
.qr-report-sheet th{font-family:var(--mono);font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:#6F6556}
.qr-report-sheet .num{text-align:right;font-family:var(--mono)}
.qr-report-sheet .est{font-family:var(--mono);font-size:10px;color:#6F6556;border:1px solid #D5CCB8;border-radius:3px;padding:0 4px;margin-left:6px}
.qr-report-sheet .hero{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid #1A1613;border-bottom:1px solid #D5CCB8;margin:14px 0}
.qr-report-sheet .hero>div{padding:10px 10px 10px 0}
.qr-report-sheet .hero b{display:block;font-family:var(--mono);font-weight:500;font-size:24px;letter-spacing:-.02em}
.qr-report-actions{display:flex;gap:8px;justify-content:flex-end;margin-bottom:20px}
.qr-report-actions button{height:40px;padding:0 16px;border-radius:10px;font:600 14px var(--sans)}
@media print{
  @page{size:A4;margin:12mm}
  body>*:not(.qr-report-root){display:none!important}
  body::after{display:none!important}
  html,body{background:#F2EDE1!important;height:auto!important}
  .qr-report-root{position:static;background:none;padding:0;display:block;overflow:visible}
  .qr-report-sheet{box-shadow:none;width:auto;padding:0}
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
          <button type="button" className="qr-btn qr-btn-quiet" style={{ color: '#F6F1E6' }} onClick={onClose}>
            Închide
          </button>
          <button type="button" className="qr-btn qr-btn-accent" onClick={() => window.print()}>
            Tipărește / salvează PDF
          </button>
        </div>
        <article className="qr-report-sheet">
          <div className="k">Queue Radar · Raport sponsori · {state?.mode === 'promenade' ? 'Nibiru Promenadă' : 'Val după set'}</div>
          <h1>Ce a cumpărat bugetul de sponsorizare.</h1>
          <p style={{ margin: 0, color: '#3D352C' }}>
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
                  <td>{r.name} <span style={{ color: '#6F6556' }}>· {r.category}</span></td>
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
          <p style={{ marginTop: 16, fontSize: 12, color: '#6F6556' }}>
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
        <h2 className="ops-h2">Sponsori</h2>
        <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" onClick={() => setReportOpen(true)}>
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
                {r.name}
                <div className="ops-subtle">{r.category}</div>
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

      <div className="ops-sec-head" style={{ marginTop: 18 }}>
        <h3 className="ops-h3">Valul de 1 oră · {econ.live.windowLabel}</h3>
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
