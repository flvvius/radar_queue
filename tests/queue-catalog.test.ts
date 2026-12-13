import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SiteModel } from '../src/lib/site-model';
import { buildMapPlaces, hasQueue } from '../src/features/attendee/place-queues';
import { QUEUE_VENUES } from '../src/features/attendee/queue-visibility';
import { QUEUE_GROUPS, buildQueueCatalog } from '../src/features/attendee/queue-catalog';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8')) as SiteModel;

describe('queue catalog (shared by the map picker and the Cozi tab)', () => {
  it('keeps the category order the fan sees', () => {
    expect(QUEUE_GROUPS.map((g) => g.label)).toEqual([
      'Băuturi', 'Mâncare', 'Apă', 'Toalete',
      'Cafea', 'Distracție', 'Activități', 'Magazine', 'Beauty', 'Top-up', 'Intrări',
    ]);
  });

  it('lists every measured venue and every map vendor exactly once', () => {
    for (const fest of [false, true]) {
      const places = buildMapPlaces(site, fest);
      const ids = buildQueueCatalog(places).flatMap((g) => g.entries.map((e) => e.id));
      const expected = [...QUEUE_VENUES.map((v) => v.id), ...places.filter((p) => hasQueue(p.kind)).map((p) => p.id)];
      expect(new Set(ids).size).toBe(ids.length);
      expect([...ids].sort()).toEqual([...expected].sort());
    }
  });

  it('keeps map ids on vendors, so a tap opens that exact place', () => {
    const places = buildMapPlaces(site, true);
    const byId = new Map(places.map((p) => [p.id, p]));
    for (const g of buildQueueCatalog(places)) {
      for (const e of g.entries) if (e.source === 'place') expect(byId.get(e.id)).toBe(e.place);
    }
  });
});
