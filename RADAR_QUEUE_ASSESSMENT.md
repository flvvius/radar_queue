# Queue Radar | Technical assessment of main

**Reviewed commit** [fea84a2](https://github.com/flvvius/radar_queue/tree/fea84a2c48d313b21e0b9ca82bb595e4629488ff) · 12 December 2026
**Scope** The [technical implementation plan](IMPLEMENTATION_PLAN.md) incorporates the findings below. Seven Opus 5.5 reviews covered forecasting, operator controls, attendee and squad flows, voucher settlement, deployment, sponsor reporting and the unmerged map branch. The runtime checks below were performed separately on the clone.

**Verdict.** Keep this codebase. It already has a working single-server festival simulation, a fan app, staff scanner, operations console and a real signing and redemption flow. Use a single stateful Node process with synthetic participants for a controlled demo. Before inviting unrelated users or attaching real rewards, isolate private data, protect staff controls and fix the settlement path. The most valuable new fan feature is a shared trip solver for One More Song and Don’t Miss the Show.

## What I verified

| Check | Result |
|---|---|
| Source | Local and remote main matched. No project source changes, merge or deployment. |
| Install and build | Node 24.22.1 on Windows. The installed pnpm 12.15.0 rejected recent lockfile entries under its age policy. The Dockerfile’s pnpm 10.6.1 installed the frozen lockfile with install scripts disabled. TypeScript, Vite and PWA generation passed. |
| Test suite | All **29 tests** passed in `tests/engine.test.ts` via direct Vitest invocation. The standard test script failed under Windows because of POSIX environment syntax. These are engine and store tests, without a browser or separate concurrent server instances. |
| Browser | Headless Edge against the built app on loopback rendered the fan, ops, staff and bridge screens. After service worker activation, fan and staff screens reopened with the browser context offline. This tests the prepared shell and cached state, not a physical scanner. |
| API flow | Fastify in-process requests on temporary data produced an approved 220-place split of 115/62/43, a signed pass, successful offline signature verification, one redemption and a duplicate acknowledgment on retry. |
| Unverified | Physical iOS/Android camera performance, two disconnected scanners, live Claude calls, venue feeds, the festival host app and cloud deployments. The separate map branch was inspected without building or merging it. |

### Windows commands used

Run from the repository root. The direct Vitest command avoids changing shell settings or package scripts.

```powershell
npx.cmd --yes pnpm@10.6.1 install --frozen-lockfile --ignore-scripts
npx.cmd --yes pnpm@10.6.1 build
node --experimental-sqlite --no-warnings node_modules/vitest/vitest.mjs run
```

Pin the intended Node and pnpm versions in the repository and make the test, start and development scripts portable. See `Dockerfile:11–16` and `package.json:7–15`.

## Problems to address first

### 1. Private state and privileged actions share a public interface

**Blocker for public use · source review.** Every client gets a global snapshot with up to 600 recent passes, full squad objects and pings. The pass object includes the signed QR, fallback code and device identifier. Filtering in React happens after transmission. Ops, conductor and staff mutations have no role or venue guard. Server-side signing is already implemented, so moving keys again would miss this problem.

**Change.** Introduce server-issued fan, operator and venue-scoped scanner sessions. Split the feed into public venue data, personal passes and member-only squad updates. Apply the same filtering to REST responses, WebSocket, SSE and local cache replacement. Return only the requesting member’s pass from a rally. Restrict demonstration controls to an isolated run. Test with two unrelated fan sessions and two venues, including reconnects and more than 600 claims.

Evidence — `server/app.ts:33–101,225–250`, `server/store.ts:1105–1131,1218–1238,1785–1806`, `src/lib/radar-client.tsx:394–399`.

### 2. A successful offline scan can disappear or count twice against capacity

**Blocker for real rewards · reproduced.** A signed Sunset Bar pass was scanned within its validity window. I simulated a disconnected till by delaying submission, advanced the store clock 16 minutes, let the expired place be reallocated and filled the 115 places. The late scan was accepted, leaving **115 claimed plus one redeemed against a cap of 115**. The late scan itself was legitimate.

**Separate failure.** A wrong-venue submission returned HTTP 200 with `ok:false`. The client removes queued work on HTTP success, and the staff view treats disappearance from the queue as synced. The scanner can also show success after a failed local write because the used mark and outbox entry are separate and do not await transaction completion.

**Change.** Store the used mark, signed evidence and scan event in one IndexedDB transaction. Show provisional acceptance only after commit. Re-verify the QR at sync, bind the scanner to its venue and check observed time against trusted issuance and expiry. Distinguish accepted, identical retry, conflict, rejection and retryable failure. Keep rejected scans visible. Reserve liability through reconciliation and separate time-bucket capacity from the campaign’s total funded passes. Disconnected scanners cannot guarantee global uniqueness.

Evidence — `server/store.ts:678–694,1254–1328`, `src/features/staff/StaffPad.tsx:509–522,619–681`, `src/lib/outbox-db.ts:121–122,178–179`, `src/lib/radar-client.tsx:207–228`.

### 3. Sponsor totals and operational state do not survive restart consistently

**Blocker for real rewards · reproduced on a temporary SQLite file.** One redemption moved the sponsor’s remaining balance from €4,450 to €4,448.30. After reopening the same database, the redemption still existed and a repeat was correctly deduplicated, but the available balance was €4,450 again. A manually paused venue also reopened. The allocator has a budget input, but the sponsor spending map and idempotency cache live in memory. A synchronous squad claim writes each member separately.

**Change.** Persist active pauses, idempotency results and a ledger in cents. Claim membership, capacity, maximum spend and every pass in one transaction. Rebuild available balances from holds, releases and settlements. Test a process restart after commit and before the client receives its response, including a partial squad failure.

Evidence — `server/store.ts:328–330,408–438,1143–1183,1215–1233,1300–1325,1421–1443`, `server/sqlite.ts:97–113`, `src/engine/water-filling.ts:75–80`.

### 4. A hypothetical scenario changes the live fan forecast

**High demo priority · reproduced.** With automatic ticks stopped, I triggered a surge and previewed a 20-minute delay, 34°C and a Sunset outage. The next ordinary state read changed Bar Nord’s no-action forecast from **28.6 to 10 minutes** and Sunset’s from **2 to 46 minutes**, without approval. The scenario is pinned for 30 seconds. The chart also reads a worst-across-venues series while its heading names the origin.

**Change.** Make scenario evaluation a pure function. Return a private scenario ID, named venue series and a consistent horizon. Keep the approved live forecast unchanged. Approval should carry the reviewed candidate ID and input revision. Reject stale approvals instead of rebuilding an unseen offer. Bind the 3D view and chart to the same selected replay.

Evidence — `server/store.ts:902–922,1651–1699,1717–1748`, `src/lib/radar-client.tsx:554`, `src/features/ops/ForecastWhatIfPanel.tsx:221–251`, `src/features/attendee/QueueListTab.tsx:67,269`.

### 5. Simulated redemptions are presented as verified sales

**High demo priority · reproduced.** With seed 7, automatic crowd uptake, an approved campaign and 85 manual simulation steps, **zero participating fans produced 48 “verified” redemptions and €576 of “verified” GMV**. The snapshot does set a modeled flag. The report still uses verified labels. GMV is a fixed basket assumption times redemptions. The sponsor table also uses a fixed 15% rate while server totals use issued discounts.

**Change.** Tag every event as simulation, staff test or observed. Separate counts in the database, API and report. Call assumed basket value “estimated GMV.” Use one server-side projection for screen, print and CSV. Add independent arrival or purchase observations in both randomized groups before claiming incremental sales.

Evidence — `server/store.ts:1033–1073,1757–1784,1934–1955`, `src/engine/economics.ts:68–116`, `src/features/ops/SponsorRoiPanel.tsx:19–22,64–84,159–177`.

### 6. Deployment can split a shared festival into independent copies

**Deployment risk · source review.** A Vercel function creates a process-local store and uses a temporary SQLite file. Separate instances can disagree about campaigns, passes, keys and clocks. Shared signing secrets alone cannot reconcile different databases. Use a single long-running Node instance with a persistent volume for the event. For horizontal scaling, move reservations and settlement to shared transactional storage and distribute one authoritative simulation stream.

Evidence — `api/index.ts:9–17`, `server/sqlite.ts:40–48`, `server/store.ts:349–371`, `fly.toml:12–23`.

## Feature coverage

“Present” means the code path exists on main. “Partial” identifies a specific missing behavior. Only the checks above were verified at runtime.

| Capability | State on main | Technical boundary |
|---|---|---|
| Fan map, filters, estimated waits, friction reports, heatwave links | Present | React screens and one-tap feedback. Wait estimates use a simulated venue network. See `src/features/attendee/`. |
| **One More Song, Don’t Miss the Show, personal schedule** | Missing | A stage label and walking estimate exist. No selected next set, time-dependent round trip or departure comparison. `src/engine/nibiru-venues.ts:215–274`, `src/features/attendee/AttendeeApp.tsx:322`. |
| **Squad Rally** | Partial | Members can join and receive individual passes at one bar with whole-party spillover. No per-member confirmation, durable transaction or bonus. `server/store.ts:1189–1238`. |
| **Zone finder and check-in notifications** | Partial | Last zone, QR posters and manual pings exist. New members start at Bar Nord before checking in. No automatic check-in inbox, mute or 30-minute expiry rule. `server/store.ts:1452–1462,1530–1591`, `src/features/attendee/AttendeeApp.tsx:528–545`. |
| **Dynamic voucher pricing** | Partial | A working 10%/15% pace controller changes the live tier. The simulator assumes fixed uptake. It cannot yet compare the cost of free directions with the incremental effect of each tier. `server/store.ts:995–1018`, `src/engine/water-filling.ts:182–207`, `src/engine/digital-twin.ts:141`. |
| Queue estimation, post-set wave, POS anomaly detection and capped allocation | Present on synthetic data | Estimator, fault logic, staff statuses, claim-to-scan proxy samples and distribution logic exist. The store generates the service observations. No measured model accuracy or held-out calibration. `server/store.ts:528–622,737–757,1305–1314`. |
| **Camera crowd counting, live POS and completion feeds** | Missing | The staff camera reads QR codes. No venue people detector, sensor adapters or time-ordered observation pipeline. The parent landing page’s optional person detector is separate code. |
| **3D festival twin and what-if** | Partial | Three.js scene, campaign-weighted routes and a three-policy simulation exist. Randomized crowd positions and route choices do not replay exact per-minute forecast counts. `src/features/ops/NibiruCrowdTwin3D.tsx:655–670,807–859`. |
| AI copilot and intervention selection | Partial | Six deterministic tools, Romanian/English answers and optional Claude rewording. Campaign approval exists. No optimizer comparing crew relocation, staffing opportunity cost and voucher policies. `src/engine/copilot-engine.ts:55–214`, `server/copilot-llm.ts:1–39`. |
| Staff scanner, vendor controls and offline passes | Partial | Real server signing, client verification, short codes, cached views, IndexedDB and reconnect handling. Fix settlement above. The offline timetable assumes the stage ends five minutes after disconnection. `src/lib/radar-client.tsx:378–399`. |
| **Group bonuses and sponsored challenges** | Missing | Rally issuance exists. There is no final-member bonus settlement, distinct station proof or challenge reward ledger. |
| **Automated sponsor reporting** | Partial | Auction, economics panel and browser print exist. No reconciled report versions, CSV service or measured holdout lift. |
| Host integration and Bluetooth | Bridge present, Bluetooth absent | WebView message contract and inspector exist. No verified festival host integration or native offline radio transport. Keep Bluetooth low priority. |

## Recommended implementation order

| Order | Change | Completion test |
|---|---|---|
| 1 | Isolate demo and private state. Protect operator and scanner routes. Split preview from published forecasts and label simulation totals. | Two independent clients see only their own passes. A what-if request leaves the public forecast unchanged. A simulation-only run reports zero observed sales. |
| 2 | Repair the scanner outbox, claim transaction and persistent ledger. Persist vendor pauses and use versioned approval. | Late sync cannot cause unfunded redemption. Duplicate and restart tests preserve spend. A stale approval fails visibly. |
| 3 | Build **one trip solver** in `src/engine/trip-planner.ts` and expose it in the fan venue sheet. Inputs are current zone, next stage, deadline, song end, walks, pickup and the selected venue’s wait at arrival. | With 17 minutes now, 18 after a song and a two-minute buffer, deadlines of 18/19/20 yield skip / leave / stay. Replace the fixed offline stage offset with a cached schedule timestamp. |
| 4 | Add voluntary zone sharing and an in-app check-in inbox. Require confirmation for a rally and freeze the roster. | Initially unknown location, one alert per valid check-in, muted alerts respected and no stale location after reconnect. |
| 5 | Introduce one timestamped venue-count adapter and a POS/completion adapter. Calibrate against manual counts. Connect the selected policy’s minute frames to the chart and twin. | One input changes the forecast exactly once. The same venue and minute agree across the chart, numeric view and 3D model. |
| 6 | Evaluate price response and staff moves. Add group bonuses, two-stop challenges and automatic sponsor reports on the reconciled ledger. | Zero uplift avoids paid offers. A full destination closes. The final distinct scan pays once. CSV and screen totals agree at one cutoff. |
| 7 | Experiment with direct Android Bluetooth messaging independently. | Two offline devices exchange a short message and receipt without changing any financial state. |

**Preserve the existing stack.** Extend the current Fastify endpoints, WebSocket/SSE updates, React screens and engine tests. The earlier plan’s API names and fresh project layout are proposals. There is no reason to recreate this foundation.

### Unmerged work worth reusing

The [map branch commit 02b9ab9](https://github.com/flvvius/radar_queue/commit/02b9ab9702ce5d89d3cf49c5f1f3a2cb634ff7fe) contains a site geometry generator, map data, revised walking distances and updated 2D and 3D renderers. It is one commit ahead and four behind main at review time. A non-checkout merge check found a conflict in `src/engine/nibiru-venues.ts`. Preserve the server-compatible import extensions and stable venue indices used by signed passes. Re-run walking-time, offline-cache and QR compatibility tests after integration. The branch addresses geography. Binding the display to forecast frames remains separate work.

The separate `origin/t3/best-ideas-markdown-list` branch adds documentation. Its feature labels are not evidence of runtime behavior.
