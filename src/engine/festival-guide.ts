/**
 * Festival guide: curated general facts about Nibiru / Beach, Please! and practical tips,
 * for the fan chat. It answers "when do gates open?", "can I bring a bag?", "how do I pay?",
 * and adds timing and hydration tips. It never replaces live data: waits, open/closed and
 * walking metres always come from the venue table.
 *
 * Sources (researched 2026-12-13; edition facts are from Beach, Please! 2026, 8–12 July):
 * - nibiru.net and nibiru.net/cum-ajungi: location, venues, transport.
 * - Press summaries of the official 2026 rules (oficiuldestiri.ro 08.07.2026, euronews.ro,
 *   infocons.ro, stirileprotv.ro): gates 16:00, age 14+, named wristbands, 3 entries a day,
 *   cashless wristband (3% top-up fee, 3,000 lei cap), banned items.
 * The timing tips are general guidance (and the app's own exit-rush model), not official facts.
 * Rules change each edition, so every answer points to beach-please.ro / nibiru.net.
 */
import type { ChatLocale } from './fan-chat-rules.js';

export type GuideTopic = 'hours' | 'entry' | 'payment' | 'items' | 'transport' | 'about';

interface Entry { ro: string; en: string }

/** One short answer per topic (max 4 lines in the chat). */
export const GUIDE: Record<GuideTopic, Entry> = {
  hours: {
    ro: 'Porțile se deschid zilnic la 16:00 (regula ediției 2026), iar concertele mari țin până după miezul nopții (headlinerii urcă târziu, unii după 02:00).',
    en: 'Gates open daily at 16:00 (the 2026 edition rule), and the big shows run past midnight (headliners go on late, some after 02:00).',
  },
  entry: {
    ro: 'Intri cu biletul (fizic sau digital) și actul de identitate. Vârsta minimă e 14 ani; 14–15 ani doar cu un părinte sau tutore care are și el bilet și acord semnat. Brățara e nominală: n-o tăia și n-o pierde. Ai 3 intrări pe zi, deci poți ieși de 2 ori (regula din 2026).',
    en: 'Bring your ticket (paper or digital) and ID. Minimum age is 14; 14–15 only with a parent or guardian who also has a ticket and signed consent. The wristband is in your name: don\'t cut or lose it. You get 3 entries a day, so you can leave twice (the 2026 rule).',
  },
  payment: {
    ro: 'Înăuntru nu se plătește cash: plătești cu brățara festivalului, încărcată online sau la punctele Top-Up. Regula din 2026: comision 3% la încărcare, maxim 3.000 lei, iar restul de bani îl ceri înapoi după festival. Prețurile le vezi la fiecare bar.',
    en: 'No cash inside: you pay with the festival wristband, topped up online or at Top-Up points. The 2026 rule: 3% top-up fee, 3,000 lei max, and you can get leftover money back after the festival. Prices are shown at each bar.',
  },
  items: {
    ro: 'Ia doar actul, biletul, telefonul, portofelul și medicamentele necesare (cu rețetă, doza pe o zi). Interzise: mâncare și băutură din afară, genți peste 29×21×12 cm, sticlă, spray-uri, umbrele și scaune, trotinete, boxe, drone, animale. Ce se confiscă nu se mai dă înapoi.',
    en: 'Bring only ID, ticket, phone, wallet and any medicine you need (with a prescription, one day\'s dose). Banned: outside food and drink, bags over 29×21×12 cm, glass, sprays, umbrellas and chairs, scooters, speakers, drones, pets. Confiscated items are not returned.',
  },
  transport: {
    ro: 'Nibiru e între Costinești și Tuzla, ~5 min de Costinești. Cu mașina: A2 până la Constanța, apoi DN39 spre sud (~3 ore din București); sunt parcări și zone de drop-off. În serile mari trenul spre Costinești plus transfer sau shuttle e cel mai sigur; nu pleca târziu cu mașina.',
    en: 'Nibiru is between Costinești and Tuzla, ~5 min from Costinești. By car: A2 to Constanța, then DN39 south (~3 h from Bucharest), with parking and drop-off areas. On big nights the train to Costinești plus a transfer or shuttle is safest; don\'t set off late by car.',
  },
  about: {
    ro: 'Nibiru e o stațiune-festival pe plajă, între Costinești și Tuzla: Nibiru Arena (club în aer liber), Central Stage lângă plajă, Berăria Nibiru și Promenada. Beach, Please! e festivalul de hip-hop de aici. Toată zona e împrejmuită și monitorizată non-stop.',
    en: 'Nibiru is a beach festival resort between Costinești and Tuzla: Nibiru Arena (open-air club), Central Stage by the beach, Berăria Nibiru and the Promenade. Beach, Please! is the hip-hop festival held here. The whole site is fenced and monitored around the clock.',
  },
};

const CHECK: Entry = {
  ro: 'Regulile se pot schimba de la o ediție la alta: verifică pe beach-please.ro sau nibiru.net.',
  en: 'Rules can change each edition: check beach-please.ro or nibiru.net.',
};

/** Tips shown under a live queue list; they never replace it. */
export const TIPS = {
  timing: {
    ro: 'Sfat: cel mai repede iei de mâncare sau băutură devreme (16:00–19:00) sau la mijlocul unui set mare. Cea mai mare coadă e în primele 15 min după ce se termină un concert, la barul cel mai apropiat de ieșire: mergi la unul mai departe.',
    en: 'Tip: food and drinks are fastest early (16:00–19:00) or mid-way through a big set. The worst queue is the first 15 min after a show ends, at the bar nearest the exit: walk to one further away.',
  },
  heat: {
    ro: 'Sfat: bea apă des, nu doar când ți-e sete, mai ales ziua pe plajă și între concerte.',
    en: 'Tip: drink water often, not only when thirsty, especially in the daytime sun and between shows.',
  },
} satisfies Record<string, Entry>;

// Unicode-aware edges: \b treats Romanian letters (ă, ț…) as non-letters.
const w = (src: string) => new RegExp(`(?<!\\p{L})(?:${src})`, 'iu');

const TOPIC_WORDS: Array<[GuideTopic, RegExp]> = [
  ['entry', w('intrar|intru|intra[tț]i|bilet|ticket|br[aă][tț][aă]r|wristband|check-?in|v[aâ]rst|age(?!\\p{L})|minor|copil|buletin|act de identitate|re-?entry|entry|enter(?!\\p{L})|ies (?:din|afar)')],
  ['payment', w('cash|numerar|card(?!\\p{L})|pl[aă]t|pay|top-?up|[iî]nc[aă]rc|refund|ramburs|bani|money|pre[tț]|price|c[aâ]t cost|how much')],
  ['items', w('voie s[aă]|pot (?:s[aă] )?aduc|aduc|interzis|allowed|bring|prohibit|banned|rucsac|backpack|geant|bag(?!\\p{L})|power ?bank|umbrel|sticl|glass|confisc')],
  ['transport', w('tren|train|g[aă]r[aă]|train station|railway|ma[sș]in|car(?!\\p{L})|parcar|parking|taxi|uber|bolt|shuttle|autocar|bus(?!\\p{L})|aeroport|airport|cum ajung (?:la|pe) (?:festival|nibiru|costine)|get to (?:the )?(?:festival|nibiru)')],
  ['hours', w('program(?:ul)? (?:festival|zilnic)|orar|la ce or[aă] (?:se )?deschid|c[aâ]nd (?:se )?deschid|opening|what time (?:do|does)|gates?(?!\\p{L})|por[tț]i')],
  ['about', w('ce e nibiru|despre (?:festival|nibiru)|what is (?:nibiru|beach)|about (?:the )?(?:festival|nibiru)|beach,? please')],
];

const TIMING = w('c[aâ]nd|when|best time|ce or[aă]|aglomer|crowd|busy|peak|rush|repede|fastest|quick');
const HEAT = w('c[aă]ldur|heat|hot(?!\\p{L})|soare|sun(?!\\p{L})|insola|hidrat|deshidrat');

/** "e prea cald" with no place named: the fan needs water. */
export const isHeat = (text: string) => HEAT.test(text);

export function guideTopic(text: string): GuideTopic | null {
  for (const [t, re] of TOPIC_WORDS) if (re.test(text)) return t;
  return null;
}

/** A guide-only answer (no venue list), or null when the question is about places. */
export function guideAnswer(question: string, locale: ChatLocale): string | null {
  const topic = guideTopic(question);
  return topic ? `${GUIDE[topic][locale]}\n${CHECK[locale]}` : null;
}

/** Which tip to add under a live list, if the question asks about timing or heat. */
export function tipFor(question: string, kind: string | null, locale: ChatLocale): string | null {
  if (HEAT.test(question)) return TIPS.heat[locale];
  if ((kind === 'bar' || kind === 'food' || kind === null) && TIMING.test(question)) return TIPS.timing[locale];
  return null;
}

/** The guide as one block for the model's system prompt (Romanian, like the rest of it). */
export function guidePromptBlock(): string {
  return [
    'Ghid festival (fapte generale, ediția Beach, Please! 2026; pentru ediția curentă trimite la beach-please.ro sau nibiru.net):',
    ...(Object.keys(GUIDE) as GuideTopic[]).map((t) => `- ${GUIDE[t].ro}`),
    'Sfaturi generale (nu date live):',
    ...[TIPS.timing.ro, TIPS.heat.ro].map((t) => `- ${t.replace(/^Sfat: (.)/, (_, c: string) => c.toUpperCase())}`),
    '- Pe jos prin mulțime faci ~75 m pe minut; ieși dintr-un concert cu câteva minute înainte de final ca să prinzi bar sau toaletă fără coadă.',
    '- Stabilește cu prietenii un loc de întâlnire (un bar sau o scenă din tabel) și ține telefonul încărcat.',
  ].join('\n');
}
