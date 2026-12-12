import { useCallback, useEffect, useState } from 'react';
import { Download, Printer, RefreshCw } from 'lucide-react';
import type { SponsorReport } from '../../../server/reports';
import { fmtInt } from './ops-format';

/*
 * Sponsor report from one immutable server version (GET /api/v1/reports/:campaignId).
 * Screen, CSV and print all use the same version number, so the totals match.
 * Observed and simulated stay in separate sections; basket value is an estimate.
 */

type Headers = Record<string, string>;

export interface SponsorReportViewProps {
  campaignId: string;
  authHeader: () => Headers | Promise<Headers>;
  runId?: string;
  version?: number;
  baseUrl?: string;
}

const eur = (cents: number) =>
  `€${(cents / 100).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const BUCKETS: { key: keyof SponsorReport['observed']; label: string; money?: boolean }[] = [
  { key: 'redemptions', label: 'Răscumpărări' },
  { key: 'reservedCents', label: 'Rezervat (în hold)', money: true },
  { key: 'settledBaseCents', label: 'Bază decontată', money: true },
  { key: 'groupBonusCents', label: 'Bonusuri de grup', money: true },
  { key: 'challengeCreditsCents', label: 'Credite provocări', money: true },
  { key: 'releasedCents', label: 'Eliberat', money: true },
  { key: 'challengeEnrollments', label: 'Înscrieri provocări' },
  { key: 'challengeCompletions', label: 'Provocări finalizate' },
  { key: 'estimatedGmvCents', label: 'GMV estimat (coș presupus)', money: true },
];

const card: React.CSSProperties = {
  background: 'var(--raised)',
  border: '1px solid var(--rule)',
  borderRadius: 'var(--r-lg)',
  padding: 16,
};
const th: React.CSSProperties = { textAlign: 'left', color: 'var(--muted)', fontWeight: 500, padding: '6px 0' };
const td: React.CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', padding: '6px 0', color: 'var(--ink)' };

function Section({ title, tone, data, note }: { title: string; tone: string; data: SponsorReport['observed']; note: string }) {
  return (
    <section style={card}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 15, color: tone }}>{title}</h3>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{fmtInt(data.effects)} efecte în registru</span>
      </div>
      <p style={{ margin: '4px 0 8px', fontSize: 12, color: 'var(--muted)' }}>{note}</p>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
        <tbody>
          {BUCKETS.map((b) => (
            <tr key={b.key} style={{ borderTop: '1px solid var(--rule)' }}>
              <th scope="row" style={th}>{b.label}</th>
              <td style={td}>{b.money ? eur(data[b.key]) : fmtInt(data[b.key])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function SponsorReportView({ campaignId, authHeader, runId, version, baseUrl = '' }: SponsorReportViewProps) {
  const [report, setReport] = useState<SponsorReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const url = useCallback(
    (v?: number, csv = false) => {
      const q = new URLSearchParams();
      if (v) q.set('version', String(v));
      if (runId) q.set('runId', runId);
      if (csv) q.set('format', 'csv');
      const s = q.toString();
      return `${baseUrl}/api/v1/reports/${encodeURIComponent(campaignId)}${s ? `?${s}` : ''}`;
    },
    [baseUrl, campaignId, runId],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(url(version), { headers: { accept: 'application/json', ...(await authHeader()) } });
      if (res.status === 404) throw new Error('Nu există încă un raport pentru această campanie.');
      if (!res.ok) throw new Error(`Raportul nu a putut fi încărcat (${res.status}).`);
      setReport((await res.json()) as SponsorReport);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [url, version, authHeader]);

  useEffect(() => {
    void load();
  }, [load]);

  // The CSV needs the auth header, so fetch it and hand the browser a blob of the same version.
  const downloadCsv = async () => {
    if (!report) return;
    try {
      const res = await fetch(url(report.version, true), { headers: { accept: 'text/csv', ...(await authHeader()) } });
      if (!res.ok) throw new Error(`CSV indisponibil (${res.status}).`);
      const href = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = href;
      a.download = `raport-${report.campaignId}-v${report.version}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const final = report?.status === 'final';
  const inc = report?.incrementality;

  return (
    <div style={{ display: 'grid', gap: 12, color: 'var(--body)', fontFamily: 'var(--sans)' }}>
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <h2 style={{ margin: 0, fontSize: 18, color: 'var(--ink)', flex: '1 1 auto' }}>Raport sponsor · {campaignId}</h2>
        {report && (
          <span
            style={{
              fontSize: 12,
              fontWeight: 600,
              padding: '3px 10px',
              borderRadius: 'var(--r-pill)',
              color: final ? 'var(--clear)' : 'var(--build)',
              background: final ? 'var(--clear-bg)' : 'var(--build-bg)',
            }}
          >
            {final ? 'Final · reconciliat' : 'Provizoriu'} · v{report.version}
          </span>
        )}
        <button type="button" className="qr-btn qr-btn-quiet" onClick={() => void load()} disabled={loading} aria-label="Reîncarcă">
          <RefreshCw size={16} aria-hidden="true" />
        </button>
        <button type="button" className="qr-btn qr-btn-quiet" onClick={() => void downloadCsv()} disabled={!report}>
          <Download size={16} aria-hidden="true" /> CSV
        </button>
        <button type="button" className="qr-btn qr-btn-accent" onClick={() => window.print()} disabled={!report}>
          <Printer size={16} aria-hidden="true" /> Tipărește
        </button>
      </header>

      {error && <p style={{ margin: 0, color: 'var(--jam)' }}>{error}</p>}
      {loading && !report && <p style={{ margin: 0, color: 'var(--muted)' }}>Se încarcă…</p>}

      {report && (
        <>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>
            Versiune imuabilă v{report.version} · registru până la #{report.ledgerCutoff} ·{' '}
            {new Date(report.createdAt).toLocaleString('ro-RO')}. Ecranul, CSV-ul și tipărirea folosesc aceeași versiune.
          </p>

          <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
            <Section
              title="Observat"
              tone="var(--clear)"
              data={report.observed}
              note="Evenimente reale din registru: scanări valide la casă și stații autorizate."
            />
            <Section
              title="Simulat"
              tone="var(--build)"
              data={report.simulated}
              note="Trafic generat de simulator. Nu sunt vânzări și nu se adună la observat."
            />
          </div>

          <section style={{ ...card, display: 'flex', flexWrap: 'wrap', gap: 24, fontSize: 14 }}>
            <div><b style={{ color: 'var(--ink)' }}>{fmtInt(report.pendingScans)}</b> scanări în așteptare</div>
            <div><b style={{ color: report.conflicts ? 'var(--jam)' : 'var(--ink)' }}>{fmtInt(report.conflicts)}</b> conflicte de revizuit</div>
            <div><b style={{ color: 'var(--ink)' }}>{fmtInt(report.staffTestEffects)}</b> teste staff (excluse)</div>
            <div style={{ color: 'var(--muted)' }}>
              GMV estimat = răscumpărări × coș presupus {eur(report.estimatedGmv.assumedBasketCents)}. Estimare, nu vânzări măsurate.
            </div>
          </section>

          {inc && (
            <section style={card}>
              <h3 style={{ margin: '0 0 6px', fontSize: 15, color: 'var(--ink)' }}>Incrementalitate</h3>
              {inc.status === 'insufficient_evidence' ? (
                <p style={{ margin: 0, color: 'var(--build)' }}>Dovezi insuficiente: lipsesc observații independente în ambele grupuri.</p>
              ) : (
                <p style={{ margin: 0 }}>
                  {inc.status === 'estimated'
                    ? `+${inc.incrementalArrivals} sosiri suplimentare · ${inc.costPerAdditionalArrivalCents !== null ? eur(inc.costPerAdditionalArrivalCents) : '–'} per sosire suplimentară`
                    : 'Fără efect pozitiv susținut între grupuri.'}
                </p>
              )}
              <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--muted)' }}>
                Control (doar direcții): {fmtInt(inc.arms.control.parties)} grupuri, {fmtInt(inc.arms.control.converted)} conversii · Tratament
                (direcții + ofertă): {fmtInt(inc.arms.treatment.parties)} grupuri, {fmtInt(inc.arms.treatment.converted)} conversii.
              </p>
            </section>
          )}
        </>
      )}
    </div>
  );
}

export default SponsorReportView;
