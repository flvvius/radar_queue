# HACKSTAGE 2026 · Queue Radar

**The 53-day Nibiru Physical Yield & Crowd Control OS.** Queue Radar turns the 53-day Nibiru season (2M projected visitors) into a physical-yield surface: a live queue radar on the official festival map, sponsor-funded capped vouchers that move crowds in minutes, and squad rally coordination. Queue temperature is always shown as numeric minutes plus shape glyphs (color-blind safe), never color alone.

- **Live demo routes:** `/` (Attendee PWA) · `/ops` (Ops Command) · `/bridge` (Host App Bridge Inspector) · `/staff` (Staff POS Verify)
- **Offline by design:** airplane-mode check-ins queue in an IndexedDB outbox and flush on reconnect; the last snapshot paints in under 300ms.
- **Zero radios:** no Bluetooth, no P2P mesh. Every offline-critical claim is verifiable with a printed QR poster.

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        A[Attendee PWA /]
        O[Ops Command /ops]
        S[Staff POS /staff]
        RN[Official app WebView /bridge]
    end

    subgraph SingleOriginNode22["Single-origin Node 22 (Fastify 5, port 3001)"]
        WS[Fastify WebSocket /ws]
        SSE[SSE /api/stream]
        API[REST /api/*]
        ENG[Sim + forecast + economics engine]
        CP[Crypto voucher verifier<br/>Ed25519 · 81-byte · offline &lt;2ms]
        DB[(SQLite WAL<br/>/app/data)]
    end

    A <--> WS
    O <--> SSE
    S --> API
    A --> API
    RN <-->|ReactNativeWebView.postMessage<br/>+ __nibiru host hooks| Bridge[Bridge Inspector /bridge]
    Bridge --> API
    WS --> ENG
    SSE --> ENG
    API --> ENG
    ENG <--> CP
    ENG <--> DB
```

**Single origin, one process.** Fastify 5 serves the compiled Vite 6 PWA and the API on port 3001: WebSocket at `/ws` (primary), SSE at `/api/stream` (auto-fallback after 1.6s), REST under `/api/*`. State lives in SQLite with WAL mode under `/app/data` (a Docker volume), which is why a single EU machine survives the demo.

**Why zero BLE / P2P mesh (rationale).** Web Bluetooth cannot run on iOS Safari, and a web page cannot be a BLE peripheral, so two PWAs can never talk directly. Going native does not fix it in time for a hackathon and fails in crowds anyway: Bridgefy scored 2.4/5 on Play ("two phones in the same room, neither show up for each other"), Bitchat "failed to provide a useful communication in festival setup", and no festival has run mesh chat at scale. BLE advertising behaves like ALOHA and collides as devices multiply, and a human body costs about 20 dB of signal. Queue Radar needs none of it: a signed QR poster carries an HMAC-verified zone ID that works with zero signal, vouchers are Ed25519-signed and verified offline in under 2ms, and friend location is the zone of the last QR check-in (16+ opt-in, group-scoped, expires at 06:00). Radio problems deleted, not mitigated.

## Quickstart

```bash
pnpm install
pnpm dev          # concurrently: tsx watch server/index.ts (3001) + vite (5173, proxies /api + /ws)
pnpm test         # vitest run
```

Open http://localhost:5173 for the PWA (the dev server proxies API and WebSocket to 3001), or http://localhost:3001 for the production-style single origin.

### Production Docker (single origin, port 3001)

```bash
docker build -t radar-queue .
docker run -p 3001:3001 -v radar_data:/app/data radar-queue
```

### Fly.io (EU · fra)

```bash
fly launch --copy-config --now                    # then: fly volumes create radar_data --size 3 --region fra
fly deploy
```

`fly.toml` pins region `fra`, mounts `/app/data` for the SQLite WAL, and health-checks `GET /api/health`.

## Routes

| Route | Audience | What it does |
|---|---|---|
| `/` | Attendees | Queue radar, sponsor vouchers, squad rally, offline QR check-in; runs standalone, in a WebView, or inside `/bridge` |
| `/ops` | Ops / Demo Conductor | Sim control room: trigger surge, approve campaign, digital-twin what-if, sponsor ROI |
| `/bridge` | Partner engineers (Nibiru / Beach, Please!) | The official app's `ReactNativeWebView.postMessage` bridge, proven live |
| `/staff` | Venue staff | POS verify of Ed25519-signed QR vouchers, fully offline-capable |

## The bridge (why Nibiru should care)

`nibiru.net/harta` already ships a React Native WebView bridge. Queue Radar speaks the exact same wire: outbound `window.ReactNativeWebView.postMessage` events (`ready`, `selection`, `route-request`, `pin-filter`, `logos`, plus `qr:voucher-claimed`, `qr:wallet-open`, `qr:notify-request`, `qr:checkin`), inbound host hooks `window.__nibiruSelectFeature`, `window.__nibiruClearSelection`, `window.__nibiruPushLocation`. `/bridge` embeds the real PWA in an iframe under `?hostSim=1`, which activates the identical production postMessage codepath, and logs every message both ways with millisecond timestamps. The full React Native wrapper is ~35 lines; the codebase estimate for drop-in parity with `nibiru.net/harta` is **under one hour**.

## Unit economics (modeled, transparently)

| Metric | Value | Basis |
|---|---|---|
| Attendee AOV | €12.00 | Surge bar ticket |
| All-in CPA | €2.00 | €1.50 sponsor discount + €0.50 media fee |
| Direct ROAS | 6.0x | Verified GMV / all-in sponsor spend, per 1h wave (22:55–23:55) |
| Net incremental ROAS | 5.1x | After the modeled incrementality haircut |
| Max budget ceiling | €330 discount / €440 all-in | 220 capped slots × €1.50 discount (+ €0.50 media fee) |
| Modeled 53-day season | 100K redemptions | €844.5K net incremental GMV, €98.75K direct ad-tech cash |

Every figure above is **modeled**, not measured: the engine (`src/engine/economics.ts`) recomputes these live from simulator state, and the Ops UI labels them as such.

## Demo Conductor hotkeys (Shift+D)

Press `Shift+D` in the Ops Command (`/ops`) to open the conductor overlay, then drive the 90-second juror story:

| Key | Action |
|---|---|
| `R` | Reset to calm |
| `S` | Trigger surge (22:55 headliner exit, 1900 fans) |
| `A` | Approve the 220-slot capped campaign |
| `V` | Simulate claim wave |
| `H` | Toggle heatwave (38°C, Lidl hydration) |
| `O` | Toggle offline mode (outbox + offline forecast) |
| `B` | Simulate broken Sunset Bar |
| `Q` | Trigger Squad Rally |
| `M` | Switch surge / promenade mode |

## AI & Open-Source Disclosure (Art. 5.2)

**AI usage.** AI-assisted engineering tools were used during HACKSTAGE 2026 for scaffolding, research synthesis, TypeScript boilerplate, and test generation. All product architecture, economic modeling, Romanian-language attendee UX copy, and live demo choreography were human-authored and human-reviewed. In the running application, the critical attendee, queue telemetry, and offline Ed25519 voucher paths have zero LLM dependency; the Ops Copilot supports optional LLM tool calling with an always-available deterministic tool-backed fallback (`engineMode: 'llm_tools' | 'deterministic_fallback'`), so the demo never blocks on external API availability. No proprietary training data or third-party model weights are bundled in this repository.

**Open-source stack.** Queue Radar runs entirely on permissive open-source software, with no proprietary or paid dependencies. Key libraries and their licenses: React 19 (MIT), Fastify 5 (MIT), Vite 6 (MIT), Tailwind CSS 4 (MIT), Three.js (MIT), tsx (MIT), Zod (MIT), jsQR (Apache-2.0), uQR (MIT), Lucide (ISC), @noble/ed25519 and @noble/hashes (BSD-2-Clause), vite-plugin-pwa (MIT). Fonts: Inter, Instrument Serif, IBM Plex Mono via @fontsource (OFL, bundled). All build tooling (TypeScript, Vitest, concurrently, corepack/pnpm) is MIT or Apache-2.0.

**Research sources.** Festival facts (attendee counts, cashless fees, app-store telemetry, prior friend-finder failures) come from public app-store listings, published press coverage, and the cited URLs inside `research/festival-app-and-friends-location.md`; competitor data was collected by us, not scraped from a proprietary dataset.

**Data & privacy.** No accounts, no social graph, no GPS tracking by default. Friend location is zone-level, opt-in at 16+, group-scoped, and auto-deletes at 06:00; only aggregate zone counts feed the queue engine. Romanian digital-consent age (Law 190/2018, GDPR Art. 8) is enforced with an age-band gate: under-16 attendees see queue features only, never friend sharing.

Built for HACKSTAGE 2026, Bucharest. Ready for the 53-day Nibiru season.
