// jsQR fallback decoder (iOS Safari / Firefox, no BarcodeDetector), off the main thread (#82).
// Frames arrive as transferred RGBA buffers; only the decoded text goes back.
import jsQR from 'jsqr';

export interface QrDecodeIn {
  id: number;
  data: ArrayBuffer;
  width: number;
  height: number;
}
export interface QrDecodeOut {
  id: number;
  text: string | null;
}

self.onmessage = (e: MessageEvent<QrDecodeIn>) => {
  const { id, data, width, height } = e.data;
  let text: string | null = null;
  try {
    text = jsQR(new Uint8ClampedArray(data), width, height, { inversionAttempts: 'dontInvert' })?.data ?? null;
  } catch {
    text = null;
  }
  (self as unknown as Worker).postMessage({ id, text } satisfies QrDecodeOut);
};
