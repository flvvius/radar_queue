import { useCallback, useState } from 'react';
import type { VenueKind } from '@/engine/types';
import { NIBIRU_VENUES } from '@/engine/nibiru-venues';

/**
 * Which venues and vendors show their wait on the fan map. The fan picks them one by one;
 * the choice stays on this phone only (localStorage), never goes to the server.
 * We store the hidden ids, so a venue added later shows by default.
 */

export const QUEUE_VISIBILITY_KEY = 'qr_map_hidden_queues_v1';

/** Venues that have a queue (stages have none). */
export const QUEUE_VENUES = NIBIRU_VENUES.filter((v) => v.kind !== 'stage');
const QUEUE_IDS = new Set(QUEUE_VENUES.map((v) => v.id));
/** Vendors on the site map (place-queues.ts): building ids and festival points. */
const PLACE_ID = /^(nib-\d+|fest-[a-z]+-\d+)$/;
const isKnown = (id: string) => QUEUE_IDS.has(id) || PLACE_ID.test(id);

export const KIND_LABEL_RO: Record<Exclude<VenueKind, 'stage'>, string> = {
  bar: 'Baruri',
  food: 'Mâncare',
  water: 'Apă',
  toilet: 'Toalete',
};

/** Parse the stored value; unknown ids and bad JSON are dropped. */
export function parseHiddenQueues(raw: string | null): Set<string> {
  if (!raw) return new Set();
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return new Set();
    return new Set(list.filter((id): id is string => typeof id === 'string' && isKnown(id)));
  } catch {
    return new Set();
  }
}

export function serializeHiddenQueues(hidden: Set<string>): string | null {
  const ids = [...hidden].filter(isKnown).sort();
  return ids.length ? JSON.stringify(ids) : null;
}

function read(): Set<string> {
  try {
    return parseHiddenQueues(localStorage.getItem(QUEUE_VISIBILITY_KEY));
  } catch {
    return new Set();
  }
}

function write(hidden: Set<string>) {
  try {
    const v = serializeHiddenQueues(hidden);
    if (v === null) localStorage.removeItem(QUEUE_VISIBILITY_KEY);
    else localStorage.setItem(QUEUE_VISIBILITY_KEY, v);
  } catch {
    // private mode: the choice lasts for this visit only
  }
}

export interface QueueVisibility {
  hidden: Set<string>;
  isShown: (venueId: string) => boolean;
  toggle: (venueId: string) => void;
  /** Show or hide a group of venues at once (e.g. all bars). */
  setMany: (venueIds: string[], shown: boolean) => void;
}

export function useQueueVisibility(): QueueVisibility {
  const [hidden, setHidden] = useState<Set<string>>(read);
  const commit = useCallback((next: Set<string>) => {
    write(next);
    setHidden(next);
  }, []);
  const isShown = useCallback((id: string) => !hidden.has(id), [hidden]);
  const toggle = useCallback(
    (id: string) => {
      const next = new Set(hidden);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      commit(next);
    },
    [hidden, commit],
  );
  const setMany = useCallback(
    (ids: string[], shown: boolean) => {
      const next = new Set(hidden);
      for (const id of ids) {
        if (shown) next.delete(id);
        else next.add(id);
      }
      commit(next);
    },
    [hidden, commit],
  );
  return { hidden, isShown, toggle, setMany };
}
