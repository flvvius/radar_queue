import { useEffect, useState } from 'react';
import { STAGE_SET_SLOTS, type StageSetSlot } from '@/engine/trip-planner';
import { sanitizeStageSets } from '@/engine/stage-sets';

export const STAGE_SETS_CACHE_KEY = 'qr_stage_sets_v1';

/** Last list from the server, or the bundled demo timetable (offline, first run, empty server list). */
export function readCachedStageSets(): StageSetSlot[] {
  try {
    const cached = sanitizeStageSets(JSON.parse(localStorage.getItem(STAGE_SETS_CACHE_KEY) ?? 'null'));
    if (cached.length) return cached;
  } catch {
    /* storage blocked or bad JSON */
  }
  return STAGE_SET_SLOTS;
}

// One server fetch per 5 minutes across TripPlanner mounts (#79): reopening the planner reuses it.
const FETCH_TTL_MS = 5 * 60_000;
let fetched: { at: number; promise: Promise<StageSetSlot[]> } | null = null;

function fetchStageSets(): Promise<StageSetSlot[]> {
  if (fetched && Date.now() - fetched.at < FETCH_TTL_MS) return fetched.promise;
  const promise = fetch('/api/stage-sets')
    .then((r) => (r.ok ? r.json() : null))
    .then((body: { sets?: unknown } | null) => {
      const next = sanitizeStageSets(body?.sets);
      if (next.length) {
        try {
          localStorage.setItem(STAGE_SETS_CACHE_KEY, JSON.stringify(next));
        } catch {
          /* quota / private mode */
        }
      }
      return next;
    })
    .catch(() => {
      fetched = null; // offline: try again on the next mount
      return [] as StageSetSlot[];
    });
  fetched = { at: Date.now(), promise };
  return promise;
}

/** Stage sets from GET /api/stage-sets, cached on the phone; falls back without blocking the wizard. */
export function useStageSets(): StageSetSlot[] {
  const [sets, setSets] = useState<StageSetSlot[]>(readCachedStageSets);
  useEffect(() => {
    let alive = true;
    void fetchStageSets().then((next) => {
      if (alive && next.length) setSets(next);
    });
    return () => {
      alive = false;
    };
  }, []);
  return sets;
}
