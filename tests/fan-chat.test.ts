import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerFanChatRoutes, rulesAnswer, venueTable } from '../server/fan-chat';
import type { VenueLiveState } from '../src/engine/types';

const live = (waitMin: number, extra: Partial<VenueLiveState> = {}) =>
  ({ effectiveWaitMin: waitMin, severity: 'clear', healthStatus: 'open', ...extra }) as VenueLiveState;

const venues: Record<string, VenueLiveState> = {
  'bar-nord': live(18),
  'sunset-bar': live(2),
  'beer-garden': live(1, { healthStatus: 'closed' }),
  'motans-bar': live(9),
};

describe('fan chat', () => {
  it('keeps «help me» alone for emergencies, and «heat» out of food', () => {
    const rows = venueTable({ venues }, 'bar-nord');
    expect(rulesAnswer(rows, 'help me', 'bar-nord', 'en').reply).toMatch(/112/);
    const toilet = rulesAnswer(rows, 'Can you help me find the nearest toilet?', 'bar-nord', 'en');
    expect(toilet.reply).not.toMatch(/112/);
    expect(rulesAnswer(rows, 'The heat is killing me', 'bar-nord', 'en').reply).toMatch(/for water/);
  });

  it('answers rules questions that name a place type from the guide, and «where» questions with places', () => {
    const rows = venueTable({ venues }, 'bar-nord');
    expect(rulesAnswer(rows, 'Can I bring food?', 'bar-nord', 'en').venueIds).toEqual([]);
    expect(rulesAnswer(rows, 'Pot să aduc apă?', 'bar-nord').venueIds).toEqual([]);
    expect(rulesAnswer(rows, 'Can I pay by card at the bar?', 'bar-nord', 'en').venueIds).toEqual([]);
    expect(rulesAnswer(rows, 'where is the nearest bar?', 'bar-nord', 'en').venueIds.length).toBeGreaterThan(0);
    expect(rulesAnswer(rows, 'a glass of water please', 'bar-nord', 'en').venueIds.length).toBeGreaterThan(0);
  });

  it('never says «you are here» when the phone does not know where the fan is, and uses their unit', () => {
    const rows = venueTable({ venues }, 'bar-nord');
    const r = rulesAnswer(rows, 'where is the shortest bar queue?', 'bar-nord', 'en', { knownFrom: false, dist: (m) => `${m * 3} ft` });
    expect(r.reply).not.toMatch(/you are here/);
    expect(r.reply).toMatch(/your spot is unknown/);
    expect(r.reply).toMatch(/\d+ ft/);
  });

  it('recommends the open bar with the lowest wait + walk, never a closed one', () => {
    const r = rulesAnswer(venueTable({ venues }, 'bar-nord'), 'unde e cel mai liber bar?', 'bar-nord');
    expect(r.venueIds).not.toContain('beer-garden');
    expect(r.venueIds[0]).toBe('sunset-bar'); // 2 min wait + 4 min walk beats Motans' 9 + 1
  });

  it('answers over HTTP without an API key using the rules fallback', async () => {
    delete process.env.OPENCCODE_API;
    const app = Fastify();
    registerFanChatRoutes(app, { snapshot: () => ({ venues }) });
    const res = await app.inject({ method: 'POST', url: '/api/fan/chat', payload: { messages: [{ role: 'user', content: 'cum ajung la Ursus Remix?' }] } });
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.source).toBe('rules');
    expect(body.venueIds).toEqual(['sunset-bar']);
    const bad = await app.inject({ method: 'POST', url: '/api/fan/chat', payload: { messages: [] } });
    expect(bad.statusCode).toBe(400);
  });

  it('answers general festival questions from the guide, but live waits still pick the place', () => {
    const rows = venueTable({ venues }, 'bar-nord');
    const gates = rulesAnswer(rows, 'La ce oră se deschid porțile?', 'bar-nord');
    expect(gates.reply).toContain('16:00');
    expect(gates.venueIds).toEqual([]);
    expect(rulesAnswer(rows, 'Can I bring a backpack?', 'bar-nord', 'en').reply).toContain('29×21×12');
    expect(rulesAnswer(rows, 'where is the nearest water station?', 'bar-nord', 'en').reply).not.toContain('DN39');
    const when = rulesAnswer(rows, 'when is the best time to grab a drink?', 'bar-nord', 'en');
    expect(when.reply).toMatch(/^Shortest queues for bars[\s\S]*\nTip: /);
    expect(when.venueIds[0]).toBe('sunset-bar');
    expect(when.venueIds).not.toContain('beer-garden');
  });
});
