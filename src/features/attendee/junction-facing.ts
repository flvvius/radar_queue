/**
 * "Facing this landmark, go …" (#57): which way to walk next when the fan stands at a junction
 * looking at its landmark. Pure logic, no React; positions stay on the phone (walk-nav rule).
 */
import { JUNCTION_BY_ID, junctionsAlongRoute, pointAlong, type Junction, type RouteJunction } from './junction-landmarks';
import { applyNavFix, type PathFor, type Pt, type WalkNav } from './walk-nav';

export type FacingDir = 'ahead' | 'right' | 'left' | 'behind';

/** Read the way out this far past the junction, so a tiny kink in the path doesn't decide it. */
const NEXT_LOOK_M = 20;
/** The landmark must stand at least this far from the junction to give a facing. */
const MIN_LOOK_M = 3;

/**
 * Way out relative to facing the landmark: signed angle between (junction -> look) and
 * (junction -> next). Site frame is x east, z south, so cross > 0 is clockwise = right.
 * Null when there is no usable facing (no `look`, or it sits on the junction) or no way out.
 */
export function facingDirection(at: Pt, look: Pt | undefined, next: Pt | null): FacingDir | null {
  if (!look || !next) return null;
  const f = { x: look.x - at.x, z: look.z - at.z };
  const n = { x: next.x - at.x, z: next.z - at.z };
  const lf = Math.hypot(f.x, f.z);
  const ln = Math.hypot(n.x, n.z);
  if (lf < MIN_LOOK_M || ln < 1) return null;
  const deg = (Math.atan2(f.x * n.z - f.z * n.x, f.x * n.x + f.z * n.z) * 180) / Math.PI;
  if (Math.abs(deg) <= 40) return 'ahead';
  if (Math.abs(deg) >= 140) return 'behind';
  return deg > 0 ? 'right' : 'left';
}

export type FacingGuide =
  | { arrived: true }
  | { arrived: false; dir: FacingDir | null; remainingM: number; next: RouteJunction | null };

/**
 * What the walk would be after confirming this junction (same `landmark` fix as Confirm), read
 * as a facing direction plus the next landmark and the metres left. Does not change `nav`.
 */
export function facingGuide(nav: WalkNav, junctionId: string, pathFor: PathFor): FacingGuide | null {
  const q: Junction | undefined = JUNCTION_BY_ID[junctionId];
  if (!q) return null;
  const n = applyNavFix(nav, { kind: 'landmark', junctionId, atMs: nav.lastFixMs ?? nav.startedAtMs }, pathFor);
  if (n.status === 'arrived') return { arrived: true };
  const total = n.cumM[n.cumM.length - 1] ?? 0;
  const doneM = Math.max(0, total - n.remainingM);
  const next = n.route.length > 1 ? pointAlong(n.route, n.cumM, doneM + NEXT_LOOK_M) : null;
  const ahead = junctionsAlongRoute(n.route, n.cumM, n.destId, doneM).filter((r) => r.junction.id !== q.id);
  return { arrived: false, dir: facingDirection(q, q.look, next), remainingM: n.remainingM, next: ahead[0] ?? null };
}
