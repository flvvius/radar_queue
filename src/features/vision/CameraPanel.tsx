import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import { CircleCheck, ImagePlus, LoaderCircle, SlidersHorizontal, TriangleAlert } from 'lucide-react';
import { NIBIRU_VENUES } from '@/engine/nibiru-venues';
import {
  buildQueueObservation, clampQueueCount, computeScaledDimensions, drawPersonBoxes,
  postQueueObservation, type ObservationSource, type QueueObservationPayload,
} from '@/engine/vision';
import { VISION_DEFAULTS, type QueueCountObservation } from './count-core';
import { createDetectorClient, type DetectorClient } from './detector-client';
import { VisionCounter } from './VisionCounter';
import './CameraPanel.css';
import { countRo } from '@/lib/ro-plural';

export interface CameraPanelProps {
  /** Bar inițial selectat (opțional; implicit Bar Nord). */
  defaultVenueId?: string;
  /** Callback opțional după aplicarea cu succes a unei observații. */
  onObservationApplied?: (payload: QueueObservationPayload) => void;
}

interface FeedbackState {
  kind: 'ok' | 'err';
  title: string;
  detail?: string;
}

const SUBMIT_TIMEOUT_MS = 12_000;

// The server only takes queue counts for bars (store.observeQueue), so Ops counts bars only.
const BAR_VENUES = NIBIRU_VENUES.filter((v) => v.kind === 'bar');
const DEFAULT_BAR_ID = BAR_VENUES[0]?.id ?? 'bar-nord';

function formatPersoane(n: number): string {
  return countRo(n, 'persoană', 'persoane');
}

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('ro-RO', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Europe/Bucharest',
  });
}

export function CameraPanel({ defaultVenueId, onObservationApplied }: CameraPanelProps = {}) {
  const [venueId, setVenueId] = useState(defaultVenueId ?? DEFAULT_BAR_ID);
  const bar = BAR_VENUES.find(b => b.id === venueId) ?? BAR_VENUES[0];
  return (
    <section className="ops-panel-scroll vis-root" aria-label="Numărare coadă prin cameră">
      <h2 className="vis-title">Cameră coadă</h2>
      <div className="vis-bars" role="group" aria-label="Selectează barul">
        {BAR_VENUES.map(b => (
          <button type="button" className="vis-bar-btn" key={b.id} aria-pressed={bar.id === b.id} onClick={() => setVenueId(b.id)}>
            <span className="vis-bar-name">{b.shortName}</span>
            <span className="vis-bar-zone">{b.zoneLabel}</span>
          </button>
        ))}
      </div>
      <VenueCounter key={bar.id} selectedBar={bar} onObservationApplied={onObservationApplied} />
    </section>
  );
}

function VenueCounter({ selectedBar, onObservationApplied }: CameraPanelProps & { selectedBar: typeof BAR_VENUES[number] }) {
  const venueId = selectedBar.id;
  const [photo, setPhoto] = useState(false);
  const [staged, setStaged] = useState<QueueCountObservation | null>(null);
  const [expired, setExpired] = useState(false);
  const [manualCount, setManualCount] = useState<number>(25);
  const [submittingSource, setSubmittingSource] = useState<ObservationSource | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  // Text being typed in the manual box; null when it shows the count. Lets backspace leave it empty.
  const [manualDraft, setManualDraft] = useState<string | null>(null);
  // Steppers, slider or "copy" change the count: drop a draft that no longer matches it.
  useEffect(() => {
    setManualDraft((d) => (d !== null && d.trim() !== '' && clampQueueCount(Number(d)) === manualCount ? d : null));
  }, [manualCount]);

  const manualInputId = useId();
  const abortRef = useRef<AbortController | null>(null);
  const sliderMax = Math.max(200, manualCount);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    setExpired(false);
    if (!staged) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, staged.observedAt + VISION_DEFAULTS.maxSampleAgeMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [staged]);

  const handleSubmitObservation = async (value: number, source: ObservationSource) => {
    if (submittingSource !== null) return;
    const sample = source === 'camera' ? staged : null;
    if (source === 'camera' && (!sample || sample.venueId !== venueId || sample.quality !== 'good' ||
        Date.now() - sample.observedAt > VISION_DEFAULTS.maxSampleAgeMs || sample.value > 400)) return;
    const cleanValue = clampQueueCount(value);
    const payload = buildQueueObservation({
      venueId, value: cleanValue, source, observedAtMs: sample?.observedAt, eventId: sample?.eventId,
    });
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setSubmittingSource(source);
    setFeedback(null);

    // A stalled network must not keep both «Confirmă» buttons disabled: give up after 12 s.
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, SUBMIT_TIMEOUT_MS);
    const result = await postQueueObservation(payload, controller.signal);
    window.clearTimeout(timer);
    if (controller.signal.aborted && !timedOut) return;

    setSubmittingSource(null);
    if (timedOut && !result.ok) {
      setFeedback({
        kind: 'err',
        title: 'Observația nu a putut fi aplicată.',
        detail: 'Serverul nu a răspuns în 12 s. Verifică rețeaua și încearcă din nou.',
      });
      return;
    }

    if (result.ok) {
      if (sample) setStaged(current => current?.eventId === sample.eventId ? null : current);
      setManualCount(cleanValue);
      setFeedback({
        kind: 'ok',
        title: `Aplicat la ${selectedBar.shortName}: ${formatPersoane(cleanValue)}`,
        detail: `${sample ? 'Cameră / fotografie' : 'Manual'} · ${formatClock(payload.observedAtMs)}`,
      });
      onObservationApplied?.(payload);
    } else {
      setFeedback({ kind: 'err', title: 'Observația nu a putut fi aplicată.', detail: result.error });
    }
  };

  return (
    <>
      <div className="vis-card">
        <p className="vis-status">Imaginile rămân aici. Delimitează coada, apoi calibrează cu numărul real. Doar cifra confirmată se trimite la {selectedBar.shortName}.</p>
        <button type="button" className="vis-btn vis-btn-secondary" onClick={() => {
          setStaged(null);
          setFeedback(null);
          setPhoto(!photo);
        }}>{photo ? 'Cameră și clipuri' : 'Fotografie locală'}</button>
        {photo ? (
          <PhotoCounter venueId={venueId} onResult={setStaged} />
        ) : (
          <VisionCounter venueId={venueId} sourceId={`ops-${venueId}`} embedded
            onObservation={setStaged} onInvalidate={() => setStaged(null)} />
        )}
        {staged && (
          <div className="vis-estimate-box">
            <div className="vis-estimate-top">
              <strong>{formatPersoane(staged.value)} · {formatClock(staged.observedAt)}</strong>
              <button type="button" className="vis-btn vis-btn-ghost" onClick={() => setManualCount(clampQueueCount(staged.value))}>
                Copiază în manual
              </button>
            </div>
            <button type="button" className="vis-btn vis-btn-primary"
              disabled={submittingSource !== null || expired || staged.quality !== 'good' || staged.value > 400}
              onClick={() => void handleSubmitObservation(staged.value, 'camera')}>
              {expired ? 'Citire expirată' : staged.quality !== 'good' ? 'Semnal slab · calibrează camera' :
                staged.value > 400 ? 'Peste limita de 400' : `Confirmă ${formatPersoane(staged.value)} la ${selectedBar.shortName}`}
            </button>
          </div>
        )}
      </div>
      {/* Manual fallback (no camera; needs a connection) */}
      <div className="vis-card">
        <div className="vis-card-head">
          <label htmlFor={manualInputId} className="vis-kicker">
            <SlidersHorizontal size="1.05em" strokeWidth={2.2} aria-hidden="true" />
            <span>Introducere manuală</span>
          </label>
          <span className="vis-tag">Funcționează fără cameră</span>
        </div>

        <div className="vis-manual-row">
          <button
            type="button"
            className="vis-step-btn"
            aria-label="Scade 5 persoane"
            onClick={() => setManualCount((c) => clampQueueCount(c - 5))}
          >
            −5
          </button>
          <button
            type="button"
            className="vis-step-btn"
            aria-label="Scade 1 persoană"
            onClick={() => setManualCount((c) => clampQueueCount(c - 1))}
          >
            −1
          </button>
          <input
            id={manualInputId}
            className="vis-num-input"
            type="number"
            min={0}
            max={400}
            step={1}
            inputMode="numeric"
            value={manualDraft ?? manualCount}
            onChange={(e) => {
              const text = e.target.value;
              setManualDraft(text);
              const parsed = Number(text);
              if (text.trim() !== '' && !Number.isNaN(parsed)) setManualCount(clampQueueCount(parsed));
            }}
            onBlur={() => setManualDraft(null)}
            aria-label="Număr manual de persoane în coadă"
          />
          <button
            type="button"
            className="vis-step-btn"
            aria-label="Adaugă 1 persoană"
            onClick={() => setManualCount((c) => clampQueueCount(c + 1))}
          >
            +1
          </button>
          <button
            type="button"
            className="vis-step-btn"
            aria-label="Adaugă 5 persoane"
            onClick={() => setManualCount((c) => clampQueueCount(c + 5))}
          >
            +5
          </button>
        </div>

        <div>
          <input
            className="vis-range"
            type="range"
            min={0}
            max={sliderMax}
            step={1}
            value={manualCount}
            onChange={(e) => setManualCount(clampQueueCount(Number(e.target.value)))}
            aria-label="Reglează numărul manual de persoane"
          />
          <div className="vis-range-scale">
            <span>0</span>
            <span>{Math.round(sliderMax / 2)} pers.</span>
            <span>{sliderMax}</span>
          </div>
        </div>

        <button
          type="button"
          className="vis-btn vis-btn-primary"
          disabled={submittingSource !== null}
          onClick={() => void handleSubmitObservation(manualCount, 'manual')}
        >
          {submittingSource === 'manual' ? (
            <LoaderCircle size="1em" strokeWidth={2.3} className="vis-spin" aria-hidden="true" />
          ) : (
            <CircleCheck size="1em" strokeWidth={2.3} aria-hidden="true" />
          )}
          <span>
            Confirmă manual ({manualCount} pers.) la {selectedBar?.shortName ?? venueId}
          </span>
        </button>
      </div>

      {/* Submission feedback */}
      {feedback && (
        <div
          className={`vis-feedback ${feedback.kind === 'ok' ? 'is-ok' : 'is-err'}`}
          role={feedback.kind === 'err' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {feedback.kind === 'ok' ? (
            <CircleCheck size="1.15em" strokeWidth={2.2} aria-hidden="true" style={{ flex: 'none', marginTop: '0.1em' }} />
          ) : (
            <TriangleAlert size="1.15em" strokeWidth={2.2} aria-hidden="true" style={{ flex: 'none', marginTop: '0.1em' }} />
          )}
          <div className="vis-feedback-body">
            <strong>{feedback.title}</strong>
            {feedback.detail && <span className="vis-feedback-meta">{feedback.detail}</span>}
          </div>
        </div>
      )}
    </>
  );
}

// A still photo has no rolling window. The operator checks its boxes before confirming.
function PhotoCounter({ venueId, onResult }: { venueId: string; onResult: (value: QueueCountObservation | null) => void }) {
  const fileInputId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const worker = useRef<DetectorClient | null>(null);
  const [status, setStatus] = useState('');
  useEffect(() => {
    const clear = () => {
      worker.current?.dispose();
      worker.current = null;
      if (canvasRef.current) canvasRef.current.width = 0;
      onResult(null);
      setStatus('');
    };
    const hide = () => { if (document.hidden) clear(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      worker.current?.dispose();
      worker.current = null;
    };
  }, [onResult]);

  const handlePhotoChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const canvas = canvasRef.current;
    if (!file || !canvas) return;
    worker.current?.dispose();
    worker.current = null;
    canvas.width = 0;
    onResult(null);
    setStatus('Se analizează fotografia…');
    const observedAt = Date.now();
    let client: DetectorClient | null = null;
    let bitmap: ImageBitmap | undefined;
    try {
      client = worker.current = createDetectorClient();
      bitmap = await createImageBitmap(file);
      if (worker.current !== client) return;
      const { width, height } = computeScaledDimensions(bitmap.width, bitmap.height);
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0, width, height);
      const frame = await createImageBitmap(canvas);
      const found = await client.detect(frame);
      if (worker.current !== client) return;
      const people = found.filter(d => d.label === 'person' && d.score >= VISION_DEFAULTS.scoreThreshold);
      drawPersonBoxes(ctx, people.map(d => ({ boundingBox: {
        originX: d.x * width, originY: d.y * height, width: d.width * width, height: d.height * height,
      } })));
      setStatus('Verifică toate chenarele și confirmă doar dacă fotografia arată coada actuală.');
      onResult({ sourceId: 'ops-photo', eventId: `photo-${venueId}-${observedAt}`, venueId,
        observedAt, value: people.length, kind: 'camera_count', quality: 'good' });
    } catch {
      if (worker.current === client) setStatus('Fotografia nu a putut fi analizată. Introdu numărul manual.');
    } finally {
      bitmap?.close();
      client?.dispose();
      if (worker.current === client) worker.current = null;
    }
  };

  return (
    <>
      <label htmlFor={fileInputId} className="vis-btn vis-btn-secondary">
        <ImagePlus size="1em" strokeWidth={2.2} aria-hidden="true" />
        <span>Încarcă fotografie</span>
      </label>
      <input
        id={fileInputId}
        className="vis-file-input"
        type="file"
        accept="image/*"
        onChange={handlePhotoChange}
        aria-label="Încarcă o fotografie locală a cozii"
      />

      <canvas className="vis-canvas" ref={canvasRef} width={0} aria-label="Fotografie cu persoane detectate" />
      <p className="vis-status" role="status">{status}</p>
    </>
  );
}
