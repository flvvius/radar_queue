// On-device person detection. Frames arrive as transferred ImageBitmaps, are
// closed right after inference and never leave this worker. Only normalized
// person boxes go back to the page for local counting and overlay.
import { ObjectDetector } from '@mediapipe/tasks-vision';
import type { Detection } from './count-core';
import { mergeViews, projectTile, tiles } from './dense';
import { isAllowedLocalWorkerFetch } from './fixed-queue';

// @mediapipe/tasks-vision has no documented opt-out for its internal POST to
// https://odml.pa.googleapis.com/v1/log. Keep this dedicated worker offline
// except same-origin GET reads of its bundled model/WASM assets.
function installLocalWorkerFetchGuard() {
  const nativeFetch = globalThis.fetch;
  const workerOrigin = globalThis.location?.origin;
  if (typeof nativeFetch !== 'function' || !workerOrigin || workerOrigin === 'null') return;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    if (!isAllowedLocalWorkerFetch(input, init, workerOrigin)) {
      return Promise.reject(new TypeError('Blocked non-local request in vision detector worker'));
    }
    return nativeFetch.call(globalThis, input, init);
  };
}
installLocalWorkerFetchGuard();

export type WorkerIn =
  | {
      type: 'init';
      modelUrl: string;
      wasm: { loader: string; binary: string; moduleLoader: string; moduleBinary: string };
    }
  | { type: 'frame'; bitmap: ImageBitmap; t: number; dense?: boolean }
  | { type: 'close' };

export type WorkerOut =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'result'; t: number; detections: Detection[]; inferenceMs: number };

// Typed locally: the shared tsconfig uses the DOM lib, which conflicts with lib.webworker.
const ctx = self as unknown as {
  postMessage(msg: WorkerOut): void;
  onmessage: ((ev: MessageEvent<WorkerIn>) => void) | null;
  importScripts?: (...urls: string[]) => void;
};
let detector: ObjectDetector | null = null;
let lastTs = 0;
let initGen = 0;

function closeDetector() {
  initGen += 1;
  detector?.close();
  detector = null;
  lastTs = 0;
}

// Vite serves workers as ES modules in dev and as classic IIFE in build.
// MediaPipe needs the matching WASM loader flavor.
function isModuleWorker(): boolean {
  try {
    ctx.importScripts?.();
    return typeof ctx.importScripts !== 'function';
  } catch {
    return true;
  }
}

async function init(msg: Extract<WorkerIn, { type: 'init' }>, gen: number): Promise<boolean> {
  const mod = isModuleWorker();
  const fileset = {
    wasmLoaderPath: mod ? msg.wasm.moduleLoader : msg.wasm.loader,
    wasmBinaryPath: mod ? msg.wasm.moduleBinary : msg.wasm.binary,
  };
  const created = await ObjectDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: msg.modelUrl, delegate: 'CPU' },
    runningMode: 'VIDEO',
    scoreThreshold: 0.3, // final filter happens in count-core
    categoryAllowlist: ['person'],
    maxResults: 50,
  });
  if (gen !== initGen) {
    created.close();
    return false;
  }
  detector = created;
  return true;
}

function detect(model: ObjectDetector, frame: ImageBitmap, t: number): Detection[] {
  lastTs = Math.max(t, lastTs + 1);
  return model.detectForVideo(frame, lastTs).detections.flatMap(d => {
    const c = d.categories[0];
    const b = d.boundingBox;
    if (!c || !b) return [];
    return [{
      label: c.categoryName, score: c.score,
      x: b.originX / frame.width, y: b.originY / frame.height,
      width: b.width / frame.width, height: b.height / frame.height,
    }];
  });
}

ctx.onmessage = async (ev: MessageEvent<WorkerIn>) => {
  const msg = ev.data;
  if (msg.type === 'close') {
    closeDetector();
    return;
  }
  if (msg.type === 'init') {
    closeDetector();
    const gen = initGen;
    try {
      const active = await init(msg, gen);
      if (active) ctx.postMessage({ type: 'ready' } satisfies WorkerOut);
    } catch (err) {
      if (gen === initGen) {
        ctx.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) } satisfies WorkerOut);
      }
    }
    return;
  }
  const { bitmap } = msg;
  try {
    if (!detector) throw new Error('Detectorul nu este pregătit');
    const w = bitmap.width;
    const h = bitmap.height;
    if (!w || !h) {
      ctx.postMessage({ type: 'result', t: msg.t, detections: [], inferenceMs: 0 } satisfies WorkerOut);
      return;
    }
    const started = performance.now();
    const model = detector;
    let detections = detect(model, bitmap, msg.t);
    if (msg.dense) {
      for (const tile of tiles) {
        const crop = await createImageBitmap(bitmap, Math.round(tile.x * w), Math.round(tile.y * h),
          Math.round(tile.size * w), Math.round(tile.size * h));
        try {
          if (detector !== model) return;
          detections.push(...detect(model, crop, msg.t).flatMap(d => projectTile(d, tile)));
        } finally {
          crop.close();
        }
      }
      detections = mergeViews(detections);
    }
    ctx.postMessage({ type: 'result', t: msg.t, detections, inferenceMs: performance.now() - started } satisfies WorkerOut);
  } catch (err) {
    ctx.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) } satisfies WorkerOut);
  } finally {
    bitmap.close(); // discard the frame
  }
};
