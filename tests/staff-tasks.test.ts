import { describe, expect, it } from 'vitest';
import { staffPath, staffVenuesFor, taskForVenue, taskFromPath, venueFromSearch } from '../src/features/staff/staff-tasks';

describe('staff workspace tasks', () => {
  it('scopes places to the session and picks the starting page by venue type', () => {
    expect(staffVenuesFor({ venues: [] })).toEqual([]);
    expect(staffVenuesFor({ venues: ['refill'] })).toEqual([]);
    const all = staffVenuesFor({ venues: ['*'] });
    expect(all.some((v) => v.kind === 'stage')).toBe(false);
    expect(all.map((v) => v.id)).toContain('wc-promenada');

    const [bar] = staffVenuesFor({ venues: ['sunset-bar'] });
    const [wc] = staffVenuesFor({ venues: ['wc-promenada'] });
    expect(taskForVenue(bar, null)).toBe('scan');
    expect(taskForVenue(wc, null)).toBe('queue');
    // a queue-only place never opens the scanner, even from a scan URL
    expect(taskForVenue(wc, taskFromPath('/staff/scanare'))).toBe('queue');
    expect(taskForVenue(bar, taskFromPath('/staff/activitate'))).toBe('activity');
  });

  it('round-trips page and place through the URL', () => {
    const url = new URL(staffPath('queue', 'food-court'), 'https://x');
    expect(taskFromPath(url.pathname)).toBe('queue');
    expect(venueFromSearch(url.search)).toBe('food-court');
    expect(taskFromPath('/staff')).toBeNull();
  });
});
