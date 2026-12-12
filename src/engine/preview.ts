/**
 * Private what-if preview: a pure wrapper over the digital twin.
 * It never touches live store state. The caller passes the full TwinParams
 * (live inputs + what-if overrides) and the HH:MM clock label for minute 0.
 * Every figure returned is Modelled.
 */

import type { ForecastPoint, RadarWorldState } from './types.js';
import { runDigitalTwin, TWIN_ORIGIN_ID, type TwinParams, type TwinRunResult } from './digital-twin.js';

export const PREVIEW_HORIZON_MIN = 15;

export interface PreviewResult {
  summary: RadarWorldState['whatIfSummary'];
  forecast: ForecastPoint[];
  elapsedMs: number;
  branches: TwinRunResult['branches'];
}

/** "HH:MM" + n minutes -> "HH:MM" (wraps at midnight). Falls back to "T+n" if the label is not HH:MM. */
export function addClockMinutes(clockLabel: string, minutes: number): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clockLabel.trim());
  if (!m) return minutes === 0 ? clockLabel : `T+${minutes}`;
  const total = (((Number(m[1]) * 60 + Number(m[2]) + minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function buildPreview(params: TwinParams, clockLabel: string): PreviewResult {
  const horizonMin = Math.max(PREVIEW_HORIZON_MIN, params.horizonMin ?? PREVIEW_HORIZON_MIN);
  const r = runDigitalTwin({ ...params, horizonMin });
  const at = (s: number[] | undefined, i: number): number | null => {
    if (!s || !s.length) return null;
    return s[Math.min(i, s.length - 1)] ?? null;
  };
  const na = r.branches.NO_ACTION.waitSeries[TWIN_ORIGIN_ID];
  const mo = r.branches.MAP_ONLY.waitSeries[TWIN_ORIGIN_ID];
  const cv = r.branches.CAPPED_VOUCHERS.waitSeries[TWIN_ORIGIN_ID];
  const forecast: ForecastPoint[] = [];
  for (let off = 0; off <= PREVIEW_HORIZON_MIN; off++) {
    forecast.push({
      minuteOffset: off,
      label: addClockMinutes(clockLabel, off),
      // minute 0 is the shared starting point of all branches (same inputs, same draws)
      observedMin: off === 0 ? at(na, 0) : null,
      noActionMin: at(na, off),
      mapOnlyMin: at(mo, off),
      cappedVouchersMin: at(cv, off),
    });
  }
  return {
    summary: {
      NO_ACTION: r.branches.NO_ACTION.summary,
      MAP_ONLY: r.branches.MAP_ONLY.summary,
      CAPPED_VOUCHERS: r.branches.CAPPED_VOUCHERS.summary,
    },
    forecast,
    elapsedMs: r.elapsedMs,
    branches: r.branches,
  };
}
