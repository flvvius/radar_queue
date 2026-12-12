/**
 * Reads the entrance audit (site-data/sources/entrances.json) and turns it into reachable venue
 * approaches for scripts/build-site.ts. Refuses a "verified" entry without a named check and date,
 * so the generated data can never claim a door nobody looked at.
 */
import { readFileSync } from 'node:fs';
import { approachPoints, type AccessBasis, type AccessPoint, type Flat, type Side, type WalkGrid } from '../src/features/attendee/entrance-route';

export interface EntranceEntry {
  /** Sides the approach may use, or "all" when nothing says which side is open. */
  sides: Side[] | 'all';
  basis: AccessBasis;
  /** What the sources say, in one or two plain sentences. */
  evidence: string;
  /** What a person on site still has to confirm; empty only for a verified entry. */
  fieldCheck: string;
  /** Required for basis "verified": who checked and when (YYYY-MM-DD). */
  verifiedBy?: string;
  verifiedOn?: string;
}

export interface EntranceAudit {
  checked: string;
  venues: Record<string, EntranceEntry>;
}

export interface VenueAccess {
  /** Basis of the weakest approach used; "estimated" whenever a fallback was needed. */
  basis: AccessBasis;
  points: AccessPoint[];
  /** True when the listed sides had no open ground and every reachable side was used instead. */
  fallback: boolean;
}

const BASES: AccessBasis[] = ['verified', 'official-gate', 'official-facing', 'estimated'];
const SIDES: Side[] = ['N', 'E', 'S', 'W'];

export function loadEntrances(file: string): EntranceAudit {
  const audit = JSON.parse(readFileSync(file, 'utf8')) as EntranceAudit;
  for (const [id, e] of Object.entries(audit.venues)) {
    if (!BASES.includes(e.basis)) throw new Error(`entrances.json ${id}: unknown basis ${e.basis}`);
    if (e.sides !== 'all' && (!e.sides.length || e.sides.some((s) => !SIDES.includes(s)))) throw new Error(`entrances.json ${id}: bad sides`);
    if (e.basis === 'verified' && !(e.verifiedBy && /^\d{4}-\d{2}-\d{2}$/.test(e.verifiedOn ?? ''))) {
      throw new Error(`entrances.json ${id}: "verified" needs verifiedBy and verifiedOn`);
    }
    if (e.basis !== 'verified' && !e.fieldCheck) throw new Error(`entrances.json ${id}: say what still needs a field check`);
  }
  return audit;
}

/** Approaches for one venue; with no audit entry, every reachable side as an estimate. */
export function venueApproaches(
  grid: WalkGrid,
  venueId: string,
  rings: Flat[],
  entry: EntranceEntry | undefined,
  reachable: (k: number) => boolean,
): VenueAccess {
  if (entry) {
    const points = approachPoints(grid, venueId, rings, entry.sides, entry.basis, reachable);
    if (points.length) return { basis: entry.basis, points, fallback: false };
  }
  const points = approachPoints(grid, venueId, rings, 'all', 'estimated', reachable);
  if (!points.length) throw new Error(`${venueId}: no reachable side of the footprint`);
  return { basis: 'estimated', points, fallback: true };
}
