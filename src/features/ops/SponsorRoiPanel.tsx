import { nounRo } from '@/lib/ro-plural';
import { RewardsSummary } from '@/features/rewards/Rewards';
import { useModalFocus } from '../../lib/use-modal-focus';
import { ReportArchive } from './ReportArchive';
import { IncrementalityPanel } from './IncrementalityPanel';
import { ConflictReviewPanel } from './ConflictReviewPanel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FileText, Printer, RefreshCw } from 'lucide-react';
import {
  basisLabel,
  buildSponsorReport,
  sponsorReportCsv,
  sponsorReportFilename,
  type ReportLine,
  type SponsorReportProjection,
} from '@/engine/sponsor-report';
import { useRadar } from '@/lib/radar-client';
import { EstimatNote, fmtEur, fmtInt, fmtX } from './ops-format';
import './sponsor-report.css';

/*
 * Sponsor report: the panel, the printable sheet and the CSV all render one
 * projection of server state (engine/sponsor-report.ts). Real scans, model
 * estimates and simulated traffic stay in separate sections.
 */

function fmtLine(l: ReportLine, simulatedAvailable: boolean): string {
  if (l.value === null) return l.basis === 'simulated' && !simulatedAvailable ? 'n/d' : '–';
  switch (l.unit) {
    case 'count':
      return fmtInt(l.value);
    case 'eur':
      return fmtEur(l.value, 2);
    case 'eur_per_h':
      return `${fmtEur(l.value)}/h`;
    case 'ratio':
      return fmtX(l.value);
  }
}

function fmtStamp(ms: number): string {
  return new Date(ms).toLocaleString('ro-RO', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Europe/Bucharest',
  });
}

/** False when the browser refused the file, so the button can say so instead of doing nothing. */
function downloadCsv(p: SponsorReportProjection): boolean {
  try {
    const blob = new Blob([sponsorReportCsv(p)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sponsorReportFilename(p);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch (err) {
    console.error('Sponsor CSV export failed', err);
    return false;
  }
}

const CSV_FAILED = 'CSV-ul nu s-a putut descărca. Folosește „Tipărește / PDF” sau încearcă din alt browser.';

function Basis({ b }: { b: ReportLine['basis'] }) {
  return (
    <span className="spr-basis" data-basis={b}>
      {basisLabel(b)}
    </span>
  );
}

/** The A/B panel fetches its own report; only claim "no control group" when it has none. */
function incrementalityNote(hasControl: boolean): string {
  return hasControl
    ? 'GMV-ul folosește un coș mediu presupus. ROAS-ul incremental din tabel e un model; efectul măsurat cu grup de control e în secțiunea „Incrementalitate A/B” din tabul Sponsor ROI.'
    : 'GMV-ul folosește un coș mediu presupus. ROAS-ul incremental nu este măsurat: lipsește un grup de control cu sosiri observate independent.';
}

/* ---------------------------------------------------------------- report */

function SponsorReport({ onClose, hasControl }: { onClose: () => void; hasControl: boolean }) {
  const { state } = useRadar();
  // Snapshot taken automatically on open; screen, print and CSV all read this one object.
  const [snap, setSnap] = useState<SponsorReportProjection | null>(() => (state ? buildSponsorReport(state) : null));
  useEffect(() => {
    if (!snap && state) setSnap(buildSponsorReport(state));
  }, [snap, state]);

  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocus(dialogRef, onClose);
  const [csvFailed, setCsvFailed] = useState(false);

  const hero = useMemo(() => {
    if (!snap) return null;
    const find = (key: string) => snap.sections.flatMap((s) => s.lines).find((l) => l.key === key)!;
    return [find('redemptions_observed'), find('sponsor_spend_eur'), find('redemptions_simulated')];
  }, [snap]);

  return createPortal(
    <div ref={dialogRef} className="qr-report-root" role="dialog" aria-modal="true" aria-label="Raport sponsori">
      <div className="qr-report-wrap">
        <div className="qr-report-actions">
          <button type="button" className="qr-btn qr-btn-float" onClick={onClose}>
            Închide
          </button>
          <button
            type="button"
            className="qr-btn qr-btn-quiet"
            disabled={!state}
            onClick={() => state && setSnap(buildSponsorReport(state))}
          >
            <RefreshCw size={16} strokeWidth={2.4} aria-hidden="true" />
            Snapshot nou
          </button>
          <button type="button" className="qr-btn qr-btn-quiet" disabled={!snap} onClick={() => snap && setCsvFailed(!downloadCsv(snap))}>
            <Download size={16} strokeWidth={2.4} aria-hidden="true" />
            Descarcă CSV
          </button>
          <button type="button" className="qr-btn qr-btn-accent" disabled={!snap} onClick={() => window.print()}>
            <Printer size={16} strokeWidth={2.4} aria-hidden="true" />
            Tipărește / PDF
          </button>
        </div>
        {csvFailed && (
          <p className="spr-warn" role="alert">
            {CSV_FAILED}
          </p>
        )}
        <article className="qr-report-sheet">
          {!snap || !hero ? (
            <p className="lede">Aștept starea de la server…</p>
          ) : (
            <>
              <div className="k">
                Queue Radar · Raport sponsori · {snap.meta.mode === 'promenade' ? 'Nibiru Promenadă' : 'Val după set'}
              </div>
              <h1>Raport sponsori, provizoriu.</h1>
              <p className="lede">
                Scanările reale, estimările de model și traficul simulat sunt raportate separat. CSV-ul conține exact aceste
                cifre.
              </p>
              <div className="stamp">
                <span>
                  Snapshot server <b>{fmtStamp(snap.meta.generatedAtMs)}</b>
                </span>
                <span>
                  Revizie <b>{snap.meta.revision}</b>
                </span>
                <span>
                  Ora festivalului <b>{snap.meta.simClockLabel}</b>
                </span>
                {snap.meta.campaignId && (
                  <span>
                    Campanie <b>{snap.meta.campaignId}</b>
                  </span>
                )}
                <span>
                  Stare <b>nereconciliat</b>
                </span>
              </div>

              <div className="hero">
                {hero.map((l) => (
                  <div key={l.key}>
                    <b>{fmtLine(l, snap.simulatedAvailable)}</b>
                    {l.label}
                    <Basis b={l.basis} />
                  </div>
                ))}
              </div>

              {snap.sections.map((s) => (
                <section key={s.id}>
                  <h2>{s.title}</h2>
                  <table>
                    <tbody>
                      {s.lines.map((l) => (
                        <tr key={l.key}>
                          <td>
                            {l.label}
                            <Basis b={l.basis} />
                            {l.note && <span className="spr-note muted">{l.note}</span>}
                          </td>
                          <td className="num">{fmtLine(l, snap.simulatedAvailable)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              ))}

              <h2>Pe sponsor</h2>
              <SponsorTable p={snap} />

              <p className="foot">
                {incrementalityNote(hasControl)} Bugetul angajat include rezervări pentru vouchere încă nerăscumpărate; traficul simulat nu cheltuie bugetul.
              </p>
            </>
          )}
        </article>
      </div>
    </div>,
    document.body,
  );
}

function SponsorTable({ p, ops }: { p: SponsorReportProjection; ops?: boolean }) {
  return (
    <>
      <div className="spr-table-wrap" role="region" aria-label="Sponsori: buget și scanări" tabIndex={0}>
      <table className={ops ? 'ops-table' : undefined}>
        <thead>
          <tr>
            <th>Sponsor</th>
            <th className="num">Buget</th>
            <th className="num" title="Bani reali rezervați + decontați. Simularea nu cheltuie bugetul.">Angajat real</th>
            <th className="num" style={{ whiteSpace: 'normal' }}>Revendicări reale</th>
            <th className="num" style={{ whiteSpace: 'normal' }}>Scanări reale</th>
            <th className="num">Simulate</th>
          </tr>
        </thead>
        <tbody>
          {p.sponsors.length === 0 && (
            <tr>
              <td colSpan={6} className={ops ? 'ops-empty' : 'muted'}>
                Aștept licitația sponsorilor de la server.
              </td>
            </tr>
          )}
          {p.sponsors.map((r) => (
            <tr key={r.sponsorName}>
              <td>
                {/* Name on its own line, kind below: inline they wrapped into 3–4 ragged lines. */}
                <span style={{ fontWeight: 600, display: 'block' }}>{r.sponsorName}</span>
                <span className={ops ? 'ops-subtle' : 'muted'} style={{ display: 'block', fontSize: 12 }}>
                  {r.funderKind === 'organizer' ? 'organizator' : r.funderKind === 'brand' ? 'brand' : r.category}
                  {r.headline.valueEur !== null ? ` · ${r.headline.label} ${fmtEur(r.headline.valueEur, 2)}` : ''}
                </span>
                {ops && (
                  <span
                    className="ops-meter"
                    style={{ display: 'block', maxWidth: '9em', marginLeft: 0 }}
                    aria-label={`${fmtEur(r.committedEurAllSources)} din ${fmtEur(r.budgetEur)} angajați`}
                  >
                    <i
                      style={{
                        transform: `scaleX(${r.budgetEur > 0 ? Math.min(1, r.committedEurAllSources / r.budgetEur) : 0})`,
                      }}
                    />
                  </span>
                )}
              </td>
              <td className="num">{fmtEur(r.budgetEur)}</td>
              <td className="num">{fmtEur(r.committedEurAllSources, 2)}</td>
              <td className="num">{fmtInt(r.claimsObserved)}</td>
              <td className="num">{fmtInt(r.redeemedObserved)}</td>
              <td className="num">{fmtInt(r.redeemedSimulated)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {!p.sponsorRowsReconciled && (
        <p className="spr-warn">
          Rândurile pe sponsor însumează {fmtInt(p.sponsorObservedSum)} {nounRo(p.sponsorObservedSum, 'scanare reală', 'scanări reale')} din voucherele listate; totalul
          serverului este cel din secțiunea „Scanări reale”.
        </p>
      )}
    </>
  );
}

/* ---------------------------------------------------------------- panel */

export function SponsorRoiPanel() {
  const { state } = useRadar();
  const [reportOpen, setReportOpen] = useState(false);
  const [hasControl, setHasControl] = useState(false);
  const onControlData = useCallback((has: boolean) => setHasControl(has), []);
  const p = useMemo(() => (state ? buildSponsorReport(state) : null), [state]);
  const [csvFailed, setCsvFailed] = useState(false);

  return (
    <div className="ops-panel-scroll">
      <div className="ops-sec-head">
        <h2 className="ops-h2 text-display">Sponsori</h2>
        <div className="spr-actions">
          <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" disabled={!p} onClick={() => p && setCsvFailed(!downloadCsv(p))}>
            <Download size="1.05em" strokeWidth={2.3} aria-hidden="true" />
            CSV
          </button>
          <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" disabled={!p} onClick={() => setReportOpen(true)}>
            <FileText size="1.05em" strokeWidth={2.3} aria-hidden="true" />
            Raport
          </button>
        </div>
      </div>
      {csvFailed && (
        <p className="spr-warn" role="alert">
          {CSV_FAILED}
        </p>
      )}

      {!p ? (
        <p className="ops-empty">Aștept starea de la server.</p>
      ) : (
        <>
          <p className="spr-meta">
            Server {fmtStamp(p.meta.generatedAtMs)} · revizia {p.meta.revision} · ora festivalului {p.meta.simClockLabel} ·
            provizoriu
          </p>

          <SponsorTable p={p} ops />
          <RewardsSummary />
          <IncrementalityPanel
            campaignId={state?.activeCampaign?.campaignId ?? state?.proposedCampaign?.campaignId ?? 'active'}
            demoMode={typeof window !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname)}
            refreshTick={state ? Math.floor(state.tick / 15) : undefined}
            onControlData={onControlData}
          />
          <ConflictReviewPanel refreshTick={state ? Math.floor(state.tick / 15) : undefined} />
          <p className="spr-meta">
            <a href="/ops/review">Revizuire decizii pe zi de festival →</a> ce am aprobat și ce s-a întâmplat după.
          </p>
          <ReportArchive />

          {p.sections.map((s) => (
            <div key={s.id}>
              <div className="ops-sec-head spr-sec-title">
                <h3 className="ops-h3 text-display">{s.title}</h3>
              </div>
              <table className="ops-table">
                <tbody>
                  {s.lines.map((l) => (
                    <tr key={l.key}>
                      <td>
                        {l.label}
                        <Basis b={l.basis} />
                        {l.note && <span className="spr-note">{l.note}</span>}
                      </td>
                      <td className="num">{fmtLine(l, p.simulatedAvailable)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

          <EstimatNote>{incrementalityNote(hasControl)}</EstimatNote>
        </>
      )}
      {reportOpen && <SponsorReport onClose={() => setReportOpen(false)} hasControl={hasControl} />}
    </div>
  );
}

export default SponsorRoiPanel;
