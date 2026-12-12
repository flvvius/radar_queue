import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CampaignReport, CampaignReportSummary, SourceTotals } from '../../../server/campaign-reports';
import { fmtInt } from './ops-format';
import './sponsor-report.css';

/*
 * Arhiva rapoartelor sponsori: versiuni înghețate pe server (v1 provizoriu la expirarea
 * Campaniei, v2 final după +45 min). Ecranul, CSV-ul și tipărirea citesc același obiect.
 */

const SOURCE_LABEL: Record<string, string> = {
  observed: 'Observat (scanări reale)',
  simulation: 'Simulat',
  'staff-demo': 'Staff-demo (test)',
};
const STATUS_LABEL = { provisional: 'Provizoriu', final: 'Final' } as const;

const eur = (cents: number) =>
  `€${(cents / 100).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (ms: number) =>
  new Date(ms).toLocaleString('ro-RO', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

const ROWS: Array<[keyof SourceTotals, string, boolean]> = [
  ['claims', 'Vouchere revendicate', false],
  ['redeemed', 'Scanate la casă', false],
  ['redeemedOffline', '  din care offline', false],
  ['expired', 'Expirate nefolosite', false],
  ['outstanding', 'Încă deschise la cutoff', false],
  ['heldCents', 'Rezervat (neîncasat)', true],
  ['settledCents', 'Decontat (model coș)', true],
  ['reviewCount', 'În verificare (neplătite)', false],
  ['reviewCents', 'Sumă în verificare (neplătită)', true],
];

const SOURCES = ['observed', 'simulation', 'staff-demo'] as const;

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function reportCsv(r: CampaignReport): string {
  const lines: Array<Array<string | number>> = [
    ['campanie', r.campaignId],
    ['versiune', r.version],
    ['status', STATUS_LABEL[r.status]],
    ['cutoff', new Date(r.cutoffMs).toISOString()],
    ['inghetat_la', new Date(r.frozenAtMs).toISOString()],
    ['sponsori', r.campaign.sponsors.join(' / ')],
    [],
    ['indicator', ...SOURCES],
    ...ROWS.map(([k, label, money]) => [
      label.trim(),
      ...SOURCES.map((s) => (money ? (r.totals[s][k] / 100).toFixed(2) : r.totals[s][k])),
    ]),
    ['scanari_observate_tarzii_incluse', r.lateObservedScans],
    ['vanzari_reale_eur', 'necunoscut'],
    ['lift_masurat', 'nemasurat'],
    [],
    ['locatie', 'sponsor', 'claimuri_observate', 'scanari_observate', 'decontat_observat_eur', 'scanari_simulate'],
    ...r.venues.map((v) => [
      v.venueName,
      v.sponsorName,
      v.claimsObserved,
      v.redeemedObserved,
      (v.settledObservedCents / 100).toFixed(2),
      v.redeemedSimulated,
    ]),
    [],
    ...r.disclosures.map((d) => ['nota', d]),
  ];
  return '﻿' + lines.map((l) => l.map(csvCell).join(',')).join('\n') + '\n';
}

function downloadCsv(r: CampaignReport) {
  const url = URL.createObjectURL(new Blob([reportCsv(r)], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `raport-${r.campaignId}-v${r.version}-${r.status}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
  const data = (await res.json()) as T & { ok?: boolean; error?: string };
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function ReportSheet({ report: r, onClose }: { report: CampaignReport; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="qr-report-root" role="dialog" aria-modal="true" aria-label="Raport arhivat">
      <div className="qr-report-wrap">
        <div className="qr-report-actions">
          <button type="button" className="qr-btn qr-btn-glass" onClick={onClose}>
            Închide
          </button>
          <button type="button" className="qr-btn qr-btn-glass" onClick={() => downloadCsv(r)}>
            Descarcă CSV
          </button>
          <button type="button" className="qr-btn qr-btn-accent" onClick={() => window.print()}>
            Tipărește / PDF
          </button>
        </div>
        <article className="qr-report-sheet">
          <div className="k">
            Queue Radar · Raport sponsori · v{r.version} {STATUS_LABEL[r.status]}
          </div>
          <h1>{r.campaign.sponsors.join(' · ') || r.campaignId}</h1>
          <p className="lede">
            Campania {r.campaignId} · {when(r.campaign.createdAtMs)} – {when(r.campaign.expiresAtMs)} · reducere{' '}
            {r.campaign.discountPct}% · cutoff {when(r.cutoffMs)} · înghețat {when(r.frozenAtMs)}.{' '}
            {r.status === 'provisional'
              ? 'Versiune provizorie: scanările offline sincronizate după expirare apar doar în versiunea finală.'
              : `Versiune finală: include ${fmtInt(r.lateObservedScans)} scanări observate sincronizate după expirare.`}
          </p>
          <table>
            <thead>
              <tr>
                <th>Indicator</th>
                {SOURCES.map((s) => (
                  <th key={s} className="num">
                    {SOURCE_LABEL[s]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {ROWS.map(([k, label, money]) => (
                <tr key={k}>
                  <td>{label}</td>
                  {SOURCES.map((s) => (
                    <td key={s} className="num">
                      {money ? eur(r.totals[s][k]) : fmtInt(r.totals[s][k])}
                    </td>
                  ))}
                </tr>
              ))}
              <tr>
                <td>Vânzări reale la bar</td>
                <td className="num" colSpan={3}>
                  necunoscut (fără date POS)
                </td>
              </tr>
              <tr>
                <td>Efect incremental (lift)</td>
                <td className="num" colSpan={3}>
                  nemăsurat
                </td>
              </tr>
            </tbody>
          </table>
          {r.venues.length > 0 && (
            <>
              <h2>Pe locații</h2>
              <table>
                <thead>
                  <tr>
                    <th>Locație</th>
                    <th className="num">Claim-uri obs.</th>
                    <th className="num">Scanări obs.</th>
                    <th className="num">Decontat obs.</th>
                    <th className="num">Scanări simulate</th>
                  </tr>
                </thead>
                <tbody>
                  {r.venues.map((v) => (
                    <tr key={v.venueId}>
                      <td>
                        {v.venueName} <span className="muted">· {v.sponsorName}</span>
                      </td>
                      <td className="num">{fmtInt(v.claimsObserved)}</td>
                      <td className="num">{fmtInt(v.redeemedObserved)}</td>
                      <td className="num">{eur(v.settledObservedCents)}</td>
                      <td className="num">{fmtInt(v.redeemedSimulated)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <ul className="foot">
            {r.disclosures.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </article>
      </div>
    </div>,
    document.body,
  );
}

export function ReportArchive() {
  const [reports, setReports] = useState<CampaignReportSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<CampaignReport | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await getJson<{ reports: CampaignReportSummary[] }>('/api/ops/reports');
      setReports(d.reports);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  const show = async (s: CampaignReportSummary) => {
    try {
      const d = await getJson<{ report: CampaignReport | null }>(
        `/api/ops/reports/${encodeURIComponent(s.campaignId)}?version=${s.version}`,
      );
      if (d.report) setOpen(d.report);
      else setError('Raportul nu există.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section>
      <div className="spr-sec-title">
        <h3 className="ops-h2">Arhivă rapoarte</h3>
        <button type="button" className="qr-btn qr-btn-glass" onClick={() => void load()}>
          Reîncarcă
        </button>
      </div>
      <p className="spr-meta">
        Generate automat: provizoriu la expirarea campaniei, final la 45 min după ultimul voucher deschis. Versiunile
        înghețate nu se mai schimbă.
      </p>
      {error && <p className="spr-warn">Eroare: {error}</p>}
      <table className="ops-table">
        <thead>
          <tr>
            <th>Campanie</th>
            <th>Versiune</th>
            <th>Cutoff</th>
            <th className="num">Scanări obs.</th>
            <th className="num">Decontat obs.</th>
            <th className="num">Rezervat obs.</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {!reports ? (
            <tr>
              <td colSpan={7} className="ops-empty">
                Se încarcă…
              </td>
            </tr>
          ) : reports.length === 0 ? (
            <tr>
              <td colSpan={7} className="ops-empty">
                Niciun raport încă: primul apare când expiră o campanie.
              </td>
            </tr>
          ) : (
            reports.map((s) => (
              <tr key={`${s.campaignId}-${s.version}`}>
                <td>
                  {s.sponsors.join(' · ') || s.campaignId}
                  <span className="ops-subtle"> · {s.campaignId}</span>
                </td>
                <td>
                  v{s.version} {STATUS_LABEL[s.status]}
                  {s.finalDueMs != null && <span className="ops-subtle"> · final la {when(s.finalDueMs)}</span>}
                </td>
                <td>{when(s.cutoffMs)}</td>
                <td className="num">{fmtInt(s.observedRedeemed)}</td>
                <td className="num">{eur(s.observedSettledCents)}</td>
                <td className="num">{eur(s.observedHeldCents)}</td>
                <td>
                  <button type="button" className="qr-btn qr-btn-glass" onClick={() => void show(s)}>
                    Deschide
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {open && <ReportSheet report={open} onClose={() => setOpen(null)} />}
    </section>
  );
}
