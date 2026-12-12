import { useCallback, useEffect, useRef, useState } from 'react';
import wasmLoader from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinary from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import wasmModuleLoader from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url';
import wasmModuleBinary from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url';
import {
  QueueCounter,
  VISION_DEFAULTS,
  aggregateError,
  countInZone,
  manualObservation,
  shouldSendFrame,
  type Detection,
  type Polygon,
  type QueueCountObservation,
  type WeakReason,
} from './count-core';
import type { WorkerIn, WorkerOut } from './detector.worker';
import { DEMO_CLIPS, DEMO_FOOTAGE_LABEL, demoClipUrl, type DemoClip } from './demo-clips';
import { DemoTape } from '@/components/DemoTape';
import './vision.css';

/** Bundled model first; Google's model bucket only if the local copy is missing. */
const MODEL_URLS = [
  `${import.meta.env.BASE_URL}vision/efficientdet_lite0.tflite`,
  'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite',
];

const DEFAULT_ZONE: Polygon = [
  { x: 0.25, y: 0.35 },
  { x: 0.75, y: 0.35 },
  { x: 0.75, y: 0.95 },
  { x: 0.25, y: 0.95 },
];

const WEAK_REASON_RO: Record<WeakReason, string> = {
  uncalibrated: 'necalibrat',
  stale: 'eșantion vechi',
  high_error: 'eroare mare',
  obstructed: 'obstrucționat',
  no_samples: 'fără eșantioane',
};

function stopTracks(stream: MediaStream | null) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

type Props = {
  venueId: string;
  sourceId: string;
  onObservation: (obs: QueueCountObservation) => void;
};

type DetectorState = 'idle' | 'loading' | 'ready' | 'failed';
type CaptureSource = 'none' | 'clip' | 'webcam';

export function VisionCounter({ venueId, sourceId, onObservation }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const clipInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const counterRef = useRef(new QueueCounter({ sourceId, venueId }));
  const idsRef = useRef({ sourceId, venueId });
  const captureGenRef = useRef(0);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const lastSentRef = useRef<number | null>(null);
  const lastCalibrationRef = useRef<number | null>(null);
  const zoneRef = useRef<Polygon>(DEFAULT_ZONE);
  const detectionsRef = useRef<Detection[]>([]);
  const dragRef = useRef<number | null>(null);
  const onObsRef = useRef(onObservation);
  onObsRef.current = onObservation;

  const [source, setSource] = useState<CaptureSource>('none');
  const [starting, setStarting] = useState<CaptureSource>('none');
  const [detector, setDetector] = useState<DetectorState>('idle');
  const [detectorError, setDetectorError] = useState<string | null>(null);
  const [zone, setZone] = useState<Polygon>(DEFAULT_ZONE);
  const [editing, setEditing] = useState(false);
  const [manual, setManual] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [aspect, setAspect] = useState(16 / 9);
  const [demoClip, setDemoClip] = useState<DemoClip | null>(null);
  zoneRef.current = zone;

  const emit = useCallback((obs: QueueCountObservation | null) => {
    if (obs) onObsRef.current(obs);
  }, []);

  const stopWorker = useCallback((resetState = true) => {
    const w = workerRef.current;
    workerRef.current = null;
    if (w) {
      w.onmessage = null;
      w.onerror = null;
      try {
        w.postMessage({ type: 'close' } satisfies WorkerIn);
      } catch {
        // Worker already terminating.
      }
      w.terminate();
    }
    busyRef.current = false;
    lastSentRef.current = null;
    detectionsRef.current = [];
    if (resetState && mountedRef.current) {
      setDetector('idle');
      setDetectorError(null);
    }
  }, []);

  const stopMedia = useCallback(() => {
    stopTracks(streamRef.current);
    streamRef.current = null;
    const v = videoRef.current;
    if (v) {
      if (v.srcObject instanceof MediaStream) {
        stopTracks(v.srcObject);
      }
      v.pause();
      v.srcObject = null;
      if (v.hasAttribute('src')) {
        v.removeAttribute('src');
        v.load();
      }
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    detectionsRef.current = [];
    if (mountedRef.current) {
      setSource('none');
      setStarting('none');
      setDemoClip(null);
    }
  }, []);

  const stopSource = useCallback(() => {
    captureGenRef.current += 1;
    stopMedia();
    stopWorker(true);
  }, [stopMedia, stopWorker]);

  // New ids reset the counter and stop any active or pending capture: calibration belongs to one source.
  useEffect(() => {
    const changed = idsRef.current.sourceId !== sourceId || idsRef.current.venueId !== venueId;
    idsRef.current = { sourceId, venueId };
    if (!changed) return;
    stopSource();
    counterRef.current = new QueueCounter({ sourceId, venueId });
    lastCalibrationRef.current = null;
    setNote(null);
  }, [sourceId, venueId, stopSource]);

  const startDetector = useCallback(
    (token: number) => {
      if (!mountedRef.current || captureGenRef.current !== token) return;
      stopWorker(false);
      setDetector('loading');
      setDetectorError(null);
      const worker = new Worker(new URL('./detector.worker.ts', import.meta.url), { type: 'module' });
      workerRef.current = worker;
      let modelIndex = 0;
      const init = () =>
        worker.postMessage({
          type: 'init',
          modelUrl: MODEL_URLS[modelIndex],
          wasm: { loader: wasmLoader, binary: wasmBinary, moduleLoader: wasmModuleLoader, moduleBinary: wasmModuleBinary },
        } satisfies WorkerIn);
      let loading = true;
      const failDetector = (message: string) => {
        loading = false;
        captureGenRef.current += 1;
        stopMedia();
        stopWorker(false);
        if (!mountedRef.current) return;
        setDetectorError(message);
        setDetector('failed');
      };
      worker.onmessage = (ev: MessageEvent<WorkerOut>) => {
        if (workerRef.current !== worker || captureGenRef.current !== token || !mountedRef.current) return;
        const msg = ev.data;
        if (msg.type === 'ready') {
          loading = false;
          setDetector('ready');
        } else if (msg.type === 'error') {
          busyRef.current = false;
          if (!loading) return; // a single bad frame is skipped
          if (modelIndex < MODEL_URLS.length - 1) {
            modelIndex++;
            init();
            return;
          }
          failDetector(msg.message);
        } else {
          busyRef.current = false;
          detectionsRef.current = msg.detections;
          const now = Date.now();
          const counter = counterRef.current;
          // a zone with under 3 corners has no inside: counting it would report a false 0
          if (zoneRef.current.length >= 3) {
            counter.addSample(countInZone(msg.detections, zoneRef.current), now);
            emit(counter.maybeEmit(now));
          }
        }
      };
      worker.onerror = (e) => {
        if (workerRef.current !== worker || captureGenRef.current !== token || !mountedRef.current) return;
        busyRef.current = false;
        failDetector(e.message || 'Worker-ul de detecție nu a pornit');
      };
      init();
    },
    [emit, stopMedia, stopWorker],
  );

  // Capture loop: ≤5 fps, skip while the worker is busy, transfer and forget each frame.
  useEffect(() => {
    if (source === 'none' || detector !== 'ready') return;
    let raf = 0;
    let cancelled = false;
    const loop = () => {
      if (cancelled) return;
      raf = requestAnimationFrame(loop);
      const v = videoRef.current;
      const w = workerRef.current;
      if (!v || !w || v.readyState < 2 || v.paused || v.ended || v.videoWidth === 0 || v.videoHeight === 0) return;
      const now = performance.now();
      if (!shouldSendFrame({ busy: busyRef.current, lastSentAt: lastSentRef.current, now })) return;
      busyRef.current = true;
      lastSentRef.current = now;
      createImageBitmap(v).then(
        (bitmap) => {
          if (cancelled || workerRef.current !== w) {
            bitmap.close();
            if (workerRef.current === w) busyRef.current = false;
            return;
          }
          try {
            w.postMessage({ type: 'frame', bitmap, t: now } satisfies WorkerIn, [bitmap]);
          } catch {
            bitmap.close();
            if (workerRef.current === w) busyRef.current = false;
          }
        },
        () => {
          if (workerRef.current === w) busyRef.current = false;
        },
      );
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [source, detector]);

  // Overlay: zone polygon and local-only person boxes.
  useEffect(() => {
    let raf = 0;
    const render = () => {
      const c = canvasRef.current;
      if (!c) return;
      const rect = c.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== Math.round(rect.width * dpr)) c.width = Math.round(rect.width * dpr);
      if (c.height !== Math.round(rect.height * dpr)) c.height = Math.round(rect.height * dpr);
      const g = c.getContext('2d');
      if (!g) return;
      const W = c.width;
      const H = c.height;
      g.clearRect(0, 0, W, H);
      const z = zoneRef.current;
      if (z.length) {
        g.beginPath();
        z.forEach((p, i) => (i ? g.lineTo(p.x * W, p.y * H) : g.moveTo(p.x * W, p.y * H)));
        g.closePath();
        g.fillStyle = 'rgba(10,132,255,0.14)';
        g.fill();
        g.lineWidth = 2 * dpr;
        g.strokeStyle = '#0A84FF';
        g.stroke();
        g.fillStyle = '#FFFFFF';
        for (const p of z) {
          g.beginPath();
          g.arc(p.x * W, p.y * H, 5 * dpr, 0, Math.PI * 2);
          g.fill();
        }
      }
      if (source !== 'none') {
        g.lineWidth = 1.5 * dpr;
        for (const d of detectionsRef.current) {
          if (d.score < VISION_DEFAULTS.scoreThreshold) continue;
          g.strokeStyle = 'rgba(48,209,88,0.9)';
          g.strokeRect(d.x * W, d.y * H, d.width * W, d.height * H);
        }
      }
    };
    if (source === 'none' && !editing) {
      render();
      window.addEventListener('resize', render);
      return () => window.removeEventListener('resize', render);
    }
    const draw = () => {
      raf = requestAnimationFrame(draw);
      render();
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [source, editing, zone, aspect]);

  // Refresh badge and sample age once a second while active or after samples exist.
  useEffect(() => {
    if (source === 'none' && counterRef.current.lastSampleAt === null) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [source]);

  // Stop tracks and worker when the page is hidden; stop everything on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const onHide = () => {
      if (document.visibilityState === 'hidden') stopSource();
    };
    const onPageHide = () => {
      stopSource();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onPageHide);
      stopSource();
    };
  }, [stopSource]);

  const startWebcam = async () => {
    stopSource();
    const token = captureGenRef.current;
    if (mountedRef.current) {
      setNote(null);
      setStarting('webcam');
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      if (mountedRef.current && captureGenRef.current === token) {
        setStarting('none');
        setNote('Camera nu este disponibilă în acest browser.');
      }
      return;
    }

    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      if (!mountedRef.current || captureGenRef.current !== token) {
        stopTracks(stream);
        return;
      }
      const v = videoRef.current;
      if (!v) {
        stopTracks(stream);
        return;
      }
      streamRef.current = stream;
      for (const track of stream.getTracks()) {
        track.addEventListener(
          'ended',
          () => {
            if (!mountedRef.current || captureGenRef.current !== token) return;
            stopSource();
            setNote('Fluxul camerei s-a oprit.');
          },
          { once: true },
        );
      }
      v.srcObject = stream;
      await v.play();
      if (!mountedRef.current || captureGenRef.current !== token) {
        stopTracks(stream);
        if (streamRef.current === stream) streamRef.current = null;
        if (v.srcObject === stream) {
          v.pause();
          v.srcObject = null;
        }
        return;
      }
      setStarting('none');
      setSource('webcam');
      startDetector(token);
    } catch (err) {
      stopTracks(stream);
      if (!mountedRef.current || captureGenRef.current !== token) return;
      stopSource();
      setNote(
        err instanceof Error && err.message
          ? `Camera nu este disponibilă: ${err.message}`
          : 'Camera nu este disponibilă.',
      );
    }
  };

  const startClip = async (file: File | undefined, demo: DemoClip | null = null) => {
    if (!file && !demo) return;
    stopSource();
    const token = captureGenRef.current;
    if (mountedRef.current) {
      setNote(null);
      setStarting('clip');
      setDemoClip(demo);
      if (demo) setZone(demo.zone);
    }

    // Bundled demo clips are same-origin static files; user clips stay in a local object URL.
    const url = file ? URL.createObjectURL(file) : demoClipUrl(demo as DemoClip);
    const revoke = () => {
      if (file) URL.revokeObjectURL(url);
    };
    const v = videoRef.current;
    if (!v || !mountedRef.current || captureGenRef.current !== token) {
      revoke();
      return;
    }
    if (file) objectUrlRef.current = url;
    v.src = url;
    v.loop = true;
    try {
      await v.play();
      if (!mountedRef.current || captureGenRef.current !== token) {
        if (objectUrlRef.current === url) objectUrlRef.current = null;
        revoke();
        if (v.src === url) {
          v.pause();
          v.removeAttribute('src');
          v.load();
        }
        return;
      }
      setStarting('none');
      setSource('clip');
      startDetector(token);
    } catch {
      if (objectUrlRef.current === url) objectUrlRef.current = null;
      revoke();
      if (!mountedRef.current || captureGenRef.current !== token) return;
      stopSource();
      setNote('Nu s-a putut reda acest clip.');
    }
  };

  const toNorm = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!editing) return;
    const p = toNorm(e);
    const r = e.currentTarget.getBoundingClientRect();
    const hit = zone.findIndex((q) => Math.hypot((q.x - p.x) * r.width, (q.y - p.y) * r.height) < 14);
    if (hit >= 0) {
      dragRef.current = hit;
      e.currentTarget.setPointerCapture(e.pointerId);
    } else {
      setZone((z) => [...z, p]);
    }
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const i = dragRef.current;
    if (i === null) return;
    const p = toNorm(e);
    setZone((z) => z.map((q, j) => (j === i ? p : q)));
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  const submitManual = (value: number) => {
    if (!Number.isFinite(value) || value < 0) return;
    const now = Date.now();
    const counter = counterRef.current;
    const cameraLive = source !== 'none' && detector === 'ready' && counter.currentMedian() !== null;
    if (cameraLive) {
      const last = lastCalibrationRef.current;
      if (last !== null && now - last < VISION_DEFAULTS.calibrationIntervalMs) {
        setNote('Așteaptă 10 s între calibrări.');
        return;
      }
      counter.calibrate(value);
      lastCalibrationRef.current = now;
      setNote(value === 0 ? 'Verificare pentru zonă goală înregistrată.' : 'Calibrare înregistrată.');
    } else {
      // Detector unavailable: the staff count is the observation.
      emit(manualObservation({ sourceId, venueId }, value, now));
      setNote('Cifră manuală înregistrată.');
    }
    setManual('');
  };

  const now = Date.now();
  const counter = counterRef.current;
  const med = counter.currentMedian();
  const q = counter.quality(now);
  const err = aggregateError(counter.stats);
  const age = counter.lastSampleAt === null ? null : Math.round((now - counter.lastSampleAt) / 1000);
  const live = source !== 'none' && detector === 'ready';
  const activeOrStarting = source !== 'none' || starting !== 'none';

  return (
    <section className="vc-card" aria-label="Numărător coadă cu cameră">
      <header className="vc-head">
        <div>
          <h3 className="vc-title">Cameră coadă</h3>
          <p className="vc-sub">Numărare pe dispozitiv. Cadrele și chenarele rămân doar aici.</p>
        </div>
        <span className={`vc-badge ${live ? (q.quality === 'good' ? 'is-ok' : 'is-weak') : 'is-off'}`}>
          {live ? (q.quality === 'good' ? 'Bun' : 'Slab') : detector === 'failed' ? 'Manual' : 'Oprit'}
        </span>
      </header>

      <div className="vc-stage" style={{ aspectRatio: String(aspect) }}>
        <video
          ref={videoRef}
          className="vc-video"
          muted
          playsInline
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight);
          }}
        />
        <canvas
          ref={canvasRef}
          className={`vc-overlay${editing ? ' is-editing' : ''}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
        {demoClip && (
          <span className="vc-demo-tag" role="note">
            {DEMO_FOOTAGE_LABEL}
          </span>
        )}
        {source === 'none' && (
          <div className="vc-empty">
            {starting === 'webcam'
              ? 'Se pornește camera…'
              : starting === 'clip'
                ? 'Se încarcă clipul…'
                : 'Alege un clip demo, un clip de test sau pornește camera'}
          </div>
        )}
      </div>

      <div className="vc-row">
        <DemoTape inline label="clipuri" className="vc-tape">
        {DEMO_CLIPS.map((clip) => (
          <button
            key={clip.id}
            type="button"
            className={`vc-btn${demoClip?.id === clip.id ? ' is-on' : ''}`}
            onClick={() => void startClip(undefined, clip)}
          >
            Clip demo: {clip.label}
          </button>
        ))}
        <button type="button" className="vc-btn" onClick={() => clipInputRef.current?.click()}>
          Clip de test
        </button>
        <input
          ref={clipInputRef}
          type="file"
          accept="video/*"
          hidden
          tabIndex={-1}
          onChange={(e) => {
            void startClip(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        </DemoTape>
        <button type="button" className="vc-btn" onClick={() => void startWebcam()}>
          Folosește camera
        </button>
        {activeOrStarting && (
          <button type="button" className="vc-btn" onClick={stopSource}>
            Oprește
          </button>
        )}
        <button
          type="button"
          className={`vc-btn${editing ? ' is-on' : ''}`}
          disabled={editing && zone.length < 3}
          onClick={() => setEditing((v) => !v)}
        >
          {editing ? (zone.length < 3 ? `Adaugă ${3 - zone.length} ${zone.length === 2 ? 'colț' : 'colțuri'}` : 'Gata') : 'Editează zona'}
        </button>
        {editing && (
          <button type="button" className="vc-btn" onClick={() => setZone([])}>
            Șterge zona
          </button>
        )}
      </div>
      {editing && (
        <p className="vc-hint">Atinge pentru a adăuga colțuri. Trage un colț ca să îl muți. Numărarea folosește baza picioarelor fiecărei persoane.</p>
      )}

      <dl className="vc-stats">
        <div>
          <dt>În coadă</dt>
          <dd className="vc-num">{live && med !== null ? Math.round(med) : '–'}</dd>
        </div>
        <div>
          <dt>Eroare</dt>
          <dd>{err === null ? 'Necalibrat' : `${Math.round(err * 100)}%`}</dd>
        </div>
        <div>
          <dt>Fals pozitiv (gol)</dt>
          <dd>{counter.stats.emptySceneChecks ? counter.stats.emptySceneFalsePositives : '–'}</dd>
        </div>
        <div>
          <dt>Vârstă eșantion</dt>
          <dd>{age === null ? '–' : `${age} s`}</dd>
        </div>
      </dl>
      {live && q.reasons.length > 0 && (
        <p className="vc-hint">Semnal slab: {q.reasons.map((r) => WEAK_REASON_RO[r]).join(', ')}</p>
      )}

      <form
        className="vc-row"
        onSubmit={(e) => {
          e.preventDefault();
          submitManual(Number(manual));
        }}
      >
        <input
          className="vc-input"
          type="number"
          min={0}
          inputMode="numeric"
          placeholder="Număr manual"
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          aria-label="Număr manual persoane în coadă"
        />
        <button type="submit" className="vc-btn is-primary" disabled={manual === ''}>
          {live ? 'Calibrează' : 'Trimite cifra'}
        </button>
        {live && (
          <button type="button" className="vc-btn" onClick={() => submitManual(0)}>
            Zonă goală
          </button>
        )}
      </form>

      {detector === 'loading' && <p className="vc-hint">Se încarcă detectorul…</p>}
      {detector === 'failed' && (
        <p className="vc-hint">Detectorul nu s-a putut încărca ({detectorError}). Folosește numărarea manuală.</p>
      )}
      {note && <p className="vc-hint">{note}</p>}
      {demoClip && (
        <p className="vc-hint">
          Clip demo: {demoClip.credit} · {demoClip.licence} · numărat manual: {demoClip.manualCount} persoane vizibile. Detectorul numără mai puțin în mulțimi dense.
        </p>
      )}
    </section>
  );
}

export default VisionCounter;
