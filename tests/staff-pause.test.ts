import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';

// Issue #44: staff choose and revise the pause length; the server keeps the deadline per venue.
describe('staff pause duration', () => {
  it('short pause, extend, shorten, expiry, early resume, stale edits, restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-pause-'));
    const dbPath = path.join(dir, 'radar.db');
    let now = 1_800_000_000_000;
    const mk = () => new RadarStore({ dbPath, autoTick: false, now: () => now, crowdUptake: false, seed: 3 });
    const bar = 'sunset-bar';
    let store = mk();
    const live = () => store.snapshot().venues[bar];
    try {
      expect(store.setVenueStatus(bar, 'open', 'amber').ok).toBe(true);
      // validation on the server too
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 0 }).error).toBe('INVALID_PAUSE_DURATION');
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 61 }).error).toBe('INVALID_PAUSE_DURATION');
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 2.5 }).error).toBe('INVALID_PAUSE_DURATION');
      expect(store.setVenueStatus(bar, 'paused_ice', undefined, { minutes: 5 }).error).toBe('INVALID_PAUSE_DURATION');

      // short pause
      const t0 = now;
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 5, ifOpStatus: 'open' }).ok).toBe(true);
      expect(live().manualPause).toEqual({ startedAtMs: t0, untilMs: t0 + 5 * 60_000, durationMin: 5 });
      expect(live().staffOverride).toBe('amber'); // wait setting untouched

      // extend from another phone: same start, new end
      now += 60_000;
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 15, ifOpStatus: 'paused_manual', ifPauseStartedAtMs: t0 }).ok).toBe(true);
      expect(live().manualPause?.untilMs).toBe(t0 + 15 * 60_000);
      // shorten
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 3, ifPauseStartedAtMs: t0 }).ok).toBe(true);
      expect(live().manualPause?.durationMin).toBe(3);

      // a wait-band tap keeps status and deadline
      expect(store.setVenueStatus(bar, undefined, 'red').ok).toBe(true);
      expect(live().opStatus).toBe('paused_manual');
      expect(live().manualPause?.untilMs).toBe(t0 + 3 * 60_000);

      // restart: the deadline survives
      store.close();
      store = mk();
      expect(live().opStatus).toBe('paused_manual');
      expect(live().manualPause).toEqual({ startedAtMs: t0, untilMs: t0 + 3 * 60_000, durationMin: 3 });
      expect(live().staffOverride).toBe('red');

      // expiry never reopens
      now = t0 + 10 * 60_000;
      store.step(10);
      expect(live().opStatus).toBe('paused_manual');

      // Ops reports a POS fault; a stale resume or edit from the old pause is refused
      expect(store.setVenueStatus(bar, 'paused_pos').ok).toBe(true);
      expect(live().manualPause).toBeNull();
      expect(store.setVenueStatus(bar, 'open', undefined, { ifOpStatus: 'paused_manual', ifPauseStartedAtMs: t0 }).error).toBe('PAUSE_CHANGED');
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 10, ifOpStatus: 'paused_manual', ifPauseStartedAtMs: t0 }).error).toBe('PAUSE_CHANGED');
      expect(live().opStatus).toBe('paused_pos');

      // a newer manual pause is not reopened by a stale timer from the first one
      expect(store.setVenueStatus(bar, 'open', undefined, { ifOpStatus: 'paused_pos' }).ok).toBe(true);
      now += 1_000;
      const t1 = now;
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 10, ifOpStatus: 'open' }).ok).toBe(true);
      expect(store.setVenueStatus(bar, 'open', undefined, { ifOpStatus: 'paused_manual', ifPauseStartedAtMs: t0 }).error).toBe('PAUSE_CHANGED');
      // a second phone pausing on top of it is refused too (it saw the bar open)
      expect(store.setVenueStatus(bar, 'paused_manual', undefined, { minutes: 5, ifOpStatus: 'open' }).error).toBe('PAUSE_CHANGED');
      expect(live().manualPause?.startedAtMs).toBe(t1);

      // early resume with the current view
      expect(store.setVenueStatus(bar, 'open', undefined, { ifOpStatus: 'paused_manual', ifPauseStartedAtMs: t1 }).ok).toBe(true);
      expect(live().opStatus).toBe('open');
      expect(live().manualPause).toBeNull();
      expect(live().staffOverride).toBe('red');
    } finally {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
