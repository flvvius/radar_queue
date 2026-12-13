import { useCallback, useEffect, useRef, useState } from 'react';
import wasmLoader from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinary from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import wasmModuleLoader from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url';
import wasmModuleBinary from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url';
import {
  aggregateError,
  shouldSendFrame,
  type Detection,
  type Polygon,
  type QueueCountObservation,
  type WeakReason,
} from './count-core';
import type { WorkerIn, WorkerOut } from './detector.worker';
import { DEMO_FOOTAGE_LABEL, STAFF_DEMO_CLIPS, demoClipActionLabel, demoClipUrl, type DemoClip } from './demo-clips';
import {
  VisionTelemetryIsolator,
  activeReferenceAt,
  classifyDetectionsInZone,
  clonePolygon,
  formatClipTime,
  isFullFrameZone,
  polygonsEqual,
  type FrameTicket,
} from './fixed-queue';
import { DemoTape } from '@/components/DemoTape';
import './vision.css';

/** Bundled same-origin model only; the dedicated vision worker stays offline. */
const MODEL_URLS = [`${import.meta.env.BASE_URL}vision/efficientdet_lite0.tflite`];

/** Frames sent to the CPU detector are downscaled to this width (detections are normalized). */
const DETECT_MAX_WIDTH = 640;

function frameBitmap(v: HTMLVideoElement): Promise<ImageBitmap> {
  if (v.videoWidth <= DETECT_MAX_WIDTH) return createImageBitmap(v);
  const resizeHeight = Math.max(1, Math.round((v.videoHeight * DETECT_MAX_WIDTH) / v.videoWidth));
  // Browsers without resize options fall back to the full frame.
  return createImageBitmap(v, { resizeWidth: DETECT_MAX_WIDTH, resizeHeight, resizeQuality: 'low' }).catch(() =>
    createImageBitmap(v),
  );
}

const DEFAULT_ZONE: Polygon = [
  { x: 0.25, y: 0.35 },
  { x: 0.75, y: 0.35 },
  { x: 0.75, y: 0.95 },
  { x: 0.25, y: 0.95 },
];

const WEAK_REASON_RO: Record<WeakReason, string> = {
  uncalibrated: 'camera nu e calibrată încă',
  stale: 'citire veche',
  high_error: 'abatere mare',
  obstructed: 'vedere blocată sau detecții în zona goală',
  no_samples: 'nicio citire',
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
  onInvalidate?: () => void;
  /** Optional override for bundled staff demo clips (defaults to STAFF_DEMO_CLIPS). */
  clips?: readonly DemoClip[];
  /**
   * Inside the staff counter: the host shows the title, privacy note and the one manual-count form,
   * so this hides its own title/subtitle and keeps the number box only for calibration.
   */
  embedded?: boolean;
};

type DetectorState = 'idle' | 'loading' | 'ready' | 'failed';
type CaptureSource = 'none' | 'clip' | 'webcam';

export function VisionCounter({ venueId, sourceId, onObservation, onInvalidate, clips = STAFF_DEMO_CLIPS, embedded = false }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const clipInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const isolatorRef = useRef(new VisionTelemetryIsolator({ sourceId, venueId }));
  const idsRef = useRef({ sourceId, venueId });
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const pendingTicketRef = useRef<(FrameTicket & { capturedAt: number }) | null>(null);
  const lastSentRef = useRef<number | null>(null);
  const zoneRef = useRef<Polygon>(DEFAULT_ZONE);
  const savedLiveZoneRef = useRef<Polygon | null>(null);
  const demoClipRef = useRef<DemoClip | null>(null);
  const detectionsRef = useRef<Detection[]>([]);
  const dragRef = useRef<number | null>(null);
  const dragPointRef = useRef<{ x: number; y: number } | null>(null);
  const dragRafRef = useRef(0);
  const renderRef = useRef<() => void>(() => {});
  const drawRafRef = useRef(0);
  const canvasSizeRef = useRef<{ width: number; height: number } | null>(null);
  const onObsRef = useRef(onObservation);
  onObsRef.current = onObservation;
  const invalidateRef = useRef(onInvalidate);
  invalidateRef.current = onInvalidate;
  const [dense, setDense] = useState(false);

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
  const [clipPaused, setClipPaused] = useState(false);
  const [clipEnded, setClipEnded] = useState(false);
  const [clipTimeSec, setClipTimeSec] = useState(0);
  const [clipDurationSec, setClipDurationSec] = useState<number | null>(null);
  const [outsideCount, setOutsideCount] = useState<number | null>(null);
  zoneRef.current = zone;

  const emit = useCallback((obs: QueueCountObservation | null) => {
    // Recorded footage (including local test files) is never a live observation.
    const mode = isolatorRef.current.mode;
    if (obs && (mode === 'webcam' || mode === 'none')) onObsRef.current(obs);
  }, []);

  const resetMeasurement = () => {
    isolatorRef.current.resetMeasurement();
    invalidateRef.current?.();
    detectionsRef.current = [];
    setOutsideCount(null);
    setManual('');
    setNote(null);
  };

  const requestDraw = useCallback(() => {
    if (drawRafRef.current) return;
    drawRafRef.current = requestAnimationFrame(() => {
      drawRafRef.current = 0;
      renderRef.current();
    });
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
    pendingTicketRef.current = null;
    lastSentRef.current = null;
    detectionsRef.current = [];
    if (resetState && mountedRef.current) {
      setDetector('idle');
      setDetectorError(null);
      setOutsideCount(null);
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
      v.loop = false;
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
    demoClipRef.current = null;
    if (mountedRef.current) {
      invalidateRef.current?.();
      setManual('');
      setSource('none');
      setStarting('none');
      setDemoClip(null);
      setClipPaused(false);
      setClipEnded(false);
      setClipTimeSec(0);
      setClipDurationSec(null);
      setOutsideCount(null);
    }
  }, []);

  const stopSource = useCallback(
    (opts?: { keepSavedZone?: boolean }) => {
      isolatorRef.current.stopSession();
      stopMedia();
      stopWorker(true);
      if (!opts?.keepSavedZone && savedLiveZoneRef.current) {
        const restored = savedLiveZoneRef.current;
        savedLiveZoneRef.current = null;
        if (mountedRef.current) {
          setZone(restored);
          setEditing(false);
        }
      }
    },
    [stopMedia, stopWorker],
  );

  // New ids reset both counters and stop any active or pending capture: calibration belongs to one source.
  useEffect(() => {
    const changed = idsRef.current.sourceId !== sourceId || idsRef.current.venueId !== venueId;
    idsRef.current = { sourceId, venueId };
    if (!changed) return;
    stopSource();
    isolatorRef.current.resetIds({ sourceId, venueId });
    setNote(null);
  }, [sourceId, venueId, stopSource]);

  const startDetector = useCallback(
    (token: number) => {
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) return;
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
        isolatorRef.current.stopSession();
        stopMedia();
        stopWorker(false);
        if (savedLiveZoneRef.current) {
          const restored = savedLiveZoneRef.current;
          savedLiveZoneRef.current = null;
          if (mountedRef.current) setZone(restored);
        }
        if (!mountedRef.current) return;
        setDetectorError(message);
        setDetector('failed');
      };
      worker.onmessage = (ev: MessageEvent<WorkerOut>) => {
        if (workerRef.current !== worker || isolatorRef.current.sessionToken !== token || !mountedRef.current) return;
        const msg = ev.data;
        if (msg.type === 'ready') {
          loading = false;
          setDetector('ready');
        } else if (msg.type === 'error') {
          busyRef.current = false;
          pendingTicketRef.current = null;
          if (!loading) {
            failDetector(msg.message);
            return;
          }
          if (modelIndex < MODEL_URLS.length - 1) {
            modelIndex++;
            init();
            return;
          }
          failDetector(msg.message);
        } else {
          busyRef.current = false;
          const ticket = pendingTicketRef.current;
          pendingTicketRef.current = null;
          if (!ticket) return;
          const res = isolatorRef.current.recordDetection(ticket, msg.detections, zoneRef.current, ticket.capturedAt);
          if (res.ignored) return; // late detection from before stop, replay, seek or source switch
          detectionsRef.current = msg.detections;
          requestDraw();
          setOutsideCount(res.outsideZone);
          setTick((n) => n + 1);
          if (!res.isDemo && res.observation) {
            emit(res.observation);
          }
        }
      };
      worker.onerror = (e) => {
        if (workerRef.current !== worker || isolatorRef.current.sessionToken !== token || !mountedRef.current) return;
        busyRef.current = false;
        pendingTicketRef.current = null;
        failDetector(e.message || 'Worker-ul de detecție nu a pornit');
      };
      init();
    },
    [emit, stopMedia, stopWorker, requestDraw],
  );

  // Capture loop: ≤5 fps, skip while the worker is busy, transfer and forget each frame.
  useEffect(() => {
    if (source === 'none' || detector !== 'ready' || editing) return;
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
      const issued = isolatorRef.current.issueFrameTicket();
      if (!issued) return;
      const ticket = { ...issued, capturedAt: Date.now() };
      busyRef.current = true;
      lastSentRef.current = now;
      pendingTicketRef.current = ticket;
      frameBitmap(v).then(
        (bitmap) => {
          if (cancelled || workerRef.current !== w || !isolatorRef.current.isTicketCurrent(ticket)) {
            bitmap.close();
            if (workerRef.current === w) {
              busyRef.current = false;
              if (pendingTicketRef.current === ticket) pendingTicketRef.current = null;
            }
            return;
          }
          try {
            w.postMessage({ type: 'frame', bitmap, t: now, dense } satisfies WorkerIn, [bitmap]);
          } catch {
            bitmap.close();
            if (workerRef.current === w) {
              busyRef.current = false;
              if (pendingTicketRef.current === ticket) pendingTicketRef.current = null;
            }
          }
        },
        () => {
          if (workerRef.current === w) {
            busyRef.current = false;
            if (pendingTicketRef.current === ticket) pendingTicketRef.current = null;
          }
        },
      );
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [source, detector, dense, editing]);

  // Overlay: zone polygon and local-only person boxes (green inside zone, dashed excluded outside).
  // Drawn once per change (detections ≤5 fps, zone, resize, render), never in a 60 Hz loop.
  renderRef.current = () => {
    const c = canvasRef.current;
    if (!c) return;
    const rect = canvasSizeRef.current ?? c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(rect.width * dpr)) c.width = Math.round(rect.width * dpr);
    if (c.height !== Math.round(rect.height * dpr)) c.height = Math.round(rect.height * dpr);
    const g = c.getContext('2d');
    if (!g) return;
    const W = c.width;
    const H = c.height;
    g.clearRect(0, 0, W, H);
    const z = zoneRef.current;
    const fullFrame = isFullFrameZone(z);
    if (z.length) {
      g.save();
      g.beginPath();
      z.forEach((p, i) => (i ? g.lineTo(p.x * W, p.y * H) : g.moveTo(p.x * W, p.y * H)));
      g.closePath();
      g.fillStyle = 'rgba(10,132,255,0.14)';
      g.fill();
      g.lineWidth = 3.5 * dpr;
      g.strokeStyle = 'rgba(0,0,0,0.55)';
      g.stroke();
      g.lineWidth = 2 * dpr;
      g.strokeStyle = '#0A84FF';
      g.stroke();
      if (!fullFrame || editing) {
        for (const p of z) {
          g.beginPath();
          g.arc(p.x * W, p.y * H, (editing ? 5.5 : 3.5) * dpr, 0, Math.PI * 2);
          g.fillStyle = '#FFFFFF';
          g.fill();
          g.lineWidth = 1.5 * dpr;
          g.strokeStyle = '#0A84FF';
          g.stroke();
        }
      }
      g.restore();
    }
    if (source !== 'none') {
      const { classified } = classifyDetectionsInZone(detectionsRef.current, z);
      for (const item of classified) {
        const { detection: d, inZone, foot } = item;
        g.save();
        if (inZone) {
          g.lineWidth = 1.8 * dpr;
          g.strokeStyle = 'rgba(48,209,88,0.95)';
          g.strokeRect(d.x * W, d.y * H, d.width * W, d.height * H);
          g.beginPath();
          g.arc(foot.x * W, foot.y * H, 3.5 * dpr, 0, Math.PI * 2);
          g.fillStyle = '#30D158';
          g.fill();
        } else {
          g.setLineDash([5 * dpr, 4 * dpr]);
          g.lineWidth = 2.6 * dpr;
          g.strokeStyle = 'rgba(0,0,0,0.45)';
          g.strokeRect(d.x * W, d.y * H, d.width * W, d.height * H);
          g.lineWidth = 1.5 * dpr;
          g.strokeStyle = 'rgba(255,255,255,0.85)';
          g.strokeRect(d.x * W, d.y * H, d.width * W, d.height * H);
          g.setLineDash([]);
          g.beginPath();
          g.arc(foot.x * W, foot.y * H, 3.5 * dpr, 0, Math.PI * 2);
          g.fillStyle = 'rgba(0,0,0,0.45)';
          g.fill();
          g.lineWidth = 1.5 * dpr;
          g.strokeStyle = 'rgba(255,255,255,0.85)';
          g.stroke();
        }
        g.restore();
      }
    }
  };
  useEffect(() => {
    requestDraw();
  });
  useEffect(() => {
    const c = canvasRef.current;
    const onResize = () => {
      canvasSizeRef.current = null;
      requestDraw();
    };
    window.addEventListener('resize', onResize);
    let ro: ResizeObserver | null = null;
    if (c && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const r = entries[0]?.contentRect;
        canvasSizeRef.current = r ? { width: r.width, height: r.height } : null;
        requestDraw();
      });
      ro.observe(c);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
      cancelAnimationFrame(drawRafRef.current);
      drawRafRef.current = 0;
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
    };
  }, [requestDraw]);

  // Refresh badge and sample age once a second while active or after live samples exist.
  useEffect(() => {
    if (source === 'none' && isolatorRef.current.liveCounter.lastSampleAt === null) return;
    const id = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [source]);

  // Stop tracks and worker when the page is hidden; stop everything on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const onHide = () => {
      if (document.visibilityState !== 'hidden') return;
      const wasActive = isolatorRef.current.mode === 'webcam';
      stopSource();
      if (wasActive && mountedRef.current) setNote('Camera s-a oprit când ai ieșit din pagină. Pornește-o din nou.');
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
    const token = isolatorRef.current.beginSession('webcam');
    if (mountedRef.current) {
      setNote(null);
      setStarting('webcam');
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      if (mountedRef.current && isolatorRef.current.sessionToken === token) {
        isolatorRef.current.stopSession();
        setStarting('none');
        setNote(
          window.isSecureContext
            ? 'Camera nu este disponibilă în acest browser.'
            : 'Camera merge doar pe o adresă HTTPS. Deschide pagina prin https://.',
        );
      }
      return;
    }

    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) {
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
            if (!mountedRef.current || isolatorRef.current.sessionToken !== token) return;
            stopSource();
            setNote('Fluxul camerei s-a oprit.');
          },
          { once: true },
        );
      }
      v.srcObject = stream;
      await v.play();
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) {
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
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) return;
      stopSource();
      // Romanian per error kind; the browser's own message is English and technical.
      const name = err instanceof DOMException ? err.name : '';
      setNote(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? 'Acces la cameră refuzat. Permite camera din setările browserului sau numără manual.'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? 'Nu am găsit nicio cameră pe acest telefon. Numără manual.'
            : name === 'NotReadableError'
              ? 'Camera e ocupată de altă aplicație. Închide-o și reîncearcă.'
              : 'Camera nu a pornit. Reîncearcă sau numără manual.',
      );
    }
  };

  const startClip = async (file: File | undefined, demo: DemoClip | null = null) => {
    if (!file && !demo) return;
    const isDemo = demo !== null;
    // Save live zone only when entering demo mode from a non-demo state.
    if (isDemo && demoClipRef.current === null && savedLiveZoneRef.current === null) {
      savedLiveZoneRef.current = clonePolygon(zoneRef.current);
    }
    stopSource({ keepSavedZone: isDemo });
    const token = isolatorRef.current.beginSession(isDemo ? 'demo' : 'user_clip');
    demoClipRef.current = demo;
    if (mountedRef.current) {
      setNote(null);
      setStarting('clip');
      setDemoClip(demo);
      setClipPaused(false);
      setClipEnded(false);
      setClipTimeSec(0);
      setClipDurationSec(null);
      setOutsideCount(null);
      setEditing(false);
      if (demo) setZone(clonePolygon(demo.zone));
    }

    // Bundled demo clips are same-origin static files; user clips stay in a local object URL.
    const url = file ? URL.createObjectURL(file) : demoClipUrl(demo as DemoClip);
    const revoke = () => {
      if (file) URL.revokeObjectURL(url);
    };
    const v = videoRef.current;
    if (!v || !mountedRef.current || isolatorRef.current.sessionToken !== token) {
      revoke();
      return;
    }
    if (file) objectUrlRef.current = url;
    v.src = url;
    v.loop = demo?.cameraMode !== 'fixed';
    v.currentTime = 0;
    try {
      await v.play();
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) {
        if (objectUrlRef.current === url) objectUrlRef.current = null;
        revoke();
        if (v.getAttribute('src') === url || v.src === url) {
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
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) return;
      stopSource();
      setNote('Nu s-a putut reda acest clip.');
    }
  };

  const replayClip = async (atSec = 0) => {
    const v = videoRef.current;
    if (!v || source !== 'clip') return;
    const token = isolatorRef.current.sessionToken;
    isolatorRef.current.replay();
    detectionsRef.current = [];
    setOutsideCount(null);
    setClipEnded(false);
    setClipPaused(false);
    setClipTimeSec(atSec);
    setNote(null);
    try {
      v.currentTime = atSec;
      await v.play();
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) return;
      if (!workerRef.current && detector !== 'loading') {
        startDetector(token);
      }
    } catch {
      if (!mountedRef.current || isolatorRef.current.sessionToken !== token) return;
      setNote('Nu s-a putut relua redarea clipului.');
    }
  };

  const togglePauseClip = () => {
    const v = videoRef.current;
    if (!v || source !== 'clip') return;
    if (v.ended) {
      void replayClip(0);
      return;
    }
    if (v.paused) {
      const token = isolatorRef.current.sessionToken;
      void v.play().catch(() => {
        if (mountedRef.current && isolatorRef.current.sessionToken === token) {
          setNote('Nu s-a putut continua redarea clipului.');
        }
      });
    } else {
      v.pause();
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
  // One zone update per animation frame while dragging, not one per pointer event.
  const flushDrag = () => {
    dragRafRef.current = 0;
    const i = dragRef.current;
    const p = dragPointRef.current;
    dragPointRef.current = null;
    if (i === null || !p) return;
    setZone((z) => z.map((q, j) => (j === i ? p : q)));
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragRef.current === null) return;
    dragPointRef.current = toNorm(e);
    if (!dragRafRef.current) dragRafRef.current = requestAnimationFrame(flushDrag);
  };
  const onPointerUp = () => {
    if (dragRafRef.current) {
      cancelAnimationFrame(dragRafRef.current);
      flushDrag();
    }
    dragRef.current = null;
  };

  // «Oprește» disappears with the source it stops: keep keyboard focus in the counter.
  const cardRef = useRef<HTMLElement>(null);
  const stopAndKeepFocus = () => {
    stopSource();
    requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body) cardRef.current?.focus({ preventScroll: true });
    });
  };

  const submitManual = (raw: number) => {
    const value = Math.round(raw);
    // Same cap as the server (QUEUE_COUNT_MAX = 400).
    if (!Number.isFinite(value) || value < 0 || value > 400) {
      setNote('Cifra trebuie să fie între 0 și 400.');
      return;
    }
    const now = Date.now();
    const outcome = isolatorRef.current.recordManual(value, now, detector === 'ready');
    if (outcome.kind === 'blocked_demo') {
      setNote('În modul demo cifrele nu se trimit. Oprește clipul demo pentru a trimite o cifră live.');
      return;
    }
    if (outcome.kind === 'throttled') {
      setNote('Așteaptă 10 s între calibrări.');
      return;
    }
    if (outcome.kind === 'calibrated') {
      if (isolatorRef.current.liveCounter.quality(now).quality === 'weak') invalidateRef.current?.();
      setNote(outcome.emptyScene ? 'Verificare pentru zonă goală înregistrată.' : 'Calibrare înregistrată.');
    } else {
      emit(outcome.observation);
      setNote('Cifră manuală pregătită; apasă Trimite mai jos.');
    }
    setManual('');
  };

  const now = Date.now();
  const isDemoMode = demoClip !== null;
  const counter = isDemoMode ? isolatorRef.current.demoCounter : isolatorRef.current.liveCounter;
  const med = counter.currentMedian();
  const q = isolatorRef.current.liveCounter.quality(now);
  const err = aggregateError(isolatorRef.current.liveCounter.stats);
  const age = counter.lastSampleAt === null ? null : Math.round((now - counter.lastSampleAt) / 1000);
  const live = source !== 'none' && detector === 'ready';
  const activeOrStarting = source !== 'none' || starting !== 'none';
  const isFixedDemo = demoClip?.cameraMode === 'fixed';
  const fixedZoneModified = isFixedDemo && demoClip ? !polygonsEqual(zone, demoClip.zone) : false;
  const hasSubZone = !isFullFrameZone(zone);
  const refState = demoClip?.referenceCounts ? activeReferenceAt(demoClip.referenceCounts, clipTimeSec) : { active: null, next: null };

  const sourcePicker = (
    <>
      <DemoTape inline label="clipuri" className="vc-tape">
        {clips.map((clip) => (
          <button
            key={clip.id}
            type="button"
            className={`vc-btn${demoClip?.id === clip.id ? ' is-on' : ''}`}
            aria-pressed={demoClip?.id === clip.id}
            onClick={() => void startClip(undefined, clip)}
          >
            {demoClipActionLabel(clip)}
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
    </>
  );

  const zoneControls = (
    <>
      <button type="button" className={`vc-btn${dense ? ' is-on' : ''}`} aria-pressed={dense}
        onClick={() => { resetMeasurement(); setDense(!dense); }}>
        Mulțime densă · {dense ? 'activ' : 'oprit'}
      </button>
      <button
        type="button"
        className={`vc-btn${editing ? ' is-on' : ''}`}
        disabled={editing && zone.length < 3}
        onClick={() => { resetMeasurement(); setEditing((v) => !v); }}
      >
        {editing ? (zone.length < 3 ? `Adaugă ${3 - zone.length} ${zone.length === 2 ? 'colț' : 'colțuri'}` : 'Gata') : 'Editează zona'}
      </button>
      {editing && (
        <button type="button" className="vc-btn" onClick={() => setZone([])}>
          Șterge zona
        </button>
      )}
      {fixedZoneModified && demoClip && (
        <button type="button" className="vc-btn" onClick={() => { resetMeasurement(); setZone(clonePolygon(demoClip.zone)); }}>
          Resetează zona fixă
        </button>
      )}
    </>
  );

  return (
    <section ref={cardRef} tabIndex={-1} className="vc-card" aria-label="Numărător coadă cu cameră" style={{ outline: 'none' }}>
      {/* Demo mode: the one demo warning is the tag on the video. */}
      {(!embedded || !isDemoMode) && (
        <header className="vc-head">
          {!embedded && (
            <div>
              <h3 className="vc-title">Cameră coadă</h3>
              <p className="vc-sub">Numărare pe dispozitiv. Cadrele și chenarele rămân doar aici.</p>
            </div>
          )}
          {!isDemoMode && (
            <span className={`vc-badge ${live ? (q.quality === 'good' ? 'is-ok' : 'is-weak') : 'is-off'}`}>
              {live ? (q.quality === 'good' ? 'Semnal bun' : 'Semnal slab') : detector === 'failed' ? 'Manual' : 'Camera oprită'}
            </span>
          )}
        </header>
      )}

      {/* Width capped so the stage keeps the video's aspect under max-height (no stretched feed, overlay stays aligned). */}
      <div
        className={`vc-stage${isDemoMode ? ' is-demo-active' : ''}`}
        style={{ aspectRatio: String(aspect), maxWidth: `calc(60vh * ${aspect})` }}
      >
        <video
          ref={videoRef}
          className="vc-video"
          muted
          playsInline
          preload="metadata"
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight);
            if (Number.isFinite(v.duration) && v.duration > 0) setClipDurationSec(v.duration);
          }}
          onTimeUpdate={(e) => {
            if (source === 'clip') setClipTimeSec(e.currentTarget.currentTime);
          }}
          onPlay={() => {
            setClipPaused(false);
            setClipEnded(false);
          }}
          onPause={(e) => {
            if (!e.currentTarget.ended) setClipPaused(true);
          }}
          onEnded={(e) => {
            const v = e.currentTarget;
            setClipEnded(true);
            setClipPaused(false);
            if (Number.isFinite(v.duration) && v.duration > 0) setClipTimeSec(v.duration);
          }}
          onError={() => {
            if (isolatorRef.current.mode !== 'none' && (source === 'clip' || starting === 'clip')) {
              stopSource();
              setNote('Nu s-a putut reda acest clip.');
            }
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
                : 'Alege un exemplu demo, un clip de test sau pornește camera'}
          </div>
        )}
      </div>

      {isDemoMode && demoClip ? (
        <>
          {/* Compact playback controls and core stats sit right under the video on mobile. */}
          <DemoTape label="redare" className="vc-demo-panel">
            <div className="vc-demo-head">
              <strong>{demoClip.label}</strong>
              <span className="vc-demo-status" role="status" aria-live="polite">
                {starting === 'clip'
                  ? 'Se încarcă…'
                  : clipEnded
                    ? 'Terminat'
                    : clipPaused
                      ? 'În pauză'
                      : 'Rulează'}
              </span>
            </div>
            <div className="vc-row vc-demo-actions">
              {source === 'clip' && !clipEnded && (
                <button type="button" className="vc-btn" onClick={togglePauseClip}>
                  {clipPaused ? 'Continuă' : 'Pauză'}
                </button>
              )}
              {source === 'clip' && (
                <button
                  type="button"
                  className={`vc-btn${clipEnded ? ' is-primary' : ''}`}
                  onClick={() => void replayClip(0)}
                >
                  {clipEnded ? 'Reia clipul' : 'Reia'}
                </button>
              )}
              <button type="button" className="vc-btn" onClick={stopAndKeepFocus}>
                Oprește
              </button>
            </div>
            <dl className="vc-stats vc-demo-stats">
              <div>
                <dt>În zonă</dt>
                <dd className="vc-num">{live && med !== null ? Math.round(med) : '–'}</dd>
              </div>
              <div>
                <dt>Excluși</dt>
                <dd>{live && outsideCount !== null ? outsideCount : '–'}</dd>
              </div>
              <div>
                <dt>Ref. aprox.</dt>
                <dd>{refState.active ? refState.active.inQueueApprox : demoClip.manualCount}</dd>
              </div>
              <div>
                <dt>Timp</dt>
                <dd>
                  {formatClipTime(clipTimeSec, isFixedDemo)}
                  {clipDurationSec !== null ? ` / ${formatClipTime(clipDurationSec, isFixedDemo)}` : ''}
                </dd>
              </div>
            </dl>
            {detector === 'loading' && <p className="vc-hint">Se încarcă detectorul…</p>}
          </DemoTape>

          {source !== 'none' && hasSubZone && (
            <div className="vc-legend" aria-label="Legendă chenare locale">
              <span className="vc-legend-item">
                <span className="vc-swatch is-in" aria-hidden="true" />
                În zona fixă (numărat)
              </span>
              <span className="vc-legend-item">
                <span className="vc-swatch is-out" aria-hidden="true" />
                În afara zonei (excluși)
              </span>
            </div>
          )}

          {demoClip.referenceCounts && demoClip.referenceCounts.length > 0 && (
            <div className="vc-refs">
              <p className="vc-refs-title">Repere manuale (aprox., ocluzie · fără pretenție de acuratețe)</p>
              <div className="vc-refs-grid" role="group" aria-label="Repere manuale pe secunde">
                {demoClip.referenceCounts.map((pt) => {
                  const isActive = refState.active?.atSec === pt.atSec;
                  return (
                    <button
                      key={pt.atSec}
                      type="button"
                      className={`vc-ref-btn${isActive ? ' is-active' : ''}`}
                      aria-pressed={isActive}
                      onClick={() => void replayClip(pt.atSec)}
                    >
                      <span className="vc-ref-top">
                        <span className="vc-ref-time">{formatClipTime(pt.atSec, true)}</span>
                        <span className="vc-ref-count">{pt.inQueueApprox} în zonă</span>
                      </span>
                      <span className="vc-ref-meta">{pt.outsideSummary}</span>
                    </button>
                  );
                })}
              </div>
              {refState.active && <p className="vc-hint">{refState.active.note}</p>}
            </div>
          )}

          <div className="vc-demo-meta">
            {demoClip.zoneNote && <p className="vc-hint">{demoClip.zoneNote}</p>}
            <p className="vc-hint">
              Sursă: {demoClip.credit} · {demoClip.licence}
              {!demoClip.referenceCounts?.length && ` · numărat manual: ${demoClip.manualCount} persoane vizibile`}.
            </p>
          </div>

          <div className="vc-sources">
            <div className="vc-row">{zoneControls}</div>
            {editing && (
              <p className="vc-hint">Atinge pentru a adăuga colțuri. Trage un colț ca să îl muți. Numărarea folosește baza picioarelor fiecărei persoane.</p>
            )}
            <p className="vc-sources-label">Alte surse</p>
            <div className="vc-row">{sourcePicker}</div>
          </div>
        </>
      ) : (
        <>
          {source !== 'none' && hasSubZone && (
            <div className="vc-legend" aria-label="Legendă chenare locale">
              <span className="vc-legend-item">
                <span className="vc-swatch is-in" aria-hidden="true" />
                În zona fixă (numărat)
              </span>
              <span className="vc-legend-item">
                <span className="vc-swatch is-out" aria-hidden="true" />
                În afara zonei (excluși)
              </span>
            </div>
          )}

          <div className="vc-row">
            {sourcePicker}
            {activeOrStarting && (
              <button type="button" className="vc-btn" onClick={stopAndKeepFocus}>
                Oprește
              </button>
            )}
            {zoneControls}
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
              <dt>Abatere</dt>
              <dd>{err === null ? 'Camera nu e calibrată încă' : `${Math.round(err * 100)}%`}</dd>
            </div>
            <div>
              <dt>Numărat greșit (nu e nimeni)</dt>
              <dd>{isolatorRef.current.liveCounter.stats.emptySceneChecks ? isolatorRef.current.liveCounter.stats.emptySceneFalsePositives : '–'}</dd>
            </div>
            <div>
              <dt>Ultima citire</dt>
              <dd>{age === null ? '–' : `acum ${age} s`}</dd>
            </div>
          </dl>
          {live && q.reasons.length > 0 && (
            <p className="vc-hint">Semnal slab: {q.reasons.map((r) => WEAK_REASON_RO[r]).join(', ')}</p>
          )}
          {source === 'clip' && <p className="vc-hint">Clip de test · cifrele rămân pe dispozitiv.</p>}
          {live && !editing && (
            <div className="vc-row">
              <span className="vc-hint">Verificări: {counter.stats.pairs} cu persoane, {counter.stats.emptySceneChecks} fără. Compară la 10 s.</span>
              <button type="button" className="vc-btn" onClick={() => {
                resetMeasurement();
                if (!counter.obstructed) isolatorRef.current.liveCounter.obstructed = true;
              }}>
                {counter.obstructed ? 'Reia calibrarea' : 'Vedere blocată'}
              </button>
              <a className="vc-btn" download={`camera-${venueId}.json`}
                href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify({
                  venueId, source, zone, dense, stats: counter.stats, aggregateError: err, at: now,
                }))}`}>Descarcă zona și verificările</a>
            </div>
          )}

          {(!embedded || live) && (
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
            <button type="submit" className="vc-btn is-primary" disabled={manual === '' || (live && med === null)}>
              {live ? 'Calibrează' : 'Trimite cifra'}
            </button>
            {live && (
              <button type="button" className="vc-btn" disabled={med === null} onClick={() => submitManual(0)}>
                Zonă goală
              </button>
            )}
          </form>
          )}

          {detector === 'loading' && <p className="vc-hint">Se încarcă detectorul…</p>}
        </>
      )}

      {dense && <p className="vc-hint">Analiza pe porțiuni e mai lentă. Persoanele suprapuse pot lipsi. Verifică numărul manual.</p>}
      {detector === 'failed' && (
        <p className="vc-hint">Detectorul nu s-a putut încărca ({detectorError}). Folosește numărarea manuală.</p>
      )}
      <p className={note ? 'vc-hint' : undefined} role="status" aria-live="polite">
        {note}
      </p>
    </section>
  );
}

export default VisionCounter;
