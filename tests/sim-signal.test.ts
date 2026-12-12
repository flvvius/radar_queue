import { afterEach, describe, expect, it } from 'vitest';
import { degradeFix, setSimBadSignal } from '../src/features/attendee/sim-signal';
import { MAX_ACCURACY_M } from '../src/features/attendee/walk-nav';

const fix = { lat: 43.9647, lng: 28.644, accuracyM: 6 };

describe('weak signal simulation', () => {
  afterEach(() => setSimBadSignal(false));

  it('passes real fixes through untouched when off', () => {
    expect(degradeFix(fix)).toEqual(fix);
  });

  it('drops some fixes and blurs the rest, never reporting better accuracy than it drifts', () => {
    setSimBadSignal(true);
    let s = 7;
    const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    const out = Array.from({ length: 200 }, () => degradeFix(fix, rand));
    const kept = out.filter((f) => f !== null);
    expect(kept.length).toBeGreaterThan(80);
    expect(kept.length).toBeLessThan(200);
    for (const f of kept) {
      expect(f.accuracyM).toBeGreaterThanOrEqual(25);
      const driftM = Math.hypot((f.lat - fix.lat) * 110_574, (f.lng - fix.lng) * 111_320 * Math.cos((fix.lat * Math.PI) / 180));
      expect(driftM).toBeLessThanOrEqual(f.accuracyM);
    }
    // most simulated fixes are too vague to move the fan on the walk
    expect(kept.filter((f) => f.accuracyM > MAX_ACCURACY_M).length).toBeGreaterThan(kept.length / 2);
  });
});
