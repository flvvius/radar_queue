import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SiteModel } from '../src/lib/site-model';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween } from '../src/engine/nibiru-venues';
import { layoutMapPlaces } from '../src/features/attendee/MapPlaces2D';
import { buildMapPlaces, hasQueue, walkFromSvg, type MapPlace } from '../src/features/attendee/place-queues';
import { placeRoute, venueRoute } from '../src/features/attendee/map-route';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8')) as SiteModel;
const places = buildMapPlaces(site, true);
const avoid = NIBIRU_VENUES.filter((v) => v.kind !== 'stage').map((v) => ({ x: v.svgX, y: v.svgY }));

const layout = (ps: MapPlace[], close: boolean, k: number, shown: (id: string) => boolean = () => true) =>
  layoutMapPlaces({ places: ps, areaNames: [], tier: close ? 2 : 1, close, k, avoid, pinFilter: 'all', selectedPlaceId: null, isQueueShown: shown });

describe('fan map bubbles', () => {
  const queues = places.filter((p) => hasQueue(p.kind));

  it('close up, every shown queue has its own pill, none overlap, a hidden one has none', () => {
    const hidden = queues[0].id;
    const { pills, icons } = layout(places, true, 14, (id) => id !== hidden);
    expect(pills.every((q) => q.members.length === 1)).toBe(true);
    const ids = pills.map((q) => q.members[0].id);
    expect(new Set(ids).size).toBe(queues.length - 1);
    expect(ids).not.toContain(hidden);
    expect(icons.map((p) => p.id).filter((id) => id === hidden).length).toBeLessThanOrEqual(1);
  });

  it('two stalls on one point get two pills, the moved one keeps an anchor on the real spot', () => {
    const a = queues.find((p) => p.tier === 2)!;
    const b: MapPlace = { ...a, id: 'twin', name: 'Twin' };
    const { pills } = layout([a, b], true, 14);
    expect(pills).toHaveLength(2);
    const moved = pills.find((q) => q.anchor)!;
    expect(moved.anchor).toEqual({ x: a.svgX, y: a.svgY });
    expect(Math.hypot(pills[0].x - pills[1].x, pills[0].y - pills[1].y)).toBeGreaterThan(0);
  });

  it('a dense cluster spreads apart close up but still groups at mid zoom', () => {
    const c = queues[5];
    const dense = Array.from({ length: 9 }, (_, i) => ({ ...c, id: `d${i}`, svgX: c.svgX + (i % 3) * 0.3, svgY: c.svgY + Math.floor(i / 3) * 0.3 }));
    const near = layout(dense, true, 14).pills;
    expect(near).toHaveLength(9);
    const far = layout(dense, false, 3).pills;
    expect(far.length).toBeLessThan(9);
  });
});

describe('route preview', () => {
  const from = { svgX: VENUE_BY_ID['bar-nord'].svgX, svgY: VENUE_BY_ID['bar-nord'].svgY, zoneId: 'bar-nord' };

  it('goes to the exact place with the card numbers, and says when the fan is already there', () => {
    const p = places.find((q) => q.kind === 'food' && walkFromSvg(q, from).meters > 100)!;
    const r = placeRoute(p, from);
    expect(r.status).toBe('straight');
    expect([r.toX, r.toY]).toEqual([p.svgX, p.svgY]);
    expect(r.meters).toBe(walkFromSvg(p, from).meters);
    const there = placeRoute(p, { svgX: p.svgX, svgY: p.svgY, zoneId: null });
    expect(there.status).toBe('here');
    expect(there.path).toBeNull();
  });

  it('a measured venue follows its sheet distance; routing to B replaces A', () => {
    const other = NIBIRU_VENUES.find((v) => v.kind === 'bar' && v.id !== 'bar-nord')!;
    const r = venueRoute(site, other, from);
    expect(r.meters).toBe(walkMetersBetween('bar-nord', other.id));
    expect(venueRoute(site, VENUE_BY_ID['bar-nord'], from).status).toBe('here');
    const [a, b] = places.filter((q) => q.kind === 'bar');
    expect(placeRoute(b, from).toX).not.toBe(placeRoute(a, from).toX);
  });
});
