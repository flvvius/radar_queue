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
} from './count-core';
import type { WorkerIn, WorkerOut } from './detector.worker';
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

type Props = {
  venueId: string;
  sourceId: string;
  onObservation: (obs: QueueCountObservation) => void;
};

type DetectorState = 'idle' | 'loading' | 'ready' | 'failed';

export function VisionCounter({ venueId, sourceId, onObservation }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const counterRef = useRef(new QueueCounter({ sourceId, venueId }));
  const busyRef = useRef(false);
  const lastSentRef = useRef<number | null>(null);
  const lastCalibrationRef = useRef<number | null>(null);
  const zoneRef = useRef<Polygon>(DEFAULT_ZONE);
  const detectionsRef = useRef<Detection[]>([]);
  const dragRef = useRef<number | null>(null);
  const onObsRef = useRef(onObservation);
  onObsRef.current = onObservation;

  const [source, setSource] = useState<'none' | 'clip' | 'webcam'>('none');
  const [detector, setDetector] = useState<DetectorState>('idle');
  const [detectorError, setDetectorError] = useState<string | null>(null);
  const [zone, setZone] = useState<Polygon>(DEFAULT_ZONE);
  const [editing, setEditing] = useState(false);
  const [manual, setManual] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [aspect, setAspect] = useState(16 / 9);
  zoneRef.current = zone;

  // New ids reset the counter: calibration belongs to one source.
  useEffect(() => {
    counterRef.current = new QueueCounter({ sourceId, venueId });
  }, [sourceId, venueId]);

  const emit = useCallback((obs: QueueCountObservation | null) => {
    if (obs) onObsRef.current(obs);
  }, []);

  const stopSource = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    const v = videoRef.current;
    if (v) {
      v.pause();
      v.srcObject = null;
      v.removeAttribute('src');
      v.load();
    }
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    objectUrlRef.current = null;
    setSource('none');
  }, []);

  const startDetector = useCallback(() => {
    if (workerRef.current) return;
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
    worker.onmessage = (ev: MessageEvent<WorkerOut>) => {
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
        loading = false;
        setDetectorError(msg.message);
        setDetector('failed');
      } else {
        busyRef.current = false;
        detectionsRef.current = msg.detections;
        const now = Date.now();
        const counter = counterRef.current;
        counter.addSample(countInZone(msg.detections, zoneRef.current), now);
        emit(counter.maybeEmit(now));
      }
    };
    worker.onerror = (e) => {
      busyRef.current = false;
      loading = false;
      setDetectorError(e.message || 'Worker failed to start');
      setDetector('failed');
    };
    init();
  }, [emit]);

  // Capture loop: ≤5 fps, skip while the worker is busy, transfer and forget each frame.
  useEffect(() => {
    if (source === 'none' || detector !== 'ready') return;
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const v = videoRef.current;
      const w = workerRef.current;
      if (!v || !w || v.readyState < 2 || v.paused) return;
      const now = performance.now();
      if (!shouldSendFrame({ busy: busyRef.current, lastSentAt: lastSentRef.current, now })) return;
      busyRef.current = true;
      lastSentRef.current = now;
      createImageBitmap(v).then(
        (bitmap) => w.postMessage({ type: 'frame', bitmap, t: now } satisfies WorkerIn, [bitmap]),
        () => {
          busyRef.current = false;
        },
      );
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [source, detector]);

  // Overlay: zone polygon and local-only person boxes.
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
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
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [source]);

  // Refresh badge and sample age once a second.
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Stop tracks when the page is hidden; stop everything on unmount.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') stopSource();
    };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      stopSource();
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, [stopSource]);

  const startWebcam = async () => {
    stopSource();
    startDetector();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      streamRef.current = stream;
      const v = videoRef.current!;
      v.srcObject = stream;
      await v.play();
      setSource('webcam');
    } catch (err) {
      setNote(err instanceof Error ? `Camera unavailable: ${err.message}` : 'Camera unavailable');
    }
  };

  const startClip = async (file: File | undefined) => {
    if (!file) return;
    stopSource();
    startDetector();
    const url = URL.createObjectURL(file);
    objectUrlRef.current = url;
    const v = videoRef.current!;
    v.src = url;
    v.loop = true;
    try {
      await v.play();
      setSource('clip');
    } catch {
      setNote('Could not play this clip');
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
        setNote('Wait 10 s between calibration counts');
        return;
      }
      counter.calibrate(value);
      lastCalibrationRef.current = now;
      setNote(value === 0 ? 'Empty-scene check recorded' : 'Calibration pair recorded');
    } else {
      // Detector unavailable: the staff count is the observation.
      emit(manualObservation({ sourceId, venueId }, value, now));
      setNote('Manual count sent');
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

  return (
    <section className="vc-card" aria-label="Camera queue counter">
      <header className="vc-head">
        <div>
          <h3 className="vc-title">Queue camera</h3>
          <p className="vc-sub">On-device count. Frames and boxes stay on this device.</p>
        </div>
        <span className={`vc-badge ${live ? (q.quality === 'good' ? 'is-ok' : 'is-weak') : 'is-off'}`}>
          {live ? (q.quality === 'good' ? 'OK' : 'Weak') : detector === 'failed' ? 'Manual' : 'Off'}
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
        {source === 'none' && <div className="vc-empty">Pick a test clip or start the camera</div>}
      </div>

      <div className="vc-row">
        <label className="vc-btn">
          Test clip
          <input type="file" accept="video/*" hidden onChange={(e) => {
              void startClip(e.target.files?.[0]);
              e.target.value = '';
            }} />
        </label>
        <button type="button" className="vc-btn" onClick={startWebcam}>
          Use camera
        </button>
        {source !== 'none' && (
          <button type="button" className="vc-btn" onClick={stopSource}>
            Stop
          </button>
        )}
        <button type="button" className={`vc-btn${editing ? ' is-on' : ''}`} onClick={() => setEditing((v) => !v)}>
          {editing ? 'Done' : 'Edit zone'}
        </button>
        {editing && (
          <button type="button" className="vc-btn" onClick={() => setZone([])}>
            Clear zone
          </button>
        )}
      </div>
      {editing && <p className="vc-hint">Tap to add corners. Drag a corner to move it. Count uses each person's feet.</p>}

      <dl className="vc-stats">
        <div>
          <dt>In queue</dt>
          <dd className="vc-num">{live && med !== null ? Math.round(med) : '–'}</dd>
        </div>
        <div>
          <dt>Error</dt>
          <dd>{err === null ? 'Uncalibrated' : `${Math.round(err * 100)}%`}</dd>
        </div>
        <div>
          <dt>Empty-scene FP</dt>
          <dd>{counter.stats.emptySceneChecks ? counter.stats.emptySceneFalsePositives : '–'}</dd>
        </div>
        <div>
          <dt>Sample age</dt>
          <dd>{age === null ? '–' : `${age} s`}</dd>
        </div>
      </dl>
      {live && q.reasons.length > 0 && <p className="vc-hint">Weak: {q.reasons.join(', ').replace(/_/g, ' ')}</p>}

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
          placeholder="Manual count"
          value={manual}
          onChange={(e) => setManual(e.target.value)}
          aria-label="Manual queue count"
        />
        <button type="submit" className="vc-btn is-primary" disabled={manual === ''}>
          {live ? 'Calibrate' : 'Send count'}
        </button>
        {live && (
          <button type="button" className="vc-btn" onClick={() => submitManual(0)}>
            Zone empty
          </button>
        )}
      </form>

      {detector === 'loading' && <p className="vc-hint">Loading detector…</p>}
      {detector === 'failed' && (
        <p className="vc-hint">Detector could not load ({detectorError}). Manual counts are sent instead.</p>
      )}
      {note && <p className="vc-hint">{note}</p>}
    </section>
  );
}

export default VisionCounter;
