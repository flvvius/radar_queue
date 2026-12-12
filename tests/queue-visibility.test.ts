import { describe, expect, it } from 'vitest';
import { QUEUE_VENUES, parseHiddenQueues, serializeHiddenQueues } from '../src/features/attendee/queue-visibility';

describe('map queue visibility', () => {
  it('lists every queue venue and no stages', () => {
    expect(QUEUE_VENUES.length).toBeGreaterThan(0);
    expect(QUEUE_VENUES.every((v) => v.kind !== 'stage')).toBe(true);
  });

  it('round-trips hidden ids and drops unknown or bad values', () => {
    const id = QUEUE_VENUES[0].id;
    expect([...parseHiddenQueues(serializeHiddenQueues(new Set([id, 'gone-venue'])))]).toEqual([id]);
    expect(parseHiddenQueues('not json').size).toBe(0);
    expect(parseHiddenQueues('{"a":1}').size).toBe(0);
    expect(serializeHiddenQueues(new Set())).toBeNull();
    // Vendors on the site map can be hidden too.
    expect([...parseHiddenQueues(serializeHiddenQueues(new Set(['nib-219', 'fest-bar-3'])))]).toEqual(['fest-bar-3', 'nib-219']);
  });
});
