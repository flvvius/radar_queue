/**
 * Fan chat: "where is the nearest free bar?", "how do I get to the toilets?".
 *
 * POST /api/fan/chat { messages: [{ role, content }], fromVenueId?, locale? }
 *   -> { ok, reply, venueIds, source: 'llm' | 'rules' }
 *
 * Answers come from the live venue table (waits, open/closed, walking metres on
 * the real paths). Claude Haiku 5.5 through the OpenCode Zen gateway words the
 * answer when OPENCCODE_API is set; otherwise, or on any error, a rules answer
 * built from the same table is returned. Public data only: no passes, squads or
 * vouchers reach the model.
 */
import type { FastifyInstance } from 'fastify';
import type { RadarWorldState, VenueKind, VenueLiveState } from '../src/engine/types.js';
import { NIBIRU_VENUES, STAGE_SCHEDULE, VENUE_BY_ID, walkMetersBetween } from '../src/engine/nibiru-venues.js';

const MODEL = 'claude-haiku-5-5';
const BASE_URL = process.env.OPENCCODE_BASE_URL || 'https://opencode.ai/zen';
const TIMEOUT_MS = 8_000;
const MAX_TURNS = 12;
const MAX_CHARS = 500;
const DEFAULT_FROM = 'bar-nord';
const M_PER_MIN = 75;

export interface ChatTurn { role: 'user' | 'assistant'; content: string }

export interface VenueRow {
  id: string;
  name: string;
  kind: VenueKind;
  zone: string;
  open: boolean;
  waitMin: number;
  walkM: number;
  walkMin: number;
}

const KIND_RO: Record<VenueKind, string> = { stage: 'scenă', bar: 'bar', food: 'mâncare', water: 'apă', toilet: 'toaletă' };

function waitOf(st: VenueLiveState | undefined): number {
  if (!st) return 0;
  const ext = st as VenueLiveState & { displayWaitMin?: number };
  return Math.max(0, Math.round(typeof ext.displayWaitMin === 'number' ? ext.displayWaitMin : st.effectiveWaitMin));
}

function isOpen(st: VenueLiveState | undefined): boolean {
  if (!st) return true;
  if (st.healthStatus === 'closed' || st.healthStatus === 'paused') return false;
  return st.severity !== 'outage' && st.severity !== 'paused';
}

/** The public venue table the chat reasons over, nearest first. */
export function venueTable(state: Pick<RadarWorldState, 'venues'>, fromVenueId: string): VenueRow[] {
  const from = VENUE_BY_ID[fromVenueId] ? fromVenueId : DEFAULT_FROM;
  return NIBIRU_VENUES.map((v) => {
    const st = state.venues[v.id];
    const walkM = walkMetersBetween(from, v.id);
    return {
      id: v.id,
      name: v.name,
      kind: v.kind,
      zone: v.zoneLabel.split(' · ').slice(0, 2).join(' · '),
      open: isOpen(st),
      waitMin: v.kind === 'stage' ? 0 : waitOf(st),
      walkM,
      walkMin: Math.max(walkM > 0 ? 1 : 0, Math.round(walkM / M_PER_MIN)),
    };
  }).sort((a, b) => a.walkM - b.walkM);
}

const KIND_WORDS: Array<[VenueKind, RegExp]> = [
  ['toilet', /toalet|wc\b|baie|bathroom|toilet|restroom|pipi/i],
  ['water', /\bap[aă]\b|water|hidrat|s[eă]te|thirst/i],
  ['food', /m[aâ]ncare|food|burger|pizza|foame|hungry|eat|m[aă]nc/i],
  ['bar', /\bbar|bere|beer|drink|b[aă]utur|cocktail|ursus/i],
  ['stage', /scen|stage|concert|cânt|cant|dj|headliner|arena/i],
];

export function detectKind(text: string): VenueKind | null {
  for (const [k, re] of KIND_WORDS) if (re.test(text)) return k;
  return null;
}

/** Wait + walk there: the cost a fan actually pays. */
const cost = (r: VenueRow) => r.waitMin + r.walkMin;

export function rulesAnswer(rows: VenueRow[], question: string, fromVenueId: string): { reply: string; venueIds: string[] } {
  const kind = detectKind(question);
  const fromName = VENUE_BY_ID[fromVenueId]?.shortName ?? VENUE_BY_ID[DEFAULT_FROM]!.shortName;
  // A named venue wins over a category ("cum ajung la Sunset Bar?")
  const q = question.toLowerCase();
  const named = rows.find((r) => q.includes(r.name.toLowerCase()) || q.includes((VENUE_BY_ID[r.id]?.shortName ?? '\0').toLowerCase()));
  if (named) {
    const state = named.open ? (named.kind === 'stage' ? 'deschis' : `coadă ~${named.waitMin} min`) : 'închis acum';
    return {
      reply: `${named.name} (${named.zone}): ${named.walkM} m de la ${fromName}, ~${named.walkMin} min pe jos · ${state}. Apasă pe nume ca să vezi traseul pe hartă.`,
      venueIds: [named.id],
    };
  }
  const pool = rows.filter((r) => r.open && (kind ? r.kind === kind : r.kind !== 'stage'));
  if (!pool.length) {
    return { reply: kind ? `Nu e niciun loc de tip ${KIND_RO[kind]} deschis acum. Încearcă din nou în câteva minute.` : 'Nu găsesc niciun loc deschis acum.', venueIds: [] };
  }
  const best = [...pool].sort((a, b) => cost(a) - cost(b)).slice(0, 3);
  const lines = best.map((r, i) =>
    `${i + 1}. ${r.name} — ${r.kind === 'stage' ? '' : `coadă ~${r.waitMin} min · `}${r.walkM} m (~${r.walkMin} min pe jos)`,
  );
  const head = kind ? `Cele mai rapide (${KIND_RO[kind]}) de la ${fromName}:` : `Locuri libere acum, de la ${fromName}:`;
  return { reply: `${head}\n${lines.join('\n')}\nApasă pe un nume ca să vezi traseul.`, venueIds: best.map((r) => r.id) };
}

/** Venues the reply names, in order of appearance (max 3), for "show on map" buttons. */
export function venuesMentioned(text: string): string[] {
  const t = text.toLowerCase();
  const hits: Array<[number, string]> = [];
  for (const v of NIBIRU_VENUES) {
    const at = [v.name, v.shortName].map((n) => t.indexOf(n.toLowerCase())).filter((i) => i >= 0);
    if (at.length) hits.push([Math.min(...at), v.id]);
  }
  return hits.sort((a, b) => a[0] - b[0]).map((h) => h[1]).slice(0, 3);
}

function systemPrompt(rows: VenueRow[], fromVenueId: string, locale: 'ro' | 'en'): string {
  const fromName = VENUE_BY_ID[fromVenueId]?.name ?? VENUE_BY_ID[DEFAULT_FROM]!.name;
  const table = rows
    .map((r) => `${r.name} | ${KIND_RO[r.kind]} | ${r.zone} | ${r.open ? 'deschis' : 'ÎNCHIS'} | ${r.kind === 'stage' ? '-' : `${r.waitMin} min`} | ${r.walkM} m | ${r.walkMin} min`)
    .join('\n');
  const sets = STAGE_SCHEDULE.map((s) => `${VENUE_BY_ID[s.stageId]?.name}: ${s.artist}, se termină la ${s.endClock}`).join('\n');
  return [
    'Ești asistentul Queue Radar pentru fanii festivalului Nibiru (Costinești, pe plajă).',
    'Ajuți cu: unde e cel mai apropiat bar/mâncare/apă/toaletă liber, cât e coada, cum ajungi pe jos.',
    `Fanul este acum lângă: ${fromName}. Distanțele de mai jos sunt pe căile reale de pe hartă, de la el.`,
    'Locuri (nume | tip | zonă | stare | coadă | distanță | pe jos):',
    table,
    'Program scene:',
    sets,
    'Reguli: folosește doar cifrele din tabel, copiate exact; nu inventa locuri, prețuri sau orare.',
    'Când recomanzi, cântărește coada + drumul și scrie numele locului exact ca în tabel.',
    'Pentru direcții dă zona și distanța; harta din aplicație arată traseul când fanul apasă pe nume.',
    'Un loc ÎNCHIS nu îl recomanzi. Pentru urgențe medicale sau de siguranță trimite fanul la cel mai apropiat steward sau la 112.',
    `Răspunde scurt (max 4 rânduri), prietenos, în ${locale === 'en' ? 'engleză' : 'română'}. Fără markdown.`,
  ].join('\n');
}

/** Plain fetch to the gateway's Anthropic-compatible /v1/messages (the SDK's credential
 *  resolution does not forward the key to a non-Anthropic base URL). */
let keyRejected = false;
async function askModel(turns: ChatTurn[], system: string): Promise<string | null> {
  const apiKey = process.env.OPENCCODE_API;
  if (!apiKey || keyRejected) return null;
  try {
    const res = await fetch(`${BASE_URL}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 400, system, messages: turns }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) keyRejected = true;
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

export function registerFanChatRoutes(app: FastifyInstance, deps: { snapshot: () => Pick<RadarWorldState, 'venues'> }) {
  const hits = new Map<string, number[]>();
  const limited = (ip: string) => {
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
    recent.push(now);
    hits.set(ip, recent);
    if (hits.size > 5_000) hits.clear();
    return recent.length > 20;
  };

  app.post('/api/fan/chat', async (req, reply) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const turns = parseTurns(b.messages);
    if (!turns) return reply.code(400).send({ ok: false, error: 'BAD_MESSAGES' });
    if (limited(req.ip)) return reply.code(429).send({ ok: false, error: 'RATE_LIMITED' });
    const from = typeof b.fromVenueId === 'string' && VENUE_BY_ID[b.fromVenueId] ? b.fromVenueId : DEFAULT_FROM;
    const locale = b.locale === 'en' ? 'en' : 'ro';
    const rows = venueTable(deps.snapshot(), from);
    const question = turns[turns.length - 1]!.content;
    reply.header('cache-control', 'no-store');

    const text = await askModel(turns, systemPrompt(rows, from, locale));
    if (text) {
      const venueIds = venuesMentioned(text);
      return { ok: true, reply: text, venueIds, source: 'llm' as const };
    }
    return { ok: true, ...rulesAnswer(rows, question, from), source: 'rules' as const };
  });
}
