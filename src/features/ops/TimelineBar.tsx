import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, SkipForward } from 'lucide-react';
import { useRadar } from '@/lib/radar-client';
import { nounRo } from '@/lib/ro-plural';
import { DemoTape } from '@/components/DemoTape';
import './TimelineBar.css';

/** Operator speeds: sim seconds per real second */
const SPEEDS = [1, 5, 20, 60] as const;

function parseClock(label: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(label);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function fmtClock(totalMin: number): string {
  const m = ((Math.floor(totalMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const nf = new Intl.NumberFormat('ro-RO');

/**
 * Simulated timeline for the ops twin: clock, speed, pause, the schedule's marks on a
 * track and a skip to the next mark. Everything here drives the simulator, not a real feed.
 */
export function TimelineBar({ disabled = false }: { disabled?: boolean }) {
  const { state, setSimSpeed, skipSim } = useRadar();
  const sim = state?.sim;
  const crowd = state?.crowd;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Compact by default: clock, play/pause and speed; the track, skip and feed totals fold away.
  const [details, setDetails] = useState(false);
  const barRef = useRef<HTMLElement | null>(null);
  const shown = !!sim;

  // The bar wraps when the row is too narrow (or text is enlarged). Publish its real height
  // as --ops-tl-h on the page root so the twin's safe area and HUD sit above it (#31).
  useLayoutEffect(() => {
    const el = barRef.current;
    const root = el?.closest<HTMLElement>('.ops-root');
    if (!el || !root) return;
    const publish = () => root.style.setProperty('--ops-tl-h', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--ops-tl-h');
    };
  }, [shown]);

  const run = (p: Promise<void>) => {
    setBusy(true);
    setErr(null);
    p.catch((e: unknown) => setErr(e instanceof Error ? e.message : 'Comanda nu a ajuns la server.')).finally(() => setBusy(false));
  };

  const view = useMemo(() => {
    if (!sim) return null;
    const now = sim.simMinute;
    const base = (parseClock(sim.clockLabel) ?? 0) - Math.floor(now);
    const lastMark = sim.marks.length ? sim.marks[sim.marks.length - 1].atSimMin : 0;
    const span = Math.max(60, Math.ceil((Math.max(now, lastMark) + 10) / 15) * 15);
    const next = sim.marks.find((m) => m.atSimMin > now + 0.05) ?? null;
    return { now, base, span, next };
  }, [sim]);

  if (!sim || !view) return null;
  const off = disabled || busy;
  const pct = (min: number) => `${Math.min(100, Math.max(0, (min / view.span) * 100))}%`;

  return (
    <section ref={barRef} className={`tl-bar surface-sheet ${details ? '' : 'is-compact'}`} aria-label="Cronologie simulată">
      <div className="tl-clock">
        <span className="tl-tag">Simulat</span>
        <span className="tl-time num">{sim.clockLabel}</span>
        <span className="tl-speed num">{sim.paused ? 'pauză' : `${sim.speed}×`}</span>
      </div>

      <DemoTape inline label="simulator" className="tl-controls">
        <button
          type="button"
          className="tl-icon"
          aria-label={sim.paused ? 'Pornește simularea' : 'Pune simularea pe pauză'}
          aria-pressed={sim.paused}
          disabled={off}
          onClick={() => run(setSimSpeed(undefined, !sim.paused))}
        >
          {sim.paused ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />}
        </button>
        <div className="seg tl-seg" role="group" aria-label="Viteză simulare">
          {SPEEDS.map((s) => (
            <button key={s} type="button" aria-pressed={!sim.paused && sim.speed === s} disabled={off} onClick={() => run(setSimSpeed(s, false))}>
              {s}×
            </button>
          ))}
        </div>
      </DemoTape>

      <button
        type="button"
        className="tl-icon tl-more"
        aria-expanded={details}
        aria-controls="tl-details"
        aria-label={details ? 'Ascunde detaliile cronologiei' : 'Arată detaliile cronologiei'}
        title={details ? 'Ascunde detaliile' : 'Detalii: marcaje, salt, oameni, ping-uri, camere'}
        onClick={() => setDetails((d) => !d)}
      >
        {details ? <ChevronLeft size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
      </button>

      <div className="tl-details" id="tl-details" hidden={!details}>
        <div className="tl-track" role="img" aria-label={`Ora simulată ${sim.clockLabel}; ${sim.marks.length} marcaje`}>
          <div className="tl-rail" />
          <div className="tl-fill" style={{ width: pct(view.now) }} />
          {sim.marks.map((m) => {
            const past = m.atSimMin <= view.now + 0.05;
            return (
              <span
                key={`${m.label}-${m.atSimMin}`}
                className={`tl-mark ${past ? 'is-past' : ''} ${view.next === m ? 'is-next' : ''}`}
                style={{ left: pct(m.atSimMin) }}
                title={`${fmtClock(view.base + m.atSimMin)} · ${m.label}`}
              />
            );
          })}
          <span className="tl-head" style={{ left: pct(view.now) }} />
          {sim.marks.length === 0 && <span className="tl-empty">Fără concerte în acest scenariu · niciun val programat</span>}
        </div>

        <DemoTape inline label="salt" className="tl-skip-tape">
          <button
            type="button"
            className="qr-btn tl-skip"
            disabled={off || !view.next}
            onClick={() => view.next && run(skipSim(view.next.atSimMin))}
            title={view.next ? `Sari la ${fmtClock(view.base + view.next.atSimMin)}` : undefined}
          >
            <SkipForward size={15} aria-hidden="true" />
            <span className="tl-skip-text">
              {view.next ? (
                <>
                  <span className="num">{fmtClock(view.base + view.next.atSimMin)}</span> {view.next.label}
                </>
              ) : (
                'Niciun marcaj înainte'
              )}
            </span>
          </button>
        </DemoTape>

        {crowd ? (
          <dl className="tl-feed" aria-label="Flux mulțime simulat: ping-uri de telefon și camere fixe fuzionate într-o grilă de densitate">
            <div>
              <dt>oameni</dt>
              <dd className="num">{nf.format(crowd.peopleTotal)}</dd>
            </div>
            <div>
              <dt>ping-uri/min</dt>
              <dd className="num">{nf.format(crowd.phonePingsPerMin)}</dd>
            </div>
            <div>
              <dt>{nounRo(crowd.cameras.length, 'cameră', 'camere')}</dt>
              <dd className="num">{nf.format(crowd.cameras.length)}</dd>
            </div>
          </dl>
        ) : (
          <span className="tl-feed-off">Flux mulțime oprit</span>
        )}
      </div>
      {err && (
        <span className="tl-err" role="alert">
          {err}
        </span>
      )}
    </section>
  );
}
