/**
 * Place names in the fan's language. Only the generic Romanian words change (water station,
 * toilets, gate, first aid); brand and stage names stay as they are on site.
 * Pure: used by the fan screens and by the chat answers (client and server).
 */
const WHOLE_EN: Record<string, string> = {
  'Prim ajutor': 'First aid',
  'Intrare festival': 'Festival entrance',
  Poliție: 'Police',
  'Bar festival': 'Festival bar',
};

// JS \b is ASCII-only, so a word ending in «ă» needs an explicit end: space, end or nothing.
const PARTS_EN: Array<[RegExp, string]> = [
  [/^Stație de apă(?=\s|$)/, 'Water station'],
  [/^Toalete(?=\s|$)/, 'Toilets'],
  [/(^|\s)(Toilets|WC) Est(?=\s|$)/, '$1$2 East'],
  [/^Poarta(?=\s|$)/, 'Gate'],
];

function partLabel(part: string): string {
  // Numbered twins keep their number: «Bar festival 7» → «Festival bar 7».
  const m = /^(.*?)((?:\s+\d+)?)$/.exec(part);
  const whole = WHOLE_EN[m?.[1] ?? part];
  if (whole) return whole + (m?.[2] ?? '');
  let out = part;
  for (const [re, en] of PARTS_EN) out = out.replace(re, en);
  return out;
}

export function placeLabel(name: string, locale: 'ro' | 'en'): string {
  if (locale !== 'en') return name;
  // «Stație de apă · Poarta 2»: each part on its own.
  return name.split(' · ').map(partLabel).join(' · ');
}

// Zone lines ("Scena Arena · Sud · 120 m") are built from Romanian parts in nibiru-venues.ts.
const ZONE_PART_EN: Record<string, string> = {
  'Scena Arena': 'Arena stage',
  'Zona Arena': 'Arena zone',
  Plaja: 'Beach',
  Promenada: 'Promenade',
  Sud: 'South',
  Nord: 'North',
  Est: 'East',
  Vest: 'West',
  'Nord-Vest': 'North-West',
  Centru: 'Centre',
  'Lângă plajă': 'By the beach',
  'Ieșirea din Arena': 'Arena exit',
  'lângă Central Stage': 'near Central Stage',
  'spre Central Stage': 'towards Central Stage',
  Berăria: 'Beer garden',
  'Poarta Acces 2': 'Access gate 2',
  'Hidratare Lidl': 'Lidl water point',
  Hidratare: 'Water point',
};

/** A venue's zone line in the fan's language; unknown parts stay as they are. */
export function zoneText(label: string, locale: string): string {
  if (locale !== 'en') return label;
  return label
    .split(' · ')
    .map((part) => ZONE_PART_EN[part] ?? part)
    .join(' · ');
}
