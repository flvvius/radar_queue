import { nounRo } from '@/lib/ro-plural';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useModalFocus } from '../../lib/use-modal-focus';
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
  new Date(ms).toLocaleString('ro-RO', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Bucharest' });

const ROWS: Array<[keyof SourceTotals, string, boolean]> = [
  ['claims', 'Vouchere revendicate', false],
  ['redeemed', 'Scanate la casă', false],
  ['redeemedOffline', '  din care offline', false],
  ['expired', 'Expirate nefolosite', false],
  ['outstanding', 'Încă deschise la închidere', false],
  ['heldCents', 'Rezervat (neîncasat)', true],
  ['settledCents', 'Decontat (model coș)', true],
  ['reviewCount', 'În verificare (neplătite)', false],
  ['reviewCents', 'Sumă în verificare (cel mult, neplătită)', true],
];

const SOURCES = ['observed', 'simulation', 'staff-demo'] as const;

function csvCell(v: string | number): string {
  // A text cell starting with = + - @ would run as a formula in Excel / Sheets.
  const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v);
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

/** false when the browser refused the file (blocked downloads, a locked-down kiosk): say so. */
function downloadCsv(r: CampaignReport): boolean {
  try {
    const url = URL.createObjectURL(new Blob([reportCsv(r)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `raport-${r.campaignId}-v${r.version}-${r.status}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
  const data = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: string }) | null;
  if (!res.ok || !data || data.ok === false) {
    throw new Error(
      res.status === 401 || res.status === 403
        ? 'Sesiunea de ops a expirat. Intră din nou.'
        : res.status === 404
          ? 'Raportul nu există.'
          : 'Serverul nu a răspuns corect. Încearcă din nou.',
    );
  }
  return data;
}

function ReportSheet({ report: r, onClose }: { report: CampaignReport; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const [csvFailed, setCsvFailed] = useState(false);

  return createPortal(
    <div ref={dialogRef} className="qr-report-root" role="dialog" aria-modal="true" aria-label="Raport arhivat">
      <div className="qr-report-wrap">
        <div className="qr-report-actions">
          <button type="button" className="qr-btn qr-btn-quiet" onClick={onClose}>
            Închide
          </button>
          <button type="button" className="qr-btn qr-btn-quiet" onClick={() => setCsvFailed(!downloadCsv(r))}>
            Descarcă CSV
          </button>
          <button type="button" className="qr-btn qr-btn-accent" onClick={() => window.print()}>
            Tipărește / PDF
          </button>
        </div>
        {csvFailed && (
          <p className="ops-note" role="alert" style={{ color: 'var(--jam)' }}>
            CSV-ul nu s-a putut descărca. Folosește „Tipărește / PDF” sau încearcă din alt browser.
          </p>
        )}
        <article className="qr-report-sheet">
          <div className="k">
            Queue Radar · Raport sponsori · v{r.version} {STATUS_LABEL[r.status]}
          </div>
          <h1>{r.campaign.sponsors.join(' · ') || r.campaignId}</h1>
          <p className="lede">
            Campania {r.campaignId} · {when(r.campaign.createdAtMs)} – {when(r.campaign.expiresAtMs)} · reducere{' '}
            {r.campaign.discountPct}% · închis {when(r.cutoffMs)} · înghețat {when(r.frozenAtMs)}.{' '}
            {r.status === 'provisional'
              ? 'Versiune provizorie: scanările offline sincronizate după expirare apar doar în versiunea finală.'
              : `Versiune finală: include ${fmtInt(r.lateObservedScans)} ${nounRo(r.lateObservedScans, 'scanare observată sincronizată', 'scanări observate sincronizate')} după expirare.`}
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
                    <th className="num">Revendicări obs.</th>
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

  // Latest list read wins (manual reload, poll); opening a report aborts the previous open.
  const listCtrl = useRef<AbortController | null>(null);
  const showCtrl = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const load = useCallback(async () => {
    listCtrl.current?.abort();
    const ctrl = new AbortController();
    listCtrl.current = ctrl;
    try {
      const d = await getJson<{ reports: CampaignReportSummary[] }>('/api/ops/reports', ctrl.signal);
      if (ctrl.signal.aborted) return;
      setReports(d.reports);
      setError(null);
    } catch {
      if (!ctrl.signal.aborted) setError('Arhiva nu s-a putut încărca. Reîncerc automat la 30 s.');
    }
  }, []);

  useEffect(() => {
    void load();
    // No polling in a hidden tab; one fresh read when it is shown again.
    const t = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 30_000);
    const onVis = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      listCtrl.current?.abort();
      showCtrl.current?.abort();
    };
  }, [load]);

  const show = async (s: CampaignReportSummary) => {
    showCtrl.current?.abort();
    const ctrl = new AbortController();
    showCtrl.current = ctrl;
    const key = `${s.campaignId}:${s.version}`;
    setOpening(key);
    try {
      const d = await getJson<{ report: CampaignReport | null }>(
        `/api/ops/reports/${encodeURIComponent(s.campaignId)}?version=${s.version}`,
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      if (d.report) setOpen(d.report);
      else setError('Raportul nu există.');
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (showCtrl.current === ctrl) setOpening(null);
    }
  };

  return (
    <section>
      <div className="spr-sec-title is-wrap">
        <h3 className="ops-h3 text-display">Arhivă rapoarte</h3>
        <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" onClick={() => void load()}>
          Reîncarcă
        </button>
      </div>
      <p className="spr-meta">
        Generate automat: provizoriu la expirarea campaniei, final la 45 min după ultimul voucher deschis. Versiunile
        înghețate nu se mai schimbă.
      </p>
      {error && (
        <p className="spr-warn" role="alert">
          Eroare: {error}
        </p>
      )}
      <div className="spr-table-wrap" role="region" aria-label="Arhivă rapoarte" tabIndex={0}>
      <table className="ops-table">
        <thead>
          <tr>
            <th>Campanie</th>
            <th>Versiune</th>
            <th>Închis</th>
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
                {error ? 'Nicio dată încă.' : 'Se încarcă…'}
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
                  <button
                    type="button"
                    className="qr-btn qr-btn-quiet"
                    // aria-disabled, not disabled: a disabled button loses focus, and the dialog would return it to the page top
                    onClick={() => opening !== `${s.campaignId}:${s.version}` && void show(s)}
                    aria-disabled={opening === `${s.campaignId}:${s.version}`}
                    aria-label={`Deschide raportul ${s.campaignId} v${s.version}`}
                  >
                    {opening === `${s.campaignId}:${s.version}` ? 'Se deschide…' : 'Deschide'}
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      </div>
      {open && <ReportSheet report={open} onClose={() => setOpen(null)} />}
    </section>
  );
}
