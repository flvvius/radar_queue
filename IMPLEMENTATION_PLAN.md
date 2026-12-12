# Queue Radar | Technical implementation plan

**Architecture decision.** Serve the fan, staff, operator and sponsor views from one HTTPS origin. Run the forecast engine as a pure TypeScript library. A single Node.js service owns approvals, capacity, voucher signing and settlement in SQLite. A prepared phone can display or verify a pass offline. New reservations require a connection to the service.

[Runtime](#runtime) · [Data model](#data-model) · [Forecast engine](#forecast-engine) · [Fan decisions](#fan-decisions) · [API](#api) · [Claims and settlement](#claims-and-settlement) · [Offline behavior](#offline-behavior) · [Social features](#social-features) · [Reporting](#reporting) · [Verification](#verification)

## Runtime

This plan builds on [the assessed revision](RADAR_QUEUE_ASSESSMENT.md) of Queue Radar. The current [Fastify service](server/app.ts) serves a React PWA, maintains a shared [RadarStore](server/store.ts) and writes selected records to [SQLite](server/sqlite.ts). The engine models demand and service. Observations from real festival cameras and payment systems still need adapters.

**First migration.** Separate private passes and squad data from public venue updates. Authorize operator and scanner requests. Run hypothetical scenarios against immutable input without publishing them. Tag simulated events before recording them. Then add transactional holds, durable scan acknowledgment and recovery. The diagram shows the target data flow.

```text
stage updates   POS / completions   camera worker   staff reports
       └───────────────┴───────────────┴─────────────────┘
                              ↓
                  validate → deduplicate → aggregate
                              ↓
              immutable snapshot → evaluate policies
                              ↓
                 operator approval → offer windows
                              ↓
     fan quote → atomic reservation → individual signed passes
                              ↓
                 staff scan → durable local outbox
                              ↓
               reconcile → ledger → sponsor report

     voluntary zone check-in → squad inbox (separate data path)
```

| Code boundary | Implementation change |
|---|---|
| [Shared types](src/engine/types.ts) | Add Zod schemas for public, personal, operator and scanner messages. Validate inputs and version the fixtures. |
| [Forecast engine](src/engine/digital-twin.ts) and [allocator](src/engine/water-filling.ts) | Expose pure per-policy replays and a shared trip planner. Keep the existing demand simulator as a deterministic data source. |
| [API](server/app.ts), [store](server/store.ts) and [database](server/sqlite.ts) | Move reservations, settlement, idempotency and reports into durable transactions. Keep the store as a projection of committed state. |
| [Ops](src/features/ops/) | Connect the Three.js twin and forecast chart to a single selected replay. Approve an explicit candidate ID and input revision. |
| Proposed `src/features/vision/` | Run local person detection in a worker and publish timestamped zone counts. Keep it separate from QR scanning. |
| [Fan app](src/features/attendee/) | Add schedule selection, One More Song, return deadlines, rally confirmations and a member-scoped inbox. |
| [Staff pad](src/features/staff/StaffPad.tsx) and [outbox](src/lib/outbox-db.ts) | Save the local used mark and signed scan in one IndexedDB transaction. Reconcile each event explicitly. |
| [Sponsor view](src/features/ops/SponsorRoiPanel.tsx) | Replace duplicate client calculations with a revisioned server projection shared by print and CSV. |
| Proposed `native/bluetooth/` | Isolate the low-priority Android messaging experiment from financial and web flows. |

Use the [Dockerfile](Dockerfile) as the runtime baseline and keep a single long-running Node process with a persistent SQLite volume. Enable foreign keys, WAL and a bounded busy timeout. Use the existing [server signing module](server/crypto-secrets.ts) with externally provisioned keys for deployment. Until shared persistence and synchronization exist, avoid routing one event across independent function instances. Serve the assets and API over the same trusted HTTPS origin.

**Clock and versions.** Store timestamps in UTC and money in integer cents. Use a clock interface for wall time and deterministic replay. Separate `runId` (reset boundary), `snapshotId` (immutable input), `planVersion` (approved offer terms) and `cursor` (ordered client updates). A friend check-in must never invalidate a quote. A venue pause must block new claims immediately, even before a fresh forecast.

## Data model

Scope all operational keys and foreign keys by `run_id`. Keep simulated and observed runs separate. Store the input source on each observation and the model version on each forecast. Derive role and venue access from the authenticated session.

| Tables | Required fields and constraints |
|---|---|
| `runs`, `venues`, `sets`, `walk_edges` | Clock mode, seed, venue coordinates, nominal service, active status, scheduled and actual stage times, directed walk seconds and closures |
| `observations`, `venue_minutes` | Unique source + event ID, venue, kind, value, quality, observed and received times. One derived row per venue and UTC minute. Index by run, venue, observed time. |
| `snapshots`, `plans`, `offers` | Input revision, model version, assumptions, replay frames, decision reasons, approval state, campaign, destination, arrival window, locked tier and expiry |
| `sessions`, `scanners` | Opaque session ID, role, venue scope, expiry, provisioned device ID, time anchor, key version and last acknowledged sequence |
| `squads`, `members`, `latest_zones`, `inbox` | Revocable invite hash, membership epoch, sharing and mute flags, latest observation, expiry. Unique recipient + check-in event. |
| `quotes`, `rallies`, `passes` | Expiring quote, roster hash, member confirmations, frozen roster, destination slot, per-member token ID, base cents, bonus cents and signed bytes. One pass per rally member. |
| `scan_events`, `redemptions` | Unique scanner + event ID for retries. One accepted redemption per token across scanners. Retain conflicting events for review. |
| `enrollments`, `stamps`, `reward_entries` | One enrollment per campaign and subject, one stamp per enrollment and authorized station, one reward per qualifying action |
| `requests`, `changes`, `report_versions` | Unique actor + operation + idempotency key with request hash and stored result. Ordered scoped changes and immutable report versions with a ledger cutoff. |

### Reservation schema

This executable SQLite fragment defines the shared budget and arrival capacity. The remaining relations above reference these keys. A venue slot spans all campaigns. Two sponsors cannot independently sell the same final place.

```sql
CREATE TABLE budgets (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  cap_cents INTEGER NOT NULL CHECK (cap_cents >= 0),
  held_cents INTEGER NOT NULL DEFAULT 0 CHECK (held_cents >= 0),
  spent_cents INTEGER NOT NULL DEFAULT 0 CHECK (spent_cents >= 0),
  PRIMARY KEY (run_id, campaign_id),
  CHECK (held_cents + spent_cents <= cap_cents)
) STRICT;

CREATE TABLE arrival_slots (
  run_id TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  minute_utc INTEGER NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 0),
  allocated INTEGER NOT NULL DEFAULT 0 CHECK (allocated >= 0),
  accepting INTEGER NOT NULL CHECK (accepting IN (0, 1)),
  PRIMARY KEY (run_id, venue_id, minute_utc),
  CHECK (allocated <= capacity)
) STRICT;

CREATE TABLE ledger (
  run_id TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  effect_key TEXT NOT NULL,
  held_delta INTEGER NOT NULL,
  spent_delta INTEGER NOT NULL,
  recorded_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, campaign_id, effect_key),
  FOREIGN KEY (run_id, campaign_id)
    REFERENCES budgets(run_id, campaign_id)
) STRICT;
```

Compute available cents as `cap − held − spent`. Every balance change writes its ledger effect in the same transaction. Use effect keys such as `hold:rally17`, `redeem:token42` and `bonus:rally17`. Rebuild cached balances from the ledger to detect drift. When a new forecast puts capacity below existing allocations, close the slot to new claims and preserve the commitments. Reopen only after revalidation.

## Forecast engine

### From inputs to one venue state

Accept observations as `{sourceId, eventId, venueId, kind, observedAt, value, quality}`. The server records receipt time and validates the source against its permitted venues and units. Treat retries as no-ops. Insert out-of-order observations into their original minute, rebuild the affected aggregates and publish a new snapshot. Never let an older status overwrite a newer staff decision.

| Signal | How the reducer uses it | Failure behavior |
|---|---|---|
| Stage schedule, actual set end, favorites | Estimate departing volume and shift the expected wave when timing changes | Use scheduled end and configured shares with a lower confidence label |
| POS and completed orders | Estimate service from recent busy periods. Prefer completions where payment precedes pickup. Calibrate people per transaction. | Missing telemetry is unknown. A drop in sales alone cannot establish that the queue is empty. |
| Camera or staff count | Correct queue occupancy at the sample time, then advance it with subsequent flows | Prefer a fresh manual count over a weak camera measurement. Show sample age. |
| Timed join-to-service samples | Compare predicted waits with observed waits by venue | Treat claim-to-scan duration as a noisy proxy because it includes detours |
| Claims and route intent | Confirmed reservations replace corresponding modeled arrivals. Model unconfirmed intent with a lower weight. | Remove expired intent. Deduplicate by journey ID and move arrivals between venues once. |
| Staff status and terminal heartbeat | Block new routes to paused, closed, sold-out or failed destinations | Flag high arrivals plus no service for investigation. Require fresh evidence or explicit staff clearance to resume. |

Use `open | unknown | suspected_fault | paused | closed`. Only open destinations accept new routes. A manually paused terminal stays paused across normal sensor updates. Already-issued passes remain visible and liabilities remain held. Alert the operator when an existing pass targets a venue that can no longer serve it.

### Camera-based crowd counting

Add [MediaPipe Object Detector](https://ai.google.dev/edge/mediapipe/solutions/vision/object_detector/web_js) for a consented test clip or explicitly selected webcam. Bundle the pinned runtime, WASM and EfficientDet-Lite0 model with the venue install. Keep a manual input if the detector cannot load.

1. Calibrate a queue polygon per source in normalized image coordinates. Run inference in a Web Worker at up to five samples per second. Drop frames while the worker is busy.
2. Keep `person` detections above the initial 0.5 score threshold whose bottom-center lies inside the polygon. Take the median of the last five samples. Emit one aggregate observation every five seconds. Never sum occupancy samples as arrivals.
3. Keep frames and boxes local. Discard frames after inference. Stop tracks when hidden or closed. Exclude images, face data and identifiers from telemetry.
4. Compare with manual counts every ten seconds. Track `sum(abs(error)) / sum(manualCount)` and separately count false positives in empty scenes. Mark the source weak if uncalibrated, obstructed, older than two minutes or above 25% aggregate error. These are configurable prototype thresholds.

### Replay and intervention selection

```ts
type Frame = {
  minute: number
  venues: Record<string, {
    queue: number
    arriving: number
    served: number
    waitMin: number | null
    status: string
  }>
}
type Replay = {
  frames: Frame[]
  queueMinutes: number
  extraWalkMinutes: number
  peakWaitMin: number | null
  expectedSpendCents: number
  maximumLiabilityCents: number
  unresolvedPeople: number
}
```

Implement `evaluate(snapshot, assumptions)` with no DOM, network, database or wall-clock reads. Return the baseline, all policy replays, the selected action, exclusion reasons and sensitivity bounds. Use the same seed and demand for every candidate.

- **Demand.** Start with a normalized departure curve peaking two minutes after a set ends. Multiply expected exits by the fraction seeking service and destination shares. Shift each cohort by the directed walk time. Allocate fractional remainders deterministically. Keep late arrivals in transit beyond the chart horizon.
- **Service.** For each one-minute bucket compute `served = min(queue + arrivals, serviceCapacity)`, then `nextQueue = queue + arrivals − served`. Track losses or abandonment separately if modeled. Do not silently drop fans already queued at a failed venue.
- **Wait.** For a new arrival, accumulate future service until everyone ahead has been served. With constant capacity this reduces to queue divided by service rate. Return unknown when service cannot be forecast. Simulate through the last tested arrival and drain the tail with a 60-minute limit. Flag unresolved queues and exclude infeasible policies from savings claims.
- **Capacity.** Project the no-new-claims trajectory including existing commitments. Add whole parties to candidate arrival minutes in order, replaying downstream buckets after each allocation. Keep only the incremental headroom that preserves the destination wait target. Subtract the same cohort at the origin. Persist one jointly feasible slot allocation across minutes.
- **Actions.** Compare no action, capped directions, €1/€2/€3 offers and moving a reserve crew. Apply extra service only after the crew arrives, initially four minutes later. If moving existing staff, subtract their capacity from the source. Never dispatch into a payment outage as a substitute for restoring the terminal.

**Dynamic voucher pricing.** The current controller adjusts 10% and 15% discounts based on claim pace. The proposed fixed-euro experiment below uses a separate campaign configuration. Preserve issued percentage terms. Define total cost in fan-minutes as queue minutes plus extra walking across all affected venues. Use a default ten-minute peak target. Keep the baseline if it already fits. Prefer free routing when it meets the target. Otherwise compare each paid tier with free routing. For the demo, start at 15% directional uptake and add 0.5×, 1× or 1.25× the response slider respectively, clamped to 100%. These are assumptions.

Reject candidates that exceed the available budget at maximum liability, worsen the receiving venue beyond its cap or save at most one extra minute per expected euro. Select the least expensive qualifying tier that meets the target. If none meets it, maximize incremental minutes saved minus the configured minute-per-euro penalty. Include expected group bonuses. Compare feasible staffing separately with travel and opportunity cost. If none helps, retain the least costly feasible action and flag unmet demand. Re-evaluate on a fault, changed set time or new minute. Require operator approval before publishing changed offer terms.

**Learning and uncertainty.** Begin with configured demand shares. When previous comparable waves exist, fit a regularized multinomial model over stage, time to set end, walking time, recent throughput and aggregate favorites. Hold out entire sets and compare wait MAE against the schedule baseline. Keep the baseline if it wins or inputs are missing. Re-run each decision at zero uplift and ±30% service capacity. Expose decisions that change across this range. An optional text model may explain the computed decision. It cannot change prices, issue passes or approve interventions.

### 3D festival digital twin

Return minute zero plus 15 future frames per policy. Both the numeric chart and the canvas read the same replay ID. Reuse [the current Three.js scene](src/features/ops/NibiruCrowdTwin3D.tsx) and venue geometry. Review the [unmerged site model](RADAR_QUEUE_ASSESSMENT.md#unmerged-work-worth-reusing) before changing map coordinates. Scrubbing selects a frame and rotating changes only the view. Show current queue counts on the map and label peak waits separately on the chart. Dots illustrate aggregate density. They have no connection to friend locations. Render on state, time or camera changes. Preserve a list view when canvas rendering fails.

## Fan decisions

**One More Song and Don’t Miss the Show** use the same trip solver. For each eligible venue compare leaving now with leaving at the next song boundary. Use four minutes as a labeled assumption when the song length is unknown.

```text
arrival   = depart + walk(currentZone, venue)
service   = first forecast service time for a fan arriving at arrival
back      = service + pickupDuration + walk(venue, nextStage)
feasible  = back + safetyBuffer <= nextSetStart
```

Include pickup only if the service event precedes collection. Compare unrounded times and round only for display. Enforce FIFO within the same line. Waiting longer at the stage can replace time in the queue, but cannot move the same customer ahead of their earlier arrival. If the delayed trip reduces queueing and still fits, offer it alongside the immediate trip. Otherwise recommend leaving now or skipping the trip. Re-quote on departure. A reminder consumes no capacity.

**Regression case.** Eight minutes of walking, two minutes of pickup and seven minutes in line give a 17-minute trip now. Staying four minutes and waiting four gives an 18-minute total from now. With a two-minute buffer and 20 minutes remaining, stay. With 19, leave now. With 18, skip. Test these boundaries in the proposed `src/engine/trip-planner.ts` and display results in the venue sheet.

**Squad Rally.** Build a candidate from the confirmed roster, a meeting point and the earliest applicable deadline. Each participant can supply a start zone for this quote without publishing it to friends. When a start zone is unavailable, ask for a common meeting point. Check each member’s trip, choose a shared arrival window and use the slowest member’s arrival. Reserve every place together or offer a different venue for everyone. Freeze the roster for bonus eligibility. One member leaving the social group cannot silently change an issued pass or its payout.

## API

The table below defines the target contract. Existing routes in `server/app.ts` use `/api/*`. Migrate `/api/vouchers/claim`, `/api/staff/redeem` and `/api/twin/what-if` through the same scoped handlers as the new routes. Update `src/lib/radar-client.tsx` before retiring old aliases. Prefix the new routes with `/api/v1/runs/{runId}`. Use scoped HTTPS sessions for anonymous fans, operators, scanners, sensors and sponsors. Provision staff and sensor sessions for specific venues. Validate membership and access on every read and write. Return no other member’s QR or device ID. Keep signing and authorization decisions on the server.

| Interface | Request and result |
|---|---|
| `POST /observations/batch`, `POST /staff/status` | Typed sensor events or a staff reason. Return per-item outcomes and the new state cursor. |
| `GET /state?after=cursor` | Role-filtered deltas, server time and next cursor. Return a full replacement snapshot if the cursor expired. Include removals. |
| `POST /ops/evaluate`, `POST /ops/approve` | Evaluate a snapshot with assumptions. Approve a specific candidate against its snapshot and current constraints. Return a new plan version. |
| `POST /quotes`, `POST /quotes/{id}/confirm` | Trip inputs and roster. Return timed alternatives, locked terms, roster hash and expiry. Record consent per member. |
| `POST /claims`, `GET /me/passes` | Atomically claim a confirmed quote. Fetch only the authenticated member’s signed passes. |
| `GET /scanner/bootstrap`, `POST /redemptions/batch` | Provide venue scope, public keys, clock anchor and policy. Reconcile events with per-event results and the highest contiguous acknowledged sequence. |
| `POST /squads`, `POST /squads/join`, `PATCH /squads/{id}/me`, `DELETE /squads/{id}/me` | Create or join by invite, update sharing or mute preferences, leave and revoke visibility. |
| `POST /checkins/batch` | Submit voluntary observed zone events. Return accepted, duplicate, superseded, expired or revoked. |
| `POST /challenges/enroll`, `POST /challenges/stamps` | Hold reward liability, verify distinct station events and return credited progress. |
| `GET /reports/{campaignId}?version=n` | Sponsor-scoped aggregate JSON or CSV by Accept header. Return provisional or reconciled status. |

Keep WebSocket `/ws` and the SSE fallback `/api/stream`. Apply identical session filtering to both streams and REST. Poll visible screens only when both transports fail. Reconnect with jittered backoff, flush pending events on either transport?s recovery and refresh on foreground. Deliver changes only after the transaction commits. Client cursors advance after local persistence. Use separate versions for social updates and approved commercial terms.

### Example claim

```http
POST /api/v1/runs/rush-01/claims
Content-Type: application/json
Idempotency-Key: rally17-attempt1

{"quoteId":"q17","planVersion":7,"rosterHash":"roster17"}
```

```json
{
  "rallyId": "r17",
  "venueId": "beach",
  "places": 3,
  "windowStart": "2026-12-12T21:05:00Z",
  "expiresAt": "2026-12-12T21:15:00Z",
  "baseCentsEach": 200,
  "bonusCentsEach": 50,
  "heldCents": 750,
  "myPassId": "p17a"
}
```

Return `201` after commit. Retry with the same actor, key and body returns the saved result even if the original quote has since expired. Reject key reuse with a different body. Use `409` with a machine-readable reason such as `capacity`, `budget`, `paused`, `roster_changed` or `stale_plan`. Return replacement quote IDs when possible. A conflict reserves nothing. Use `403` for unauthorized access and `422` for malformed inputs.

## Claims and settlement

**Invariant.** One confirmed party consumes one shared slot allocation, one maximum budget hold and one pass per distinct member. All three must commit together. Demo parameters are a €440 cap and €0.50 per member when every member of an eligible party of at least three redeems. With a €2 tier and three participants the hold is 750 cents.

Use a short [SQLite write transaction](https://www.sqlite.org/lang_transaction.html) beginning with `BEGIN IMMEDIATE`. Check the idempotency record first, then reload the quote, approvals, roster confirmations, slot status and server clock. Read the amount from the approved terms. Execute these conditional writes and require exactly one affected row each.

```sql
UPDATE arrival_slots
SET allocated = allocated + :n
WHERE run_id = :run AND venue_id = :venue AND minute_utc = :minute
  AND accepting = 1 AND :n > 0 AND allocated + :n <= capacity;

UPDATE budgets
SET held_cents = held_cents + :hold
WHERE run_id = :run AND campaign_id = :campaign
  AND :hold >= 0 AND held_cents + spent_cents + :hold <= cap_cents;
```

Insert the rally, passes, hold effect, response and scoped change events. Enforce one successful claim per quote and one active reservation per member per campaign. Roll back on any failure, including signing failure. Commit before returning the pass. On writer contention use bounded retry with the same request key. Keep inference, HTTP calls and rendering outside the transaction.

| Event | Capacity effect | Funds effect |
|---|---|---|
| Confirmed claim | Allocate all members in one arrival slot | Hold base plus maximum eligible bonus |
| Valid distinct scan | Mark arrival fulfilled. Keep this slot consumed through its window. | Move that member’s base from held to spent exactly once |
| Final distinct valid member | No extra allocation | Settle the group bonus once using the frozen roster |
| Unused window ends | Retire the expired bucket and remove stale incoming intent | Keep the remaining hold pending offline reconciliation |
| Reconciliation closes | No new capacity in the past | Release any unused base and unearned bonus |
| Conflicting or very late scan | No change | Flag for review with no automatic debit |

**Example.** Two synced redemptions move 400 cents to spent and leave 350 held. If the third member scanned before expiry and uploads within the reconciliation window, settle 200 base plus 150 bonus. Otherwise release 350 at close. An exact retry returns the prior outcome. A different scanner claiming an already settled token creates a conflict and cannot pay twice.

## Offline behavior

Precache the fan and staff shells, local map, schedule, QR decoder and verifier with a [service worker](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API/Using_Service_Workers). Use IndexedDB for passes, scanner configuration, used token IDs and outboxes. Keep private responses out of shared caches. Show readiness only after the required assets, keys and run-specific state have been persisted.

| Capability | Disconnected behavior |
|---|---|
| Fan view | Display saved passes and cached data age. A schedule-only forecast is labeled estimated. Disable new reservations, fresh prices and group confirmation. |
| Scanner | Validate prepared passes locally, persist the result, then show provisional acceptance. Block a second scan on that scanner. |
| Check-in | Queue the observed zone and timestamp. Display pending until accepted. Friends receive nothing until connectivity returns. |
| Operations | Display last snapshot and age. Disable approval and budget changes without the server. An offline status report remains pending. |

**Token format.** Keep the [existing Q1 verifier](src/engine/crypto-voucher.ts) available for outstanding passes. Introduce a new payload version for the additional fields. Use an Ed25519 signature over the exact encoded payload bytes. Include key ID, run, token ID, venue, offer, window, expiry and immutable base amount. Store roster and bonus eligibility server-side. Bundle a tested verifier with the staff app. Only the server holds the private key. Keep previous verification keys until outstanding passes reconcile.

**Scan protocol.** Validate format, key, signature, run, venue and acceptance window against the last trusted time sample. If the time anchor is stale or the clock jumps beyond tolerance, require reconnection or review. Atomically insert the unique used ID and a sequential outbox record before confirming a scan. If storage fails, show no success. Each record contains event ID, scanner sequence, signed token, observed scan time and time-anchor ID.

**Reconnect.** Flush on open, resume, reconnect and explicit retry. The server verifies the token again and checks scanner scope, observed time, expiry and uniqueness. Distinguish an identical retry from a conflicting redemption. Preserve unresolved entries until acknowledged. Close holds when every assigned scanner has synced all events through expiry or after a configurable 45-minute grace period. A scan after expiry never becomes valid just because it arrived within the grace period.

Disconnected devices cannot guarantee global single use, instant revocation or a trusted scan time after clock tampering. Use one designated offline scanner per venue in the prototype. Require online coordination where a hard global guarantee is needed. A reset isolates old scans server-side. A disconnected device learns about that reset only on sync.

## Social features

**Zone-based friend finder.** Create an expiring revocable invite QR. Store a pseudonym and membership epoch. Sharing defaults off. A member explicitly checks in at a named zone using a button or venue QR. Give the user a visible audience count, mute control and stop-sharing action. Purchases never publish location.

**In-app check-in notifications.** On receipt, validate active membership, sharing epoch and observation age. Discard samples older than 30 minutes or superseded by a newer check-in. Upsert the latest zone and insert one inbox entry per eligible recipient in the same transaction. On the next authorized state update, display an age-stamped toast once per event. Muting suppresses the toast. Revocation, leaving and expiry remove visibility and trigger local deletion on the next sync. Apply expiry locally even while offline. Keep social data out of sponsor reports.

**Bluetooth offline messaging, low priority.** Use a separate Android prototype with paired [Bluetooth sockets](https://developer.android.com/develop/connectivity/bluetooth/connect-bluetooth-devices). One device listens and the other joins. Frame short messages with protocol version, message ID, length and body. Acknowledge IDs, deduplicate retries and leave unacknowledged sends pending. Test with Wi-Fi and mobile data disabled. This channel carries no claims, signing keys or financial events. The web application has no dependency on it. Multi-hop delivery and iOS interoperability remain outside this prototype.

## Reporting

**Sponsored challenges.** Reserve €1 at enrollment. Require one verified stamp each from the refill station and photo booth. Bind each station to an authorized scanner. The unique enrollment and station pair prevents a repeated stamp from completing both steps. Settle once on the final distinct stamp and reconcile late events using the same ledger rules. Social check-ins cannot earn financial rewards.

**Automated sponsor reports.** Project committed effects into campaign totals. Persist the last processed sequence so a restart can resume safely. At campaign close create a provisional version. After delayed scans reconcile, create a new final version. Generate CSV and printable views from the same immutable cutoff. Keep separate totals for simulated traffic, observed events, reserved funds, settled base, group bonuses, challenge credits, pending scans and conflicts. Exclude synthetic crowd, conductor and staff test events from observed totals. Report assumed basket values as estimates.

**Incrementality.** Assign whole parties deterministically to directions alone or identical directions plus an offer. Use an independent venue arrival or purchase signal common to both groups. Report sample sizes and conversion by arm. Compute incremental arrivals as the conversion difference times treated population, using the same unit throughout. Report cost per additional arrival only for a positive, adequately supported estimate. Without independent observations show “insufficient evidence.” Distinguish modeled minutes saved, shifted purchases and measured festival-wide sales.

## Verification

Extend [the engine suite](tests/engine.test.ts) with Fastify integration tests, temporary-file restart tests and offline browser tests. Keep the current seeded simulation as a regression fixture. Verify these cases before changing the default campaign policy.

| Layer | Reproducible test | Expected result |
|---|---|---|
| State isolation | Open two unrelated fan sessions and one operator session | No cross-session passes, codes or private zones in REST, cached snapshots or streams. Fan sessions cannot mutate operator state. |
| What-if | Freeze the clock, trigger a surge and preview a delay and outage | Only the private scenario changes. The next public state read has identical forecasts. |
| Sponsor reporting | Run synthetic claims with no participating fans | Zero observed sales. Simulated redemptions and modeled GMV remain visible in their own section. |
| Late redemption | Fill a 115-place allocation after a claimed pass expires, then sync its valid earlier scan | Total funded commitments stay within the cap. No unreserved payout or lost event. |
| Forecast | Same inputs twice, then delay a set ten minutes | Identical frames on replay. The affected wave shifts ten minutes before horizon clipping. |
| Flow conservation | Include a closed bar and arrivals after minute 15 | Initial people plus new demand equal served, queued, in transit and explicitly diverted out of scope. No infinite tail. |
| Sensor failure | Feed goes silent, staff confirms outage, old packet arrives | Unknown then paused. The late packet cannot reopen the venue. |
| Pricing and dispatch | Zero paid uplift, then all bars full | Zero voucher spend. Extra crew changes service only after arrival. |
| Timing and twin | Test 18/19/20-minute deadlines and every displayed frame | Skip / leave / stay. All 16 map counts match the chart source. |
| Contention | Race 100 distinct claims against two slots, then retry the winners | Two individual passes at most. A party of three gets none. Ledger holds match issued passes. |
| Recovery | Crash after commit before response, retry, then sync one offline scan twice | Same reservation and one settlement. No orphaned capacity or duplicate debit. |
| Group bonus | Three-person rally, last scan before expiry but uploaded late | Settle €7.50 within grace. After close, keep €4 settled and flag late evidence. |
| Device storage | Cold reopen in airplane mode, scan twice, deny storage | Prepared pass reopens, duplicate is blocked, storage failure cannot produce acceptance. |
| Social isolation | Retry a check-in, mute, revoke, then replay an old membership event | One inbox entry, no muted toast, no resurrected zone or sponsor disclosure. |
| Reports | Replay a repeated stamp and rebuild the report from ledger entries | One reward, identical totals at the same cutoff, no private fields. |
| Bluetooth | Interrupt a two-phone transfer and reconnect | One delivered message per ID or an explicit pending state. |
