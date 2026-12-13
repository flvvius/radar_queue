import type { CrowdFeedState } from '../src/engine/crowd-feed.js';
import type { CrowdFeed } from '../src/engine/types.js';
import { OBSERVATION_MAX_AGE_MS, type QueueObservation } from './queue-observations.js';

/** Project only fresh aggregate measurements onto the existing simulated grid.
 * The polygon is calibrated to the mapped cone. Within it density is an estimate,
 * since no individual positions come off the camera. Never mutate the base feed. */
export class FixedCameras {
  private samples = new Map<string, QueueObservation>();

  record(obs: QueueObservation) {
    this.samples.set(obs.venueId, obs);
  }

  clear() {
    this.samples.clear();
  }

  active(venueId: string, now: number) {
    const sample = this.samples.get(venueId);
    return !!sample && now - sample.observedAtMs <= OBSERVATION_MAX_AGE_MS;
  }

  expire(now: number) {
    const before = this.samples.size;
    for (const id of this.samples.keys()) if (!this.active(id, now)) this.samples.delete(id);
    return this.samples.size !== before;
  }

  project(base: CrowdFeed, state: CrowdFeedState, now: number): CrowdFeed {
    if (!this.samples.size) return base;
    const cells = new Map<number, { sum: number; weight: number }>();
    const cameras = base.cameras.map((cam, index) => {
      if (!cam.venueId || !this.active(cam.venueId, now)) return cam;
      const sample = this.samples.get(cam.venueId)!;
      const coverage = state.cover[index];
      let area = 0;
      for (const share of coverage.values()) area += share * base.cellM ** 2;
      if (area > 0) for (const [i, share] of coverage) {
        const cell = cells.get(i) ?? { sum: 0, weight: 0 };
        cell.sum += share * sample.value / area;
        cell.weight += share;
        cells.set(i, cell);
      }
      return { ...cam, count: sample.value, observedAtMs: sample.observedAtMs };
    });
    if (!cells.size) return base;
    const camera = base.camera.slice();
    const fused = base.fused.slice();
    for (const [i, cell] of cells) {
      const weight = 0.75 * Math.min(1, cell.weight);
      camera[i] = Math.round(100 * cell.sum / cell.weight) / 100;
      fused[i] = Math.round(100 * (weight * camera[i] + (1 - weight) * base.phone[i])) / 100;
    }
    return { ...base, cameras, camera, fused };
  }
}
