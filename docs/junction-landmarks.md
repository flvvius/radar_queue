# Junction landmark pack (#53)

Visual junction guide for Start drum. It shows the tall, lit landmark at each decision point.

## Where things live

| What | File |
|---|---|
| Catalog of 25 junctions, route matcher, light and fallback rules | `src/features/attendee/junction-landmarks.ts` |
| Offline pack: download, verify, clear, read from cache | `src/features/attendee/junction-pack.ts` (Cache Storage `junction-landmarks-v1`) |
| Walk card UI ("Repere pe drum", "Ce vezi?") | `src/features/attendee/JunctionGuide.tsx` |
| Images and manifest | `public/landmarks/` (`manifest.json`: junction id → `day` / `dusk` / `night` → file) |
| Generator for the schematic stills | `scripts/render-junction-landmarks.mjs` |

The `vite.config.ts` service worker skips `public/landmarks/` when it precaches. Fans who never tap Download pay nothing.

## Budget

75 SVG stills (25 junctions × 3 lights). Together they take about 104 KB. The pack has a hard cap of 2 MB (`PACK_BUDGET_BYTES`), and a download that goes over the cap is rejected. Real photos should be WebP or AVIF at about 30–60 KB each. At that size, 25 × 3 still fits under 2 MB.

## Provenance: nibiru.net/harta

- We checked `https://nibiru.net/harta` on 2026-12-13. It is an interactive 2D/3D site map. It has no street-level, junction, or day/night imagery, and it says "© 2026 Nibiru. Toate drepturile rezervate" with no reuse licence. **We copy no images from it.**
- The site layout we already use (`public/site/nibiru-site.json`) credits "Hartă Nibiru: nibiru.net/harta" for its geometry. The junction coordinates and landmark names come from that layout.
- The current stills are **schematic sketches** we generated ourselves (`node scripts/render-junction-landmarks.mjs`). Each one carries the label "schiță · nu e poză".

## Dropping in real photos

1. Shoot each junction from the main approach, framing the elevated landmark. Take one shot by day and one at night; dusk is optional.
2. Compress to WebP at about 320–640 px wide and save it under `public/landmarks/` (for example `arena-night.webp`).
3. Point the entry in `manifest.json` at the file. No code change is needed. A missing variant falls back to the nearest light (night → dusk → day).
4. Don't re-run the generator after this step, because it overwrites `manifest.json`.
