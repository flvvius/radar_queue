import type React from 'react';
/* Small shared formatters + markers for the Ops command center. */

const nf0 = new Intl.NumberFormat('ro-RO', { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat('ro-RO', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  return nf0.format(Math.round(n));
}

export function fmtEur(n: number | null | undefined, decimals: 0 | 2 = 0): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  // sign before the euro: −€12, not €-12
  const sign = n < 0 && (decimals === 2 ? Math.abs(n) >= 0.005 : Math.round(Math.abs(n)) > 0) ? '-' : '';
  const a = Math.abs(n);
  return `${sign}€${decimals === 2 ? nf2.format(a) : nf0.format(Math.round(a))}`;
}

/** €4,6k style for big KPI figures. */
export function fmtEurK(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  const sign = n < 0 && Math.round(Math.abs(n)) > 0 ? '-' : '';
  const a = Math.abs(n);
  if (a >= 10000) return `${sign}€${nf0.format(Math.round(a / 1000))}k`;
  if (a >= 1000) return `${sign}€${nf1.format(a / 1000)}k`;
  return `${sign}€${nf0.format(Math.round(a))}`;
}

export function fmtX(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return '–';
  return `${nf1.format(n)}×`;
}

/** One decimal, Romanian style: 1,5. */
export function fmt1(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  return nf1.format(n);
}

export function fmtMin(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  return `${Math.round(n)} min`;
}

/**
 * Smooth SVG path through points (monotone cubic, Fritsch–Carlson): curves like
 * Apple Stocks / Weather but never overshoots below zero or past a peak.
 */
export function smoothPath(pts: { x: number; y: number }[]): string {
  const n = pts.length;
  const f = (v: number) => v.toFixed(1);
  if (n === 0) return '';
  if (n < 3) return pts.map((p, i) => `${i ? 'L' : 'M'}${f(p.x)} ${f(p.y)}`).join(' ');
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x;
    m.push(dx === 0 ? 0 : (pts[i + 1].y - pts[i].y) / dx);
  }
  const t: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2);
  t.push(m[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i] / m[i];
    const b = t[i + 1] / m[i];
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      t[i] = k * a * m[i];
      t[i + 1] = k * b * m[i];
    }
  }
  let d = `M${f(pts[0].x)} ${f(pts[0].y)}`;
  for (let i = 0; i < n - 1; i++) {
    const p = pts[i];
    const q = pts[i + 1];
    const h = (q.x - p.x) / 3;
    d += ` C${f(p.x + h)} ${f(p.y + t[i] * h)} ${f(q.x - h)} ${f(q.y - t[i + 1] * h)} ${f(q.x)} ${f(q.y)}`;
  }
  return d;
}

/** One muted note per panel naming its Modelled figures (GLOSSARY: "estimated"). Live counts get no marker. */
export function EstimatNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="ops-note ops-est-note" title="Cifre modelate de simulator, nu numărate">
      <span className="ops-est-word">estimat</span> · {children}
    </p>
  );
}

/** @deprecated use one EstimatNote per panel instead of a tag on every number. */
export function Estimat({ className }: { className?: string }) {
  return (
    <span className={`ops-est ${className ?? ''}`} title="Cifră modelată de simulator, nu numărată">
      estimat
    </span>
  );
}
