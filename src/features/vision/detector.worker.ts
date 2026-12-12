// On-device person detection. Frames arrive as transferred ImageBitmaps, are
// closed right after inference and never leave this worker. Only normalized
// person boxes go back to the page for local counting and overlay.
import { ObjectDetector } from '@mediapipe/tasks-vision';
import type { Detection } from './count-core';

export type WorkerIn =
  | {
      type: 'init';
      modelUrl: string;
      wasm: { loader: string; binary: string; moduleLoader: string; moduleBinary: string };
    }
  | { type: 'frame'; bitmap: ImageBitmap; t: number };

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

async function init(msg: Extract<WorkerIn, { type: 'init' }>) {
  const mod = isModuleWorker();
  const fileset = {
    wasmLoaderPath: mod ? msg.wasm.moduleLoader : msg.wasm.loader,
    wasmBinaryPath: mod ? msg.wasm.moduleBinary : msg.wasm.binary,
  };
  detector = await ObjectDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: msg.modelUrl, delegate: 'CPU' },
    runningMode: 'VIDEO',
    scoreThreshold: 0.3, // final 0.5 filter happens in count-core so it stays configurable
    categoryAllowlist: ['person'],
    maxResults: 50,
  });
}

ctx.onmessage = async (ev: MessageEvent<WorkerIn>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    try {
      await init(msg);
      ctx.postMessage({ type: 'ready' } satisfies WorkerOut);
    } catch (err) {
      ctx.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) } satisfies WorkerOut);
    }
    return;
  }
  const { bitmap } = msg;
  try {
    if (!detector) throw new Error('Detector not ready');
    const w = bitmap.width;
    const h = bitmap.height;
    const ts = Math.max(msg.t, lastTs + 1); // VIDEO mode needs increasing timestamps
    lastTs = ts;
    const started = performance.now();
    const res = detector.detectForVideo(bitmap, ts);
    const detections: Detection[] = [];
    for (const d of res.detections) {
      const c = d.categories[0];
      const b = d.boundingBox;
      if (!c || !b) continue;
      detections.push({
        label: c.categoryName,
        score: c.score,
        x: b.originX / w,
        y: b.originY / h,
        width: b.width / w,
        height: b.height / h,
      });
    }
    ctx.postMessage({ type: 'result', t: msg.t, detections, inferenceMs: performance.now() - started } satisfies WorkerOut);
  } catch (err) {
    ctx.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) } satisfies WorkerOut);
  } finally {
    bitmap.close(); // discard the frame
  }
};
