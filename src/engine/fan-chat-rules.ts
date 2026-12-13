/**
 * Fan chat rules answer: pure, so the server uses it as the no-key fallback and the
 * phone uses it offline over the last cached waits. Public venue data only.
 */
import type { VenueKind, VenueLiveState } from './types.js';
import { NIBIRU_VENUES, VENUE_BY_ID, walkMetersBetween } from './nibiru-venues.js';
import { placeLabel, zoneText } from './place-label.js';
import { guideAnswer, isHeat, tipFor } from './festival-guide.js';

export type ChatLocale = 'ro' | 'en';

export const DEFAULT_FROM = 'bar-nord';
const M_PER_MIN = 75;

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

export const KIND_RO: Record<VenueKind, string> = { stage: 'scenă', bar: 'bar', food: 'mâncare', water: 'apă', toilet: 'toaletă' };
const KIND_EN: Record<VenueKind, string> = { stage: 'stage', bar: 'bar', food: 'food', water: 'water', toilet: 'toilet' };
/** "Shortest queues for …" headings, plural where the noun has one. */
const KIND_PL_RO: Record<VenueKind, string> = { stage: 'scene', bar: 'baruri', food: 'mâncare', water: 'apă', toilet: 'toalete' };
const KIND_PL_EN: Record<VenueKind, string> = { stage: 'stages', bar: 'bars', food: 'food', water: 'water', toilet: 'toilets' };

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
export function venueTable(state: { venues: Record<string, VenueLiveState> }, fromVenueId: string): VenueRow[] {
  const from = VENUE_BY_ID[fromVenueId] ? fromVenueId : DEFAULT_FROM;
  return NIBIRU_VENUES.map((v) => {
    const st = state.venues[v.id];
    const walkM = walkMetersBetween(from, v.id);
    return {
      id: v.id,
      name: v.name,
      kind: v.kind,
      // the area only: a trailing «· 45 m» is measured from BAR 13, not from the fan
      zone: v.zoneLabel.split(' · ').filter((p) => !/^\d+ m$/.test(p)).slice(0, 2).join(' · '),
      open: isOpen(st),
      waitMin: v.kind === 'stage' ? 0 : waitOf(st),
      walkM,
      walkMin: Math.max(walkM > 0 ? 1 : 0, Math.round(walkM / M_PER_MIN)),
    };
  }).sort((a, b) => a.walkM - b.walkM);
}

const KIND_WORDS: Array<[VenueKind, RegExp]> = [
  ['toilet', /toalet|wc\b|baie|bathroom|toilet|restroom|pipi/i],
  // \b treats „ă” as a non-letter, so „apă” needs a Unicode-aware edge
  ['water', /(?<!\p{L})ap[aă](?!\p{L})|water|hidrat|s[eă]te|thirst/iu],
  // «eat» as a word: not inside heat, seat, great, weather
  ['food', /m[aâ]ncare|food|burger|pizza|foame|hungry|(?<!\p{L})eat(?:ing)?(?!\p{L})|m[aă]nc/iu],
  ['bar', /\bbar|bere|beer|drink|b[aă]utur|cocktail|ursus/i],
  ['stage', /scen|stage|concert|cânt|cant|dj|headliner|arena/i],
];

export function detectKind(text: string): VenueKind | null {
  for (const [k, re] of KIND_WORDS) if (re.test(text)) return k;
  return null;
}

/** Best guess at the fan's language from their own words (the app's own setting wins when given). */
export function detectLocale(text: string): ChatLocale {
  if (/[ăâîșşțţ]/i.test(text)) return 'ro';
  return /\b(where|how|the|nearest|queue|line|toilet|water|food|get|is|shortest|my|need|help|friend|what|can)\b/i.test(text) ? 'en' : 'ro';
}

/** Wait + walk there: the cost a fan actually pays. */
const cost = (r: VenueRow) => r.waitMin + r.walkMin;

/* A rules question names a place type in passing («aduc apă», «pay by card at the bar»)… */
const GUIDE_INTENT = /(?<!\p{L})(?:(?:am |e |este )?voie|pot (?:s[aă] )?aduc|aduc|interzis|allowed|bring|banned|prohibit|card(?!\p{L})|cash|numerar|pl[aă]t|pay(?!\p{L}))/iu;
/* …unless it also asks where or how long («unde plătesc cu cardul la cel mai apropiat bar?»). */
const PLACE_ASK = /(?<!\p{L})(?:unde|where|nearest|closest|apropiat|aproape|coad|queue|wait|near(?!\p{L}))/iu;

export function rulesAnswer(
  rows: VenueRow[],
  question: string,
  fromVenueId: string,
  locale: ChatLocale = 'ro',
  /**
   * knownFrom: false when the phone doesn't know where the fan is (fromVenueId is only a
   * reference point, so never «you are here»). dist: the fan's distance unit (Setări).
   */
  opts: { knownFrom?: boolean; dist?: (m: number) => string } = {},
): { reply: string; venueIds: string[] } {
  const en = locale === 'en';
  const known = opts.knownFrom ?? true;
  const dist = opts.dist ?? ((m: number) => `${m} m`);
  // Safety first, same rule as the model's prompt: never answer an emergency with a queue list
  // «help me» alone is an emergency; «help me find a toilet» is a place question
  if (
    /prim ajutor|first aid|medic|ambulan|urgen|emergenc|r[aă]nit|injur|le[șş]in|faint|\b112\b/i.test(question) ||
    (/help me|ajutor!/i.test(question) && !detectKind(question))
  ) {
    return {
      reply: en
        ? 'For a medical or safety emergency call 112, or go to the nearest steward: any staff member can take you to first aid (marked + on the map).'
        : 'Pentru o urgență medicală sau de siguranță sună la 112 sau mergi la cel mai apropiat steward: orice membru al personalului te duce la prim ajutor (marcat cu + pe hartă).',
      venueIds: [],
    };
  }
  const kind = detectKind(question) ?? (isHeat(question) ? 'water' : null);
  // Names in the answer's language (Water station, Toilets); matching below still uses the Romanian ones.
  const nm = (s: string) => placeLabel(s, en ? 'en' : 'ro');
  let fromName = nm(VENUE_BY_ID[fromVenueId]?.shortName ?? VENUE_BY_ID[DEFAULT_FROM]!.shortName);
  if (!known) fromName += en ? ' (your spot is unknown)' : ' (nu știm unde ești)';
  // A named venue wins over a category ("cum ajung la Sunset Bar?")
  const q = question.toLowerCase();
  const named = rows.find((r) => q.includes(r.name.toLowerCase()) || q.includes((VENUE_BY_ID[r.id]?.shortName ?? '\0').toLowerCase()));
  // «nearest bar to Central Stage»: a type asked next to a place lists that type, measured from the place
  let measuredFromNamed = false;
  if (named && kind && named.kind !== kind) {
    measuredFromNamed = true;
    fromName = nm(VENUE_BY_ID[named.id]?.shortName ?? named.name);
    rows = rows.map((r) => {
      const walkM = walkMetersBetween(named.id, r.id);
      return { ...r, walkM, walkMin: Math.max(walkM > 0 ? 1 : 0, Math.round(walkM / M_PER_MIN)) };
    });
  } else if (named) {
    const state = named.open
      ? named.kind === 'stage'
        ? en ? 'open' : 'deschis'
        : en ? `queue ~${named.waitMin} min` : `coadă ~${named.waitMin} min`
      : en ? 'closed now' : 'închis acum';
    const here = known && named.walkM < 30;
    return {
      reply: en
        ? here
          ? `${nm(named.name)} (${zoneText(named.zone, 'en')}): you are here · ${state}.`
          : `${nm(named.name)} (${zoneText(named.zone, 'en')}): ${dist(named.walkM)} from ${fromName}, ~${named.walkMin} min on foot · ${state}. Tap the name to see the route on the map.`
        : here
          ? `${named.name} (${named.zone}): ești aici · ${state}.`
          : `${named.name} (${named.zone}): ${dist(named.walkM)} de la ${fromName}, ~${named.walkMin} min pe jos · ${state}. Apasă pe nume ca să vezi traseul pe hartă.`,
      venueIds: [named.id],
    };
  }
  // General festival questions (gates, entry, payment, bags, transport) answer from the guide
  // …but never over a place the fan asked for («a glass of water» is not the bag rules),
  // unless it is plainly a rules question («Pot să aduc apă?», «Can I pay by card at the bar?»).
  const rulesAsk = GUIDE_INTENT.test(question) && !PLACE_ASK.test(question);
  const guide = kind && !rulesAsk ? null : guideAnswer(question, locale);
  if (guide) return { reply: guide, venueIds: [] };
  const pool = rows.filter((r) => r.open && (kind ? r.kind === kind : r.kind !== 'stage'));
  if (!pool.length) {
    const reply = en
      ? kind ? `No ${KIND_EN[kind]} is open right now. Try again in a few minutes.` : 'I cannot find anything open right now.'
      : kind ? `Nu e niciun loc de tip ${KIND_RO[kind]} deschis acum. Încearcă din nou în câteva minute.` : 'Nu găsesc niciun loc deschis acum.';
    return { reply, venueIds: [] };
  }
  const best = [...pool].sort((a, b) => cost(a) - cost(b)).slice(0, 3);
  // the place the fan stands at reads "you are here", not "0 m (~0 min on foot)"
  const walk = (r: (typeof best)[number]) =>
    r.walkM < 30 && (known || measuredFromNamed)
      ? en ? (measuredFromNamed ? 'right there' : 'you are here') : measuredFromNamed ? 'chiar acolo' : 'ești aici'
      : en ? `${dist(r.walkM)} (~${r.walkMin} min on foot)` : `${dist(r.walkM)} (~${r.walkMin} min pe jos)`;
  const lines = best.map((r, i) =>
    en
      ? `${i + 1}. ${nm(r.name)} — ${r.kind === 'stage' ? '' : `queue ~${r.waitMin} min · `}${walk(r)}`
      : `${i + 1}. ${r.name} — ${r.kind === 'stage' ? '' : `coadă ~${r.waitMin} min · `}${walk(r)}`,
  );
  const head = en
    ? kind === 'stage' ? `Stages, nearest first, from ${fromName}:` : kind ? `Shortest queues for ${KIND_PL_EN[kind]}, from ${fromName}:` : `Free spots now, from ${fromName}:`
    : kind === 'stage' ? `Scenele, cea mai apropiată întâi, de la ${fromName}:` : kind ? `Cele mai scurte cozi la ${KIND_PL_RO[kind]}, de la ${fromName}:` : `Locuri libere acum, de la ${fromName}:`;
  const tail = en ? 'Tap a name to see the route.' : 'Apasă pe un nume ca să vezi traseul.';
  // a timing or heat tip goes with the live list, never instead of it
  const tip = tipFor(question, kind, locale);
  return { reply: `${head}\n${lines.join('\n')}\n${tail}${tip ? `\n${tip}` : ''}`, venueIds: best.map((r) => r.id) };
}

/** Venues the reply names, in order of appearance (max 3), for "show on map" buttons. */
export function venuesMentioned(text: string): string[] {
  const t = text.toLowerCase();
  const hits: Array<[number, string]> = [];
  for (const v of NIBIRU_VENUES) {
    // English answers name «Water station · LIDL», not «Stație de apă · LIDL»
    const names = [v.name, v.shortName, placeLabel(v.name, 'en'), placeLabel(v.shortName, 'en')];
    const at = names.map((n) => t.indexOf(n.toLowerCase())).filter((i) => i >= 0);
    if (at.length) hits.push([Math.min(...at), v.id]);
  }
  return hits.sort((a, b) => a[0] - b[0]).map((h) => h[1]).slice(0, 3);
}
