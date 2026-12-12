# Queue Radar · HACKSTAGE 2026

Queue Radar forecasts bar queues at Nibiru / Beach, Please! and moves fans to quieter bars with capped, sponsor-paid vouchers.
It ships as one web module: a zero-install PWA opened from a QR code, and the same page inside the official festival app's WebView.

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        A["Fan PWA /"]
        O["Ops /ops"]
        S["Staff /staff"]
        B["Bridge /bridge<br/>(festival app WebView demo)"]
    end
    subgraph Node22["One Node 22 process · port 3001"]
        F["Fastify 5<br/>WS /ws · SSE /api/stream · REST /api/*"]
        M["In-memory store<br/>sim · forecast · economics"]
        D[("node:sqlite (WAL)<br/>/app/data")]
    end
    A & O & S & B <--> F
    F <--> M
    M <--> D
```

- **Single origin.** One Fastify 5 process serves the built Vite 6 PWA and the API on port 3001. Clients use WebSocket `/ws` and fall back to SSE `/api/stream` if the socket is not open after 1.6 s.
- **State.** Live state sits in memory; durable records go to `node:sqlite` in WAL mode under `/app/data` (a volume in Docker and on Fly).
- **Offline.** Vouchers are 81-byte Ed25519-signed tokens that `/staff` verifies with no network. Fans' check-ins wait in an IndexedDB outbox and flush on reconnect. Zone posters carry an HMAC-signed zone ID.
- **Inside the festival app.** The module talks to a React Native host over `window.ReactNativeWebView.postMessage`, the same pattern `nibiru.net/harta` already uses (contract: `src/lib/host-bridge.ts`).
- **Why no Bluetooth or P2P mesh.** A web page cannot be a BLE peripheral and iOS Safari has no Web Bluetooth, so two PWAs can never talk over radio. Native mesh apps fail in dense crowds anyway. We use QR check-ins instead: a friend's location is the zone of their last scan (16+, opt-in, group-only, deleted at 06:00).

## Quickstart

```bash
pnpm install
pnpm dev     # server on :3001 (tsx watch) + Vite on :5173 (proxies /api and /ws)
pnpm test    # vitest
pnpm build   # typecheck + vite build
```

Open http://localhost:5173 in dev. In production (`pnpm build && pnpm start`) everything is on http://localhost:3001.

**Docker**

```bash
docker build -t radar-queue .
docker run -p 3001:3001 -v radar_data:/app/data radar-queue
```

**Fly.io** (region `fra`, volume on `/app/data`, health check `GET /api/health`)

```bash
fly apps create radar-queue-nibiru
fly volumes create radar_data --region fra --size 3
fly deploy
```

**Production: Vercel + Fly**

| Part | Where | Config |
|---|---|---|
| PWA (`queues.live`) | Vercel, static | `vercel.json`: builds with `VITE_WS_URL=wss://api.queues.live/ws`, proxies `/api/*` to Fly |
| API, WS, SSE, SQLite (`api.queues.live`) | Fly, one machine in `fra` with a volume | `fly.toml`, `Dockerfile`; secrets `VOUCHER_SIGNING_KEY_HEX`, `POSTER_HMAC_SECRET`, `SHORTCODE_SECRET` via `fly secrets set` |

Pushes to `main` deploy the PWA. Deploy the API with `fly deploy`.

## Routes

| Route | For | What it does |
|---|---|---|
| `/` | Fans | Queue map, vouchers, squad, QR check-in. Runs standalone or in the app's WebView. |
| `/ops` | Organiser Ops | Surge view, Campaign approval, what-if, sponsor economics, demo conductor. |
| `/staff` | Bar staff | Redeem vouchers by QR or short code, online or offline; pause the bar. |
| `/bridge` | Festival app engineers | The real fan PWA inside a simulated native app, with a live two-way message log and the ~35-line `react-native-webview` wrapper. |
| `/progress` | Our team (internal) | Which planned features are done, in progress or still to do. Agents keep it current (see `AGENTS.md`). |

## Demo hotkeys

All on `/ops`:

| Key | Action |
|---|---|
| `Shift+D` | Open the demo conductor (calm, surge, approve 220, simulate claims, heatwave, broken POS, squad rally, offline) |
| `L` | Night ↔ Daylight theme (for bright projectors) |
| `Shift+G` | 3D ↔ 2D crowd view (2D also kicks in automatically below 20 fps or on a WebGL error) |
| `1` / `2` / `3` | Camera presets: overview, Arena → BAR 13, Target bars |

## Unit economics (modelled)

All figures are **modelled**, not measured. They come from `src/engine/economics.ts` (`computeWaveEconomics`, `SEASONAL_MODELED_SUMMARY`) with the surge defaults: €12 average ticket, 15% discount capped at €1.50, €0.50 media fee, 220-slot Cap.

| Metric | Value |
|---|---|
| Sponsor cost per Redeemed Voucher | €2.00 (€1.50 discount + €0.50 fee) |
| Budget ceiling per 1 h Campaign | €330 discount / €440 all-in |
| Direct ROAS | 6.0× (€12 / €2.00) |
| Net incremental ROAS | 5.1× at the 0.85 incrementality cap |
| Beach, Please! · 5 days | 33K redemptions, €336.6K net incremental GMV |
| Nibiru season · 53 days | 100K redemptions, €844.5K net incremental GMV, €98.75K direct ad-tech cash |

## AI and open-source disclosure (Art. 5.2)

**AI used to build it.** We wrote this code with AI coding agents: Claude Opus 5.5 and Gemini 4 Neon. The team set the scope, reviewed the output and ran the demo.

**AI in the product.** Only the Ops Copilot (`src/engine/copilot-engine.ts`) can call an LLM (Claude Opus 5.5), and only when `ANTHROPIC_API_KEY` is set. It always computes a deterministic answer first and returns that on timeout, error or missing key. Fan, staff and voucher paths make no LLM calls.

**Open source.** React 19, Fastify 5 (+ @fastify/websocket, static, cors), Vite 6, vite-plugin-pwa, Tailwind CSS 4, three.js, tsx, Zod, @noble/ed25519, @noble/hashes, jsQR (Apache-2.0), uqr, lucide-react (ISC); TypeScript, Vitest, concurrently. All MIT unless noted. Fonts: Inter, Instrument Serif, IBM Plex Mono via @fontsource (OFL).

**Map data.** The 3D twin and both maps use the real site (details and licences in `site-data/README.md`): building, ground and tree geometry from the official [nibiru.net/harta](https://nibiru.net/harta) map (Nibiru's own data); © OpenStreetMap contributors (ODbL) for the coast, town, roads and railway; Copernicus GLO-30 terrain; EOX Sentinel-2 cloudless 2017 imagery (CC BY 4.0); and the Beach, Please! 2026 festival map for the Main Stage position (±25 m). Rebuild with `pnpm site:build`.
