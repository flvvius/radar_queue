import { describe, expect, it } from 'vitest';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { DEFAULT_ZONE_ID, DOT_OFFSET, resolveUserZoneId, userLocationFor } from '@/features/attendee/user-location';

// Regression: the map showed "BAR 13 · 0 m" while the blue dot sat somewhere else.
describe('user location', () => {
  it('draws the dot at the zone distances are measured from, for every venue and for unknown', () => {
    for (const id of [null, 'nope', ...NIBIRU_VENUES.map((v) => v.id)]) {
      const zone = VENUE_BY_ID[resolveUserZoneId(id)];
      const dot = userLocationFor(id);
      expect(dot.svgX - zone.svgX).toBe(DOT_OFFSET.x);
      expect(dot.svgY - zone.svgY).toBe(DOT_OFFSET.y);
    }
  });

  it('falls back to BAR 13 when the fan has not said where they are', () => {
    expect(resolveUserZoneId(null)).toBe(DEFAULT_ZONE_ID);
    expect(VENUE_BY_ID[DEFAULT_ZONE_ID].name).toMatch(/BAR 13/i);
  });
});
