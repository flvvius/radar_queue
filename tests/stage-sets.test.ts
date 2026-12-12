import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import { listStageSets, registerStageSetRoutes, seedStageSets } from '../server/stage-sets';
import { STAGE_SET_SLOTS, resolveDeadlineMinutes } from '../src/engine/trip-planner';
import { findNextFavoriteSlot, sanitizePersonalSchedule } from '../src/engine/personal-schedule';

describe('stage sets: seeded timetable', () => {
  it('seeds a fresh db once, survives a restart without duplicates or overwrites, serves it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-sets-'));
    const file = path.join(dir, 'radar.sqlite');
    try {
      let db = new DatabaseSync(file);
      seedStageSets(db);
      const first = listStageSets(db);
      expect(first.map((s) => s.id)).toEqual(STAGE_SET_SLOTS.map((s) => s.id));
      expect(new Set(first.map((s) => s.stageId))).toEqual(new Set(['nibiru-arena', 'center-stage']));
      expect(first.every((s) => s.demo)).toBe(true);
      db.prepare("UPDATE stage_sets SET label = 'Ursus', demo = 0 WHERE id = 'arena-2315'").run();
      db.close();

      db = new DatabaseSync(file); // restart
      const app = Fastify();
      registerStageSetRoutes(app, { db });
      const res = await app.inject({ method: 'GET', url: '/api/stage-sets' });
      const body = res.json() as { ok: boolean; sets: typeof first };
      expect(body.ok).toBe(true);
      expect(body.sets).toHaveLength(STAGE_SET_SLOTS.length);
      expect(body.sets.find((s) => s.id === 'arena-2315')).toMatchObject({ label: 'Ursus', demo: false });
      // festival-night order: after-midnight sets come last
      expect(body.sets.at(-1)?.clock).toBe('01:00');
      await app.close();
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a set after midnight gives the right deadline and saved favourites still resolve', () => {
    const slot = STAGE_SET_SLOTS.find((s) => s.id === 'center-0005')!;
    expect(resolveDeadlineMinutes({ deadlineMode: 'clock', deadlineMin: 15, deadlineClock: slot.clock }, '23:50')).toBe(15);
    const saved = sanitizePersonalSchedule({ favoriteSlotIds: ['center-0005', 'gone'], followSchedule: true });
    expect(saved.favoriteSlotIds).toEqual(['center-0005']);
    expect(findNextFavoriteSlot(saved.favoriteSlotIds, '23:50')?.slot.stageId).toBe('center-stage');
  });
});
