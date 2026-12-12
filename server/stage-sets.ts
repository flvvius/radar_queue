/**
 * Stage set timetable in SQLite, read by the fan trip wizard.
 *
 * GET /api/stage-sets -> { ok, sets: StageSetSlot[], demo: boolean }
 *
 * On startup the demo timetable (STAGE_SET_SLOTS) is seeded with INSERT OR IGNORE:
 * a restart never duplicates rows nor overwrites one an operator edited.
 * Public data only (no passes or squads). Rows with demo = 0 are a confirmed lineup.
 */
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { STAGE_SET_SLOTS, type StageSetSlot } from '../src/engine/trip-planner.js';
import { festivalNightMinutes, sanitizeStageSets } from '../src/engine/stage-sets.js';

export function seedStageSets(db: DatabaseSync, nowMs = Date.now()): void {
  db.exec(`CREATE TABLE IF NOT EXISTS stage_sets (
    id TEXT PRIMARY KEY,
    stage_id TEXT NOT NULL,
    label TEXT NOT NULL,
    clock TEXT NOT NULL,
    night_order INTEGER NOT NULL,
    demo INTEGER NOT NULL DEFAULT 1,
    created_at_ms INTEGER NOT NULL
  )`);
  const ins = db.prepare(
    'INSERT OR IGNORE INTO stage_sets (id, stage_id, label, clock, night_order, demo, created_at_ms) VALUES (?, ?, ?, ?, ?, 1, ?)',
  );
  for (const s of STAGE_SET_SLOTS) ins.run(s.id, s.stageId, s.label, s.clock, festivalNightMinutes(s.clock), nowMs);
}

export function listStageSets(db: DatabaseSync): StageSetSlot[] {
  const rows = db
    .prepare('SELECT id, stage_id, label, clock, demo FROM stage_sets ORDER BY night_order, id')
    .all() as Array<{ id: string; stage_id: string; label: string; clock: string; demo: number }>;
  return sanitizeStageSets(
    rows.map((r) => ({ id: r.id, stageId: r.stage_id, label: r.label, clock: r.clock, demo: r.demo !== 0 })),
  );
}

export function registerStageSetRoutes(app: FastifyInstance, deps: { db: DatabaseSync }): void {
  seedStageSets(deps.db);
  app.get('/api/stage-sets', async () => {
    const sets = listStageSets(deps.db);
    return { ok: true, sets, demo: sets.some((s) => s.demo) };
  });
}
