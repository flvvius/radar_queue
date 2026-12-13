// Pure camera queue-count logic. No DOM, network or wall-clock reads:
// every time is passed in, so tests and replays stay deterministic.
// Boxes and frames never reach this module's output — only aggregate counts.

export type Point = { x: number; y: number };
/** Queue zone in normalized image coordinates (0..1). */
export type Polygon = Point[];

/** One detection in normalized image coordinates (origin top-left). */
export type Detection = {
  label: string;
  score: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Matches server/observations.ts on main. */
export type VisionQuality = 'good' | 'weak';

/** Matches the Observation contract in src/engine/observations.ts on main. */
export type QueueCountObservation = {
  sourceId: string;
  /** Idempotency key, stable across retries: `${sourceId}:${sampleMs}`. */
  eventId: string;
  venueId: string;
  kind: 'camera_count' | 'manual_count';
  /** UTC ms of the sample the value describes. */
  observedAt: number;
  /** Median queue occupancy (people standing in the zone). Never arrivals. */
  value: number;
  quality: VisionQuality;
};

/** Configurable prototype thresholds. */
export const VISION_DEFAULTS = {
  // 0.5 missed over half of clearly visible people on the bundled demo clips
  // (EfficientDet-Lite0, 2026-12-12 trial); 0.35 roughly doubled recall with no
  // false boxes seen in those frames. See public/vision/demo/CREDITS.md.
  scoreThreshold: 0.35,
  medianWindow: 5,
  emitIntervalMs: 5_000,
  calibrationIntervalMs: 10_000,
  maxSampleAgeMs: 120_000,
  maxAggregateError: 0.25,
  maxFps: 5,
} as const;

export function pointInPolygon(p: Point, poly: Polygon): boolean {
  if (poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** Bottom-center of a box: where the person stands. */
export function footPoint(d: Detection): Point {
  return { x: d.x + d.width / 2, y: d.y + d.height };
}

export function countInZone(
  detections: readonly Detection[],
  zone: Polygon,
  scoreThreshold: number = VISION_DEFAULTS.scoreThreshold,
): number {
  let n = 0;
  for (const d of detections) {
    if (d.label === 'person' && d.score >= scoreThreshold && pointInPolygon(footPoint(d), zone)) n++;
  }
  return n;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export type CalibrationStats = {
  /** sum(abs(camera - manual)) over paired samples. */
  absErrorSum: number;
  /** sum(manual) over paired samples with people present. */
  manualSum: number;
  pairs: number;
  /** Detections counted while a human confirmed the zone was empty. */
  emptySceneFalsePositives: number;
  emptySceneChecks: number;
};

export const emptyCalibration = (): CalibrationStats => ({
  absErrorSum: 0,
  manualSum: 0,
  pairs: 0,
  emptySceneFalsePositives: 0,
  emptySceneChecks: 0,
});

/** Record one manual-vs-camera comparison. Empty scenes are tracked apart. */
export function addCalibration(stats: CalibrationStats, camera: number, manual: number): CalibrationStats {
  if (manual <= 0) {
    return {
      ...stats,
      emptySceneChecks: stats.emptySceneChecks + 1,
      emptySceneFalsePositives: stats.emptySceneFalsePositives + Math.max(0, camera),
    };
  }
  return {
    ...stats,
    absErrorSum: stats.absErrorSum + Math.abs(camera - manual),
    manualSum: stats.manualSum + manual,
    pairs: stats.pairs + 1,
  };
}

/** sum(abs(error)) / sum(manual); null until a non-empty pair exists. */
export function aggregateError(stats: CalibrationStats): number | null {
  return stats.manualSum > 0 ? stats.absErrorSum / stats.manualSum : null;
}

export type WeakReason = 'uncalibrated' | 'stale' | 'high_error' | 'obstructed' | 'no_samples';

export function assessQuality(input: {
  stats: CalibrationStats;
  lastSampleAt: number | null;
  now: number;
  obstructed?: boolean;
  maxSampleAgeMs?: number;
  maxAggregateError?: number;
}): { quality: VisionQuality; reasons: WeakReason[] } {
  const maxAge = input.maxSampleAgeMs ?? VISION_DEFAULTS.maxSampleAgeMs;
  const maxErr = input.maxAggregateError ?? VISION_DEFAULTS.maxAggregateError;
  const reasons: WeakReason[] = [];
  const err = aggregateError(input.stats);
  if (err === null) reasons.push('uncalibrated');
  else if (err > maxErr) reasons.push('high_error');
  if (input.lastSampleAt === null) reasons.push('no_samples');
  else if (input.now - input.lastSampleAt > maxAge) reasons.push('stale');
  if (input.obstructed) reasons.push('obstructed');
  return { quality: reasons.length ? 'weak' : 'good', reasons };
}

/**
 * Rolling counter: feed per-frame zone counts, poll `maybeEmit(now)`.
 * Emits at most one aggregate every `emitIntervalMs`, carrying the median of
 * the last N samples as occupancy. Samples are never summed.
 */
export class QueueCounter {
  private samples: { at: number; count: number }[] = [];
  private lastEmitAt: number | null = null;
  stats: CalibrationStats = emptyCalibration();
  obstructed = false;

  constructor(
    readonly ids: { sourceId: string; venueId: string },
    readonly opts: { medianWindow?: number; emitIntervalMs?: number; maxSampleAgeMs?: number; maxAggregateError?: number } = {},
  ) {}

  addSample(count: number, at: number): void {
    this.samples.push({ at, count });
    const n = this.opts.medianWindow ?? VISION_DEFAULTS.medianWindow;
    if (this.samples.length > n) this.samples.splice(0, this.samples.length - n);
  }

  /** A new camera session: drop the old frames (calibration stats stay with the camera). */
  clearSamples(): void {
    this.samples = [];
  }

  get lastSampleAt(): number | null {
    return this.samples.length ? this.samples[this.samples.length - 1].at : null;
  }

  currentMedian(): number | null {
    return this.samples.length ? median(this.samples.map((s) => s.count)) : null;
  }

  /** Pair a manual count with the current camera median. Returns false with no samples. */
  calibrate(manual: number): boolean {
    const cam = this.currentMedian();
    if (cam === null) return false;
    this.stats = addCalibration(this.stats, cam, manual);
    return true;
  }

  quality(now: number) {
    return assessQuality({
      stats: this.stats,
      lastSampleAt: this.lastSampleAt,
      now,
      obstructed: this.obstructed,
      maxSampleAgeMs: this.opts.maxSampleAgeMs,
      maxAggregateError: this.opts.maxAggregateError,
    });
  }

  /** Returns an observation when the interval elapsed and a fresh median exists. */
  maybeEmit(now: number): QueueCountObservation | null {
    const interval = this.opts.emitIntervalMs ?? VISION_DEFAULTS.emitIntervalMs;
    if (this.lastEmitAt !== null && now - this.lastEmitAt < interval) return null;
    const value = this.currentMedian();
    const last = this.lastSampleAt;
    const maxAge = this.opts.maxSampleAgeMs ?? VISION_DEFAULTS.maxSampleAgeMs;
    if (value === null || last === null || now - last > maxAge) return null;
    this.lastEmitAt = now;
    return {
      ...this.ids,
      eventId: `${this.ids.sourceId}:${last}`,
      kind: 'camera_count',
      observedAt: last,
      value: Math.round(value),
      quality: this.quality(now).quality,
    };
  }
}

/** Manual-only observation (detector unavailable). Fresh staff counts are trusted. */
export function manualObservation(
  ids: { sourceId: string; venueId: string },
  count: number,
  now: number,
): QueueCountObservation {
  return {
    ...ids,
    eventId: `${ids.sourceId}:manual:${now}`,
    kind: 'manual_count',
    observedAt: now,
    value: Math.max(0, Math.round(count)),
    quality: 'good',
  };
}

/** Throttle helper for the capture loop: true when a new frame may be sent. */
export function shouldSendFrame(input: { busy: boolean; lastSentAt: number | null; now: number; maxFps?: number }): boolean {
  if (input.busy) return false;
  const minGap = 1000 / (input.maxFps ?? VISION_DEFAULTS.maxFps);
  return input.lastSentAt === null || input.now - input.lastSentAt >= minGap;
}
