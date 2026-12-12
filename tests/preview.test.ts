import { describe, expect, it } from 'vitest';
import { addClockMinutes, buildPreview } from '../src/engine/preview';

describe('buildPreview', () => {
  it('returns a 0..15 origin forecast with HH:MM labels and per-minute queues', () => {
    const r = buildPreview({ agents: 400, initialQueues: { 'bar-nord': 60 }, setDelayMin: 5 }, '23:58');
    expect(r.forecast.map((p) => p.minuteOffset)).toEqual([...Array(16).keys()]);
    expect(r.forecast[2].label).toBe('00:00');
    expect(r.forecast[0].observedMin).toBe(r.branches.NO_ACTION.waitSeries['bar-nord'][0]);
    expect(r.forecast[15].cappedVouchersMin).toBe(r.branches.CAPPED_VOUCHERS.waitSeries['bar-nord'][15]);
    expect(r.branches.MAP_ONLY.queueSeries['bar-nord']).toHaveLength(16);
    expect(r.summary.CAPPED_VOUCHERS.policy).toBe('CAPPED_VOUCHERS');
    expect(addClockMinutes('x', 3)).toBe('T+3');
  });
});
