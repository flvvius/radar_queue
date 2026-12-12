import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import type { UserLocation } from './NibiruMap2D';

/** Where we assume the fan stands until they tell us (scan, map pick, trip planner): BAR 13. */
export const DEFAULT_ZONE_ID = 'bar-nord';

/** The one zone every surface measures from: the fan's zone when valid, else the default. */
export function resolveUserZoneId(zoneId: string | null | undefined): string {
  return zoneId && VENUE_BY_ID[zoneId] ? zoneId : DEFAULT_ZONE_ID;
}

/** Dot offset so it sits beside the venue pin instead of hiding the wait figure. */
export const DOT_OFFSET = { x: 16, y: 20 } as const;

/**
 * The blue dot is always drawn at the same zone that distances and routes are measured from.
 * Never place it anywhere else, or "0 m" and the dot disagree on the map.
 */
export function userLocationFor(zoneId: string | null | undefined): UserLocation {
  const v = VENUE_BY_ID[resolveUserZoneId(zoneId)];
  return { svgX: v.svgX + DOT_OFFSET.x, svgY: v.svgY + DOT_OFFSET.y, zoneId: zoneId ?? null };
}
