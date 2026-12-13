/**
 * Romanian count + noun: "1 loc", "5 locuri", "20 de locuri", "101 locuri".
 * The "de" form is used when the last two digits are 00 or 20–99 (n ≠ 0).
 */
export function countRo(n: number, one: string, many: string): string {
  // Counts are whole: «1,5 loc» / «NaN locuri» would never be right on screen.
  n = Number.isFinite(n) ? Math.round(n) : 0;
  const abs = Math.abs(n);
  if (abs === 1) return `${n} ${one}`;
  const lastTwo = abs % 100;
  if (abs !== 0 && (lastTwo === 0 || lastTwo >= 20)) return `${n} de ${many}`;
  return `${n} ${many}`;
}

/** Just the noun for a count shown separately (big figure above a label): "fan" / "fani" / "de fani". */
export function nounRo(n: number, one: string, many: string): string {
  return countRo(n, one, many).replace(/^\S+ /, '');
}
