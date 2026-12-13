// Stationary-camera demo example, fixed polygon helpers and live/demo telemetry isolation.
// Pure logic: no DOM, network or wall-clock reads, so transitions and late-frame races stay testable.
import {
  QueueCounter,
  VISION_DEFAULTS,
  footPoint,
  manualObservation,
  pointInPolygon,
  type Detection,
  type Point,
  type Polygon,
  type QueueCountObservation,
} from './count-core';
import type { DemoClip, ManualReferencePoint } from './demo-clips';

export const FIXED_QUEUE_ACTION_LABEL = 'Exemplu · cameră fixă';

/**
 * Ground-plane queue approach zone at the left of the dense Auteuil Métro line.
 * Counting uses each person's bottom-center (foot point), so walkers crossing the
 * lower foreground (feet at y ≈ 0.96–1.00), bystanders by the far-left railing
 * (x < 0.18) and the denser right-side group (x > 0.55) stay outside this polygon.
 */
export const FIXED_QUEUE_ZONE: Polygon = [
  { x: 0.18, y: 0.76 },
  { x: 0.55, y: 0.76 },
  { x: 0.55, y: 0.92 },
  { x: 0.18, y: 0.92 },
];

/**
 * Manual reference headcounts sampled at exact timestamps from fixed-queue.mp4.
 * Counts are approximate because people in the back row overlap and passing
 * foreground walkers briefly occlude part of the zone; no accuracy claims are made.
 */
export const FIXED_QUEUE_REFERENCES: readonly ManualReferencePoint[] = [
  {
    atSec: 0.5,
    inQueueApprox: '≈7–8',
    outsideSummary: '≈12+ în afara zonei (dreapta și stânga)',
    note: 'Coada vizibilă în zona fixă; fără trecători în prim-plan.',
  },
  {
    atSec: 2.5,
    inQueueApprox: '≈8',
    outsideSummary: '≈12+ în afara zonei',
    note: 'Un militar intră pe marginea stângă a zonei; stânga-extremă și dreapta rămân excluse.',
  },
  {
    atSec: 4.5,
    inQueueApprox: '≈6–7',
    outsideSummary: '2 trecători în prim-plan + grupul din dreapta excluși',
    note: 'Trecătoarea din prim-plan traversează pe sub zonă (picioare sub marginea de jos) și acoperă parțial centrul.',
  },
  {
    atSec: 5.5,
    inQueueApprox: '≈6',
    outsideSummary: '2 trecători în prim-plan + grupul din dreapta excluși',
    note: 'Ambii trecători din prim-plan au picioarele sub poligon (excluși) și obturează scurt capătul drept.',
  },
  {
    atSec: 7.5,
    inQueueApprox: '≈7–8',
    outsideSummary: '≈12+ în afara zonei',
    note: 'Prim-planul se eliberează din nou; suprapunere în rândul din spate.',
  },
];

export const FIXED_QUEUE_CLIP: DemoClip = {
  id: 'fixed-queue',
  label: 'Cameră fixă',
  actionLabel: FIXED_QUEUE_ACTION_LABEL,
  cameraMode: 'fixed',
  file: 'vision/demo/fixed-queue.mp4',
  zone: FIXED_QUEUE_ZONE,
  manualCount: '≈6–8 în zona fixă (aprox., ocluzie)',
  referenceCounts: FIXED_QUEUE_REFERENCES,
  zoneNote:
    'Poligon fix pe intrarea din stânga a cozii (baza picioarelor). Trecătorii din prim-plan, marginea stângă și grupul din dreapta sunt excluși.',
  credit: 'Lucien Le Saint, Musée Albert-Kahn (Wikimedia Commons)',
  licence: 'CC0 1.0',
  sourceUrl: 'https://commons.wikimedia.org/wiki/File:Queue_devant_le_m%C3%A9tro_Auteuil_-_AI94461.webm',
};

export function demoClipActionLabel(clip: Pick<DemoClip, 'label' | 'actionLabel'>): string {
  return clip.actionLabel ?? `Clip demo: ${clip.label}`;
}

/**
 * Pure policy for the dedicated local vision detector worker: allow only same-origin
 * GET reads (bundled model/WASM assets) and block outbound or non-GET analytics calls
 * such as MediaPipe's internal POST to odml.pa.googleapis.com/v1/log.
 */
export function isAllowedLocalWorkerFetch(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  workerOrigin: string,
): boolean {
  if (!workerOrigin || workerOrigin === 'null') return false;
  const isReq = typeof Request !== 'undefined' && input instanceof Request;
  const method = (init?.method ?? (isReq ? input.method : 'GET')).toUpperCase();
  if (method !== 'GET') return false;
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const parsed = new URL(rawUrl, workerOrigin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === workerOrigin;
  } catch {
    return false;
  }
}

export function clonePolygon(zone: Polygon): Polygon {
  return zone.map((p) => ({ x: p.x, y: p.y }));
}

export function polygonsEqual(a: Polygon, b: Polygon, eps = 1e-4): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].x - b[i].x) > eps || Math.abs(a[i].y - b[i].y) > eps) return false;
  }
  return true;
}

/** Shoelace area in normalized [0..1]² coordinates. */
export function polygonArea(zone: Polygon): number {
  if (zone.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < zone.length; i++) {
    const a = zone[i];
    const b = zone[(i + 1) % zone.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

export function isFullFrameZone(zone: Polygon): boolean {
  return polygonArea(zone) >= 0.95;
}

export function validateFixedQueuePolygon(zone: Polygon): { valid: boolean; area: number; reason?: string } {
  if (zone.length < 3) return { valid: false, area: 0, reason: 'Poligonul necesită cel puțin 3 colțuri.' };
  for (const p of zone) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) {
      return { valid: false, area: 0, reason: 'Coordonatele zonei trebuie să fie în intervalul [0, 1].' };
    }
  }
  const area = polygonArea(zone);
  if (area < 0.005) return { valid: false, area, reason: 'Zona este prea mică.' };
  if (area >= 0.95) return { valid: false, area, reason: 'Zona fixă trebuie să fie o sub-zonă, nu întregul cadru.' };
  return { valid: true, area };
}

export interface ClassifiedDetection {
  detection: Detection;
  inZone: boolean;
  foot: Point;
}

export interface ZoneSplit {
  inZone: number;
  outsideZone: number;
  classified: ClassifiedDetection[];
}

/**
 * Split person detections above threshold into inside-zone (counted) vs. outside-zone (excluded).
 * Uses the exact same footPoint + pointInPolygon rule as countInZone in count-core.ts.
 */
export function classifyDetectionsInZone(
  detections: readonly Detection[],
  zone: Polygon,
  scoreThreshold: number = VISION_DEFAULTS.scoreThreshold,
): ZoneSplit {
  const classified: ClassifiedDetection[] = [];
  let inZone = 0;
  let outsideZone = 0;
  const hasPolygon = zone.length >= 3;
  for (const d of detections) {
    if (d.label !== 'person' || d.score < scoreThreshold) continue;
    const foot = footPoint(d);
    const inside = hasPolygon && pointInPolygon(foot, zone);
    classified.push({ detection: d, inZone: inside, foot });
    if (inside) inZone++;
    else outsideZone++;
  }
  return { inZone, outsideZone, classified };
}

/** Find the active and next manual reference points for a given playback time in seconds. */
export function activeReferenceAt(
  points: readonly ManualReferencePoint[],
  currentSec: number,
  toleranceSec = 0.25,
): { active: ManualReferencePoint | null; next: ManualReferencePoint | null } {
  if (!points.length) return { active: null, next: null };
  const t = Number.isFinite(currentSec) && currentSec >= 0 ? currentSec : 0;
  let active: ManualReferencePoint | null = null;
  let next: ManualReferencePoint | null = null;
  for (const pt of points) {
    if (pt.atSec <= t + toleranceSec) {
      active = pt;
    } else if (!next) {
      next = pt;
    }
  }
  return { active, next };
}

export function formatClipTime(sec: number, showTenths = false): string {
  if (!Number.isFinite(sec) || sec < 0) return showTenths ? '0:00,0' : '0:00';
  const mins = Math.floor(sec / 60);
  if (showTenths) {
    const rem = sec - mins * 60;
    const whole = Math.floor(rem);
    const tenths = Math.floor((rem - whole) * 10 + 1e-6);
    return `${mins}:${String(whole).padStart(2, '0')},${tenths}`;
  }
  const wholeSec = Math.floor(sec % 60);
  return `${mins}:${String(wholeSec).padStart(2, '0')}`;
}

export type CaptureSessionMode = 'none' | 'demo' | 'user_clip' | 'webcam';

export interface FrameTicket {
  sessionToken: number;
  replayEpoch: number;
  mode: CaptureSessionMode;
}

export interface DetectionRecordResult {
  accepted: boolean;
  ignored: boolean;
  isDemo: boolean;
  inZone: number;
  outsideZone: number;
  median: number | null;
  observation: QueueCountObservation | null;
}

export type ManualSubmitOutcome =
  | { kind: 'blocked_demo'; observation: null }
  | { kind: 'throttled'; observation: null }
  | { kind: 'calibrated'; observation: null; emptyScene: boolean }
  | { kind: 'manual_observation'; observation: QueueCountObservation };

/**
 * Isolates demo clip detections and playback state from live venue telemetry.
 *
 * Guarantees:
 * 1. Demo sessions write only into an ephemeral demoCounter and NEVER emit QueueCountObservation.
 * 2. Local test files can be calibrated, but only webcams can stage camera readings.
 * 3. Every frame is bound to a (sessionToken, replayEpoch, mode) ticket; late or async worker
 *    results arriving after stop, replay, seek or source switch are discarded cleanly.
 */
export class VisionTelemetryIsolator {
  private ids: { sourceId: string; venueId: string };
  private _sessionToken = 0;
  private _replayEpoch = 0;
  private _mode: CaptureSessionMode = 'none';
  private _liveCounter: QueueCounter;
  private _demoCounter: QueueCounter;
  private _lastCalibrationAt: number | null = null;

  constructor(ids: { sourceId: string; venueId: string }) {
    this.ids = { ...ids };
    this._liveCounter = new QueueCounter(this.ids);
    this._demoCounter = new QueueCounter(this.ids);
  }

  get sessionToken(): number {
    return this._sessionToken;
  }

  get replayEpoch(): number {
    return this._replayEpoch;
  }

  get mode(): CaptureSessionMode {
    return this._mode;
  }

  get isDemo(): boolean {
    return this._mode === 'demo';
  }

  get liveCounter(): QueueCounter {
    return this._liveCounter;
  }

  get demoCounter(): QueueCounter {
    return this._demoCounter;
  }

  /** Counter matching the current view: demoCounter during demo playback, liveCounter otherwise. */
  activeCounter(): QueueCounter {
    return this._mode === 'demo' ? this._demoCounter : this._liveCounter;
  }

  beginSession(mode: Exclude<CaptureSessionMode, 'none'>): number {
    this._sessionToken += 1;
    this._replayEpoch = 0;
    this._mode = mode;
    if (mode === 'demo') {
      this._demoCounter = new QueueCounter(this.ids);
    } else {
      this.resetMeasurement();
    }
    return this._sessionToken;
  }

  /** Never carry a calibration or in-flight frame across a change of source, zone or scan mode. */
  resetMeasurement(): void {
    this._replayEpoch++;
    if (this.isDemo) this._demoCounter = new QueueCounter(this.ids);
    else {
      this._liveCounter = new QueueCounter(this.ids);
      this._lastCalibrationAt = null;
    }
  }

  stopSession(): number {
    this._sessionToken += 1;
    this._replayEpoch = 0;
    this._mode = 'none';
    this._demoCounter = new QueueCounter(this.ids);
    return this._sessionToken;
  }

  /**
   * Advance the replay/seek epoch without dropping the active session.
   * Invalidates any in-flight worker detections from before the seek and clears demo rolling history.
   */
  replay(): number {
    this._replayEpoch += 1;
    if (this._mode === 'demo') {
      this._demoCounter = new QueueCounter(this.ids);
    }
    return this._replayEpoch;
  }

  resetIds(ids: { sourceId: string; venueId: string }): number {
    this.ids = { ...ids };
    this._sessionToken += 1;
    this._replayEpoch = 0;
    this._mode = 'none';
    this._liveCounter = new QueueCounter(this.ids);
    this._demoCounter = new QueueCounter(this.ids);
    this._lastCalibrationAt = null;
    return this._sessionToken;
  }

  issueFrameTicket(): FrameTicket | null {
    if (this._mode === 'none') return null;
    return {
      sessionToken: this._sessionToken,
      replayEpoch: this._replayEpoch,
      mode: this._mode,
    };
  }

  isTicketCurrent(ticket: FrameTicket | null): boolean {
    return (
      ticket !== null &&
      this._mode !== 'none' &&
      ticket.sessionToken === this._sessionToken &&
      ticket.replayEpoch === this._replayEpoch &&
      ticket.mode === this._mode
    );
  }

  recordDetection(
    ticket: FrameTicket | null,
    detections: readonly Detection[],
    zone: Polygon,
    nowMs: number,
  ): DetectionRecordResult {
    if (!this.isTicketCurrent(ticket)) {
      return {
        accepted: false,
        ignored: true,
        isDemo: this._mode === 'demo',
        inZone: 0,
        outsideZone: 0,
        median: this.activeCounter().currentMedian(),
        observation: null,
      };
    }

    const split = classifyDetectionsInZone(detections, zone);
    const hasPolygon = zone.length >= 3;

    if (this._mode === 'demo') {
      if (hasPolygon) {
        this._demoCounter.addSample(split.inZone, nowMs);
      }
      // Demo counts NEVER emit to live venue telemetry.
      return {
        accepted: true,
        ignored: false,
        isDemo: true,
        inZone: split.inZone,
        outsideZone: split.outsideZone,
        median: this._demoCounter.currentMedian(),
        observation: null,
      };
    }

    let observation: QueueCountObservation | null = null;
    if (hasPolygon) {
      this._liveCounter.addSample(split.inZone, nowMs);
      if (this._mode === 'webcam') observation = this._liveCounter.maybeEmit(nowMs);
    }
    return {
      accepted: true,
      ignored: false,
      isDemo: false,
      inZone: split.inZone,
      outsideZone: split.outsideZone,
      median: this._liveCounter.currentMedian(),
      observation,
    };
  }

  recordManual(value: number, nowMs: number, detectorReady: boolean): ManualSubmitOutcome {
    if (this._mode === 'demo') {
      return { kind: 'blocked_demo', observation: null };
    }
    const cameraLive = this._mode !== 'none' && detectorReady && this._liveCounter.currentMedian() !== null;
    if (cameraLive) {
      if (this._lastCalibrationAt !== null && nowMs - this._lastCalibrationAt < VISION_DEFAULTS.calibrationIntervalMs) {
        return { kind: 'throttled', observation: null };
      }
      this._liveCounter.calibrate(value);
      if (this._liveCounter.stats.emptySceneFalsePositives) this._liveCounter.obstructed = true;
      this._lastCalibrationAt = nowMs;
      return { kind: 'calibrated', observation: null, emptyScene: value === 0 };
    }
    return {
      kind: 'manual_observation',
      observation: manualObservation(this.ids, value, nowMs),
    };
  }
}
