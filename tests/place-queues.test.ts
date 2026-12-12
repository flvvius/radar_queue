import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SiteModel } from '../src/lib/site-model';
import type { VenueLiveState } from '../src/engine/types';
import { NIBIRU_VENUES } from '../src/engine/nibiru-venues';
import { buildMapPlaces, estimatePlaceWait, hasQueue } from '../src/features/attendee/place-queues';

const site = JSON.parse(readFileSync('public/site/nibiru-site.json', 'utf8')) as SiteModel;

function liveAll(wait: number): Record<string, VenueLiveState> {
  return Object.fromEntries(
    NIBIRU_VENUES.map((v) => [v.id, { id: v.id, effectiveWaitMin: wait, opStatus: 'open', severity: 'clear' } as VenueLiveState]),
  );
}

describe('map places', () => {
  const places = buildMapPlaces(site, false);

  it('lists the named public places once, without staff rooms or the live-pinned ones', () => {
    expect(places.length).toBeGreaterThan(100);
    expect(places.some((p) => /Tehnic|Backstage|Depozitare/.test(p.name))).toBe(false);
    const pinned = new Set(NIBIRU_VENUES.flatMap((v) => v.mapFeatureIds ?? []));
    expect(places.some((p) => pinned.has(p.id))).toBe(false);
    expect(new Set(places.map((p) => p.id)).size).toBe(places.length);
  });

  it('every vendor gets a wait of at least 1 min when anything is measured', () => {
    for (const fest of [false, true]) {
      for (const p of buildMapPlaces(site, fest).filter((q) => hasQueue(q.kind))) {
        expect(estimatePlaceWait(p, liveAll(5))?.waitMin ?? 0).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('estimates follow the measured load and stay stable', () => {
    const food = places.find((p) => p.kind === 'food')!;
    const calm = estimatePlaceWait(food, liveAll(2))!;
    const busy = estimatePlaceWait(food, liveAll(14))!;
    expect(busy.waitMin).toBeGreaterThan(calm.waitMin);
    expect(estimatePlaceWait(food, liveAll(14))).toEqual(busy);
    expect(estimatePlaceWait(food, {})).toBeNull();
    const medical = places.find((p) => p.kind === 'medical')!;
    expect(estimatePlaceWait(medical, liveAll(14))).toBeNull();
  });
});
