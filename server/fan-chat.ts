/**
 * Fan chat: "where is the nearest free bar?", "how do I get to the toilets?".
 *
 * POST /api/fan/chat { messages: [{ role, content }], fromVenueId?, locale?: 'ro' | 'en' | 'auto' }
 *   -> { ok, reply, venueIds, source: 'llm' | 'rules' }
 *
 * Answers come from the live venue table (waits, open/closed, walking metres on
 * the real paths). Claude Haiku 5.5 through the OpenCode Zen gateway words the
 * answer when OPENCCODE_API is set; otherwise, or on any error, a rules answer
 * built from the same table is returned. Public data only: no passes, squads or
 * vouchers reach the model.
 */
import type { FastifyInstance } from 'fastify';
import type { RadarWorldState } from '../src/engine/types.js';
import { STAGE_SCHEDULE, VENUE_BY_ID } from '../src/engine/nibiru-venues.js';
import {
  DEFAULT_FROM,
  KIND_RO,
  detectKind,
  detectLocale,
  rulesAnswer,
  venueTable,
  venuesMentioned,
  type ChatLocale,
  type VenueRow,
} from '../src/engine/fan-chat-rules.js';
import { guidePromptBlock } from '../src/engine/festival-guide.js';
import { placeLabel, zoneText } from '../src/engine/place-label.js';

const MODEL = 'claude-haiku-5-5';
const BASE_URL = process.env.OPENCCODE_BASE_URL || 'https://opencode.ai/zen';
const TIMEOUT_MS = 8_000;
const MAX_TURNS = 12;
const MAX_CHARS = 500;

export interface ChatTurn { role: 'user' | 'assistant'; content: string }

export { detectKind, rulesAnswer, venueTable, venuesMentioned };
export type { VenueRow };

function systemPrompt(rows: VenueRow[], fromVenueId: string, locale: ChatLocale): string {
  // English answers copy names from this table, so it carries the English labels (Water station, Toilets)
  const loc = locale === 'en' ? 'en' : 'ro';
  const fromName = placeLabel(VENUE_BY_ID[fromVenueId]?.name ?? VENUE_BY_ID[DEFAULT_FROM]!.name, loc);
  const table = rows
    .map((r) => `${placeLabel(r.name, loc)} | ${KIND_RO[r.kind]} | ${zoneText(r.zone, loc)} | ${r.open ? 'deschis' : 'ÎNCHIS'} | ${r.kind === 'stage' ? '-' : `${r.waitMin} min`} | ${r.walkM} m | ${r.walkMin} min`)
    .join('\n');
  const sets = STAGE_SCHEDULE.map((s) => `${VENUE_BY_ID[s.stageId]?.name}: ${s.artist}, se termină la ${s.endClock}`).join('\n');
  return [
    'Ești asistentul Queue Radar pentru fanii festivalului Nibiru (Costinești, pe plajă).',
    'Ajuți cu: unde e cel mai apropiat bar/mâncare/apă/toaletă liber, cât e coada, cum ajungi pe jos, plus întrebări generale despre festival (program, acces, plată, ce ai voie să aduci, transport).',
    `Fanul este acum lângă: ${fromName}. Distanțele de mai jos sunt pe căile reale de pe hartă, de la el.`,
    'Locuri (nume | tip | zonă | stare | coadă | distanță | pe jos):',
    table,
    'Program scene:',
    sets,
    guidePromptBlock(),
    'Reguli: folosește doar cifrele din tabel, copiate exact; nu inventa locuri, prețuri sau orare.',
    'Pentru cozi, deschis/închis și distanțe tabelul live are mereu prioritate față de ghid și sfaturi; sfaturile despre ore sunt generale, nu date live.',
    'La întrebări generale răspunzi din ghid; ce nu e în ghid spui că nu știi și trimiți la beach-please.ro sau nibiru.net.',
    'Când recomanzi, cântărește coada + drumul și scrie numele locului exact ca în tabel.',
    'Ca alternativă propui doar un loc de același tip cu ce caută fanul (bar pentru băutură, mâncare pentru mâncare); nu trimite pe cineva care vrea mâncare la un bar sau invers.',
    'Pentru direcții dă zona și distanța; harta din aplicație arată traseul când fanul apasă pe nume.',
    'Un loc ÎNCHIS nu îl recomanzi. Pentru urgențe medicale sau de siguranță trimite fanul la cel mai apropiat steward sau la 112.',
    `Răspunde scurt (max 4 rânduri), prietenos, în ${locale === 'en' ? 'engleză' : 'română'}. Fără markdown.`,
  ].join('\n');
}

/** Plain fetch to the gateway's Anthropic-compatible /v1/messages (the SDK's credential
 *  resolution does not forward the key to a non-Anthropic base URL). */
/* A rejected key waits 5 min before the next try: a passing 401/403 must not silence the model until restart. */
let keyRejectedAtMs = 0;
const KEY_RETRY_MS = 5 * 60_000;
async function askModel(turns: ChatTurn[], system: string): Promise<string | null> {
  const apiKey = process.env.OPENCCODE_API;
  if (!apiKey || Date.now() - keyRejectedAtMs < KEY_RETRY_MS) return null;
  try {
    const res = await fetch(`${BASE_URL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 400, system, messages: turns }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) keyRejectedAtMs = Date.now();
    if (!res.ok) return null;
    const data = (await res.json()) as { stop_reason?: string; content?: Array<{ type: string; text?: string }> };
    if (data.stop_reason === 'refusal') return null;
    const text = (data.content ?? []).map((b) => (b.type === 'text' ? b.text ?? '' : '')).join('').trim();
    return text || null;
  } catch {
    return null;
  }
}

export function parseTurns(raw: unknown): ChatTurn[] | null {
  if (!Array.isArray(raw)) return null;
  const turns = raw
    .slice(-MAX_TURNS)
    .filter((m): m is { role: string; content: string } => !!m && typeof m === 'object' && typeof (m as ChatTurn).content === 'string')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content.slice(0, MAX_CHARS).trim() }) as ChatTurn)
    .filter((m) => m.content);
  while (turns.length && turns[0]!.role !== 'user') turns.shift();
  if (!turns.length || turns[turns.length - 1]!.role !== 'user') return null;
  return turns;
}

/**
 * The fan's address for rate limits. Behind Fly the socket is the proxy, so every fan would share
 * one bucket; Fly's edge sets Fly-Client-IP itself. Elsewhere (local, tests) the socket is the client.
 */
export function clientIp(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }): string {
  const h = req.headers['fly-client-ip'];
  return typeof h === 'string' && h.length > 0 && h.length <= 64 ? h : (req.socket.remoteAddress ?? '');
}

export function registerFanChatRoutes(app: FastifyInstance, deps: { snapshot: () => Pick<RadarWorldState, 'venues'> }) {
  const hits = new Map<string, number[]>();
  const limited = (ip: string) => {
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
    // Past the limit, stop recording: a flood must not grow (and re-filter) this list without bound.
    if (recent.length <= 20) recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 5_000) {
      // drop idle addresses first, then the oldest; never wipe everyone's count at once
      for (const [k, v] of hits) if (now - (v[v.length - 1] ?? 0) >= 60_000) hits.delete(k);
      for (const k of hits.keys()) {
        if (hits.size <= 4_000) break;
        hits.delete(k);
      }
    }
    return recent.length > 20;
  };

  app.post('/api/fan/chat', async (req, reply) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const turns = parseTurns(b.messages);
    if (!turns) return reply.code(400).send({ ok: false, error: 'BAD_MESSAGES' });
    if (limited(clientIp(req))) return reply.code(429).send({ ok: false, error: 'RATE_LIMITED' });
    const from = typeof b.fromVenueId === 'string' && VENUE_BY_ID[b.fromVenueId] ? b.fromVenueId : DEFAULT_FROM;
    const question = turns[turns.length - 1]!.content;
    // the app's language setting wins; 'auto' (or none) follows the fan's own words
    const locale: ChatLocale = b.locale === 'en' || b.locale === 'ro' ? b.locale : detectLocale(question);
    const rows = venueTable(deps.snapshot(), from);
    reply.header('cache-control', 'no-store');

    const text = await askModel(turns, systemPrompt(rows, from, locale));
    if (text) {
      const venueIds = venuesMentioned(text);
      return { ok: true, reply: text, venueIds, source: 'llm' as const };
    }
    const knownFrom = typeof b.fromVenueId === 'string' && !!VENUE_BY_ID[b.fromVenueId];
    return { ok: true, ...rulesAnswer(rows, question, from, locale, { knownFrom }), source: 'rules' as const };
  });
}
