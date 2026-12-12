/*
 * Feature progress tracker, rendered at /progress (internal, team only).
 *
 * AGENTS: keep this file current. See AGENTS.md → "Progress page".
 * Every change that adds, finishes or breaks a feature updates its entry here
 * in the same commit: status, have, missing, updated, and one LOG line.
 *
 * Features only. Track what a fan, staff member, operator or sponsor can do,
 * not how it is built. Source of the list: IMPLEMENTATION_PLAN.md and
 * RADAR_QUEUE_ASSESSMENT.md (baseline: main at 0b63377, 2026-12-12).
 */

export type FeatureStatus = 'done' | 'partial' | 'todo';

export type FeatureArea = 'Fan app' | 'Squads' | 'Ops' | 'Staff' | 'Sponsors' | 'Trust' | 'Experiments';

export interface Feature {
  /** Stable kebab-case id. Never rename; LOG entries point at it. */
  id: string;
  area: FeatureArea;
  title: string;
  /** One line: what the user gets when this is finished. */
  what: string;
  status: FeatureStatus;
  /** What works today. Empty when nothing exists. */
  have: string[];
  /** What is left before this counts as done. Empty when done. */
  missing: string[];
  /** YYYY-MM-DD of the last change to this entry. */
  updated: string;
  /** Low-priority items are shown but don't count toward the overall %. */
  priority?: 'low';
  /** Where it lives, repo-relative. */
  where?: string[];
}

export interface LogEntry {
  /** YYYY-MM-DD */
  date: string;
  /** Feature id, or several. */
  features: string[];
  text: string;
}

export const AREAS: FeatureArea[] = ['Fan app', 'Squads', 'Ops', 'Staff', 'Sponsors', 'Trust', 'Experiments'];

export const FEATURES: Feature[] = [
  /* ---------------------------------------------------------------- Fan app */
  {
    id: 'live-waits',
    area: 'Fan app',
    title: 'Live queue map and waits',
    what: 'Fans see every bar on a map and list with its wait.',
    status: 'done',
    have: ['2D map of the real site with wait pins, walk routes, gates, WC, first aid, info, top-up and place names that fill in as you zoom', 'From mid zoom every vendor (bar, stall, coffee, ride, shop, booth, top-up, gate, WC) always shows a wait pill (N min, worked out from the nearest measured queues but shown like any other wait); vendors too close to show apart share one pill with a count and a range, tapping it zooms in; from 7× zoom every vendor has its own tappable pill (stalls on the same spot spread out with a line to their real place); tap a vendor for its wait, distance and Arată traseul to that exact place (straight line marked ~ when its alleys are not measured, "Ești aici" when already there)', 'A redirect offers the route to the suggested bar and to the bar the fan picked (Tot la …)', 'Zoom and pan stay on the site', 'One Aglomerație button shows or hides all crowd shading and people dots (off by default, independent of queue pins); the shading follows the density cells, so walkways stay strips and separate busy spots stay apart; a legend says the data is a demo simulation', 'Fans pick which queues show their wait on the map: the Cozi button lists all measured venues and every vendor (183 in festival mode), grouped by kind with search, show/hide per place or per kind; hidden ones stay on the map without a time, saved on the phone', 'Cozi tab lists the same queues as the map picker (one shared catalog): icon filters Toate, Activări, Drinks, Mâncare, Apă, Toalete, then Cafea, Distracție, Activități, Magazine, Beauty, Top-up, Intrări; measured waits, estimated ones (~, dashed) and "fără date" look different; Activări lists live time-limited flash activations; tapping a vendor opens that exact place on the map', 'Filters and heatwave water links (fan problem reports removed; staff report instead)', 'Poster check-in landing'],
    where: ['src/features/attendee/', 'src/features/attendee/MapPlaces2D.tsx', 'src/features/attendee/place-queues.ts', 'src/features/attendee/PlaceCard.tsx', 'src/features/attendee/map-route.ts', 'src/features/attendee/CrowdLayer2D.tsx', 'src/features/attendee/crowd-contours.ts', 'src/features/attendee/MapQueuePicker.tsx', 'src/features/attendee/queue-catalog.ts', 'src/features/attendee/QueueListTab.tsx'],
    missing: [],
    updated: '2026-12-12',
  },
  {
    id: 'walk-navigation',
    area: 'Fan app',
    title: 'Start drum: live walking progress',
    what: 'Fans start a walk from the route preview and see metres and minutes left update as they move, with reroute, honest no-signal estimates and arrival.',
    status: 'done',
    have: [
      'Start drum on every route preview (map, chat and the planner\'s go button) opens a walk card with destination, metres left, ETA and Oprește',
      'Progress follows GPS (asked only on Start drum, kept on the phone) and host or manual zone updates along the real walkable path; time alone never counts as movement',
      'Reroutes after repeated off-route fixes; ignores vague fixes',
      'Denied, lost or offline signal shows the last estimate and a "Sunt lângă" zone pick; the default BAR 13 dot never counts as a position or arrival',
      'Ai ajuns stops tracking; picking another route mid-walk switches destination',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/walk-nav.ts', 'src/features/attendee/use-walk-nav.ts', 'src/features/attendee/WalkNavCard.tsx', 'tests/walk-nav.test.ts'],
  },
  {
    id: 'voucher-claims',
    area: 'Fan app',
    title: 'Voucher offers and passes',
    what: 'A fan at a jammed bar gets a capped discount at a quieter bar and a pass with a QR and short code.',
    status: 'done',
    have: ['Claim from the venue sheet', 'Signed pass with QR and short code', 'Validity = walk from the fan\'s verified spot to the bar issued + 10 min at the bar (farthest walk when the start is unknown), shown before the claim; expiry returns the slot', 'The sheet suggests another bar only when it saves at least 3 min from where the fan stands, with each queue forecast for when they get there; "Câștigi N min" shows that same figure, never a negative one', 'One active pass per fan across Vouchers, Squad Rally and flash passes: other offers and alerts hide on every tab and point to the pass until it is scanned or expires'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/VoucherPassTab.tsx', 'src/engine/redirect-estimate.ts', 'src/engine/active-pass.ts', 'src/engine/redemption-window.ts'],
  },
  {
    id: 'one-more-song',
    area: 'Fan app',
    title: 'One More Song',
    what: 'For each bar, compare leaving now with leaving after the next song. Recommend stay, leave now or skip.',
    status: 'done',
    have: [
      'Trip planner in the queue list: leave now vs after one song, per bar',
      'Asks one question at a time (what you want, which set, where you are; skipped when a QR scan knows), then shows one answer with tappable answer chips',
      'Stay / leave now / skip, with song length choice (4 min default)',
      'Line can’t be jumped by waiting (FIFO), tested at 18 / 19 / 20 min',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/TripPlanner.tsx', 'src/engine/trip-planner.ts'],
  },
  {
    id: 'dont-miss-show',
    area: 'Fan app',
    title: "Don't Miss the Show",
    what: 'Warn before a bar trip that would make a fan miss the start of their next set, with a return-by time.',
    status: 'done',
    have: [
      'Return time and spare minutes before the next set, with a safety buffer',
      'Suggests a bar that still fits when the chosen one doesn’t',
      'When nothing fits, says “Mergi direct la” the stage from wherever the fan is, warns if even that is late, and keeps “Rămâi” for fans already there',
      'Local reminder that re-checks live waits and holds no capacity',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/TripPlanner.tsx', 'src/features/attendee/trip-verdict.ts'],
  },
  {
    id: 'my-schedule',
    area: 'Fan app',
    title: 'Personal schedule',
    what: 'Fans pick the sets they want to see. Deadlines and offline forecasts use that schedule.',
    status: 'done',
    have: ['Pick from six demo sets on Nibiru Arena and Central Stage (23:15 to 01:00) that come from the server database and are marked „program demo”', 'Sets stay on the phone for offline use; a bundled copy covers a first offline open or an empty server list', 'Save several sets on this phone', 'Automatically use the next favourite as the trip deadline as the live or offline clock advances, also past midnight', 'Switch back to a manual deadline'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/TripPlanner.tsx', 'src/engine/personal-schedule.ts', 'src/features/attendee/use-stage-sets.ts', 'server/stage-sets.ts'],
  },
  {
    id: 'fan-offline',
    area: 'Fan app',
    title: 'Works offline',
    what: 'Saved passes and the map open with no signal, with clear data age and no fake fresh numbers.',
    status: 'done',
    have: [
      'Reopen cached map and personal passes',
      'Queue check-ins offline and block new reservations',
      'Estimate waits from the last festival clock and scheduled set times',
      'Show offline readiness checklist and live data age across fan, staff and ops screens',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/lib/outbox-db.ts', 'src/engine/offline-forecast.ts', 'src/components/OfflineReadinessBanner.tsx'],
  },
  {
    id: 'fan-language-units',
    area: 'Fan app',
    title: 'Language and distance units',
    what: 'Fans switch the app between Romanian and English and between metres and miles, and the choice sticks after a reload.',
    status: 'partial',
    have: [
      'One saved setting for language and units, Romanian and metres by default, restored after an offline reload',
      'Map, Queues, venue sheet, place cards, live walk card, alerts and tab names follow the language at once',
      'Distances show in metres or miles (feet for short walks, never "0 mi") on the map, lists, vouchers, squad and walk card',
      'The chat language switch changes the whole app',
    ],
    missing: [
      'Setări tab with the language and unit controls (#25, built separately)',
      'Vouchers, Squad, trip planner, flash offer card and offline banner texts are still Romanian in English mode',
    ],
    updated: '2026-12-12',
    where: ['src/lib/fan-prefs.ts', 'tests/fan-prefs.test.ts'],
  },
  {
    id: 'fan-chat',
    area: 'Fan app',
    title: 'Ask for directions',
    what: 'Fans ask in a chat where the shortest open line is or how to get somewhere, and tap the answer to see the route.',
    status: 'done',
    have: [
      'Chat button on the map answers from live waits, open/closed state and walking metres on the real paths',
      'Answers name venues as buttons that open the walking route on the map',
      'Claude Haiku words the answer; a rules answer from the same data covers no key or a slow gateway',
      'Chat button also shows inside the festival app view (/bridge)',
      'Romanian and English, with a one-tap language switch',
      'With no signal it answers from the waits saved on the phone, marked as offline',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/FanChat.tsx', 'server/fan-chat.ts', 'src/engine/fan-chat-rules.ts'],
  },
  {
    id: 'alcohol-age-gate',
    area: 'Fan app',
    title: '18+ for bar vouchers',
    what: 'A 16–17 fan never gets a voucher at a bar that serves alcohol, but still sees the free route there.',
    status: 'done',
    have: [
      'Server refuses the claim (AGE_GATE_18) for a 16–17 or under-16 band at alcohol venues, solo or squad',
      'Fan sheet and Vouchers tab explain the 18+ rule and keep the walking route',
      '/bridge simulator can set a 16–17 band',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['server/store.ts', 'src/engine/nibiru-venues.ts', 'src/features/attendee/VenueBottomSheet.tsx'],
  },
  {
    id: 'festival-app-bridge',
    area: 'Fan app',
    title: 'Runs inside the festival app',
    what: 'The same fan page runs inside the official festival app and talks to it.',
    status: 'done',
    have: ['WebView message contract', '/bridge inspector with a live message log'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/lib/host-bridge.ts', 'src/features/bridge/'],
  },

  /* ----------------------------------------------------------------- Squads */
  {
    id: 'squad-rally',
    area: 'Squads',
    title: 'Squad Rally',
    what: 'One tap gets a pass for every squad member at the same bar, timed for the slowest member.',
    status: 'done',
    have: ['Each person confirms the same bar before any pass is issued', 'See a shared arrival window based on the longest walk, without sharing individual start points', 'Keep the whole group together or decline if there is no room', 'Demo: a lone fan taps "Adaugă 3 prieteni demo" to get mock friends (2 with a zone, 1 hidden) who agree to any bar; a demo campaign starts if none runs, and their passes count as simulation', 'Optional "Vot pentru această invitație": members vote among the campaign\'s bars (most votes wins, closes when all voted or after 90 s, a tie or no votes picks nothing); the winner still needs every confirm and spends no voucher until the claim'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/RallyApproval.tsx', 'src/features/attendee/VoucherPassTab.tsx', 'server/rally-consent.ts', 'server/store.ts'],
  },
  {
    id: 'group-bonus',
    area: 'Squads',
    title: 'Group bonus',
    what: 'Every member of a squad of 3+ gets €0.50 extra when all of them redeem.',
    status: 'done',
    have: ['Groups of three or more earn 50 cents per member when every reserved pass is scanned', 'Late eligible scans count within 45 minutes and duplicate scans never pay twice'],
    missing: [],
    updated: '2026-12-12',
    where: ['server/reward-fund.ts', 'src/features/rewards/Rewards.tsx'],
  },
  {
    id: 'zone-finder',
    area: 'Squads',
    title: 'Zone-based friend finder',
    what: 'Friends see the zone of each other’s last check-in, never an exact spot. Sharing is opt-in.',
    status: 'done',
    have: [
      'New members start with no location',
      'Choose a zone or scan a poster, see the audience and stop sharing',
      'Zone expires after 30 minutes',
      'One Members list shows each friend with their zone or "Zonă necunoscută"',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/SquadTab.tsx', 'src/features/attendee/CheckinLanding.tsx', 'server/social.ts'],
  },
  {
    id: 'checkin-alerts',
    area: 'Squads',
    title: 'Check-in notifications',
    what: 'When a friend checks in, the squad gets one in-app alert with its age. Mute works.',
    status: 'done',
    have: [
      'See new check-ins across tabs with age and mute controls',
      'Hide expired or withdrawn locations',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/SquadActivity.tsx', 'src/features/attendee/SquadTab.tsx', 'server/social.ts'],
  },

  /* -------------------------------------------------------------------- Ops */
  {
    id: 'what-if',
    area: 'Ops',
    title: 'What-if scenarios',
    what: 'Ops preview a set delay, heatwave or outage without changing what fans see.',
    status: 'done',
    have: ['Preview set delay, heat and outages privately', 'Compare three policies for 15 minutes without changing live venue forecasts', 'An approval reviewed on an older plan revision is refused'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/ops/ForecastWhatIfPanel.tsx'],
  },
  {
    id: 'twin-3d',
    area: 'Ops',
    title: '3D festival twin',
    what: 'A 3D map that plays the selected forecast minute by minute, matching the chart.',
    status: 'partial',
    have: [
      'Select a policy and minute to see its queue and wait estimates on the map',
      'Switch to the 2D view when WebGL is unavailable',
      'See gates, first aid, WC, help desk, rides and zones labelled on the real site map',
      'People show as outlined dots that stand out from roads in Noapte and Zi',
      'Walkers keep to the real paths at a 75 m/min pace in simulated time, slow down in dense crowds, follow 1×–60×, pause and skips, and never leap after a hidden tab (2D and 3D)',
    ],
    missing: ['Individual animated walkers remain illustrative'],
    updated: '2026-12-12',
    where: ['src/features/ops/NibiruCrowdTwin3D.tsx', 'src/features/ops/twin/site-pois.ts', 'src/features/ops/twin/walkers.ts'],
  },
  {
    id: 'ops-crowd-heatmap',
    area: 'Ops',
    title: 'Crowd density heatmap',
    what: 'Ops see where people are packed, from phone pings and cameras, on the 3D and 2D twin.',
    status: 'partial',
    have: [
      'Switch the density layer between fused, phones, cameras or off, with a legend in people/m² (1 busy, 2 dense, 4 crush)',
      'See each simulated camera, its view cone and how many people it counts',
      'People dots follow the phone pings',
    ],
    missing: ['All crowd data is simulated; no real phone or camera feed is connected'],
    updated: '2026-12-12',
    where: ['src/features/ops/twin/crowd-feed.ts', 'src/features/ops/twin/crowd-layer-3d.ts', 'src/features/ops/NibiruCrowdTwin3D.tsx'],
  },
  {
    id: 'campaign-approval',
    area: 'Ops',
    title: 'Campaign approval',
    what: 'Ops approve the exact plan they reviewed. If the situation changed, approval fails visibly.',
    status: 'done',
    have: [
      'Approve a specific offer ID, cap and input revision',
      'Refuse expired or stale proposals whenever queues, pauses, feeds or set times change',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/ops/OpsDashboard.tsx', 'server/app.ts', 'server/store.ts'],
  },
  {
    id: 'offer-review',
    area: 'Ops',
    title: 'Edit an offer before approval',
    what: 'Ops open any suggested offer as a draft, change every term, see what changed and what it costs, and approve exactly that version.',
    status: 'partial',
    have: [
      'Open a draft from Plan AI, a Copilot approval suggestion or the intervention picker (prefilled with its euro tier)',
      'Edit vouchers per bar, discount %, cap in €, funder, media fee, budget, how long the offer stays open and the fan text',
      'See changes against the suggestion, total vouchers, worst-case cost, new waits at each bar and the origin; reset or cancel without touching anything live',
      'Approval sends the draft and its revision; the server refuses replaced, expired, over-budget or unavailable-bar drafts and stores exactly what was approved',
      'Suggested flash activations open into the launch form with the changes listed, then launch the edited version',
    ],
    missing: [
      'Scheduled (future) offers: depends on the manual campaign editor (#39), not on main yet',
      'Origin, eligibility and redemption window are shown as fixed policy, not editable',
      'Forecast surge suggestions (#40) start in the future, so their edit button waits for scheduling (#39)',
    ],
    updated: '2026-12-13',
    where: ['src/features/ops/OfferReviewEditor.tsx', 'src/engine/offer-review.ts', 'server/app.ts', 'server/store.ts'],
  },
  {
    id: 'best-action',
    area: 'Ops',
    title: 'Best action picker',
    what: 'Compare doing nothing, free directions, €1/€2/€3 offers and moving a reserve crew. Pick the cheapest that works.',
    status: 'done',
    have: ['Compare no action, capped directions, three incentive prices and a reserve team', 'See estimated time savings, cost and unresolved demand under stated assumptions'],
    missing: [],
    updated: '2026-12-12',
  },
  {
    id: 'surge-suggestions',
    area: 'Ops',
    title: 'Campaign ideas before the wave',
    what: 'Before a set ends, Ops see a suggested campaign (when, which bars, how many fans, benefit, max spend) and can edit, dismiss or schedule it.',
    status: 'partial',
    have: [
      'See upcoming stage-set surges in the Plan tab with start/stop time, origin, destination bars and fans per bar, benefit and maximum spend',
      'Compare no action, free directions and a funded offer on the same forecast, counting walks, destination queues, passes already out and free budget',
      'See uncertainty at ±30% service, the risk of moving the queue, a schedule-only label when sensors are missing, and why a set is quiet',
      'Inspect a suggestion and see it marked stale when demand, bar availability or budget changes; dismiss it; an unchanged idea is marked new only once',
      'Suggestions never issue vouchers, commit spend or change the live forecast',
    ],
    missing: ['Edit and schedule a suggestion: waits for the campaign draft/schedule editor (#39)'],
    updated: '2026-12-12',
    where: ['src/engine/surge-suggestions.ts', 'src/features/ops/SurgeSuggestionsPanel.tsx', 'tests/surge-suggestions.test.ts'],
  },
  {
    id: 'dynamic-pricing',
    area: 'Ops',
    title: 'Dynamic voucher pricing',
    what: 'The offer size follows demand. No paid offer when free directions are enough.',
    status: 'done',
    have: [
      'Compare directions with €1/€2/€3 alternatives and exclude paid offers at zero response',
      'Apply the recommended euro tier (€0/€1/€2/€3) directly when approving a proposed campaign',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/ops/InterventionPanel.tsx', 'server/store.ts'],
  },
  {
    id: 'confidence-check',
    area: 'Ops',
    title: 'Confidence check',
    what: 'Show which decisions flip if demand or service is off by ±30%, and how accurate past forecasts were.',
    status: 'done',
    have: [
      'Compare the recommendation with demand or service changed by 30 percent and with zero voucher response',
      'Track observed-vs-predicted wait MAE and bias from real queue observations',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/ops/InterventionPanel.tsx', 'src/engine/forecast-accuracy.ts'],
  },
  {
    id: 'venue-status',
    area: 'Ops',
    title: 'Venue status and fault alerts',
    what: 'Each bar is open, unknown, suspected fault, paused or closed. Only open bars get new fans.',
    status: 'done',
    have: [
      'Track all five operational states (open, unknown, suspected fault, paused, closed) and block non-open bars from new routes',
      'Prevent old or normal sensor packets from reopening a manually paused or closed bar',
      'Alert operators and affected pass holders when an active pass targets an unavailable bar',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/engine/venue-health.ts', 'server/store.ts', 'src/features/ops/OpsDashboard.tsx'],
  },
  {
    id: 'camera-counting',
    area: 'Ops',
    title: 'Camera crowd counting',
    what: 'A camera counts people in a queue zone on the device. No images leave it.',
    status: 'partial',
    have: [
      'Count people in a photo, clip or live camera frame on this device with local offline WASM/model',
      'Staff can draw a queue zone on /staff and submit confirmed camera or manual headcounts to update the forecast',
      'One tap plays a bundled, labelled demo clip of a real queue through the same detector on /ops and /staff',
    ],
    missing: [
      'Validate camera accuracy on a physical phone at the venue',
      'Dense crowds are undercounted: about 5–8 found of ~20 on the demo queue clip, 3–7 of 40+ on the dense one',
    ],
    updated: '2026-12-12',
    where: ['src/features/vision/', 'src/engine/vision.ts', 'server/queue-observations.ts', 'public/vision/demo/'],
  },
  {
    id: 'live-feeds',
    area: 'Ops',
    title: 'Live venue feeds',
    what: 'Real POS sales, completed orders, staff counts and set times update the forecast.',
    status: 'done',
    have: [
      'Operators and bar staff submit fresh camera and manual counts to update waits',
      'Ingest terminal completed-order rates and POS health via POST /api/ops/terminal-feed',
      'Shift the live demand wave immediately when actual set end changes via POST /api/ops/set-end',
      'In the demo, a simulated sensor fleet (POS terminals, queue cameras, gate, flow and door counters) reports with real-world noise, latency, dropouts and retries, so venue health and waits behave as they would on site',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['server/app.ts', 'server/store.ts', 'server/queue-observations.ts', 'src/engine/sensor-rig.ts'],
  },
  {
    id: 'crowd-feed',
    area: 'Ops',
    title: 'Live crowd density',
    what: 'Ops see where people are across the site, from phone pings and fixed cameras fused into one density map.',
    status: 'done',
    have: [
      'In the demo, simulated phone pings and 7 fixed cameras at real spots observe the same crowd the queue model runs (stage audiences, exit waves on the real paths, lines at each bar) and fuse into a 10 m density grid, marked simulated',
      'The ops timeline shows people on site and phone pings per minute; the twin draws the grid as a heatmap (see ops-crowd-heatmap)',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/engine/crowd-feed.ts', 'server/store.ts'],
  },
  {
    id: 'sim-timeline',
    area: 'Ops',
    title: 'Simulated timeline',
    what: 'Ops run the demo night faster, pause it, or jump to the next set end or bar wave, and pick the festival-night or daytime-promenade scenario.',
    status: 'done',
    have: [
      'Timeline bar at the bottom of /ops: clock, pause, 1× / 5× / 20× / 60×, set ends and bar waves on a track, skip to the next one',
      'Skips replay the queue model step by step, so caps, ledger and budgets hold; forward only',
      'Pausing does not age simulated sensor feeds: no false "telemetrie necunoscută" alerts or bars dropped from routes while paused, and no burst of stale warnings on resume; real feeds, closures and voucher expiry keep wall time',
      'Scenario switch: festival night (exit waves after each set) or daytime promenade (no concerts, quieter bars, busier food and water), with a one-line note of what changes',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/ops/TimelineBar.tsx', 'server/store.ts', 'server/app.ts'],
  },
  {
    id: 'copilot',
    area: 'Ops',
    title: 'Ops copilot',
    what: 'Ops ask questions in Romanian or English and get answers from the live numbers.',
    status: 'done',
    have: ['Six deterministic tools', 'Optional Claude rewording that can’t invent numbers'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/ops/OpsCopilotDrawer.tsx', 'src/engine/copilot-engine.ts'],
  },
  {
    id: 'decision-review',
    area: 'Ops',
    title: 'Decision review by festival day',
    what: 'Operators pick a festival day and see each change they approved next to what happened afterward, with flags and a suggested adjustment for next time.',
    status: 'partial',
    have: ['Ops-only page /ops/review with a festival-day selector (opening to closing in the festival time zone, across midnight; FESTIVAL_TZ / FESTIVAL_OPENING / FESTIVAL_CLOSING, default 12:00-06:00 Bucharest)', 'Every copilot suggestion is logged in SQLite as a preview, then approved (time, origin and target bars, cap, discount, budget, generated rationale, frozen T+15 forecast) or abandoned; kept across restarts', 'Per approved action: waits and queue length before/after at origin and targets, voucher uptake, observed vs simulated spend, frozen forecast vs observed and its error, kept in separate Observed and Model columns', 'Flags a queue moved to a target, poor uptake and a large forecast miss, with the numbers and a suggested cap or discount for next time (never applied)', 'Says insufficient evidence for overlapping actions, missing baseline or measurements; marks results unresolved while the after window or the offline scan sync window is open'],
    missing: ['Links to the trend charts of the analytics page (#37) once that page exists', 'Rationale typed by the operator at approval (today only the copilot rationale)'],
    updated: '2026-12-12',
    where: ['src/features/ops/DecisionReviewPage.tsx', 'server/decision-log.ts', 'src/engine/decision-review.ts', 'src/engine/festival-day.ts'],
  },
  {
    id: 'demo-conductor',
    area: 'Ops',
    title: 'Demo conductor',
    what: 'One panel to stage the pitch: calm, surge, approve, claims, heatwave, broken POS, rally, offline.',
    status: 'done',
    have: ['Shift+D on /ops', 'Every fan starts with demo data: a squad with Ana, Radu and Ioana checked in around the site, a ping, and one simulated pass whenever a campaign runs (RADAR_FAN_DEMO=off turns it off)', 'Demo autopilot keeps the hosted demo live: a new bar rush when the night goes calm, unapproved proposals approved after 90 s, simulated claims and scans while a campaign runs, a flash offer from the copilot suggestion, the demo A/B sample, demo friends moving zones and pinging, and a scanner conflict to review; a conductor action or ops approval pauses it 15 min (RADAR_DEMO_LIFE=off turns it off)'],
    where: ['server/fan-demo.ts', 'server/demo-life.ts'],
    missing: [],
    updated: '2026-12-12',
  },

  {
    id: 'flash-activations',
    area: 'Ops',
    title: 'Flash activations near a jam',
    what: 'Ops deploy a short sponsor activation (sampling, DJ pop-up, merch, photo booth, water and shade) at a quiet spot near a jam; nearby fans claim a slot with a signed pass, staff redeem it, ops watch slots, crowd moved and cost.',
    status: 'partial',
    have: [
      'Ops tab "Activări": copilot proposal (jam, quiet spot within 4 min, slots) to approve, manual deploy, live slots / redeemed / crowd moved / cost vs budget, end early',
      'Fan card in Cozi and Vouchere for fans near the jam: countdown, slots left, walk time, claim a signed QR pass kept on the phone for offline use',
      'Staff redeem the pass with the existing scanner, online or offline',
      'Slots and budget never oversold (SQL limits); a live activation reserves its budget against the sponsor',
      'Simulated crowd shifts toward a live activation, labelled as simulated',
      'Nearby fans get one in-app alert on any tab when an activation starts; the festival app gets a notify request for a push',
      'A fan who already holds a Voucher or another pass sees a note pointing to it instead of the claim button, and gets no alert',
    ],
    missing: ['Fan card and ops tab not yet checked in a phone browser'],
    updated: '2026-12-12',
    where: ['server/flash-activations.ts', 'src/engine/flash-activations.ts', 'src/features/ops/FlashActivationPanel.tsx', 'src/features/attendee/FlashActivationCard.tsx', 'src/features/attendee/use-flash-alert.ts'],
  },
  /* ------------------------------------------------------------------ Staff */
  {
    id: 'offline-scanner',
    area: 'Staff',
    title: 'Offline pass scanner',
    what: 'Staff scan passes with no signal. A pass works once, and every result is visible until synced.',
    status: 'partial',
    have: ['Scan a signed pass offline and block local reuse', 'Saved scans survive a restart and reconnect with the original event ID', 'Distinguish an identical retry from two scanners presenting the same pass, even at the same instant'],
    missing: ['Two disconnected scanners can each accept a provisional scan before reconnecting'],
    updated: '2026-12-12',
    where: ['src/features/staff/StaffPad.tsx', 'src/lib/outbox-db.ts', 'server/scan-receipts.ts'],
  },
  {
    id: 'staff-pause',
    area: 'Staff',
    title: 'Pause my bar',
    what: 'Staff pause their bar. It stays paused until they reopen it.',
    status: 'done',
    have: ['Staff can pause service and resume explicitly', 'Pauses survive restarts and do not reopen on a phone timer'],
    missing: [],
    updated: '2026-12-12',
  },

  /* --------------------------------------------------------------- Sponsors */
  {
    id: 'sponsor-report',
    area: 'Sponsors',
    title: 'Automated sponsor report',
    what: 'Sponsors get a provisional report at campaign close and a final one after late scans, as screen, print and CSV.',
    status: 'done',
    have: ['Open automatic reports at campaign expiry and after reconciliation', 'Print or export the same frozen figures to CSV', 'Track pending and issued demonstration rewards separately'],
    missing: [],
    updated: '2026-12-12',
    where: ['server/campaign-reports.ts', 'src/features/ops/ReportArchive.tsx'],
  },
  {
    id: 'sponsor-funders',
    area: 'Sponsors',
    title: 'Brand and festival-funded vouchers',
    what: 'A voucher can be paid by the category sponsor, another brand (BT Pay) or the festival, and fans and reports say who paid.',
    status: 'done',
    have: [
      'Each funder has a kind: category, brand or organizer',
      'BT Pay funds once the beer sponsors run out of budget; the festival funds when nobody bids (no hardcoded Ursus)',
      'Fans read "Coadă scurtată de {sponsor}" or "Ofertă de la festival"',
      'Sponsor report shows cost per real scan for brands and cost per fan moved for the festival, also in the CSV',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/engine/nibiru-venues.ts', 'src/engine/economics.ts', 'src/engine/sponsor-report.ts'],
  },
  {
    id: 'honest-numbers',
    area: 'Sponsors',
    title: 'Simulated vs real numbers',
    what: 'Reports keep simulated, test and real events apart. Assumed basket value is "estimated GMV".',
    status: 'done',
    have: [
      'Separate observed scans, simulations and staff tests',
      'Distinguish estimated basket value from observed redemptions',
      'Show sponsor account commitments and settled costs separately',
      'Ops header: longest queue and its venue come from the same open bar or food stand; ROAS reads "nedefinit" until spend settles, not 0',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/engine/ops-kpis.ts'],
  },
  {
    id: 'challenges',
    area: 'Sponsors',
    title: 'Sponsored challenges',
    what: 'Visit the refill station and the photo booth, get a €1 reward. Each station counts once.',
    status: 'done',
    have: ['Enroll for a demo credit and collect two distinct station stamps', 'Refill and photo staff confirm the code once each for a single one-euro credit', 'Vouchers tab explains the steps in plain words'],
    missing: [],
    updated: '2026-12-12',
    where: ['server/reward-fund.ts', 'src/features/rewards/Rewards.tsx'],
  },
  {
    id: 'incrementality',
    area: 'Sponsors',
    title: 'Proof of extra sales',
    what: 'Split squads into directions-only vs directions-plus-offer and report the real difference.',
    status: 'done',
    have: [
      'Deterministic 50/50 split by squad between directions-only control and directions-plus-offer treatment',
      'Independent venue arrival conversion tracking per arm with sample sizes and cost per incremental arrival',
      'Explicit "Insufficient evidence" state whenever sample sizes or lift are too thin',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/engine/incrementality.ts', 'server/incrementality.ts', 'src/features/ops/IncrementalityPanel.tsx'],
  },

  /* ------------------------------------------------------------------ Trust */
  {
    id: 'private-data',
    area: 'Trust',
    title: 'Private passes and squads',
    what: 'Each fan receives only their own passes and their own squad. Nobody else’s QR or location.',
    status: 'done',
    have: ['Separate fan sessions with personal QR passes, member-only squads and scoped live updates', 'A local demo session can explicitly exercise all roles'],
    missing: [],
    updated: '2026-12-12',
  },
  {
    id: 'protected-controls',
    area: 'Trust',
    title: 'Sign-in for ops and staff',
    what: 'Only ops can approve or run the conductor. Each scanner works for one bar only.',
    status: 'done',
    have: ['Staff codes restrict scans to the assigned bar', 'Operator sign-in and separate demo controls', 'Scoped sessions on live and reconnecting views'],
    missing: [],
    updated: '2026-12-12',
  },
  {
    id: 'budget-safety',
    area: 'Trust',
    title: 'Sponsor budget is never overspent',
    what: 'Caps and the sponsor budget hold through retries, offline scans and restarts.',
    status: 'done',
    have: [
      'Reserve sponsor liability when claiming, even for groups',
      'Restore balances and pause state after restart; rebuild balances from ledger entries',
      'Reconcile late scans without charging cases flagged for review',
      'Inspect and resolve conflicting scans across disconnected scanners in Ops before payouts',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['server/ledger.ts', 'server/scan-receipts.ts', 'src/features/ops/ConflictReviewPanel.tsx'],
  },

  /* ------------------------------------------------------------ Experiments */
  {
    id: 'bluetooth-messaging',
    area: 'Experiments',
    title: 'Bluetooth offline messages',
    what: 'Two Android phones swap short messages with no network. Separate from passes and money.',
    status: 'partial',
    priority: 'low',
    have: ['Standalone Android paired-phone RFCOMM app in android-messenger/', 'Framed UUID messages with ACK, retry queue, receiver deduplication and persistent pending storage'],
    missing: ['Two-phone field test on physical Android devices'],
    updated: '2026-12-12',
    where: ['android-messenger/'],
  },
];

/** Newest first. Agents add one line per feature change. */
export const LOG: LogEntry[] = [
  {
    date: '2026-12-13',
    features: ['offer-review', 'campaign-approval'],
    text: 'Ops can edit a suggested offer (vouchers per bar, discount, funder, fee, budget, duration, fan text), see the changes and cost, and approve exactly that draft; stale or over-budget drafts are refused.',
  },
  {
    date: '2026-12-12',
    features: ['decision-review'],
    text: 'Operators open /ops/review, pick a festival day and see each approved campaign next to the waits, uptake, spend and forecast error that followed, with flags and a suggested adjustment.',
  },
  {
    date: '2026-12-12',
    features: ['surge-suggestions'],
    text: 'Ops see a suggested campaign before an Arena or Central set ends, with bars, fans per bar, benefit, max spend and no-action/free/funded comparison, and can inspect or dismiss it; scheduling waits for the draft editor.',
  },
  {
    date: '2026-12-12',
    features: ['honest-numbers'],
    text: 'Operators see the longest queue with its own venue (food stands included, paused venues left out), sales at risk from servable demand, and an undefined ROAS until sponsor spend settles; the API, header and report agree.',
  },
  {
    date: '2026-12-12',
    features: ['twin-3d'],
    text: 'Ops sees people on the twin walk the real paths at a realistic pace for the chosen playback speed, slow down near crowded bars and no longer fly across buildings.',
  },
  {
    date: '2026-12-12',
    features: ['sim-timeline', 'venue-status'],
    text: 'Ops can pause the simulated night for as long as they like without healthy bars turning to "telemetrie necunoscută" or leaving the routes; real missed feeds still alert.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits', 'flash-activations'],
    text: 'Fans can find any queue from the Cozi tab with icon filters for every map category (Drinks, Cafea, Top-up, Intrări and more, plus live Activări), see which waits are measured or estimated, and tap a stall to open it on the map.',
  },
  {
    date: '2026-12-12',
    features: ['fan-language-units'],
    text: 'Fans see the map, queues, venue sheet, alerts and distances in English or Romanian and in metres or miles, saved on the phone.',
  },
  {
    date: '2026-12-12',
    features: ['voucher-claims', 'squad-rally', 'flash-activations'],
    text: 'A pass now lasts the walk from where the fan checked in to the bar or flash spot plus 10 min, the same for a whole group, and a closing flash no longer hands out a pass the fan cannot reach in time.',
  },
  {
    date: '2026-12-12',
    features: ['voucher-claims', 'flash-activations', 'squad-rally'],
    text: 'A fan holds one active pass at a time: Voucher, Squad and flash offers stay hidden and point back to it until it is scanned or expires.',
  },
  {
    date: '2026-12-12',
    features: ['squad-rally'],
    text: 'A group invite can go to a vote first: members pick the bar, see the tally and their own choice, and a tie or no votes picks nothing; the winning bar then goes through the usual confirm.',
  },
  {
    date: '2026-12-12',
    features: ['my-schedule'],
    text: 'On a fresh install the trip wizard lists six demo sets from the server, past midnight too, marked as demo and still there offline.',
  },
  {
    date: '2026-12-12',
    features: ['dont-miss-show'],
    text: 'A fan away from the stage whose drink no longer fits is told to walk straight to the set (with a warning if even that is late) instead of being told to stay where they are not.',
  },
  {
    date: '2026-12-12',
    features: ['walk-navigation'],
    text: 'Fans can tap Start drum on a route and watch the metres and minutes left drop as they walk, with reroutes, honest no-signal estimates and an arrival screen.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Close up on the fan map every stall has its own pill, and a fan can walk to any bar, stall or the bar they picked over a redirect with Arată traseul.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Fans turn crowd shading on and off with one Aglomerație button; the shading follows where people actually are instead of fixed red ovals, and a legend marks it as demo data.',
  },
  {
    date: '2026-12-12',
    features: ['voucher-claims'],
    text: 'Fans see "Câștigi N min" only when going to the other bar really saves time from where they stand, counting the walk and how each queue will grow by the time they get there.',
  },
  {
    date: '2026-12-12',
    features: ['fan-chat', 'flash-activations', 'alcohol-age-gate', 'sponsor-funders'],
    text: 'Fans can ask the chat in English or offline and inside the festival app, get an alert when a flash activation starts nearby, 16–17 fans get routes but no bar vouchers, and BT Pay or the festival can fund vouchers.',
  },
  {
    date: '2026-12-12',
    features: ['demo-conductor', 'flash-activations', 'zone-finder'],
    text: 'The hosted demo now runs on its own: bars fill up again, campaigns run with simulated claims and scans, a flash offer is live, friends move around and ping, and ops always has a scan conflict to review.',
  },
  {
    date: '2026-12-12',
    features: ['demo-conductor', 'squad-rally'],
    text: 'A fan opening the app for the first time already has a squad of three demo friends on the map, a ping, and a pass while a campaign runs.',
  },
  {
    date: '2026-12-12',
    features: ['squad-rally', 'zone-finder'],
    text: 'A lone fan can add 3 mock friends on the Group tab and get a working group voucher at once, with no operator approval needed for the demo.',
  },
  {
    date: '2026-12-12',
    features: ['challenges'],
    text: 'The Vouchers tab says why there is no voucher (no bar is crowded) and explains the sponsor stamp game in plain steps.',
  },
  {
    date: '2026-12-12',
    features: ['zone-finder', 'checkin-alerts', 'squad-rally'],
    text: 'The Group tab is shorter: where you are, a bar voucher for the group, and one members list; the hidden second group panel (invite rotation, check-in history) is off the page.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Vendor waits on the map, the place card and the Cozi list now read as plain times, with no "estimate" or "no sensor" label; offline, fan screens say "fără semnal" instead of "estimat din orar".',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'The Cozi button now lists every vendor, not just the 8 measured venues, grouped by kind with search, and fans can hide or show any of them.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Every vendor on the fan map now always shows a wait: alone, or in a numbered group with a range that zooms in on tap and lists each vendor at full zoom.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Zooming into the fan map now shows every bar, stall, ride and shop by name with a rough wait marked as an estimate; tapping one shows how far it is and the nearest measured queue.',
  },
  {
    date: '2026-12-12',
    features: ['one-more-song', 'dont-miss-show', 'my-schedule'],
    text: 'Fans plan a break by answering two or three taps (what, which set, where) and get one answer, instead of a screen full of controls.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'A bar can no longer be shown as "Defect" because fans spam problem reports; only its staff and ops can report a problem.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Fans can choose venue by venue which estimated queues show on the map; the button shows how many are on, and hidden ones stay as grey dots.',
  },
  {
    date: '2026-12-12',
    features: ['camera-counting'],
    text: 'Ops and staff can demo camera counting with one tap on real, credited queue footage, clearly labelled as demo.',
  },
  {
    date: '2026-12-12',
    features: ['sim-timeline', 'crowd-feed'],
    text: 'Ops can speed up, pause and skip the simulated night to the next set end or bar wave, pick a festival-night or daytime-promenade scenario, and the server now sends a simulated crowd density feed.',
  },
  {
    date: '2026-12-12',
    features: ['flash-activations'],
    text: 'Ops can launch a flash activation near a jam from the new Activări tab, and nearby fans see a card to claim a free slot with a QR pass.',
  },
  {
    date: '2026-12-12',
    features: ['ops-crowd-heatmap', 'twin-3d'],
    text: 'Ops can switch a simulated crowd density heatmap (phones, cameras or fused) on the twin, see camera cones with counts, and read gates, first aid and WC on the map.',
  },
  {
    date: '2026-12-12',
    features: ['flash-activations'],
    text: 'Ops can deploy a flash activation near a jam through the API; fans claim a signed pass that staff redeem at the spot.',
  },
  {
    date: '2026-12-12',
    features: ['fan-chat'],
    text: 'Fans can open a chat on the map, ask where the shortest open bar, food, water or toilet is or how to get somewhere, and tap the answer to see the route.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Fans get a fuller site map: gates, WC, first aid, info and top-up points, paths, trees and shop names as they zoom, a map that no longer drifts away, and a simulated crowd overlay.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits'],
    text: 'Fans no longer see a "report a problem" button on venues; staff and ops keep their reporting tools.',
  },
  {
    date: '2026-12-12',
    features: ['live-feeds'],
    text: 'Ops sees venues stay healthy in the demo: simulated POS, camera and counter sensors now report like real hardware, including the odd dropout.',
  },
  {
    date: '2026-12-12',
    features: [
      'incrementality',
      'venue-status',
      'live-feeds',
      'dynamic-pricing',
      'confidence-check',
      'campaign-approval',
      'budget-safety',
      'fan-offline',
      'zone-finder',
      'checkin-alerts',
    ],
    text: 'Shipped squad A/B incrementality reporting, 5-state venue health with affected-pass alerts, forecast accuracy MAE, direct euro-tier approval, scanner conflict review, offline readiness/age banners, revocable invites and full missed check-in replay.',
  },
  {
    date: '2026-12-12',
    features: ['bluetooth-messaging'],
    text: 'Added the standalone Android paired-phone Bluetooth messenger prototype with framed ACKs, deduplication and pending offline queue.',
  },
  {
    date: '2026-12-12',
    features: ['camera-counting'],
    text: 'Staff can open the local on-device queue area counter directly on their bar pad and submit confirmed camera or manual counts.',
  },
  {
    date: '2026-12-12',
    features: ['live-waits', 'one-more-song'],
    text: 'On a phone the fan app has no header bar, list screens let Safari shrink its address bar, and the trip planner and sponsor challenge open from one row each.',
  },
  {
    date: '2026-12-12',
    features: ['camera-counting'],
    text: 'The ops camera counter now loads its detector and model from the app, so a prepared device counts without internet.',
  },
  {
    date: '2026-12-12',
    features: ['budget-safety', 'what-if'],
    text: 'Claims now reserve a place and budget in one shared ledger, and ops cannot approve a plan that changed after they reviewed it.',
  },
  {
    date: '2026-12-12',
    features: ['offline-scanner', 'budget-safety'],
    text: 'Staff see a conflict if another scanner used the pass, even when both scans had the same timestamp.',
  },
  {
    date: '2026-12-12',
    features: ['squad-rally'],
    text: 'Every member confirms the same bar and sees a shared meeting time on their own pass.',
  },
  {
    date: '2026-12-12',
    features: ["private-data","protected-controls","offline-scanner","staff-pause","budget-safety","fan-offline"],
    text: "Fans keep their own passes offline and staff can see pending scans, conflicts and saved venue pauses.",
  },
  {
    date: '2026-12-12',
    features: ["my-schedule","zone-finder","checkin-alerts","squad-rally","group-bonus","challenges"],
    text: "Fans can save sets, opt into zone updates and earn demo credits for group visits and verified challenges.",
  },
  {
    date: '2026-12-12',
    features: ["what-if","twin-3d","camera-counting","live-feeds","campaign-approval","best-action","confidence-check","dynamic-pricing"],
    text: "Operators can enter counts, preview a queue scenario privately and compare costs before approving an offer.",
  },
  {
    date: '2026-12-12',
    features: ["sponsor-report","honest-numbers"],
    text: "Sponsors can export frozen campaign reports with separate observed and simulated figures.",
  },
  {
    date: '2026-12-12',
    features: ['camera-counting'],
    text: 'The camera queue counter and the sensor intake are built; next they go on the staff pad and into the forecast.',
  },
  {
    date: '2026-12-12',
    features: ['checkin-alerts', 'zone-finder', 'challenges', 'sponsor-report'],
    text: 'Server logic for the check-in inbox, two-stop challenges and versioned sponsor reports with CSV is in; not yet switched on in the app.',
  },
  {
    date: '2026-12-12',
    features: ['offline-scanner'],
    text: 'Staff see a scan as accepted only after the phone has saved it, and rejected scans stay on screen for review.',
  },
  {
    date: '2026-12-12',
    features: ['one-more-song', 'dont-miss-show', 'my-schedule'],
    text: 'Fans can plan a bar trip around one more song and the next set: stay, leave now or skip, with a return time.',
  },
  {
    date: '2026-12-12',
    features: [],
    text: 'Progress page created. Baseline from IMPLEMENTATION_PLAN.md and the assessment of main at 2443d65.',
  },
];
