/**
 * Crowd feed for the Ops twin: phone pings + fixed cameras fused into a density grid.
 *
 * The server sends `state.crowd` (CrowdFeed, simulated). Until a server build sends it,
 * `crowdFeedFor()` derives an equivalent simulated feed from the venue queue states so
 * the twin always shows a heatmap. Only timestamped server cameras are measured.
 *
 * Camera heading: degrees clockwise from site north (-z). 0 = north, 90 = east (+x, sea).
 */
import type { CrowdCamera, CrowdFeed, RadarWorldState } from '@/engine/types';
import { countRo } from '@/lib/ro-plural';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { SITE_ARENA_CROWD, SITE_CORE_BOUNDS } from '@/engine/site-geo.generated';

export type CrowdLayer = 'fused' | 'phone' | 'camera' | 'off';

export const CROWD_LAYERS: { id: CrowdLayer; label: string }[] = [
  { id: 'fused', label: 'Fuzionat' },
  { id: 'phone', label: 'Telefoane' },
  { id: 'camera', label: 'Camere' },
  { id: 'off', label: 'Oprit' },
];

/** Density bands in people/m² (crowd-safety practice: ~1 free flow, ~2 busy, 4+ crush risk). */
export const DENSITY_BANDS = [
  { at: 0, label: 'liber' },
  { at: 1, label: 'aglomerat' },
  { at: 2, label: 'dens' },
  { at: 4, label: 'periculos' },
] as const;
export const DENSITY_MAX = 5;

/** Runtime guard: the feed came over the wire, so check the shape before drawing it. */
export function isCrowdFeed(v: unknown): v is CrowdFeed {
  if (!v || typeof v !== 'object') return false;
  const f = v as Partial<CrowdFeed>;
  const n = (f.cols ?? 0) * (f.rows ?? 0);
  return (
    typeof f.cellM === 'number' &&
    f.cellM > 0 &&
    typeof f.originX_m === 'number' &&
    typeof f.originZ_m === 'number' &&
    n > 0 &&
    Array.isArray(f.fused) &&
    f.fused.length === n &&
    Array.isArray(f.phone) &&
    f.phone.length === n &&
    Array.isArray(f.camera) &&
    f.camera.length === n &&
    Array.isArray(f.cameras) &&
    Array.isArray(f.pings)
  );
}

/* ------------------------------------------------------------- fallback feed */

const CELL = 8;
const COLS = Math.ceil((SITE_CORE_BOUNDS.x1 - SITE_CORE_BOUNDS.x0) / CELL);
const ROWS = Math.ceil((SITE_CORE_BOUNDS.z1 - SITE_CORE_BOUNDS.z0) / CELL);

/** Fixed simulated camera rigs: one at each queue venue, each stage and the two access gates. */
interface CamSeed { id: string; label: string; x: number; z: number; aimX: number; aimZ: number; fov: number; range: number; venueId?: string }

function cameraSeeds(): CamSeed[] {
  const out: CamSeed[] = [];
  let k = 1;
  for (const v of NIBIRU_VENUES) {
    if (v.kind === 'water' || v.kind === 'toilet') continue;
    // camera 14 m south-west of the counter, looking at it
    const stage = v.kind === 'stage';
    const off = stage ? 46 : 14;
    const aimX = v.id === 'nibiru-arena' ? SITE_ARENA_CROWD[0] : v.x_m;
    const aimZ = v.id === 'nibiru-arena' ? SITE_ARENA_CROWD[1] : v.z_m;
    out.push({
      id: `cam-${String(k).padStart(2, '0')}`,
      label: `Cameră ${v.shortName}`,
      x: aimX - off * 0.7,
      z: aimZ + off * 0.7,
      aimX,
      aimZ,
      fov: stage ? 70 : 64,
      range: stage ? 90 : 30,
      venueId: v.id,
    });
    k++;
  }
  const gates: [string, number, number, number, number][] = [
    ['Poarta 1', -168, -160, -154.8, -174.4],
    ['Poarta 2', 82, 192, 91.5, 205.7],
  ];
  for (const [name, x, z, ax, az] of gates) {
    out.push({ id: `cam-${String(k).padStart(2, '0')}`, label: `Cameră ${name}`, x, z, aimX: ax, aimZ: az, fov: 80, range: 34 });
    k++;
  }
  return out;
}

const CAM_SEEDS = cameraSeeds();

/** Short on-map tag for a camera: "CAM BAR 13 · 142". */
export function cameraTag(c: CrowdCamera): string {
  return `${c.observedAtMs == null ? 'SIM' : 'CAM'} ${c.label.replace(/^Cam(er[aă])?\s*/i, '')} · ${c.count.toLocaleString('ro-RO')}`;
}

const cameraClock = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', timeStyle: 'medium' });
export function cameraTitle(c: CrowdCamera): string {
  const source = c.observedAtMs == null ? 'simulat' : `măsurat la ${cameraClock.format(c.observedAtMs)}`;
  return `${c.label}: ${countRo(c.count, 'persoană', 'persoane')} în cadru (${source})`;
}

function headingOf(dx: number, dz: number): number {
  return ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
}

/** Unit vector for a heading (clockwise from north = -z). */
export function headingVec(deg: number): { x: number; z: number } {
  const a = (deg * Math.PI) / 180;
  return { x: Math.sin(a), z: -Math.cos(a) };
}

function inCone(c: CrowdCamera, x: number, z: number): boolean {
  const dx = x - c.x_m;
  const dz = z - c.z_m;
  const d = Math.hypot(dx, dz);
  if (d > c.rangeM || d < 0.5) return false;
  const h = headingVec(c.headingDeg);
  const cos = (dx * h.x + dz * h.z) / d;
  return cos >= Math.cos(((c.fovDeg / 2) * Math.PI) / 180);
}

/** Small deterministic PRNG so the fallback is stable for one tick. */
function rng(seed: number) {
  let s = (seed >>> 0) || 1;
  return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) ^ Math.imul(s ^ (s >>> 13), 3266489909)), ((s >>>= 0) % 100000) / 100000);
}

interface Blob { x: number; z: number; r: number; peak: number }

function blobsFor(state: RadarWorldState | null): Blob[] {
  const blobs: Blob[] = [];
  const surge = state?.mode === 'surge';
  // Stage audiences: the Arena is the big one; Central Stage smaller.
  blobs.push({ x: SITE_ARENA_CROWD[0], z: SITE_ARENA_CROWD[1], r: 30, peak: surge ? 3.6 : 2.2 });
  const cs = VENUE_BY_ID['center-stage'];
  if (cs) blobs.push({ x: cs.x_m - 28, z: cs.z_m + 4, r: 18, peak: surge ? 2.1 : 1.3 });
  // Steady inflow at the two access gates.
  blobs.push({ x: -158, z: -168, r: 12, peak: surge ? 1.6 : 0.9 });
  blobs.push({ x: 90, z: 200, r: 12, peak: surge ? 1.2 : 0.7 });
  for (const v of NIBIRU_VENUES) {
    if (v.kind === 'stage') continue;
    const vs = state?.venues[v.id];
    const q = vs ? Math.max(0, vs.queueLengthEst || vs.effectiveWaitMin * 4) : 10;
    // A queue of N people packs ~N / 25 m² near the counter.
    blobs.push({ x: v.x_m, z: v.z_m + 6, r: 8 + Math.sqrt(q) * 1.4, peak: Math.min(5.5, 0.5 + q / 28) });
  }
  return blobs;
}

/** Simulated CrowdFeed from venue states, same contract as the server feed. */
export function fallbackCrowdFeed(state: RadarWorldState | null): CrowdFeed {
  const blobs = blobsFor(state);
  const n = COLS * ROWS;
  const fused = new Array<number>(n);
  const phone = new Array<number>(n);
  const camera = new Array<number>(n).fill(-1);
  const tick = state?.tick ?? 0;
  const rnd = rng(tick * 7919 + 13);
  let total = 0;
  for (let r = 0; r < ROWS; r++) {
    const z = SITE_CORE_BOUNDS.z0 + (r + 0.5) * CELL;
    for (let c = 0; c < COLS; c++) {
      const x = SITE_CORE_BOUNDS.x0 + (c + 0.5) * CELL;
      let d = 0;
      for (const b of blobs) {
        const dd = (x - b.x) ** 2 + (z - b.z) ** 2;
        if (dd < 9 * b.r * b.r) d += b.peak * Math.exp(-dd / (b.r * b.r));
      }
      const i = r * COLS + c;
      fused[i] = d;
      // ~60 % of people share location; the phone estimate is noisier and underfills hot cores.
      phone[i] = d > 0.02 ? Math.max(0, d * (0.82 + rnd() * 0.3) - 0.08 * d * d) : 0;
      total += d * CELL * CELL;
    }
  }
  const cameras: CrowdCamera[] = CAM_SEEDS.map((s) => ({
    id: s.id,
    label: s.label,
    x_m: s.x,
    z_m: s.z,
    headingDeg: headingOf(s.aimX - s.x, s.aimZ - s.z),
    fovDeg: s.fov,
    rangeM: s.range,
    count: 0,
    venueId: s.venueId,
  }));
  for (const cam of cameras) {
    let cnt = 0;
    const c0 = Math.max(0, Math.floor((cam.x_m - cam.rangeM - SITE_CORE_BOUNDS.x0) / CELL));
    const c1 = Math.min(COLS - 1, Math.ceil((cam.x_m + cam.rangeM - SITE_CORE_BOUNDS.x0) / CELL));
    const r0 = Math.max(0, Math.floor((cam.z_m - cam.rangeM - SITE_CORE_BOUNDS.z0) / CELL));
    const r1 = Math.min(ROWS - 1, Math.ceil((cam.z_m + cam.rangeM - SITE_CORE_BOUNDS.z0) / CELL));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const x = SITE_CORE_BOUNDS.x0 + (c + 0.5) * CELL;
        const z = SITE_CORE_BOUNDS.z0 + (r + 0.5) * CELL;
        if (!inCone(cam, x, z)) continue;
        const i = r * COLS + c;
        camera[i] = fused[i] * (0.93 + rnd() * 0.12);
        cnt += camera[i] * CELL * CELL;
      }
    }
    cam.count = Math.round(cnt);
  }
  // Phone positions: sample cells by density, ~1 dot per 12 people, capped at 600.
  const pings: { x_m: number; z_m: number }[] = [];
  const want = Math.min(600, Math.round(total / 12));
  const cdf = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) cdf[i] = acc += phone[i];
  for (let k = 0; k < want && acc > 0; k++) {
    const t = rnd() * acc;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    const c = lo % COLS;
    const r = (lo - c) / COLS;
    pings.push({ x_m: SITE_CORE_BOUNDS.x0 + (c + rnd()) * CELL, z_m: SITE_CORE_BOUNDS.z0 + (r + rnd()) * CELL });
  }
  return {
    simulated: true,
    cellM: CELL,
    originX_m: SITE_CORE_BOUNDS.x0,
    originZ_m: SITE_CORE_BOUNDS.z0,
    cols: COLS,
    rows: ROWS,
    phone,
    camera,
    fused,
    cameras,
    pings,
    phonePingsPerMin: Math.round(total * 0.6 * 2),
    peopleTotal: Math.round(total),
  };
}

/**
 * The feed to draw: the server's when present and well formed, else the last server
 * feed (the server only sends the grid on ticks that recomputed it), else the local
 * simulation.
 */
export function crowdFeedFor(state: RadarWorldState | null, lastServer: CrowdFeed | null): { feed: CrowdFeed; fromServer: boolean } {
  const raw = (state as { crowd?: unknown } | null)?.crowd;
  if (isCrowdFeed(raw)) return { feed: raw, fromServer: true };
  if (lastServer) return { feed: lastServer, fromServer: true };
  return { feed: fallbackCrowdFeed(state), fromServer: false };
}

/* --------------------------------------------------------------- heatmap paint */

/*
 * Sequential ramp, light to dark-hot, with alpha rising with density so the map
 * shows through quiet areas. Stops are at the band edges (people/m²).
 */
const RAMP: { at: number; rgb: [number, number, number]; a: number }[] = [
  { at: 0.15, rgb: [255, 237, 160], a: 0 },
  { at: 0.5, rgb: [254, 217, 118], a: 0.38 },
  { at: 1, rgb: [254, 178, 76], a: 0.55 },
  { at: 2, rgb: [240, 59, 32], a: 0.72 },
  { at: 4, rgb: [189, 0, 38], a: 0.84 },
  { at: 5, rgb: [110, 0, 60], a: 0.9 },
];

export function rampColor(d: number): [number, number, number, number] {
  if (d <= RAMP[0].at) return [...RAMP[0].rgb, 0];
  for (let i = 1; i < RAMP.length; i++) {
    const b = RAMP[i];
    if (d <= b.at) {
      const a = RAMP[i - 1];
      const t = (d - a.at) / (b.at - a.at);
      return [a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t, a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t, a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t, a.a + (b.a - a.a) * t];
    }
  }
  const l = RAMP[RAMP.length - 1];
  return [...l.rgb, l.a];
}

/** CSS gradient for the legend bar (0 → DENSITY_MAX). */
export const RAMP_CSS = `linear-gradient(90deg, ${RAMP.map((s) => `rgba(${s.rgb.join(',')},${Math.max(0.25, s.a)}) ${((s.at / DENSITY_MAX) * 100).toFixed(1)}%`).join(', ')})`;

export function layerValues(feed: CrowdFeed, layer: CrowdLayer): number[] | null {
  if (layer === 'off') return null;
  return layer === 'phone' ? feed.phone : layer === 'camera' ? feed.camera : feed.fused;
}

/** Cheap change signature: grid shape + a strided checksum of the chosen layer. */
export function feedSig(feed: CrowdFeed, layer: CrowdLayer): string {
  const v = layerValues(feed, layer);
  let h = 0;
  if (v) for (let i = 0; i < v.length; i += 3) h = (h * 31 + Math.round(v[i] * 100)) | 0;
  const measured = feed.cameras.map(c => c.observedAtMs == null ? '' : c.count).join(',');
  return `${layer}|${feed.cols}x${feed.rows}|${feed.cellM}|${feed.originX_m},${feed.originZ_m}|${h}|${measured}`;
}

/**
 * Paints the layer into `canvas` at `up`× the grid resolution, interpolating density
 * (not colour) bilinearly, so contours stay smooth. Row 0 = north edge (originZ_m).
 * Camera layer: uncovered cells (-1) stay transparent.
 */
export function paintHeatmap(canvas: HTMLCanvasElement, feed: CrowdFeed, layer: CrowdLayer, up = 4): boolean {
  const v = layerValues(feed, layer);
  const W = feed.cols * up;
  const Hh = feed.rows * up;
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== Hh) canvas.height = Hh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const img = ctx.createImageData(W, Hh);
  const px = img.data;
  if (v) {
    const { cols, rows } = feed;
    const at = (c: number, r: number) => {
      const val = v[Math.max(0, Math.min(rows - 1, r)) * cols + Math.max(0, Math.min(cols - 1, c))];
      return val;
    };
    for (let y = 0; y < Hh; y++) {
      const fy = (y + 0.5) / up - 0.5;
      const r0 = Math.floor(fy);
      const ty = fy - r0;
      for (let x = 0; x < W; x++) {
        const fx = (x + 0.5) / up - 0.5;
        const c0 = Math.floor(fx);
        const tx = fx - c0;
        const a = at(c0, r0), b = at(c0 + 1, r0), c = at(c0, r0 + 1), d = at(c0 + 1, r0 + 1);
        let val: number;
        if (a < 0 || b < 0 || c < 0 || d < 0) {
          // camera coverage edge: nearest covered sample, else empty
          const near = at(Math.round(fx), Math.round(fy));
          if (near < 0) continue;
          val = near;
        } else {
          val = a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
        }
        const [R, G, B, A] = rampColor(val);
        if (A <= 0) continue;
        const k = (y * W + x) * 4;
        px[k] = R;
        px[k + 1] = G;
        px[k + 2] = B;
        px[k + 3] = A * 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return true;
}

export function fmtDensity(d: number): string {
  return d.toLocaleString('ro-RO', { maximumFractionDigits: 1 });
}

/** Peak density of the layer shown (fused when the heatmap is off), for the HUD. */
export function peakDensity(feed: CrowdFeed, layer: CrowdLayer = 'fused'): number {
  let m = 0;
  for (const d of layerValues(feed, layer) ?? feed.fused) if (d > m) m = d;
  return m;
}
