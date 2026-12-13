// Promise wrapper around detector.worker.ts for callers that send one frame at a time
// (Ops CameraPanel). Inference runs off the main thread; dispose() frees the WASM heap.
import wasmLoader from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinary from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import wasmModuleLoader from '@mediapipe/tasks-vision/vision_wasm_module_internal.js?url';
import wasmModuleBinary from '@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url';
import type { Detection } from './count-core';
import type { WorkerIn, WorkerOut } from './detector.worker';

/** Bundled same-origin model only; the worker blocks every other request. */
export const DETECTOR_MODEL_URL = `${import.meta.env.BASE_URL}vision/efficientdet_lite0.tflite`;
/** A stalled network must not leave the panel «loading» forever. */
const READY_TIMEOUT_MS = 30_000;

export interface DetectorClient {
  ready: Promise<void>;
  /** Transfers the bitmap to the worker (it is closed there). Calls are served in order. */
  detect(bitmap: ImageBitmap): Promise<Detection[]>;
  dispose(): void;
}

export function createDetectorClient(): DetectorClient {
  const worker = new Worker(new URL('./detector.worker.ts', import.meta.url), { type: 'module' });
  let disposed = false;
  let pending: { resolve: (d: Detection[]) => void; reject: (e: Error) => void } | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let readyDone: { resolve: () => void; reject: (e: Error) => void } | null = null;

  const ready = new Promise<void>((resolve, reject) => {
    readyDone = { resolve, reject };
  });
  ready.catch(() => {}); // callers that never await it must not see an unhandled rejection
  const readyTimer = setTimeout(() => fail(new Error('Detectorul nu a pornit la timp.')), READY_TIMEOUT_MS);

  function fail(err: Error) {
    clearTimeout(readyTimer);
    readyDone?.reject(err);
    readyDone = null;
    pending?.reject(err);
    pending = null;
  }

  worker.onmessage = (ev: MessageEvent<WorkerOut>) => {
    const msg = ev.data;
    if (msg.type === 'ready') {
      clearTimeout(readyTimer);
      readyDone?.resolve();
      readyDone = null;
    } else if (msg.type === 'error') {
      if (readyDone) fail(new Error(msg.message));
      else {
        pending?.reject(new Error(msg.message));
        pending = null;
      }
    } else {
      pending?.resolve(msg.detections);
      pending = null;
    }
  };
  worker.onerror = (e) => fail(new Error(e.message || 'Worker-ul de detecție nu a pornit'));
  worker.postMessage({
    type: 'init',
    modelUrl: DETECTOR_MODEL_URL,
    wasm: { loader: wasmLoader, binary: wasmBinary, moduleLoader: wasmModuleLoader, moduleBinary: wasmModuleBinary },
  } satisfies WorkerIn);

  const send = (bitmap: ImageBitmap) =>
    new Promise<Detection[]>((resolve, reject) => {
      if (disposed) {
        bitmap.close();
        reject(new Error('disposed'));
        return;
      }
      pending = { resolve, reject };
      try {
        worker.postMessage({ type: 'frame', bitmap, t: performance.now() } satisfies WorkerIn, [bitmap]);
      } catch (err) {
        bitmap.close();
        pending = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  return {
    ready,
    detect(bitmap) {
      // Frames wait for the model; a failed load closes the frame instead of leaking it.
      const p = chain
        .then(() => ready)
        .then(
          () => send(bitmap),
          (err) => {
            bitmap.close();
            throw err;
          },
        );
      chain = p.catch(() => {});
      return p;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      fail(new Error('disposed'));
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.postMessage({ type: 'close' } satisfies WorkerIn);
      } catch {
        // already terminating
      }
      worker.terminate();
    },
  };
}
