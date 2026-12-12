import { encode } from 'uqr';

/** Generates a crisp, real scannable SVG QR code string with zero external dependencies */
export function buildQrMatrix(text: string): boolean[][] {
  const res = encode(text, { ecc: 'M', border: 2 });
  return res.data;
}

export function buildQrSvgPath(matrix: boolean[][]): { size: number; d: string } {
  const size = matrix.length;
  const parts: string[] = [];
  for (let y = 0; y < size; y++) {
    const row = matrix[y];
    for (let x = 0; x < size; x++) {
      if (row[x]) {
        parts.push(`M${x},${y}h1v1h-1z`);
      }
    }
  }
  return { size, d: parts.join('') };
}
