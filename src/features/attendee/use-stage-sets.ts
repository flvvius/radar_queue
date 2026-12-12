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

/** Stage sets from GET /api/stage-sets, cached on the phone; falls back without blocking the wizard. */
export function useStageSets(): StageSetSlot[] {
  const [sets, setSets] = useState<StageSetSlot[]>(readCachedStageSets);
  useEffect(() => {
    let alive = true;
    fetch('/api/stage-sets')
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { sets?: unknown } | null) => {
        const next = sanitizeStageSets(body?.sets);
        if (!alive || next.length === 0) return;
        try {
          localStorage.setItem(STAGE_SETS_CACHE_KEY, JSON.stringify(next));
        } catch {
          /* quota / private mode */
        }
        setSets(next);
      })
      .catch(() => {
        /* offline: keep cached or bundled sets */
      });
    return () => {
      alive = false;
    };
  }, []);
  return sets;
}
