# Site data: the real Nibiru, Costinești

`pnpm site:build` turns these sources into:

- `public/site/nibiru-site.json`: the geometry the 3D twin and both 2D maps load at runtime (~215 KB).
- `src/engine/site-geo.generated.ts`: venue anchors, real walking distances, crowd routes and the 2D map frame.

Frame: metres from the official map origin, 43.964672 N, 28.643956 E. x grows east (towards the sea), z grows south (towards Costinești village).

## Sources

| File | What | Where it came from | Licence / status |
|---|---|---|---|
| `sources/nibiru-official.geojson` | 221 buildings and stalls with heights, 22 upper storeys, 159 ground surfaces, 369 props (trees, planets, domes) | The 3D map on [nibiru.net/harta](https://nibiru.net/harta), from the map's own JS bundle (it holds real lng/lat polygons keyed by `nib-NNN` ids) | **Nibiru's own data, no open licence.** Fine for the pitch and demos to Nibiru; get written OK before any public deploy. |
| `sources/osm-costinesti.geojson` | Coastline, sea, beaches, 404 town buildings, roads, railway, Epava Evangelia and its jetty, the Nibiru and camping outlines | OpenStreetMap via Overpass, bbox 43.9558–43.9715 N, 28.6349–28.6550 E | © OpenStreetMap contributors, [ODbL 1.0](https://www.openstreetmap.org/copyright). Attribution required. |
| `sources/dem-glo30.json` | Terrain, 165 × 165 grid at 10 m (native ~22 × 31 m) | Copernicus DEM GLO-30 tile N43 E028, resampled | Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved. Free use with this attribution. |
| `../public/site/ortho-eox2017.jpg` | Aerial texture under the terrain, 1.6 m/px from 10 m source | EOX Sentinel-2 cloudless **2017** | [CC BY 4.0](https://tiles.maps.eox.at/wmts/1.0.0/WMTSCapabilities.xml): "EOxCloudless 2017 by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2017)". Later EOX years are non-commercial; do not swap them in. It predates the venue, so the venue area is covered by the official ground layer. |
| `sources/entrances.json` | Entrance audit for the 10 queue venues: which footprint sides a route may end at, the evidence, and what still needs checking on site | Our own reading of the official map (site gates `nib-156`, `nib-008`; the `facing` of each build) and press | Ours. **No door is field-verified yet.** |
| `sources/beach-please-2026.geojson` | Beach, Please! Main Stage, catwalk, audience field, VIP deck, festival gates, toilets, bars | The festival's own 2026 map (`beachpleaseapp.b-cdn.net/site/camping/festival-map-2026.webp`), georeferenced with an affine fit to 11 official Nibiru landmarks | **Approximate: ±20–30 m (RMS ~20 m).** Shown only in festival mode (`surge`). Same permission caveat as the official map. |

## What is real and what is inferred

- **Real (from the sources):** building footprints and heights, ground surfaces, trees, stage positions, coastline, terrain, town, roads, railway, the 10 queue venues' positions (each sits on an official feature, see `ANCHORS` in `scripts/build-site.ts`), walking distances (grid search around buildings, preferring paved paths, between entrance approaches, see below).
- **Published facts used for models:** Main Stage 142 m wide and 31 m tall, Ferris wheel 40 m, Arena facing north with palms (press, nibiru.net).
- **Inferred:** stage structure details, kiosk colours (blue, yellow, red, black containers, from photos), the water points (Nibiru has none on its map; they are the Lidl hydration concept), terrain grading inside the venue (the DSM is smoothed there), building heights in town (OSM has heights for 2 of 404, so the rest are 4–12 m by type).

## Entrances

The official map draws two site gates (Poarta Acces 1 and 2) and turns some builds to face a side, but it draws no building doors. So a route never ends at a venue's label (its footprint centre): it ends at an *approach*, an open, reachable cell just outside one side of the footprint. `scripts/site-entrances.ts` reads `entrances.json` and the build keeps, per pair of venues, the cheapest approach of each, so the path, the metres and the ETA all use the same endpoints (`SITE_WALK_ENDS`).

| basis | meaning |
|---|---|
| `verified` | someone checked the door on site (needs `verifiedBy` and `verifiedOn`; none yet) |
| `official-gate` | an official site gate; the side used to reach it is estimated |
| `official-facing` | the side the official map turns the build to face |
| `estimated` | any side with open ground nearby, from geometry alone |

A listed side with no open ground falls back to every reachable side, marked `estimated`. Other named places on the fan map are routed the same way at runtime on the shipped `walkGrid`. To record a field check, set `basis: "verified"`, the side(s), `verifiedBy`, `verifiedOn`, and rebuild.

## Rebuilding

The sources are committed so the build is reproducible offline. To refresh them, re-run the extraction (see the PR that added this folder) and then `pnpm site:build`.
