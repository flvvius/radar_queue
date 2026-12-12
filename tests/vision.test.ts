import { describe, expect, it } from 'vitest';
import {
  QueueCounter,
  addCalibration,
  aggregateError,
  assessQuality,
  countInZone,
  emptyCalibration,
  median,
  pointInPolygon,
  shouldSendFrame,
  type Detection,
  type Polygon,
} from '../src/features/vision/count-core';

const zone: Polygon = [
  { x: 0.2, y: 0.2 },
  { x: 0.8, y: 0.2 },
  { x: 0.8, y: 0.8 },
  { x: 0.2, y: 0.8 },
];
const person = (footX: number, footY: number, score = 0.9, label = 'person'): Detection => ({
  label,
  score,
  x: footX - 0.05,
  y: footY - 0.3,
  width: 0.1,
  height: 0.3,
});

describe('vision count core', () => {
  it('counts persons by bottom-center inside the polygon above threshold', () => {
    expect(pointInPolygon({ x: 0.5, y: 0.5 }, zone)).toBe(true);
    expect(pointInPolygon({ x: 0.9, y: 0.5 }, zone)).toBe(false);
    const dets = [
      person(0.5, 0.7), // in
      person(0.5, 0.9), // head in zone, feet outside
      person(0.4, 0.6, 0.34), // below threshold
      person(0.4, 0.6, 0.35), // at threshold
      person(0.6, 0.6, 0.95, 'dog'),
    ];
    expect(countInZone(dets, zone)).toBe(2);
  });

  it('emits one median observation per 5 s and never sums samples', () => {
    const c = new QueueCounter({ sourceId: 'cam-1', venueId: 'v1' });
    const t0 = Date.UTC(2026, 6, 1, 18, 0, 0);
    [3, 50, 4, 5, 4].forEach((n, i) => c.addSample(n, t0 + i * 200));
    const first = c.maybeEmit(t0 + 1000);
    expect(first).toMatchObject({ kind: 'camera_count', value: 4, venueId: 'v1', sourceId: 'cam-1', quality: 'weak' });
    expect(first!.eventId).toBe(`cam-1:${t0 + 800}`);
    expect(first!.observedAt).toBe(t0 + 800);
    c.addSample(6, t0 + 1200);
    expect(c.maybeEmit(t0 + 4000)).toBeNull();
    // window holds last 5 only: [50,4,5,4,6] → 5
    expect(c.maybeEmit(t0 + 6000)?.value).toBe(5);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('tracks aggregate error and empty-scene false positives separately', () => {
    let s = emptyCalibration();
    s = addCalibration(s, 12, 10);
    s = addCalibration(s, 7, 10);
    s = addCalibration(s, 2, 0);
    expect(aggregateError(s)).toBeCloseTo(5 / 20);
    expect(s.emptySceneFalsePositives).toBe(2);
    expect(s.pairs).toBe(2);
  });

  it('marks the source weak when uncalibrated, stale or above 25% error', () => {
    const now = 1_000_000;
    const good = addCalibration(emptyCalibration(), 9, 10);
    expect(assessQuality({ stats: good, lastSampleAt: now - 1000, now }).quality).toBe('good');
    expect(assessQuality({ stats: emptyCalibration(), lastSampleAt: now, now }).reasons).toContain('uncalibrated');
    expect(assessQuality({ stats: good, lastSampleAt: now - 121_000, now }).reasons).toContain('stale');
    const bad = addCalibration(emptyCalibration(), 13, 10);
    expect(assessQuality({ stats: bad, lastSampleAt: now, now }).reasons).toContain('high_error');
  });

  it('drops frames while busy and caps at 5 fps', () => {
    expect(shouldSendFrame({ busy: true, lastSentAt: null, now: 0 })).toBe(false);
    expect(shouldSendFrame({ busy: false, lastSentAt: 0, now: 150 })).toBe(false);
    expect(shouldSendFrame({ busy: false, lastSentAt: 0, now: 200 })).toBe(true);
  });
});
