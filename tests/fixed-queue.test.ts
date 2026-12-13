import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Detection } from '../src/features/vision/count-core';
import { DEMO_CLIPS, STAFF_DEMO_CLIPS, demoClipActionLabel } from '../src/features/vision/demo-clips';
import {
  FIXED_QUEUE_ACTION_LABEL,
  FIXED_QUEUE_CLIP,
  FIXED_QUEUE_REFERENCES,
  FIXED_QUEUE_ZONE,
  VisionTelemetryIsolator,
  activeReferenceAt,
  classifyDetectionsInZone,
  clonePolygon,
  formatClipTime,
  isAllowedLocalWorkerFetch,
  polygonsEqual,
  validateFixedQueuePolygon,
} from '../src/features/vision/fixed-queue';

const person = (footX: number, footY: number, score = 0.85, label = 'person'): Detection => ({
  label,
  score,
  x: footX - 0.04,
  y: footY - 0.34,
  width: 0.08,
  height: 0.34,
});

describe('fixed-camera demo clip (#49)', () => {
  it('bundles fixed-queue.mp4 with a valid sub-zone polygon, action label and exact-time references', () => {
    const clipPath = resolve(process.cwd(), 'public', FIXED_QUEUE_CLIP.file);
    expect(existsSync(clipPath)).toBe(true);
    expect(statSync(clipPath).size).toBeGreaterThan(100_000);

    expect(DEMO_CLIPS.map((c) => c.id)).toEqual(['campclar-queue', 'nawaka-food-line', 'portsmouth-queue']);
    expect(DEMO_CLIPS.some((c) => c.id === FIXED_QUEUE_CLIP.id)).toBe(false);
    expect(STAFF_DEMO_CLIPS[0]).toBe(FIXED_QUEUE_CLIP);
    expect(STAFF_DEMO_CLIPS.slice(1)).toEqual(DEMO_CLIPS);
    expect(demoClipActionLabel(FIXED_QUEUE_CLIP)).toBe('Exemplu · cameră fixă');
    expect(FIXED_QUEUE_ACTION_LABEL).toBe('Exemplu · cameră fixă');
    expect(FIXED_QUEUE_CLIP.cameraMode).toBe('fixed');
    expect(FIXED_QUEUE_CLIP.licence).toBe('CC0 1.0');

    const check = validateFixedQueuePolygon(FIXED_QUEUE_ZONE);
    expect(check.valid).toBe(true);
    expect(check.area).toBeGreaterThan(0.03);
    expect(check.area).toBeLessThan(0.2);

    expect(FIXED_QUEUE_REFERENCES.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < FIXED_QUEUE_REFERENCES.length; i++) {
      expect(FIXED_QUEUE_REFERENCES[i].atSec).toBeGreaterThan(FIXED_QUEUE_REFERENCES[i - 1].atSec);
    }
  });

  it('counts people standing in the fixed queue approach and excludes foreground walkers and outside crowd', () => {
    const detections: Detection[] = [
      // Standing in the left queue approach (feet inside [0.18..0.55] x [0.76..0.92])
      person(0.23, 0.87),
      person(0.32, 0.87),
      person(0.38, 0.89),
      person(0.51, 0.91),
      // Foreground walkers crossing below y = 0.92 (body overlaps zone, feet outside -> excluded)
      person(0.28, 0.99),
      person(0.49, 0.99),
      // Far-left railing bystander (x < 0.18 -> excluded)
      person(0.10, 0.86),
      // Right-side dense group (x > 0.55 -> excluded)
      person(0.60, 0.95),
      person(0.75, 0.90),
      // Below threshold or non-person -> ignored
      person(0.35, 0.86, 0.2),
      person(0.35, 0.86, 0.95, 'handbag'),
    ];

    const split = classifyDetectionsInZone(detections, FIXED_QUEUE_ZONE);
    expect(split.inZone).toBe(4);
    expect(split.outsideZone).toBe(5);
    expect(split.classified.filter((c) => c.inZone)).toHaveLength(4);
    expect(split.classified.filter((c) => !c.inZone)).toHaveLength(5);
  });

  it('a restarted camera does not calibrate against frames from the stopped session', () => {
    const iso = new VisionTelemetryIsolator({ sourceId: 'staff-1', venueId: 'bar-nord' });
    const t0 = Date.UTC(2026, 6, 1, 20, 0, 0);
    iso.beginSession('webcam');
    iso.recordDetection(iso.issueFrameTicket(), [person(0.3, 0.86), person(0.4, 0.88)], FIXED_QUEUE_ZONE, t0);
    iso.stopSession();
    iso.beginSession('webcam');
    expect(iso.recordManual(7, t0 + 600_000, true).kind).not.toBe('calibrated');
    expect(iso.liveCounter.stats.pairs).toBe(0);
  });

  it('keeps demo counts and manual inputs completely isolated from live venue telemetry', () => {
    const iso = new VisionTelemetryIsolator({ sourceId: 'staff-1', venueId: 'bar-nord' });
    const t0 = Date.UTC(2026, 6, 1, 20, 0, 0);

    // 1. Live webcam establishes a real calibrated sample.
    iso.beginSession('webcam');
    const liveTicket = iso.issueFrameTicket();
    const liveRes = iso.recordDetection(liveTicket, [person(0.3, 0.86), person(0.4, 0.88)], FIXED_QUEUE_ZONE, t0);
    expect(liveRes.accepted).toBe(true);
    expect(liveRes.isDemo).toBe(false);
    expect(liveRes.observation).toMatchObject({ kind: 'camera_count', value: 2, venueId: 'bar-nord' });
    expect(iso.recordManual(2, t0 + 1_000, true)).toEqual({ kind: 'calibrated', observation: null, emptyScene: false });
    expect(iso.liveCounter.stats.pairs).toBe(1);

    // 2. Switch to demo clip: never emits observations, never touches liveCounter or live calibration.
    iso.beginSession('demo');
    const demoTicket = iso.issueFrameTicket();
    const manyInZone = [
      person(0.22, 0.86),
      person(0.28, 0.87),
      person(0.35, 0.88),
      person(0.42, 0.89),
      person(0.50, 0.90),
      person(0.49, 0.99), // foreground walker excluded
    ];
    for (let i = 0; i < 6; i++) {
      const r = iso.recordDetection(demoTicket, manyInZone, FIXED_QUEUE_ZONE, t0 + 10_000 + i * 2_000);
      expect(r.accepted).toBe(true);
      expect(r.isDemo).toBe(true);
      expect(r.inZone).toBe(5);
      expect(r.outsideZone).toBe(1);
      expect(r.observation).toBeNull();
    }
    expect(iso.demoCounter.currentMedian()).toBe(5);
    expect(iso.liveCounter.currentMedian()).toBe(2);
    expect(iso.liveCounter.stats.pairs).toBe(1);

    // Manual submit during demo mode is blocked from live telemetry.
    expect(iso.recordManual(5, t0 + 25_000, true)).toEqual({ kind: 'blocked_demo', observation: null });
    expect(iso.recordManual(5, t0 + 25_000, false)).toEqual({ kind: 'blocked_demo', observation: null });
    expect(iso.liveCounter.stats.pairs).toBe(1);

    // 3. Stop demo and resume live webcam: live calibration survives, demo samples are gone.
    iso.stopSession();
    expect(iso.demoCounter.currentMedian()).toBeNull();
    expect(iso.liveCounter.currentMedian()).toBe(2);
    expect(iso.liveCounter.stats.pairs).toBe(1);
  });

  it('drops async or late detections after stop, replay/seek, or switching from demo to webcam', () => {
    const iso = new VisionTelemetryIsolator({ sourceId: 'staff-1', venueId: 'bar-nord' });
    const t0 = Date.UTC(2026, 6, 1, 20, 5, 0);

    // Demo frame sent before replay
    iso.beginSession('demo');
    const preReplayTicket = iso.issueFrameTicket();
    expect(
      iso.recordDetection(preReplayTicket, [person(0.25, 0.86), person(0.35, 0.87)], FIXED_QUEUE_ZONE, t0).inZone,
    ).toBe(2);
    expect(iso.demoCounter.currentMedian()).toBe(2);

    // Replay resets demo median and invalidates in-flight pre-replay ticket
    iso.replay();
    expect(iso.demoCounter.currentMedian()).toBeNull();
    const lateReplay = iso.recordDetection(preReplayTicket, [person(0.25, 0.86)], FIXED_QUEUE_ZONE, t0 + 500);
    expect(lateReplay.ignored).toBe(true);
    expect(lateReplay.observation).toBeNull();
    expect(iso.demoCounter.currentMedian()).toBeNull();

    // Fresh post-replay ticket is accepted locally (still no live telemetry)
    const postReplayTicket = iso.issueFrameTicket();
    const freshDemo = iso.recordDetection(postReplayTicket, [person(0.3, 0.88)], FIXED_QUEUE_ZONE, t0 + 800);
    expect(freshDemo.accepted).toBe(true);
    expect(freshDemo.observation).toBeNull();
    expect(iso.demoCounter.currentMedian()).toBe(1);

    // Switch immediately from demo to live webcam while a demo frame is still in flight
    const staleDemoTicket = iso.issueFrameTicket();
    iso.beginSession('webcam');
    const lateDemoIntoLive = iso.recordDetection(
      staleDemoTicket,
      [person(0.25, 0.86), person(0.35, 0.87), person(0.45, 0.88)],
      FIXED_QUEUE_ZONE,
      t0 + 10_000,
    );
    expect(lateDemoIntoLive.ignored).toBe(true);
    expect(lateDemoIntoLive.observation).toBeNull();
    expect(iso.liveCounter.currentMedian()).toBeNull();

    // Stop also rejects any in-flight live ticket
    const liveTicket = iso.issueFrameTicket();
    iso.stopSession();
    const lateAfterStop = iso.recordDetection(liveTicket, [person(0.3, 0.86)], FIXED_QUEUE_ZONE, t0 + 15_000);
    expect(lateAfterStop.ignored).toBe(true);
    expect(lateAfterStop.observation).toBeNull();
    expect(iso.liveCounter.currentMedian()).toBeNull();

    // Canceled startup: a demo session stopped before completion rejects stale tickets
    const startupToken = iso.beginSession('demo');
    const canceledStartupTicket = iso.issueFrameTicket();
    expect(iso.stopSession()).toBeGreaterThan(startupToken);
    expect(iso.isTicketCurrent(canceledStartupTicket)).toBe(false);
    const lateStartup = iso.recordDetection(canceledStartupTicket, [person(0.3, 0.86)], FIXED_QUEUE_ZONE, t0 + 20_000);
    expect(lateStartup.ignored).toBe(true);
    expect(lateStartup.observation).toBeNull();
  });

  it('tracks active timestamped reference points, time formatting and safe polygon cloning', () => {
    expect(activeReferenceAt(FIXED_QUEUE_REFERENCES, 0.0).active).toBeNull();
    expect(activeReferenceAt(FIXED_QUEUE_REFERENCES, 0.5).active?.atSec).toBe(0.5);
    expect(activeReferenceAt(FIXED_QUEUE_REFERENCES, 4.6).active?.atSec).toBe(4.5);
    expect(activeReferenceAt(FIXED_QUEUE_REFERENCES, 5.5).active?.atSec).toBe(5.5);
    expect(activeReferenceAt(FIXED_QUEUE_REFERENCES, 7.8).active?.atSec).toBe(7.5);

    expect(formatClipTime(0)).toBe('0:00');
    expect(formatClipTime(4.5, true)).toBe('0:04,5');
    expect(formatClipTime(-1, true)).toBe('0:00,0');

    const copy = clonePolygon(FIXED_QUEUE_ZONE);
    expect(polygonsEqual(copy, FIXED_QUEUE_ZONE)).toBe(true);
    copy[0].x = 0.25;
    expect(polygonsEqual(copy, FIXED_QUEUE_ZONE)).toBe(false);
    expect(FIXED_QUEUE_ZONE[0].x).toBe(0.18);
  });

  it('allows only same-origin GET asset reads in the local vision worker and blocks outbound analytics', () => {
    const origin = 'http://localhost:5173';
    // Bundled same-origin GET reads are allowed
    expect(isAllowedLocalWorkerFetch('/vision/efficientdet_lite0.tflite', undefined, origin)).toBe(true);
    expect(isAllowedLocalWorkerFetch(`${origin}/assets/vision_wasm_internal.wasm`, { method: 'GET' }, origin)).toBe(true);
    expect(isAllowedLocalWorkerFetch(new URL('/vision/efficientdet_lite0.tflite', origin), undefined, origin)).toBe(true);

    // MediaPipe internal analytics POST and other cross-origin requests are blocked
    expect(isAllowedLocalWorkerFetch('https://odml.pa.googleapis.com/v1/log', { method: 'POST' }, origin)).toBe(false);
    expect(isAllowedLocalWorkerFetch('https://odml.pa.googleapis.com/v1/log', undefined, origin)).toBe(false);
    expect(isAllowedLocalWorkerFetch('https://storage.googleapis.com/mediapipe-models/model.tflite', { method: 'GET' }, origin)).toBe(false);

    // Same-origin non-GET requests are also blocked inside the local detector worker
    expect(isAllowedLocalWorkerFetch('/api/v1/observations/batch', { method: 'POST' }, origin)).toBe(false);
    expect(isAllowedLocalWorkerFetch('/vision/efficientdet_lite0.tflite', undefined, 'null')).toBe(false);
  });
});
