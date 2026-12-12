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
  return `€${decimals === 2 ? nf2.format(n) : nf0.format(Math.round(n))}`;
}

/** €4,6k style for big KPI figures. */
export function fmtEurK(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  if (Math.abs(n) >= 10000) return `€${nf0.format(Math.round(n / 1000))}k`;
  if (Math.abs(n) >= 1000) return `€${nf1.format(n / 1000)}k`;
  return `€${nf0.format(Math.round(n))}`;
}

export function fmtX(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return '–';
  return `${nf1.format(n)}×`;
}

export function fmtMin(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  return `${Math.round(n)} min`;
}

/** Quiet marker for Modelled figures (GLOSSARY: "estimated"). */
export function Estimat({ className }: { className?: string }) {
  return (
    <span className={`ops-est ${className ?? ''}`} title="Cifră modelată de simulator, nu numărată">
      estimat
    </span>
  );
}
