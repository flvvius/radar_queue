/**
 * Optional on-device crowd counting helpers using MediaPipe Tasks Vision.
 *
 * Adapted from the lazy MediaPipe EfficientDet-Lite0 pattern:
 * - Never imported or downloaded until an explicit operator action (photo or webcam).
 * - Processes frames strictly locally on an HTMLCanvasElement; images never leave the device.
 * - Posts only aggregate integer queue counts to same-origin POST /api/ops/observations.
 */

export const MEDIAPIPE_VISION_BASE =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304';

export const MEDIAPIPE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite';

export const MAX_FRAME_EDGE_PX = 768;
export const ROLLING_MEDIAN_WINDOW = 5;
export const WEBCAM_POLL_INTERVAL_MS = 450;

export type ObservationSource = 'camera' | 'manual';

export interface QueueObservationPayload {
  venueId: string;
  kind: 'queue_count';
  value: number;
  source: ObservationSource;
  observedAtMs: number;
  eventId: string;
}

export interface ObservationResponse {
  ok: boolean;
  error?: string;
}

export interface PersonBoundingBox {
  originX: number;
  originY: number;
  width: number;
  height: number;
}

export interface PersonDetection {
  boundingBox?: PersonBoundingBox;
}

export interface PersonDetectorInstance {
  detect(image: HTMLCanvasElement): { detections: PersonDetection[] };
}

interface MediaPipeVisionModule {
  FilesetResolver: {
    forVisionTasks(wasmPath: string): Promise<unknown>;
  };
  ObjectDetector: {
    createFromOptions(
      vision: unknown,
      options: {
        baseOptions: { modelAssetPath: string };
        runningMode: 'IMAGE';
        scoreThreshold: number;
        categoryAllowlist: string[];
      },
    ): Promise<PersonDetectorInstance>;
  };
}

let modelPromise: Promise<PersonDetectorInstance> | null = null;
let modelLoaded = false;

export function isDetectorLoaded(): boolean {
  return modelLoaded;
}

/** Bundled model (public/vision) so a prepared venue device works offline; Google URL is the fallback. */
export const LOCAL_MODEL_URL = `${import.meta.env?.BASE_URL ?? '/'}vision/efficientdet_lite0.tflite`;

async function createDetector(): Promise<PersonDetectorInstance> {
  // Prefer the pinned local package + WASM (offline-capable, cached by the service worker);
  // fall back to the CDN bundle if the local load fails.
  let mod: MediaPipeVisionModule;
  let wasm: unknown;
  try {
    const [pkg, loader, binary] = await Promise.all([
      import('@mediapipe/tasks-vision'),
      import('@mediapipe/tasks-vision/vision_wasm_internal.js?url'),
      import('@mediapipe/tasks-vision/vision_wasm_internal.wasm?url'),
    ]);
    mod = pkg as unknown as MediaPipeVisionModule;
    wasm = { wasmLoaderPath: loader.default, wasmBinaryPath: binary.default };
  } catch {
    const bundleUrl: string = `${MEDIAPIPE_VISION_BASE}/vision_bundle.mjs`;
    mod = (await import(/* @vite-ignore */ bundleUrl)) as MediaPipeVisionModule;
    wasm = await mod.FilesetResolver.forVisionTasks(`${MEDIAPIPE_VISION_BASE}/wasm`);
  }
  const modelUrl = await fetch(LOCAL_MODEL_URL, { method: 'HEAD' })
    .then((r) => (r.ok ? LOCAL_MODEL_URL : MEDIAPIPE_MODEL_URL))
    .catch(() => MEDIAPIPE_MODEL_URL);
  const detector = await mod.ObjectDetector.createFromOptions(wasm, {
    baseOptions: { modelAssetPath: modelUrl },
    runningMode: 'IMAGE',
    scoreThreshold: 0.5,
    categoryAllowlist: ['person'],
  });
  modelLoaded = true;
  return detector;
}

/**
 * Lazily loads and caches the MediaPipe person detector.
 * Resets the cached promise on failure so the operator can retry later.
 */
export function loadPersonDetector(): Promise<PersonDetectorInstance> {
  if (!modelPromise) {
    modelPromise = createDetector().catch((err) => {
      modelPromise = null;
      modelLoaded = false;
      throw err;
    });
  }
  return modelPromise;
}

export function computeScaledDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxEdge: number = MAX_FRAME_EDGE_PX,
): { width: number; height: number } {
  const w = Math.max(1, sourceWidth);
  const h = Math.max(1, sourceHeight);
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

export function pushRollingMedian(
  history: number[],
  count: number,
  maxWindow: number = ROLLING_MEDIAN_WINDOW,
): { history: number[]; median: number } {
  const next = [...history, count];
  while (next.length > maxWindow) next.shift();
  const sorted = next.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  return { history: next, median };
}

export function drawPersonBoxes(
  ctx: CanvasRenderingContext2D,
  detections: PersonDetection[],
  strokeStyle: string = '#c0fb49',
): void {
  ctx.lineWidth = 2;
  ctx.strokeStyle = strokeStyle;
  for (const det of detections) {
    const b = det.boundingBox;
    if (!b) continue;
    ctx.strokeRect(b.originX, b.originY, b.width, b.height);
  }
}

export function createObservationEventId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `obs-${crypto.randomUUID()}`;
  }
  return `obs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function clampQueueCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(400, Math.max(0, Math.round(value)));
}

export function buildQueueObservation(params: {
  venueId: string;
  value: number;
  source: ObservationSource;
  observedAtMs?: number;
  eventId?: string;
}): QueueObservationPayload {
  return {
    venueId: params.venueId,
    kind: 'queue_count',
    value: clampQueueCount(params.value),
    source: params.source,
    observedAtMs: params.observedAtMs ?? Date.now(),
    eventId: params.eventId ?? createObservationEventId(),
  };
}

export async function postQueueObservation(
  payload: QueueObservationPayload,
  signal?: AbortSignal,
): Promise<ObservationResponse> {
  try {
    const res = await fetch('/api/ops/observations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });

    let body: Partial<ObservationResponse> | null = null;
    try {
      body = (await res.json()) as Partial<ObservationResponse>;
    } catch {
      body = null;
    }

    if (body && typeof body.ok === 'boolean') {
      return {
        ok: body.ok,
        error: body.error ?? (body.ok ? undefined : `Eroare server (HTTP ${res.status}).`),
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        error: `Serverul a răspuns cu HTTP ${res.status}.`,
      };
    }

    return { ok: true };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { ok: false, error: 'Cererea a fost anulată.' };
    }
    return {
      ok: false,
      error: 'Conexiunea cu serverul a eșuat. Verifică rețeaua și încearcă din nou.',
    };
  }
}
