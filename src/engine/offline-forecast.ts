import type { VenueLiveState } from './types.js';
import { NIBIRU_VENUES, STAGE_SCHEDULE, walkMinBetween } from './nibiru-venues.js';

/**
 * Client-side deterministic offline stage-timetable fallback forecast.
 * Activates when the device has been offline >180s (or simulated offline >3m)
 * so fans never see dangerously stale green badges right as a headliner finishes.
 */
export function applyOfflineTimetableFallback(
  venues: Record<string, VenueLiveState>,
  elapsedOfflineSec: number,
  minutesUntilArenaEnd = 5,
): Record<string, VenueLiveState> {
  const dtMin = elapsedOfflineSec / 60;
  const tau = 18; // decay constant (min)
  const sigma = 9; // Gaussian wave spread (min)

  const out: Record<string, VenueLiveState> = {};

  for (const node of NIBIRU_VENUES) {
    const prev = venues[node.id];
    if (!prev) continue;

    if (node.kind === 'stage') {
      out[node.id] = { ...prev, isOfflineEstimate: true };
      continue;
    }

    const baseWait = node.kind === 'water' ? 1 : node.kind === 'toilet' ? 7 : 4;
    let waveBump = 0;

    for (const st of STAGE_SCHEDULE) {
      const weight = st.spilloverWeights[node.id] ?? 0;
      if (weight <= 0) continue;
      const walkM = walkMinBetween(st.stageId, node.id);
      const peakAt = minutesUntilArenaEnd + walkM + 4;
      // ~9.4% of the exit crowd × spillover still queued at the peak (fit to the live sim: Bar Nord ≈ 30 min)
      const peakWait = (st.expectedExitCrowd * 0.094 * weight) / Math.max(4, node.serviceRatePerMin);
      const exponent = -Math.pow(dtMin - peakAt, 2) / (2 * sigma * sigma);
      waveBump += peakWait * Math.exp(exponent);
    }

    const decayed = baseWait + (prev.waitMin - baseWait) * Math.exp(-dtMin / tau);
    const estWait = Number(Math.max(1, Math.min(40, decayed + waveBump)).toFixed(1));
    const severity =
      prev.opStatus !== 'open'
        ? 'paused'
        : estWait >= 15
          ? 'jam'
          : estWait >= 6
            ? 'build'
            : 'clear';

    out[node.id] = {
      ...prev,
      waitMin: estWait,
      effectiveWaitMin: estWait,
      severity,
      isOfflineEstimate: true,
    };
  }

  return out;
}
