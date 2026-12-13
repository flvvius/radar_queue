import { expect, it } from 'vitest';
import { buildApp } from '../server/app';
import { mergeViews, projectTile, tiles } from '../src/features/vision/dense';

it('counts overlapping views once and drops a box clipped by an internal seam', () => {
  const person = { label: 'person', score: 0.7, x: 0.2, y: 0.2, width: 0.1, height: 0.3 };
  const [whole] = projectTile(person, tiles[0]);
  expect(mergeViews([whole, { ...whole, x: whole.x + 0.001, score: 0.5 }, person])).toEqual([whole, person]);
  expect(projectTile({ ...person, y: 0.7 }, tiles[0])).toEqual([]);
});

it('scopes fixed counts, updates the queue and density, then restores simulation even while paused', async () => {
  let now = Date.now();
  const { app, store } = await buildApp({
    serveStatic: false,
    storeOptions: { dbPath: ':memory:', autoTick: false, crowdFeed: true, now: () => now },
    env: { RADAR_STAFF_CODES: 'bar-nord:test-camera' },
  });
  try {
    const login = await app.inject({ method: 'POST', url: '/api/session/login', payload: { code: 'test-camera', venueId: 'bar-nord' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const before = store.snapshot().crowd!;
    const obs = { kind: 'fixed_camera_count', venueId: 'bar-nord', sourceId: 'cam-bar-nord',
      quality: 'good', observedAt: now, eventId: 'fixed-001', value: 101 };
    const res = await app.inject({
      method: 'POST', url: '/api/v1/observations/batch', headers: { cookie },
      payload: { observations: [
        { ...obs, venueId: 'sunset-bar', sourceId: 'cam-sunset-bar' },
        { ...obs, sourceId: 'cam-center-stage' }, { ...obs, quality: 'weak' },
        { ...obs, observedAt: now - 121000 }, obs, obs,
      ] },
    });
    expect(res.json().results.map((r: { status: string }) => r.status))
      .toEqual(['forbidden', 'rejected', 'rejected', 'rejected', 'accepted', 'duplicate']);
    const state = store.snapshot();
    expect(state.venues['bar-nord'].queueLengthEst).toBe(101);
    expect(state.crowd!.cameras.filter(c => c.observedAtMs)).toMatchObject([{ id: 'cam-bar-nord', count: 101 }]);
    expect(state.crowd!.camera).not.toEqual(before.camera);
    expect(state.crowd!.fused).not.toEqual(before.fused);
    expect(state.crowd!.phone).toEqual(before.phone);
    store.setSimSpeed(undefined, true);
    now += 121000;
    store.step();
    expect(store.snapshot().crowd).toEqual(before);
  } finally {
    await app.close();
    store.close();
  }
});
