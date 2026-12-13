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

const PARTS_EN: Array<[RegExp, string]> = [
  [/^Stație de apă\b/, 'Water station'],
  [/^Toalete\b/, 'Toilets'],
  [/\bWC Est\b/, 'WC East'],
  [/^Poarta(?=\s|$)/, 'Gate'],
];

export function placeLabel(name: string, locale: 'ro' | 'en'): string {
  if (locale !== 'en') return name;
  // Numbered twins keep their number: «Bar festival 7» → «Festival bar 7».
  const m = /^(.*?)((?:\s+\d+)?)$/.exec(name);
  const base = m?.[1] ?? name;
  const num = m?.[2] ?? '';
  const whole = WHOLE_EN[base];
  if (whole) return whole + num;
  let out = name;
  for (const [re, en] of PARTS_EN) out = out.replace(re, en);
  return out;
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
