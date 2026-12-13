import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  Camera,
  CircleCheck,
  Clapperboard,
  ImagePlus,
  LoaderCircle,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  TriangleAlert,
} from 'lucide-react';
import { NIBIRU_VENUES } from '@/engine/nibiru-venues';
import {
  buildQueueObservation,
  clampQueueCount,
  computeScaledDimensions,
  drawPersonBoxes,
  postQueueObservation,
  pushRollingMedian,
  ROLLING_MEDIAN_WINDOW,
  WEBCAM_POLL_INTERVAL_MS,
  type ObservationSource,
  type QueueObservationPayload,
} from '@/engine/vision';
import { VISION_DEFAULTS } from './count-core';
import { createDetectorClient, type DetectorClient } from './detector-client';
import { DEMO_CLIPS, DEMO_FOOTAGE_LABEL, demoClipUrl, type DemoClip } from './demo-clips';
import './CameraPanel.css';
import { DemoTape } from '@/components/DemoTape';
import { countRo } from '@/lib/ro-plural';

export interface CameraPanelProps {
  /** Bar inițial selectat (opțional; implicit Bar Nord). */
  defaultVenueId?: string;
  /** Callback opțional după aplicarea cu succes a unei observații. */
  onObservationApplied?: (payload: QueueObservationPayload) => void;
}

type VisionMode = 'idle' | 'loading' | 'photo' | 'webcam' | 'demo';

interface FeedbackState {
  kind: 'ok' | 'err';
  title: string;
  detail?: string;
}

const SUBMIT_TIMEOUT_MS = 12_000;

/** The browser caches the bundled model after the first load in this tab. */
let detectorLoadedOnce = false;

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
  const initialVenue = useMemo(() => {
    if (defaultVenueId && BAR_VENUES.some((b) => b.id === defaultVenueId)) {
      return defaultVenueId;
    }
    return DEFAULT_BAR_ID;
  }, [defaultVenueId]);

  const [venueId, setVenueId] = useState<string>(initialVenue);
  const [mode, setMode] = useState<VisionMode>('idle');
  const [statusText, setStatusText] = useState<string>(
    'Camera este oprită. Poți încărca o fotografie, porni camera sau introduce numărul manual.',
  );
  const [statusIsError, setStatusIsError] = useState<boolean>(false);
  const [hasPreview, setHasPreview] = useState<boolean>(false);
  const [cameraEstimate, setCameraEstimate] = useState<number | null>(null);
  const [cameraFrames, setCameraFrames] = useState<number>(0);
  const [cameraCaptureKind, setCameraCaptureKind] = useState<'photo' | 'webcam' | 'demo' | null>(null);
  const [demoClip, setDemoClip] = useState<DemoClip | null>(null);
  const [modelReady, setModelReady] = useState<boolean>(() => detectorLoadedOnce);

  const [manualCount, setManualCount] = useState<number>(25);
  const [submittingSource, setSubmittingSource] = useState<ObservationSource | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  // Text being typed in the manual box; null when it shows the count. Lets backspace leave it empty.
  const [manualDraft, setManualDraft] = useState<string | null>(null);
  // Steppers, slider or "copy" change the count: drop a draft that no longer matches it.
  useEffect(() => {
    setManualDraft((d) => (d !== null && d.trim() !== '' && clampQueueCount(Number(d)) === manualCount ? d : null));
  }, [manualCount]);

  const fileInputId = useId();
  const manualInputId = useId();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const sessionRef = useRef<number>(0);
  const historyRef = useRef<number[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  // MediaPipe lives in a worker (never on the UI thread); kept between sources, freed on stop/unmount.
  const detectorRef = useRef<DetectorClient | null>(null);
  const disposeDetector = useCallback(() => {
    detectorRef.current?.dispose();
    detectorRef.current = null;
  }, []);

  const selectedBar = useMemo(
    () => BAR_VENUES.find((b) => b.id === venueId) ?? BAR_VENUES[0],
    [venueId],
  );

  const clearVision = useCallback((nextMessage?: string, isError = false) => {
    sessionRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    historyRef.current = [];

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    const video = videoRef.current;
    if (video) {
      video.pause();
      video.srcObject = null;
      if (video.hasAttribute('src')) {
        video.removeAttribute('src');
        video.load();
      }
    }

    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 1;
      canvas.height = 1;
    }

    setMode('idle');
    setHasPreview(false);
    setCameraEstimate(null);
    setCameraFrames(0);
    setCameraCaptureKind(null);
    setDemoClip(null);
    setStatusIsError(isError);
    setStatusText(
      nextMessage ??
        'Camera este oprită și previzualizarea a fost ștearsă. Introducerea manuală merge fără cameră, dar are nevoie de conexiune.',
    );
  }, []);

  // Stop webcam and timers automatically on tab hide, pagehide, or unmount.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden && (streamRef.current || timerRef.current !== null || videoRef.current?.hasAttribute('src'))) {
        clearVision('Camera a fost oprită automat la schimbarea filei.');
        disposeDetector();
      }
    };
    const onPageHide = () => {
      clearVision();
      disposeDetector();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      abortRef.current?.abort();
      clearVision();
      disposeDetector();
    };
  }, [clearVision, disposeDetector]);

  const inspectSource = useCallback(
    async (file: File | null, demo: DemoClip | null = null) => {
      clearVision(
        detectorLoadedOnce
          ? 'Se pregătește analiza locală…'
          : 'Prima pornire încarcă detectorul local (câteva secunde)…',
        false,
      );

      const sessionId = sessionRef.current;
      setMode('loading');
      setDemoClip(demo);

      let bitmap: ImageBitmap | null = null;
      try {
        if (!detectorRef.current) detectorRef.current = createDetectorClient();
        const detector = detectorRef.current;
        try {
          await detector.ready;
        } catch (err) {
          // A failed or stalled load is not reusable: the next try starts a fresh worker.
          if (detectorRef.current === detector) disposeDetector();
          throw err;
        }
        detectorLoadedOnce = true;
        setModelReady(true);
        if (sessionId !== sessionRef.current) return;

        let sourceEl: ImageBitmap | HTMLVideoElement;
        let sourceW = 0;
        let sourceH = 0;

        if (file) {
          bitmap = await createImageBitmap(file);
          if (sessionId !== sessionRef.current) {
            bitmap.close();
            bitmap = null;
            return;
          }
          sourceEl = bitmap;
          sourceW = bitmap.width;
          sourceH = bitmap.height;
        } else if (demo) {
          // Bundled demo footage: same local detector loop as the live camera, no getUserMedia.
          const video = videoRef.current;
          if (!video) {
            clearVision('Elementul video nu este disponibil. Încearcă din nou.', true);
            return;
          }
          video.srcObject = null;
          video.loop = true;
          video.src = demoClipUrl(demo);
          await video.play();
          if (video.videoWidth === 0) {
            await new Promise<void>((resolve) => {
              const done = () => resolve();
              video.addEventListener('loadedmetadata', done, { once: true });
              window.setTimeout(done, 1500);
            });
          }
          if (sessionId !== sessionRef.current) return;
          sourceEl = video;
          sourceW = video.videoWidth || 960;
          sourceH = video.videoHeight || 540;
        } else {
          if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
            clearVision(
              'Camera web nu este disponibilă în acest browser sau context. Folosește o fotografie locală sau introducerea manuală.',
              true,
            );
            return;
          }

          setStatusText('Se așteaptă permisiunea pentru cameră…');
          const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 } },
            audio: false,
          });

          if (sessionId !== sessionRef.current) {
            for (const track of stream.getTracks()) track.stop();
            return;
          }

          const video = videoRef.current;
          if (!video) {
            for (const track of stream.getTracks()) track.stop();
            clearVision('Elementul video nu este disponibil. Încearcă din nou.', true);
            return;
          }

          streamRef.current = stream;
          video.srcObject = stream;
          await video.play();
          if (video.videoWidth === 0) {
            await new Promise<void>((resolve) => {
              const done = () => resolve();
              video.addEventListener('loadedmetadata', done, { once: true });
              window.setTimeout(done, 400);
            });
          }
          if (sessionId !== sessionRef.current) return;

          sourceEl = video;
          sourceW = video.videoWidth || 640;
          sourceH = video.videoHeight || 480;
        }

        const canvas = canvasRef.current;
        if (!canvas) {
          clearVision('Previzualizarea locală nu a putut fi inițializată.', true);
          return;
        }

        const dims = computeScaledDimensions(sourceW, sourceH);
        canvas.width = dims.width;
        canvas.height = dims.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          clearVision('Contextul 2D al previzualizării nu este disponibil.', true);
          return;
        }

        const kind = file ? 'photo' : demo ? 'demo' : 'webcam';
        setMode(kind);
        setCameraCaptureKind(kind);

        const sampleFrame = async () => {
          if (sessionId !== sessionRef.current) return;
          try {
            ctx.drawImage(sourceEl, 0, 0, canvas.width, canvas.height);
            // The worker gets a copy of the scaled frame; the canvas keeps it for the boxes.
            const frame = await createImageBitmap(canvas);
            if (sessionId !== sessionRef.current) {
              frame.close();
              return;
            }
            const found = await detector.detect(frame);
            if (sessionId !== sessionRef.current) return;
            const W = canvas.width;
            const H = canvas.height;
            // Same tuned threshold as count-core on /staff (the worker returns ≥0.3).
            const detections = found
              .filter((d) => d.label === 'person' && d.score >= VISION_DEFAULTS.scoreThreshold)
              .map((d) => ({ boundingBox: { originX: d.x * W, originY: d.y * H, width: d.width * W, height: d.height * H } }));
            drawPersonBoxes(ctx, detections, '#c0fb49');

            const { history, median } = pushRollingMedian(
              historyRef.current,
              detections.length,
              ROLLING_MEDIAN_WINDOW,
            );
            historyRef.current = history;

            setHasPreview(true);
            setCameraEstimate(median);
            setCameraFrames(history.length);
            setStatusIsError(false);
            setStatusText(
              demo ? 'Verifică chenarele.' : 'Verifică chenarele înainte de aplicare.',
            );

            if (!file) {
              timerRef.current = window.setTimeout(() => void sampleFrame(), WEBCAM_POLL_INTERVAL_MS);
            }
          } catch {
            if (sessionId !== sessionRef.current) return;
            clearVision(
              'Nu s-a putut analiza cadrul. Încarcă o altă fotografie sau folosește introducerea manuală.',
              true,
            );
          }
        };

        await sampleFrame();
      } catch (err) {
        if (sessionId !== sessionRef.current) return;
        const isPermissionDenied =
          err instanceof DOMException &&
          (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
        clearVision(
          isPermissionDenied
            ? 'Accesul la cameră a fost refuzat. Poți încărca o fotografie locală sau introduce numărul manual.'
            : demo
              ? 'Clipul demo sau detectorul nu au putut porni. Încearcă din nou sau folosește modul manual.'
              : 'Detectorul sau camera nu au pornit. Verifică permisiunea camerei sau folosește modul manual.',
          true,
        );
      } finally {
        if (bitmap) {
          bitmap.close();
        }
      }
    },
    [clearVision, disposeDetector],
  );

  const handlePhotoChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = '';
    if (file) {
      setFeedback(null);
      void inspectSource(file);
    }
  };

  const handleStartDemo = (clip: DemoClip) => {
    setFeedback(null);
    void inspectSource(null, clip);
  };

  const handleStartWebcam = () => {
    setFeedback(null);
    void inspectSource(null);
  };

  const handleSubmitObservation = async (value: number, source: ObservationSource) => {
    if (submittingSource !== null) return;
    // Demo footage never feeds live waits (same rule as the staff VisionCounter).
    if (source === 'camera' && cameraCaptureKind === 'demo') {
      setFeedback({ kind: 'err', title: 'Clipul demo nu se aplică la coada reală.', detail: 'Numără coada reală cu camera sau introdu numărul manual.' });
      return;
    }

    const cleanValue = clampQueueCount(value);
    const payload = buildQueueObservation({
      venueId,
      value: cleanValue,
      source,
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
      if (source === 'camera') {
        clearVision(
          'Camera este oprită și previzualizarea ștearsă.',
          false,
        );
      }
      setManualCount(cleanValue);
      setFeedback({
        kind: 'ok',
        title: `Aplicat la ${selectedBar?.shortName ?? venueId}: ${formatPersoane(cleanValue)}`,
        detail: `Sursă: ${source === 'camera' ? (cameraCaptureKind === 'demo' ? 'clip demo (filmare de test)' : 'cameră / foto locală') : 'introducere manuală'} · ${formatClock(payload.observedAtMs)}`,
      });
      onObservationApplied?.(payload);
    } else {
      setFeedback({
        kind: 'err',
        title: 'Observația nu a putut fi aplicată.',
        detail: result.error ?? 'Răspuns invalid de la server.',
      });
    }
  };

  const pillClass =
    mode === 'webcam' || mode === 'demo'
      ? 'vis-pill is-live'
      : mode === 'loading'
        ? 'vis-pill is-loading'
        : mode === 'photo'
          ? 'vis-pill is-photo'
          : 'vis-pill';

  const pillLabel =
    mode === 'webcam'
      ? 'Cameră activă'
      : mode === 'demo'
        ? 'Clip demo'
      : mode === 'loading'
        ? 'Se inițializează…'
        : mode === 'photo'
          ? 'Foto analizată'
          : 'Cameră oprită';

  const sliderMax = Math.max(200, manualCount);

  return (
    <section className="ops-panel-scroll vis-root" aria-label="Numărare coadă prin cameră">
      <div className="vis-head">
        <h2 className="vis-title">Cameră coadă</h2>
        <span className={pillClass}>{pillLabel}</span>
      </div>

      {/* Privacy, first-use download & accuracy notice */}
      <div className="vis-notice" role="note">
        <div className="vis-notice-title">
          <ShieldCheck size="1.05em" strokeWidth={2.2} aria-hidden="true" />
          <span>Procesare locală · fără încărcare de imagini</span>
        </div>
        <ul>
          <li>
            <strong>Doar pe dispozitiv:</strong> fotografiile și fluxul video rămân local și nu se trimit pe server; se transmite doar numărul agregat confirmat.
          </li>
          <li>
            <strong>Prima utilizare:</strong>{' '}
            {modelReady
              ? 'detectorul este deja încărcat în această sesiune.'
              : 'prima pornire încarcă modelul local (câteva secunde, fără internet).'}
          </li>
          <li>
            <strong>Limitări:</strong> ocluzia (persoane suprapuse), lumina slabă sau unghiul pot subestima coada — verifică chenarele sau folosește modul manual.
          </li>
        </ul>
      </div>

      {/* Bar selector */}
      <div className="vis-card">
        <div className="vis-card-head">
          <span className="vis-kicker">1. Alege barul observat</span>
          <span className="vis-tag">{selectedBar?.shortName ?? venueId}</span>
        </div>
        <div className="vis-bars" role="group" aria-label="Selectează barul">
          {BAR_VENUES.map((bar) => (
            <button
              key={bar.id}
              type="button"
              className="vis-bar-btn"
              aria-pressed={venueId === bar.id}
              onClick={() => {
                if (bar.id === venueId) return;
                // A count from one bar must never be submitted as another's.
                abortRef.current?.abort();
                setSubmittingSource(null);
                clearVision();
                setFeedback(null);
                setVenueId(bar.id);
              }}
            >
              <span className="vis-bar-name">{bar.shortName}</span>
              <span className="vis-bar-zone">{bar.zoneLabel}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Local photo / explicit webcam */}
      <div className="vis-card">
        <div className="vis-card-head">
          <span className="vis-kicker">
            <Camera size="1.05em" strokeWidth={2.2} aria-hidden="true" />
            <span>2. Sursă vizuală (opțională)</span>
          </span>
          <span className="vis-tag">Activare explicită</span>
        </div>

        <div className="vis-actions">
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

          <button
            type="button"
            className="vis-btn vis-btn-secondary"
            onClick={handleStartWebcam}
            disabled={mode === 'loading'}
          >
            {mode === 'loading' ? (
              <LoaderCircle size="1em" strokeWidth={2.2} className="vis-spin" aria-hidden="true" />
            ) : (
              <Camera size="1em" strokeWidth={2.2} aria-hidden="true" />
            )}
            <span>{mode === 'webcam' ? 'Repornește camera' : 'Pornește camera'}</span>
          </button>

          <DemoTape inline label="clipuri">
          {DEMO_CLIPS.map((clip) => (
            <button
              key={clip.id}
              type="button"
              className="vis-btn vis-btn-secondary"
              onClick={() => handleStartDemo(clip)}
              disabled={mode === 'loading'}
              aria-pressed={demoClip?.id === clip.id}
            >
              <Clapperboard size="1em" strokeWidth={2.2} aria-hidden="true" />
              <span>Clip demo: {clip.label}</span>
            </button>
          ))}
          </DemoTape>

          {(mode !== 'idle' || hasPreview) && (
            <button
              type="button"
              className="vis-btn vis-btn-danger"
              onClick={() => {
                clearVision();
                disposeDetector();
              }}
            >
              <Square size="0.9em" strokeWidth={2.3} aria-hidden="true" />
              <span>Oprește și șterge</span>
            </button>
          )}
        </div>

        {/* Hidden video element used solely as local frame source */}
        {/* Not display:none: iOS Safari would decode black frames for drawImage. */}
        <video ref={videoRef} muted playsInline className="vis-video-offscreen" aria-hidden="true" />

        <div className="vis-preview-wrap" hidden={!hasPreview}>
          <canvas
            ref={canvasRef}
            className="vis-canvas"
            aria-label="Previzualizare locală cu chenare pe persoanele detectate"
          />
          {cameraEstimate !== null && (
            <span className="vis-preview-badge">
              {cameraCaptureKind === 'webcam' || cameraCaptureKind === 'demo'
                ? `mediană ${cameraFrames}/${ROLLING_MEDIAN_WINDOW}`
                : 'foto locală'}
            </span>
          )}
          {demoClip && (
            <span className="vis-demo-tag" role="note">
              {DEMO_FOOTAGE_LABEL}
            </span>
          )}
        </div>

        <p
          className={`vis-status${statusIsError ? ' is-error' : ''}`}
          role="status"
          aria-live="polite"
        >
          {statusText}
        </p>

        {cameraEstimate !== null && (
          <div className="vis-estimate-box">
            <div className="vis-estimate-top">
              <div>
                <div className="vis-estimate-num">{formatPersoane(cameraEstimate)}</div>
                <div className="vis-estimate-sub">
                  Estimare · {selectedBar?.shortName ?? venueId}
                </div>
                {demoClip && (
                  <div className="vis-estimate-sub">
                    {demoClip.credit} · {demoClip.licence} · numărat manual: {demoClip.manualCount} persoane vizibile
                  </div>
                )}
              </div>
              {cameraCaptureKind !== 'demo' && (
              <button
                type="button"
                className="vis-btn vis-btn-ghost"
                onClick={() => setManualCount(cameraEstimate)}
              >
                Copiază în manual
              </button>
              )}
            </div>

            {cameraCaptureKind === 'demo' ? (
              <p className="vis-confirm-note" role="note">
                Filmare de test: numărul doar arată cum merge detectorul și nu se trimite la coada reală.
              </p>
            ) : (
            <>
            <button
              type="button"
              className="vis-btn vis-btn-primary"
              disabled={submittingSource !== null}
              onClick={() => void handleSubmitObservation(cameraEstimate, 'camera')}
            >
              {submittingSource === 'camera' ? (
                <LoaderCircle size="1em" strokeWidth={2.3} className="vis-spin" aria-hidden="true" />
              ) : (
                <CircleCheck size="1em" strokeWidth={2.3} aria-hidden="true" />
              )}
              <span>
                Confirmă și aplică ({cameraEstimate} pers.) la {selectedBar?.shortName ?? venueId}
              </span>
            </button>

            <p className="vis-confirm-note">
              Aplicarea necesită confirmare. După trimitere, camera se oprește și imaginea locală este ștearsă.
            </p>
            </>
            )}
          </div>
        )}
      </div>

      {/* Manual fallback (no camera; needs a connection) */}
      <div className="vis-card">
        <div className="vis-card-head">
          <label htmlFor={manualInputId} className="vis-kicker">
            <SlidersHorizontal size="1.05em" strokeWidth={2.2} aria-hidden="true" />
            <span>3. Introducere manuală (fallback)</span>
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
    </section>
  );
}
