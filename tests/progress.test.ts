import { describe, expect, it } from 'vitest';
import { AREAS, FEATURES, LOG } from '../src/features/progress/progress-data';

// Keeps agent edits to the /progress data well-formed. See AGENTS.md → "Progress page".
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

describe('progress data', () => {
  it('has unique kebab-case ids in known areas', () => {
    const ids = FEATURES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of FEATURES) {
      expect(f.id, f.id).toMatch(ID);
      expect(AREAS, f.id).toContain(f.area);
      expect(f.title.trim(), f.id).not.toBe('');
      expect(f.what.trim(), f.id).not.toBe('');
    }
  });

  it('keeps status consistent with have / missing', () => {
    for (const f of FEATURES) {
      if (f.status === 'done') expect(f.missing, `${f.id} is done but lists missing work`).toEqual([]);
      if (f.status !== 'todo') expect(f.have.length, `${f.id} is ${f.status} but lists nothing that works`).toBeGreaterThan(0);
      if (f.status !== 'done') expect(f.missing.length, `${f.id} is ${f.status} but lists nothing missing`).toBeGreaterThan(0);
    }
  });

  it('uses real dates and logs newest first, pointing at known features', () => {
    const ids = new Set(FEATURES.map((f) => f.id));
    for (const f of FEATURES) {
      expect(f.updated, f.id).toMatch(DATE);
      expect(Number.isNaN(Date.parse(f.updated)), f.id).toBe(false);
    }
    expect(LOG.length).toBeGreaterThan(0);
    for (let i = 0; i < LOG.length; i++) {
      const l = LOG[i];
      expect(l.date).toMatch(DATE);
      expect(l.text.trim()).not.toBe('');
      for (const id of l.features) expect(ids, `log "${l.text}" names unknown feature ${id}`).toContain(id);
      if (i > 0) expect(l.date <= LOG[i - 1].date, `LOG must be newest first at "${l.text}"`).toBe(true);
    }
  });
});
