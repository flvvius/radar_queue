/**
 * Stage set timetable helpers shared by the server seed and the fan client.
 * Pure: no storage, network or wall-clock reads.
 */
import { VENUE_BY_ID } from './nibiru-venues.js';
import { parseClockMinutes, type StageSetSlot } from './trip-planner.js';

/** Festival-night order: 00:00–11:59 counts as after 23:59. */
export function festivalNightMinutes(clock: string): number {
  const m = parseClockMinutes(clock);
  if (m === null) return Number.POSITIVE_INFINITY;
  return m < 12 * 60 ? m + 1440 : m;
}

/** Validates an untrusted list (API body or cached copy); drops bad rows, sorts by festival night. */
export function sanitizeStageSets(raw: unknown): StageSetSlot[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StageSetSlot[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    const stageId = typeof o.stageId === 'string' ? o.stageId : '';
    const clock = typeof o.clock === 'string' ? o.clock : '';
    const venue = VENUE_BY_ID[stageId];
    if (!id || seen.has(id) || !venue || venue.kind !== 'stage' || parseClockMinutes(clock) === null) continue;
    seen.add(id);
    out.push({
      id,
      stageId,
      stageName: typeof o.stageName === 'string' && o.stageName ? o.stageName : venue.shortName,
      label: typeof o.label === 'string' && o.label ? o.label.slice(0, 80) : venue.shortName,
      clock,
      demo: o.demo !== false,
    });
  }
  return out.sort((a, b) => festivalNightMinutes(a.clock) - festivalNightMinutes(b.clock));
}
