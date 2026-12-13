#!/usr/bin/env node
/**
 * Schematic junction stills for the offline landmark pack (#53).
 * Reads the catalog in src/features/attendee/junction-landmarks.ts and writes, for each junction,
 * a day / dusk / night SVG (a flat still of its tall landmark against the sky) plus
 * public/landmarks/manifest.json. Real on-site photos replace these by editing the manifest only.
 *
 *   node scripts/render-junction-landmarks.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const src = readFileSync('src/features/attendee/junction-landmarks.ts', 'utf8');
const rows = [...src.matchAll(/\bj\('([a-z0-9-]+)', [-\d.]+, [-\d.]+, '[a-z-]+', '([a-z]+)', \['([^']+)', '([^']+)'\]/g)].map((m) => ({
  id: m[1],
  shape: m[2],
  ro: m[3],
}));
if (rows.length < 15) throw new Error(`catalog parse found only ${rows.length} junctions`);

const OUT = 'public/landmarks';
mkdirSync(OUT, { recursive: true });

const SKY = {
  day: ['#8cc7f0', '#dff0fb'],
  dusk: ['#3b3a78', '#f29a5c'],
  night: ['#05070f', '#141a33'],
};
const GROUND = { day: '#c9b58f', dusk: '#5b4a3c', night: '#0d0f18' };
const BODY = { day: '#3a4250', dusk: '#1e2030', night: '#1a1d2b' };
const LIGHT = { day: '#ffffff', dusk: '#ffd27a', night: '#ffe066' };
const TEXT = { day: '#10131a', dusk: '#fff4e6', night: '#f4f6ff' };
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** The landmark silhouette, centred at x=160, standing on y=150. Lit lines glow at dusk and night. */
function shape(kind, c) {
  const b = BODY[c];
  const l = LIGHT[c];
  const lit = c === 'day' ? '' : ` filter="url(#g)"`;
  switch (kind) {
    case 'truss':
      return `<path d="M88 150V52h144v98" fill="none" stroke="${b}" stroke-width="7"/><path d="M88 52l18 18m0-18l-18 18M214 52l18 18m0-18l-18 18" stroke="${b}" stroke-width="3"/><rect x="112" y="72" width="96" height="54" fill="${c === 'day' ? '#5a6577' : '#2b6cff'}"${lit}/><g fill="${l}"${lit}><circle cx="100" cy="60" r="4"/><circle cx="130" cy="58" r="4"/><circle cx="160" cy="58" r="4"/><circle cx="190" cy="58" r="4"/><circle cx="220" cy="60" r="4"/></g>`;
    case 'arch':
      return `<path d="M100 150V90a60 46 0 0 1 120 0v60" fill="none" stroke="${b}" stroke-width="12"/><path d="M100 90a60 46 0 0 1 120 0" fill="none" stroke="${l}" stroke-width="3" stroke-dasharray="2 7"${lit}/>`;
    case 'tower':
      return `<rect x="138" y="34" width="44" height="116" fill="${b}"/><g fill="${l}" opacity="${c === 'day' ? 0.5 : 0.9}"${lit}><rect x="146" y="46" width="10" height="8"/><rect x="164" y="46" width="10" height="8"/><rect x="146" y="70" width="10" height="8"/><rect x="164" y="70" width="10" height="8"/><rect x="146" y="94" width="10" height="8"/><rect x="164" y="94" width="10" height="8"/></g><rect x="136" y="30" width="48" height="6" fill="${l}"${lit}/>`;
    case 'wheel':
      return `<circle cx="160" cy="84" r="58" fill="none" stroke="${b}" stroke-width="5"/><circle cx="160" cy="84" r="58" fill="none" stroke="${l}" stroke-width="2" stroke-dasharray="3 9"${lit}/><path d="M160 26v116M102 84h116M119 43l82 82M201 43l-82 82" stroke="${b}" stroke-width="2"/><path d="M146 150l14-66 14 66" fill="none" stroke="${b}" stroke-width="5"/>`;
    case 'dome':
      return `<path d="M86 150a48 48 0 0 1 96 0z" fill="${c === 'day' ? '#d977c9' : '#f353e6'}"${lit}/><path d="M168 150a36 36 0 0 1 72 0z" fill="${c === 'day' ? '#c968bb' : '#f353e6'}" opacity="0.85"${lit}/>`;
    case 'tent':
      return `<path d="M90 150l70-90 70 90z" fill="${b}"/><path d="M160 60v-14" stroke="${b}" stroke-width="3"/><path d="M90 150l70-90 70 90" fill="none" stroke="${l}" stroke-width="2"${lit}/>`;
    default: // sign
      return `<path d="M128 150V96M192 150V96" stroke="${b}" stroke-width="5"/><rect x="96" y="56" width="128" height="44" rx="4" fill="${b}"/><rect x="104" y="64" width="112" height="28" rx="2" fill="none" stroke="${l}" stroke-width="3"${lit}/>`;
  }
}

function svg(row, c) {
  const [top, bottom] = SKY[c];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" width="320" height="200" role="img" aria-label="${esc(row.ro)}"><defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${top}"/><stop offset="1" stop-color="${bottom}"/></linearGradient><filter id="g" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs><rect width="320" height="200" fill="url(#s)"/>${c === 'night' ? '<g fill="#fff" opacity=".6"><circle cx="30" cy="22" r="1"/><circle cx="270" cy="30" r="1.2"/><circle cx="210" cy="14" r="1"/><circle cx="60" cy="48" r=".8"/></g>' : ''}<rect y="150" width="320" height="50" fill="${GROUND[c]}"/><g opacity=".55" fill="${BODY[c]}"><circle cx="40" cy="160" r="9"/><circle cx="62" cy="163" r="9"/><circle cx="250" cy="161" r="9"/><circle cx="276" cy="164" r="9"/><circle cx="296" cy="160" r="9"/></g>${shape(row.shape, c)}<text x="12" y="186" font-family="system-ui,sans-serif" font-size="15" font-weight="700" fill="${TEXT[c]}">${esc(row.ro)}</text><text x="308" y="16" text-anchor="end" font-family="system-ui,sans-serif" font-size="9" fill="${TEXT[c]}" opacity=".75">schiță · nu e poză</text></svg>`;
}

const junctions = {};
let bytes = 0;
for (const row of rows) {
  junctions[row.id] = {};
  for (const c of ['day', 'dusk', 'night']) {
    const file = `${row.id}-${c}.svg`;
    const body = svg(row, c);
    bytes += body.length;
    writeFileSync(`${OUT}/${file}`, body);
    junctions[row.id][c] = `/landmarks/${file}`;
  }
}
const manifest = {
  v: 1,
  source: 'Schiță generată din layoutul hărții Nibiru (scripts/render-junction-landmarks.mjs); se înlocuiește cu poze de pe teren.',
  junctions,
};
writeFileSync(`${OUT}/manifest.json`, `${JSON.stringify(manifest, null, 1)}\n`);
console.log(`${rows.length} junctions, ${rows.length * 3} images, ${(bytes / 1024).toFixed(1)} KB`);
