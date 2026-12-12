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
});
