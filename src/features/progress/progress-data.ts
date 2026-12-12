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
    what: 'Fans see every bar on a map and list with its wait, and report when a wait looks wrong.',
    status: 'done',
    have: ['2D map and list with wait badges', 'Filters, friction reports, heatwave water links', 'Poster check-in landing'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/'],
  },
  {
    id: 'voucher-claims',
    area: 'Fan app',
    title: 'Voucher offers and passes',
    what: 'A fan at a jammed bar gets a capped discount at a quieter bar and a pass with a QR and short code.',
    status: 'done',
    have: ['Claim from the venue sheet', 'Signed pass with QR and short code', '15-minute validity, expiry returns the slot'],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/VoucherPassTab.tsx'],
  },
  {
    id: 'one-more-song',
    area: 'Fan app',
    title: 'One More Song',
    what: 'For each bar, compare leaving now with leaving after the next song. Recommend stay, leave now or skip.',
    status: 'done',
    have: [
      'Trip planner in the queue list: leave now vs after one song, per bar',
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
      'Local reminder that re-checks live waits and holds no capacity',
    ],
    missing: [],
    updated: '2026-12-12',
    where: ['src/features/attendee/TripPlanner.tsx'],
  },
  {
    id: 'my-schedule',
    area: 'Fan app',
    title: 'Personal schedule',
    what: 'Fans pick the sets they want to see. Deadlines and offline forecasts use that schedule.',
    status: 'partial',
    have: ['Pick the next stage and its set time, saved on the phone'],
    missing: ['Pick several sets across the night', 'Offline forecast uses the saved schedule, not a fixed 5-minute guess'],
    updated: '2026-12-12',
  },
  {
    id: 'fan-offline',
    area: 'Fan app',
    title: 'Works offline',
    what: 'Saved passes and the map open with no signal, with clear data age and no fake fresh numbers.',
    status: 'partial',
    have: ['Saved passes and the app shell reopen offline', 'Check-ins wait in an outbox and send on reconnect'],
    missing: ['Show data age everywhere', 'Label offline forecasts "estimated"', 'Block new claims and group confirms with a clear reason', 'Show "ready offline" only when everything is saved'],
    updated: '2026-12-12',
    where: ['src/lib/outbox-db.ts', 'src/engine/offline-forecast.ts'],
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
    status: 'partial',
    have: ['One pass per member at one bar', 'All or nothing, with whole-squad spillover to another bar'],
    missing: ['Each member confirms before the claim', 'Roster frozen once claimed', 'Shared arrival window', 'Each member sees only their own pass'],
    updated: '2026-12-12',
    where: ['src/features/attendee/SquadTab.tsx'],
  },
  {
    id: 'group-bonus',
    area: 'Squads',
    title: 'Group bonus',
    what: 'Every member of a squad of 3+ gets €0.50 extra when all of them redeem.',
    status: 'todo',
    have: [],
    missing: ['Pay the bonus once, on the last member’s scan', 'Late but valid scans still count within the grace period'],
    updated: '2026-12-12',
  },
  {
    id: 'zone-finder',
    area: 'Squads',
    title: 'Zone-based friend finder',
    what: 'Friends see the zone of each other’s last check-in, never an exact spot. Sharing is opt-in.',
    status: 'partial',
    have: ['Squad invite and join', 'Last zone from QR posters', 'Manual "check in" requests', '16+, deleted at 06:00'],
    missing: ['New sharing rules (off by default, audience count, stop sharing, expiring invites) are built server-side but not wired into the app or shown yet', 'SquadTab still uses the old squads'],
    updated: '2026-12-12',
    where: ['src/features/attendee/SquadTab.tsx', 'src/features/attendee/CheckinLanding.tsx', 'server/social.ts', 'src/features/attendee/SquadInbox.tsx'],
  },
  {
    id: 'checkin-alerts',
    area: 'Squads',
    title: 'Check-in notifications',
    what: 'When a friend checks in, the squad gets one in-app alert with its age. Mute works.',
    status: 'todo',
    have: ['Toasts for manual check-in requests', 'Inbox server: one alert per check-in, mute, 30-min expiry, leave/revoke hides the zone (tested)'],
    missing: ['Register the inbox routes and show SquadInbox in the fan app'],
    updated: '2026-12-12',
    where: ['server/social.ts', 'src/features/attendee/SquadInbox.tsx'],
  },

  /* -------------------------------------------------------------------- Ops */
  {
    id: 'what-if',
    area: 'Ops',
    title: 'What-if scenarios',
    what: 'Ops preview a set delay, heatwave or outage without changing what fans see.',
    status: 'partial',
    have: ['Delay, heat and outage inputs', 'Three policies compared over 15 minutes'],
    missing: ['Preview must not leak into the live fan forecast (it does today)', 'Chart series named per venue'],
    updated: '2026-12-12',
    where: ['src/features/ops/ForecastWhatIfPanel.tsx'],
  },
  {
    id: 'twin-3d',
    area: 'Ops',
    title: '3D festival twin',
    what: 'A 3D map that plays the selected forecast minute by minute, matching the chart.',
    status: 'partial',
    have: ['Three.js scene with routes and camera presets', 'Automatic 2D fallback'],
    missing: ['Map counts equal chart counts for every frame', 'Timeline scrubbing', 'List view when the canvas fails'],
    updated: '2026-12-12',
    where: ['src/features/ops/NibiruCrowdTwin3D.tsx'],
  },
  {
    id: 'campaign-approval',
    area: 'Ops',
    title: 'Campaign approval',
    what: 'Ops approve the exact plan they reviewed. If the situation changed, approval fails visibly.',
    status: 'partial',
    have: ['Proposed campaign with a per-bar split, one-click approve'],
    missing: ['Approve a specific plan version', 'Stale approval is rejected, not rebuilt'],
    updated: '2026-12-12',
    where: ['src/features/ops/OpsDashboard.tsx'],
  },
  {
    id: 'best-action',
    area: 'Ops',
    title: 'Best action picker',
    what: 'Compare doing nothing, free directions, €1/€2/€3 offers and moving a reserve crew. Pick the cheapest that works.',
    status: 'partial',
    have: ['No action vs map only vs capped vouchers'],
    missing: ['€1 / €2 / €3 tiers', 'Move a reserve crew (helps only after it arrives)', 'Minutes saved per euro', 'Flag unmet demand'],
    updated: '2026-12-12',
  },
  {
    id: 'dynamic-pricing',
    area: 'Ops',
    title: 'Dynamic voucher pricing',
    what: 'The offer size follows demand. No paid offer when free directions are enough.',
    status: 'partial',
    have: ['10% / 15% discount steps based on claim pace'],
    missing: ['Compare free directions with each paid tier', 'Zero uplift means zero spend'],
    updated: '2026-12-12',
  },
  {
    id: 'confidence-check',
    area: 'Ops',
    title: 'Confidence check',
    what: 'Show which decisions flip if demand or service is off by ±30%, and how accurate past forecasts were.',
    status: 'todo',
    have: [],
    missing: ['Re-run each decision at 0 uplift and ±30% service', 'Forecast accuracy vs the schedule-only baseline'],
    updated: '2026-12-12',
  },
  {
    id: 'venue-status',
    area: 'Ops',
    title: 'Venue status and fault alerts',
    what: 'Each bar is open, unknown, suspected fault, paused or closed. Only open bars get new fans.',
    status: 'partial',
    have: ['Broken POS detection', 'Staff pause removes the bar from offers'],
    missing: ['Unknown and closed states', 'Alert when an issued pass points at a bar that can’t serve it', 'An old sensor packet can’t reopen a paused bar'],
    updated: '2026-12-12',
  },
  {
    id: 'camera-counting',
    area: 'Ops',
    title: 'Camera crowd counting',
    what: 'A camera counts people in a queue zone on the device. No images leave it.',
    status: 'partial',
    have: ['On-device person detection in a drawn queue area (MediaPipe, local model)', 'Compare with manual counts, mark weak sources', 'Manual count fallback', 'Server takes counts once, a late packet can’t reopen a paused bar'],
    missing: ['Counter is not on any screen yet (goes in the staff pad)', 'Counts don’t change the live forecast yet', 'Not tried on a real phone camera'],
    updated: '2026-12-12',
    where: ['src/features/vision/', 'server/observations.ts', 'src/engine/observations.ts'],
  },
  {
    id: 'live-feeds',
    area: 'Ops',
    title: 'Live venue feeds',
    what: 'Real POS sales, completed orders, staff counts and set times update the forecast.',
    status: 'todo',
    have: ['Simulated feeds only'],
    missing: ['POS / completed orders input', 'Staff head counts', 'Actual set end times shift the wave'],
    updated: '2026-12-12',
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
    id: 'demo-conductor',
    area: 'Ops',
    title: 'Demo conductor',
    what: 'One panel to stage the pitch: calm, surge, approve, claims, heatwave, broken POS, rally, offline.',
    status: 'done',
    have: ['Shift+D on /ops'],
    missing: [],
    updated: '2026-12-12',
  },

  /* ------------------------------------------------------------------ Staff */
  {
    id: 'offline-scanner',
    area: 'Staff',
    title: 'Offline pass scanner',
    what: 'Staff scan passes with no signal. A pass works once, and every result is visible until synced.',
    status: 'partial',
    have: ['Camera QR and short code entry', 'Offline signature check', 'Duplicate scans blocked on one device', 'Success shows only after the scan is saved in one storage write', 'Rejected and conflicting scans stay visible for review'],
    missing: ['A late sync can’t go over the cap', 'Server returns explicit accepted / duplicate / conflict / rejected'],
    updated: '2026-12-12',
    where: ['src/features/staff/StaffPad.tsx', 'src/lib/outbox-db.ts'],
  },
  {
    id: 'staff-pause',
    area: 'Staff',
    title: 'Pause my bar',
    what: 'Staff pause their bar. It stays paused until they reopen it.',
    status: 'partial',
    have: ['Pause and resume from /staff'],
    missing: ['Pause survives a server restart'],
    updated: '2026-12-12',
  },

  /* --------------------------------------------------------------- Sponsors */
  {
    id: 'sponsor-report',
    area: 'Sponsors',
    title: 'Automated sponsor report',
    what: 'Sponsors get a provisional report at campaign close and a final one after late scans, as screen, print and CSV.',
    status: 'partial',
    have: ['Sponsor ROI panel and auction', 'Browser print'],
    missing: ['Report routes (CSV, provisional/final versions, one cutoff) are built and tested but not registered or shown in ops yet', 'Fed by the durable ledger (in progress)'],
    updated: '2026-12-12',
    where: ['src/features/ops/SponsorRoiPanel.tsx', 'server/reports.ts', 'src/features/ops/SponsorReportView.tsx'],
  },
  {
    id: 'honest-numbers',
    area: 'Sponsors',
    title: 'Simulated vs real numbers',
    what: 'Reports keep simulated, test and real events apart. Assumed basket value is "estimated GMV".',
    status: 'partial',
    have: ['Modelled figures carry an "estimated" marker in the UI'],
    missing: ['Report says "verified" for simulated redemptions today', 'Separate totals per source', 'Rename to "estimated GMV"'],
    updated: '2026-12-12',
  },
  {
    id: 'challenges',
    area: 'Sponsors',
    title: 'Sponsored challenges',
    what: 'Visit the refill station and the photo booth, get a €1 reward. Each station counts once.',
    status: 'todo',
    have: ['Server: enroll holds €1, one stamp per station, pays once on the final stamp (tested)'],
    missing: ['Register the routes', 'Refill station and photo booth scanners', 'Fan screen to enroll and see progress'],
    updated: '2026-12-12',
    where: ['server/rewards.ts'],
  },
  {
    id: 'incrementality',
    area: 'Sponsors',
    title: 'Proof of extra sales',
    what: 'Split squads into directions-only vs directions-plus-offer and report the real difference.',
    status: 'todo',
    have: ['Modelled incrementality cap in the economics panel'],
    missing: ['Random split by squad', 'Conversion per group with sample sizes', '"Insufficient evidence" when data is thin'],
    updated: '2026-12-12',
  },

  /* ------------------------------------------------------------------ Trust */
  {
    id: 'private-data',
    area: 'Trust',
    title: 'Private passes and squads',
    what: 'Each fan receives only their own passes and their own squad. Nobody else’s QR or location.',
    status: 'todo',
    have: [],
    missing: ['Today every client gets a global feed with recent passes and squads', 'Per-fan sessions and filtered feeds'],
    updated: '2026-12-12',
  },
  {
    id: 'protected-controls',
    area: 'Trust',
    title: 'Sign-in for ops and staff',
    what: 'Only ops can approve or run the conductor. Each scanner works for one bar only.',
    status: 'todo',
    have: [],
    missing: ['Ops and staff sessions', 'Scanner bound to its bar'],
    updated: '2026-12-12',
  },
  {
    id: 'budget-safety',
    area: 'Trust',
    title: 'Sponsor budget is never overspent',
    what: 'Caps and the sponsor budget hold through retries, offline scans and restarts.',
    status: 'partial',
    have: ['150 rapid claims never oversell a cap (tested)', 'Duplicate redemptions are deduplicated'],
    missing: ['Balance survives a restart', 'A late offline scan can’t exceed the cap', 'Squad claim is one transaction'],
    updated: '2026-12-12',
  },

  /* ------------------------------------------------------------ Experiments */
  {
    id: 'bluetooth-messaging',
    area: 'Experiments',
    title: 'Bluetooth offline messages',
    what: 'Two Android phones swap short messages with no network. Separate from passes and money.',
    status: 'todo',
    priority: 'low',
    have: [],
    missing: ['Separate Android prototype', 'Acknowledged, deduplicated messages'],
    updated: '2026-12-12',
  },
];

/** Newest first. Agents add one line per feature change. */
export const LOG: LogEntry[] = [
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
