/**
 * Simulated live crowd feed (Modelled / demo data).
 *
 * Builds the "true" crowd from the same queue model the store runs (stage audiences
 * and Gamma exit pulses, walkers on the real paths, people in each line), then
 * observes it the way a real deployment would:
 *
 * - Phone pings: ~30% of attendees share location, one ping every 30 s. The phone
 *   density per cell is a Poisson draw of phones in that cell, scaled back up.
 * - Fixed cameras at real spots, each with a cone (heading, FOV, range). A camera
 *   counts people in its cone with noise and occlusion undercount in dense crowds.
 * - Fused grid: camera where it covers (smoothed phone as a weak prior), smoothed
 *   phone elsewhere.
 *
 * Everything here is simulated; the payload says so (`simulated: true`).
 * Pure apart from the state object the caller keeps; deterministic for a seeded RNG.
 *
 * Frame: site metres (x east, z south), see src/lib/site-model.ts.
 * Camera heading: compass degrees, 0 = north (-z), 90 = east (+x).
 */

import type { CrowdCamera, CrowdFeed, CrowdPing, OperatingMode } from './types.js';
import { SITE_ROUTES, SITE_VENUE_GEO } from './site-geo.generated.js';
import { STAGE_SCHEDULE, WALK_SPEED_M_PER_SEC, walkMetersBetween, walkMinBetween } from './nibiru-venues.js';
import { stageOutflowPrior } from './imm-ekf.js';
import { VENUE_APPROACH, createWalkways, lateralOf, placeOnPath, polylineOf, strollPartners, type Walkways, type WalkwaySite } from './site-walkways.js';

export type Flat = number[];

/** Gamma(k=2, θ=3 min) exit pulse, the same shape as the queue model's stage outflow */
const EXIT_THETA_MIN = 3;
function exitCdf(m: number): number {
  if (m <= 0) return 0;
  const t = m / EXIT_THETA_MIN;
  return 1 - Math.exp(-t) * (1 + t);
}

export const CROWD_CELL_M = 10;
export const PHONE_SHARE = 0.3;
export const PHONE_PING_EVERY_SEC = 30;
export const MAX_PINGS = 600;
/** Voucher holders drawn one dot each while walking to their Target bar (the rest still count) */
export const MAX_REDIRECT_DOTS = 200;
/** Most of the ping budget walking flows may take */
const MOVER_SHARE = 0.4;

/** Stage audience while the set is on (people in front of the stage) */
const AUDIENCE: Record<string, number> = { 'nibiru-arena': 12_000, 'center-stage': 3_200 };
/** People on site not at a stage, in a line or walking a tracked flow */
const AMBIENT: Record<OperatingMode, number> = { surge: 4_500, promenade: 3_800 };

// ------------------------------------------------------------------ grid

function gridBounds(): { x0: number; z0: number; cols: number; rows: number } {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  const add = (x: number, z: number) => {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  };
  for (const g of Object.values(SITE_VENUE_GEO)) {
    const r = Math.hypot(g.w, g.d) / 2;
    add(g.x - r, g.z - r);
    add(g.x + r, g.z + r);
  }
  for (const line of Object.values(SITE_ROUTES)) for (let i = 0; i < line.length; i += 2) add(line[i], line[i + 1]);
  const m = 30;
  const c = CROWD_CELL_M;
  const gx0 = Math.floor((x0 - m) / c) * c;
  const gz0 = Math.floor((z0 - m) / c) * c;
  return { x0: gx0, z0: gz0, cols: Math.ceil((x1 + m - gx0) / c), rows: Math.ceil((z1 + m - gz0) / c) };
}

// ------------------------------------------------------------------ paths

const HUB = 'bar-nord';

/** Walking line a -> b: the real path when known, else via the bar-nord hub routes, else straight. */
export function makePathOf(paths?: Record<string, Flat> | null): (a: string, b: string) => Flat {
  const ways = createWalkways({ paths });
  return (a, b) => ways.route(a, b);
}

function lineLength(l: Flat): number {
  let s = 0;
  for (let i = 2; i < l.length; i += 2) s += Math.hypot(l[i] - l[i - 2], l[i + 1] - l[i - 1]);
  return s;
}

function pointAt(l: Flat, u: number, len: number): [number, number] {
  let target = Math.max(0, Math.min(1, u)) * len;
  for (let i = 2; i < l.length; i += 2) {
    const seg = Math.hypot(l[i] - l[i - 2], l[i + 1] - l[i - 1]);
    if (target <= seg || i === l.length - 2) {
      const t = seg > 0 ? Math.min(1, target / seg) : 0;
      return [l[i - 2] + (l[i] - l[i - 2]) * t, l[i - 1] + (l[i + 1] - l[i - 1]) * t];
    }
    target -= seg;
  }
  return [l[0], l[1]];
}

// ------------------------------------------------------------------ crowd components

/** One place people are: a stage audience, a line, a walking flow or an ambient blob. */
interface Component {
  key: string;
  people: number;
  shape:
    | { k: 'rect'; cx: number; cz: number; w: number; d: number; rot: number }
    | { k: 'disc'; cx: number; cz: number; r: number }
    | { k: 'line'; l: Flat; len: number; width: number };
  /** Walkway key `a>b` (site-walkways.ts) for a moving flow, so the twin can glide its dots */
  route?: string;
}

export interface CrowdVenueInput {
  id: string;
  kind: string;
  /** People in line now (the simulator's ground truth) */
  queueLen: number;
  /** Baseline arrivals/min (what keeps people moving between venues) */
  baselinePerMin: number;
}

export interface CrowdWorldInput {
  mode: OperatingMode;
  /** Minutes since the Arena set ended; null = sets still on */
  minutesSinceSetEnd: number | null;
  venues: CrowdVenueInput[];
  /** Sim clock (s), to place the Voucher holders walking right now */
  simSec?: number;
  /** Fans who claimed a Voucher and are walking to its Target bar (anonymous: no device, no voucher) */
  redirects?: CrowdRedirect[];
}

export interface CrowdRedirect {
  id: number;
  fromId: string;
  toId: string;
  departSimSec: number;
  arriveSimSec: number;
}

/** People per m² a packed festival line reaches */
const LINE_DENSITY = 2.2;
const STAGE_IDS = new Set(STAGE_SCHEDULE.map((st) => st.stageId));

/** Share of baseline arrivals that walk in from the site gates (the rest stroll between venues) */
const GATE_SHARE: Record<OperatingMode, number> = { surge: 0.35, promenade: 0.25 };

export function crowdComponents(w: CrowdWorldInput, ways: Walkways): Component[] {
  const pathOf = ways.route;
  const out: Component[] = [];
  const flow = (key: string, a: string, b: string, people: number, width: number) => {
    const l = pathOf(a, b);
    out.push({ key, people, route: `${a}>${b}`, shape: { k: 'line', l, len: lineLength(l), width } });
  };
  const since = w.minutesSinceSetEnd;
  const festival = w.mode === 'surge';

  // stage audiences, draining by the exit pulse after each set ends
  for (const st of STAGE_SCHEDULE) {
    const g = SITE_VENUE_GEO[st.stageId];
    if (!g) continue;
    const full = festival ? AUDIENCE[st.stageId] ?? 0 : 0;
    const offset = st.endOffsetMin - STAGE_SCHEDULE[0].endOffsetMin;
    const m = since === null ? -1 : since - offset;
    const left = st.expectedExitCrowd * exitCdf(m);
    const people = Math.max(0, full - left);
    if (people > 0) out.push({ key: `aud:${st.stageId}`, people, shape: { k: 'rect', cx: g.x, cz: g.z, w: g.w * 0.75, d: g.d * 0.75, rot: g.rot } });

    // exit flows on the real paths: stage -> each venue it spills to, plus the dispersing rest
    if (!festival || m <= 0) continue;
    let barShareSum = 0;
    for (const [vid, wgt] of Object.entries(st.spilloverWeights)) {
      const walkMin = walkMinBetween(st.stageId, vid);
      // Little's law: people on the path = arrival rate at the venue × walk time
      const onPath = stageOutflowPrior(m, st.expectedExitCrowd, wgt, walkMin) * walkMin;
      barShareSum += wgt * 0.22;
      if (onPath < 0.5) continue;
      flow(`exit:${st.stageId}>${vid}`, st.stageId, vid, onPath, 6);
    }
    // the rest of the exit crowd fans out toward the other venues for ~4 min
    const rest = st.expectedExitCrowd * (1 - barShareSum) * Math.max(0, exitCdf(m) - exitCdf(m - 4));
    const dests = w.venues.filter((v) => v.kind !== 'stage' && v.id !== st.stageId);
    for (const v of dests) {
      const share = rest / Math.max(1, dests.length);
      if (share < 0.5) continue;
      flow(`disp:${st.stageId}>${v.id}`, st.stageId, v.id, share, 8);
    }
  }

  // lines at each venue: a packed blob at its exterior approach (where the walkways end), not inside the building
  for (const v of w.venues) {
    if (v.kind === 'stage' || v.queueLen < 0.5) continue;
    const at = VENUE_APPROACH[v.id];
    if (!at) continue;
    const r = Math.sqrt(v.queueLen / LINE_DENSITY / Math.PI) + 1.5;
    out.push({ key: `q:${v.id}`, people: v.queueLen, shape: { k: 'disc', cx: at[0], cz: at[1], r } });
  }

  // background flows on the real walkways (people on path = rate × walk time):
  // gate inflows to the venues nearest each open gate, and strolling between neighbouring venues
  const spotsAll = w.venues.filter((v) => v.kind !== 'stage' && v.baselinePerMin > 0);
  const ids = spotsAll.map((v) => v.id);
  const boost = festival ? 1 : 2.2;
  const gates = ways.gates(w.mode);
  const gateShare = gates.length ? GATE_SHARE[w.mode] : 0;
  const width = festival ? 6 : 10;
  const onPathOf = (rate: number, a: string, b: string) => rate * (lineLength(pathOf(a, b)) / WALK_SPEED_M_PER_SEC / 60);
  for (const v of spotsAll) {
    const partners = strollPartners(v.id, ids, walkMetersBetween);
    const rate = v.baselinePerMin * boost * (1 - gateShare);
    for (const p of partners) {
      const onPath = onPathOf(rate / partners.length, p, v.id);
      if (onPath >= 0.5) flow(`flow:${p}>${v.id}`, p, v.id, onPath, width);
    }
  }
  if (gateShare > 0 && spotsAll.length) {
    const perGate = (spotsAll.reduce((s, v) => s + v.baselinePerMin, 0) * boost * gateShare) / gates.length;
    for (const g of gates) {
      const at = pathOf(g, ids[0]);
      const gx = at[0], gz = at[1];
      const near = [...spotsAll]
        .sort((a, b) => {
          const ga = SITE_VENUE_GEO[a.id], gb = SITE_VENUE_GEO[b.id];
          return (ga ? Math.hypot(ga.x - gx, ga.z - gz) : 1e9) - (gb ? Math.hypot(gb.x - gx, gb.z - gz) : 1e9) || (a.id < b.id ? -1 : 1);
        })
        .slice(0, 3);
      for (const v of near) {
        const onPath = onPathOf(perGate / near.length, g, v.id);
        if (onPath >= 0.5) flow(`gate:${g}>${v.id}`, g, v.id, onPath, width);
      }
    }
  }

  // ambient: people hanging around venues (promenade: strolling along the beach-side venues)
  const amb = AMBIENT[w.mode];
  const spots = w.venues.filter((v) => v.kind !== 'stage');
  const weightOf = (v: CrowdVenueInput) =>
    (v.kind === 'food' ? 2 : v.kind === 'bar' ? 1.5 : 1) * (festival ? 1 : v.kind === 'water' || v.kind === 'toilet' ? 1.3 : 1);
  const wsum = spots.reduce((s, v) => s + weightOf(v), 0);
  for (const v of spots) {
    const g = SITE_VENUE_GEO[v.id];
    if (!g) continue;
    out.push({ key: `amb:${v.id}`, people: (amb * weightOf(v)) / wsum, shape: { k: 'disc', cx: g.x, cz: g.z, r: festival ? 28 : 38 } });
  }
  return out;
}

// ------------------------------------------------------------------ rasterising

interface Grid { x0: number; z0: number; cols: number; rows: number; cellM: number }

function addPeople(grid: Grid, acc: Float64Array, x: number, z: number, n: number): void {
  const col = Math.floor((x - grid.x0) / grid.cellM);
  const row = Math.floor((z - grid.z0) / grid.cellM);
  if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return;
  acc[row * grid.cols + col] += n;
}

/** Spread a component's people over the cells it covers (sub-sampled at 2 m). */
function rasterise(grid: Grid, acc: Float64Array, c: Component): void {
  const s = c.shape;
  const pts: Array<[number, number]> = [];
  const step = 2;
  if (s.k === 'rect') {
    const cs = Math.cos(s.rot), sn = Math.sin(s.rot);
    for (let u = -s.w / 2 + step / 2; u < s.w / 2; u += step)
      for (let v = -s.d / 2 + step / 2; v < s.d / 2; v += step) pts.push([s.cx + u * cs - v * sn, s.cz + u * sn + v * cs]);
  } else if (s.k === 'disc') {
    const st = Math.max(0.7, Math.min(step, s.r / 3));
    for (let u = -s.r; u <= s.r; u += st)
      for (let v = -s.r; v <= s.r; v += st) {
        const d2 = (u * u + v * v) / (s.r * s.r);
        if (d2 <= 1) pts.push([s.cx + u, s.cz + v]);
      }
  } else {
    for (let d = step / 2; d < s.len; d += step) pts.push(pointAt(s.l, d / s.len, s.len));
  }
  if (!pts.length) pts.push(s.k === 'line' ? [s.l[0], s.l[1]] : [s.cx, s.cz]);
  const each = c.people / pts.length;
  for (const [x, z] of pts) addPeople(grid, acc, x, z, each);
}

// ------------------------------------------------------------------ cameras

interface CameraDef { id: string; label: string; x_m: number; z_m: number; headingDeg: number; fovDeg: number; rangeM: number; venueId?: string }

function aim(fromX: number, fromZ: number, toX: number, toZ: number): number {
  // compass: 0 = north (-z), 90 = east (+x)
  const deg = (Math.atan2(toX - fromX, -(toZ - fromZ)) * 180) / Math.PI;
  return Math.round(((deg % 360) + 360) % 360);
}

/** Cameras on poles at real spots, each looking at the place it counts. */
export function defaultCameras(pathOf: (a: string, b: string) => Flat): CameraDef[] {
  const g = SITE_VENUE_GEO;
  const out: CameraDef[] = [];
  const atVenue = (id: string, label: string, back: number, fov: number, range: number) => {
    const v = g[id];
    if (!v) return;
    // pole set `back` metres from the venue along the walking line toward the hub, looking at the venue
    const l = pathOf(id, id === HUB ? 'motans-bar' : HUB);
    const len = lineLength(l);
    const [px, pz] = pointAt(l, Math.min(0.9, back / Math.max(1, len)), len);
    const x = Math.round(px * 10) / 10, z = Math.round(pz * 10) / 10;
    out.push({ id: `cam-${id}`, label, x_m: x, z_m: z, headingDeg: aim(x, z, v.x, v.z), fovDeg: fov, rangeM: range, venueId: id });
  };
  // queue cameras: short pole, tight cone on the line itself, so a stage audience nearby is not counted as the queue
  atVenue('bar-nord', 'Cameră coadă BAR 13', 7, 100, 12);
  atVenue('sunset-bar', 'Cameră coadă Est', 7, 100, 12);
  atVenue('beer-garden', 'Cameră Berărie', 7, 100, 12);
  atVenue('motans-bar', 'Cameră Red Bull', 7, 100, 12);
  atVenue('food-court', 'Cameră Food Corner', 8, 100, 14);
  // Arena exit: pole on the walking line out of the Arena, looking back at the exit
  const arena = pathOf('nibiru-arena', HUB);
  if (arena.length >= 4) {
    const len = lineLength(arena);
    const [x, z] = pointAt(arena, 0.85, len);
    out.push({
      id: 'cam-arena-exit', label: 'Cameră ieșire Arena', x_m: Math.round(x * 10) / 10, z_m: Math.round(z * 10) / 10,
      headingDeg: aim(x, z, arena[0], arena[1]), fovDeg: 70, rangeM: 45, venueId: 'nibiru-arena',
    });
  }
  // Central Stage front: looking at the stage across its audience
  const cs = g['center-stage'];
  if (cs) {
    const l = pathOf('center-stage', 'sunset-bar');
    const len = lineLength(l);
    const [x, z] = pointAt(l, Math.min(0.9, 35 / Math.max(1, len)), len);
    out.push({
      id: 'cam-center-stage', label: 'Cameră Central Stage', x_m: Math.round(x * 10) / 10, z_m: Math.round(z * 10) / 10,
      headingDeg: aim(x, z, cs.x, cs.z), fovDeg: 85, rangeM: 45, venueId: 'center-stage',
    });
  }
  return out;
}

function inCone(cam: CameraDef, x: number, z: number): boolean {
  const dx = x - cam.x_m, dz = z - cam.z_m;
  const d = Math.hypot(dx, dz);
  if (d > cam.rangeM) return false;
  if (d < 1) return true;
  const bearing = (Math.atan2(dx, -dz) * 180) / Math.PI;
  let diff = Math.abs(bearing - cam.headingDeg) % 360;
  if (diff > 180) diff = 360 - diff;
  return diff <= cam.fovDeg / 2;
}

/** Share of each cell inside the cone (5×5 sub-samples), per camera */
function coverage(grid: Grid, cams: CameraDef[]): Array<Map<number, number>> {
  return cams.map((cam) => {
    const m = new Map<number, number>();
    const c0 = Math.max(0, Math.floor((cam.x_m - cam.rangeM - grid.x0) / grid.cellM));
    const c1 = Math.min(grid.cols - 1, Math.floor((cam.x_m + cam.rangeM - grid.x0) / grid.cellM));
    const r0 = Math.max(0, Math.floor((cam.z_m - cam.rangeM - grid.z0) / grid.cellM));
    const r1 = Math.min(grid.rows - 1, Math.floor((cam.z_m + cam.rangeM - grid.z0) / grid.cellM));
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) {
        let hit = 0;
        for (let i = 0; i < 5; i++)
          for (let j = 0; j < 5; j++)
            if (inCone(cam, grid.x0 + (c + (i + 0.5) / 5) * grid.cellM, grid.z0 + (r + (j + 0.5) / 5) * grid.cellM)) hit++;
        if (hit) m.set(r * grid.cols + c, hit / 25);
      }
    return m;
  });
}

// ------------------------------------------------------------------ RNG helpers

function gauss(rand: () => number): number {
  const u = Math.max(1e-9, rand());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

function poisson(rand: () => number, lambda: number): number {
  if (lambda <= 0) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss(rand)));
  const L = Math.exp(-lambda);
  let k = 0, p = 1;
  do { k++; p *= rand(); } while (p > L);
  return k - 1;
}

// ------------------------------------------------------------------ feed state

interface PingAgent { id: number; u: number; v: number }

export interface CrowdFeedState {
  grid: Grid;
  pathOf: (a: string, b: string) => Flat;
  ways: Walkways;
  /** Next stable id for a moving ping (deterministic, no RNG) */
  nextId: number;
  cams: CameraDef[];
  cover: Array<Map<number, number>>;
  /** Ping agents per component key; positions persist so dots move smoothly */
  agents: Map<string, PingAgent[]>;
}

/** `site`: the parsed nibiru-site.json (paths, walkGrid, gates); null in unit tests = hub/straight fallback. */
export function createCrowdFeed(site?: WalkwaySite | null): CrowdFeedState {
  const b = gridBounds();
  const grid: Grid = { x0: b.x0, z0: b.z0, cols: b.cols, rows: b.rows, cellM: CROWD_CELL_M };
  const ways = createWalkways(site);
  const pathOf = ways.route;
  const cams = defaultCameras(pathOf);
  return { grid, pathOf, ways, nextId: 1, cams, cover: coverage(grid, cams), agents: new Map() };
}

const at = { x: 0, z: 0 };
function agentPos(c: Component, a: PingAgent, ways: Walkways): [number, number] {
  const s = c.shape;
  if (s.k === 'line') {
    // the same side step the twin uses (lateralOf), so its glide starts where this dot is
    const ends = c.route?.split('>');
    const p = ends ? ways.poly(ends[0], ends[1]) : polylineOf(s.l);
    placeOnPath(p, a.u * p.length, lateralOf(a.id), at);
    return [at.x, at.z];
  }
  if (s.k === 'disc') {
    const r = s.r * Math.sqrt(a.u);
    const t = a.v * Math.PI;
    return [s.cx + r * Math.cos(t), s.cz + r * Math.sin(t)];
  }
  const cs = Math.cos(s.rot), sn = Math.sin(s.rot);
  const u = (a.u - 0.5) * s.w, v = a.v * 0.5 * s.d;
  return [s.cx + u * cs - v * sn, s.cz + u * sn + v * cs];
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Advance the feed by `dtSec` sim seconds and observe the crowd.
 * Phones and cameras both look at the same true crowd, built from the queue model.
 */
export function stepCrowdFeed(st: CrowdFeedState, world: CrowdWorldInput, dtSec: number, rand: () => number): CrowdFeed {
  const { grid } = st;
  const n = grid.cols * grid.rows;
  const cellArea = grid.cellM * grid.cellM;
  const comps = crowdComponents(world, st.ways);
  // Voucher holders walking origin -> Target bar right now, placed by their real departure/arrival times
  const sim = world.simSec ?? 0;
  const redirects = (world.redirects ?? []).filter((r) => r.arriveSimSec > sim);

  // true people per cell
  const truth = new Float64Array(n);
  // what a queue camera's ROI sees: the fenced line and the walkers, not a stage audience behind it
  const lineTruth = new Float64Array(n);
  let peopleTotal = 0;
  for (const c of comps) {
    rasterise(grid, truth, c);
    if (!c.key.startsWith('aud:')) rasterise(grid, lineTruth, c);
    peopleTotal += c.people;
  }
  const redirectDots: Array<{ r: CrowdRedirect; u: number; x: number; z: number }> = [];
  for (const r of redirects) {
    const span = Math.max(1, r.arriveSimSec - r.departSimSec);
    const u = Math.max(0, Math.min(1, (sim - r.departSimSec) / span));
    const p = st.ways.poly(r.fromId, r.toId);
    placeOnPath(p, u * p.length, lateralOf(r.id), at);
    addPeople(grid, truth, at.x, at.z, 1);
    addPeople(grid, lineTruth, at.x, at.z, 1);
    peopleTotal += 1;
    if (redirectDots.length < MAX_REDIRECT_DOTS) redirectDots.push({ r, u, x: at.x, z: at.z });
  }

  // phones: Poisson draw of sharing phones per cell, scaled back to people/m²
  const phone = new Array<number>(n);
  for (let i = 0; i < n; i++) phone[i] = truth[i] > 0 ? poisson(rand, truth[i] * PHONE_SHARE) / PHONE_SHARE / cellArea : 0;

  // 3×3 smoothed phone field (the fuse prior)
  const smooth = new Array<number>(n).fill(0);
  for (let r = 0; r < grid.rows; r++)
    for (let c = 0; c < grid.cols; c++) {
      let s = 0, w = 0;
      for (let dr = -1; dr <= 1; dr++)
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr, cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= grid.rows || cc >= grid.cols) continue;
          const k = dr === 0 && dc === 0 ? 4 : dr === 0 || dc === 0 ? 2 : 1;
          s += phone[rr * grid.cols + cc] * k;
          w += k;
        }
      smooth[r * grid.cols + c] = s / w;
    }

  // cameras: count in cone with ±6% noise, occlusion undercount above 2 people/m²
  const camera = new Array<number>(n).fill(-1);
  const camWeight = new Array<number>(n).fill(0);
  const cameras: CrowdCamera[] = st.cams.map((cam, ci) => {
    const gain = Math.max(0.7, 1 + 0.06 * gauss(rand));
    let count = 0;
    const src = cam.venueId && SITE_VENUE_GEO[cam.venueId] && !STAGE_IDS.has(cam.venueId) ? lineTruth : truth;
    for (const [i, share] of st.cover[ci]) {
      const dens = truth[i] / cellArea;
      const occl = dens > 2 ? 1 - Math.min(0.25, (dens - 2) * 0.08) : 1;
      const seen = dens * gain * occl;
      count += (src[i] / cellArea) * gain * occl * cellArea * share;
      const prevW = camWeight[i];
      camera[i] = prevW > 0 ? (camera[i] * prevW + seen * share) / (prevW + share) : seen;
      camWeight[i] = prevW + share;
    }
    return { ...cam, count: Math.round(count) };
  });

  // fuse: camera-covered cells lean on the camera (weight by coverage), smoothed phone elsewhere
  const fused = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const p = smooth[i] * 0.6 + phone[i] * 0.4;
    if (camera[i] >= 0) {
      const wc = 0.75 * Math.min(1, camWeight[i]);
      fused[i] = r2(camera[i] * wc + p * (1 - wc));
      camera[i] = r2(camera[i]);
    } else fused[i] = r2(p);
    phone[i] = r2(phone[i]);
  }

  // Every redirect dot is a real Voucher holder (green on the twin); they come first and are never sampled away.
  const routes: string[] = [];
  const routeIdx = new Map<string, number>();
  const routeOf = (key: string) => {
    let i = routeIdx.get(key);
    if (i === undefined) {
      i = routes.length;
      routes.push(key);
      routeIdx.set(key, i);
    }
    return i;
  };
  const pings: CrowdPing[] = [];
  for (const d of redirectDots) {
    pings.push({
      x_m: r1(d.x), z_m: r1(d.z), id: d.r.id, r: routeOf(`${d.r.fromId}>${d.r.toId}`), u: r3(d.u), g: 1,
      t: Math.round(Math.max(1, d.r.arriveSimSec - d.r.departSimSec)),
    });
  }

  // ping agents: a capped, persistent sample of sharing phones per component
  const phonesTotal = peopleTotal * PHONE_SHARE;
  // People walking a flow get up to MOVER_SHARE of the dots, so a quiet night still shows who moves
  // (each moving dot then stands for fewer people than a dot in a line or an audience).
  const room = MAX_PINGS - pings.length;
  const moverPhones = comps.reduce((s, c) => s + (c.shape.k === 'line' ? c.people * PHONE_SHARE : 0), 0);
  const moveRoom = Math.min(room * MOVER_SHARE, moverPhones);
  const moveScale = moverPhones > 0 ? moveRoom / moverPhones : 0;
  const scale = Math.min(1, (room - moveRoom) / Math.max(1, phonesTotal - moverPhones));
  const live = new Set<string>();
  for (const c of comps) {
    live.add(c.key);
    const want = Math.round(c.people * PHONE_SHARE * (c.shape.k === 'line' ? moveScale : scale));
    const had = st.agents.get(c.key);
    let list = had ?? [];
    let spawnU = 1;
    if (c.shape.k === 'line') {
      // walkers advance along the path; the ones that arrived leave the sample
      const du = (WALK_SPEED_M_PER_SEC * dtSec) / Math.max(1, c.shape.len);
      list = list.map((a) => ({ id: a.id, u: a.u + du, v: a.v })).filter((a) => a.u <= 1);
      // an existing flow is fed at its start, so new dots walk in instead of appearing mid-path
      if (had) spawnU = Math.min(1, du);
    } else {
      // people in a line or audience shuffle a little
      list = list.map((a) => ({
        id: a.id,
        u: Math.min(1, Math.max(0, a.u + 0.02 * gauss(rand))),
        v: Math.min(1, Math.max(-1, a.v + 0.02 * gauss(rand))),
      }));
    }
    while (list.length > want) list.pop();
    while (list.length < want) list.push({ id: st.nextId++, u: rand() * spawnU, v: rand() * 2 - 1 });
    st.agents.set(c.key, list);
    const ri = c.route ? routeOf(c.route) : -1;
    for (const a of list) {
      if (pings.length >= MAX_PINGS) break;
      const [x, z] = agentPos(c, a, st.ways);
      pings.push(ri >= 0 ? { x_m: r1(x), z_m: r1(z), id: a.id, r: ri, u: r3(a.u) } : { x_m: r1(x), z_m: r1(z) });
    }
  }
  for (const k of [...st.agents.keys()]) if (!live.has(k)) st.agents.delete(k);

  return {
    simulated: true,
    cellM: grid.cellM,
    originX_m: grid.x0,
    originZ_m: grid.z0,
    cols: grid.cols,
    rows: grid.rows,
    phone,
    camera,
    fused,
    cameras,
    pings,
    routes,
    phonePingsPerMin: Math.round((phonesTotal * 60) / PHONE_PING_EVERY_SEC),
    peopleTotal: Math.round(peopleTotal),
  };
}

/** Exit wave peak (minutes after a set ends) at a venue, by the queue model's pulse */
export function exitPeakMin(stageId: string, venueId: string): number {
  const st = STAGE_SCHEDULE.find((s) => s.stageId === stageId);
  const w = st?.spilloverWeights[venueId] ?? 0;
  if (!st || w <= 0) return 0;
  const walk = walkMinBetween(stageId, venueId);
  let best = 0, at = 0;
  for (let m = 0; m <= 30; m += 0.5) {
    const r = stageOutflowPrior(m, st.expectedExitCrowd, w, walk);
    if (r > best) { best = r; at = m; }
  }
  return at;
}
