import { describe, expect, it } from 'vitest';
import { mapFilterOf, placeKindsOf, venueInFilter } from '../src/features/attendee/map-filter';

describe('Cozi filter on the map', () => {
  it('carries any Cozi chip, one or several, onto the map', () => {
    expect(mapFilterOf('all', null)).toEqual([]);
    expect(mapFilterOf('bar', null)).toEqual(['bar']);
    expect(mapFilterOf('bar', 'coffee')).toEqual(['coffee']);
    const f = mapFilterOf('all', ['coffee', 'ride']);
    expect(venueInFilter(f, 'bar')).toBe(false);
    expect([...placeKindsOf(f)!].sort()).toEqual(['coffee', 'ride']);
    expect(placeKindsOf(mapFilterOf('all', 'activation'))).toBeNull();
  });
});
