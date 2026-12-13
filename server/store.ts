/**
 * Authoritative in-memory state + tick loop for Queue Radar.
 *
 * Ground truth is a small fluid simulation of every Venue (POS taps, queues,
 * stage pulses, Voucher walkers). The estimator (imm-ekf) only sees what a
 * real deployment would see: tap velocity, the stage timetable prior, FLIK
 * claim->redeem samples and the staff band. Everything it outputs is a
 * Modelled figure; Claims and Redemptions are Live figures.
 *
 * Node is single-threaded and every mutation below is synchronous, so a Claim
 * is atomic: the Cap check and the increment cannot interleave.
 */
import type {
  CampaignAllocation,
  CrowdFeed,
  FrictionCode,
  ForecastPoint,
  IssuedVoucher,
  OperatingMode,
  RadarWorldState,
  SimTimeline,
  SquadGroup,
  SquadMember,
  SquadPing,
  StaffOverrideBand,
  VenueLiveState,
  VenueOperationalStatus,
  VoucherCampaign,
  VoucherStatus,
  WhatIfBranchSummary,
  WhatIfParams,
} from '../src/engine/types.js';
import { choosePause, isValidPauseMin, type ManualPause } from '../src/engine/staff-pause.js';
import {
  NIBIRU_VENUES,
  SPONSOR_SEEDS,
  STAGE_SCHEDULE,
  TARGET_BAR_IDS,
  redirectTargetIds,
  VENUE_BY_ID,
  counterMinOf,
  walkMetersBetween,
  walkMinBetween,
  walkSecBetween,
  ORGANIZER_FUNDER,
  isMinorForAlcohol,
  servesAlcohol,
} from '../src/engine/nibiru-venues.js';
import {
  barclaycardWalkAwayProb,
  computeWaveEconomics,
  eurToRon,
  lostGmvPerHourEur,
  runSponsorAuction,
} from '../src/engine/economics.js';
import { normalizeShortCode, verifyVoucherOffline } from '../src/engine/crypto-voucher.js';
import { activePassOf, isActivePass } from '../src/engine/active-pass.js';
import { REDEEM_BUFFER_SEC, VERIFIED_ORIGIN_MAX_AGE_MS, redeemAllowance, redeemExpiresAtSec } from '../src/engine/redemption-window.js';
import { applyFix, syncPausedExpiry, type ArrivalResult, type GeoFix } from '../src/engine/arrival-pause.js';
import { createVoucherCrypto, tamperToken, type VoucherCrypto } from './crypto-secrets.js';
import { RallyConsent, type RallyView } from './rally-consent.js';
import {
  createSensorRig,
  shiftSensorRig,
  stepSensorRig,
  summarizeSensorRig,
  type SensorRigState,
  type VenueTruth,
} from '../src/engine/sensor-rig.js';
import { ScanReceipts, type ScanConflictItem, type ScanConflictResolution, type ScanReceiptInput } from './scan-receipts.js';
import {
  applySensorPacket,
  applyStaffStatus,
  createVenueHealth,
  evaluateVenueHealth,
  findAffectedActivePasses,
  type VenueHealthRecord,
  type VenueOperationalStatus as VenueHealthStatus,
} from '../src/engine/venue-health.js';
import {
  diffOfferTerms,
  offerTermsErrors,
  projectedTargetWaitMin,
  termsFromCampaign,
  type OfferTermsIssue,
  type ReviewedOfferTerms,
} from '../src/engine/offer-review.js';
import { buildArrivalList, isIncoming, type ArrivalList } from '../src/engine/arrival-estimates.js';
import { ForecastAccuracyTracker } from '../src/engine/forecast-accuracy.js';
import { createCrowdFeed, exitPeakMin, stepCrowdFeed, type CrowdFeedState } from '../src/engine/crowd-feed.js';
import type { WalkwaySite } from '../src/engine/site-walkways.js';
import {
  attendanceDemandMultiplier,
  attendanceView,
  buildAttendance,
  estimateZoneCrowds,
  gateTotalSd,
  simulatedAttendance,
  stageExitCrowds,
  stageZonePriors,
  type AttendanceReading,
  type ZoneEstimate,
  type ZoneInput,
  type ZoneRatio,
} from '../src/engine/site-attendance.js';
import type { SiteAttendanceSource, SiteAttendanceState, SiteAttendanceView } from '../src/engine/types.js';
import { longestQueue, ratioOrNull, salesAtRiskEurPerHr } from '../src/engine/ops-kpis.js';
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import {
  createEstimatorState,
  effectiveWait,
  stageOutflowPrior,
  stepEstimator,
  type EstimatorState,
} from '../src/engine/imm-ekf.js';
import {
  circuitBreakerTripped,
  createDiscountStepper,
  discountPctForTier,
  stepDiscount,
  waterFill,
  type DiscountStepperState,
} from '../src/engine/water-filling.js';
import { mulberry32, runDigitalTwin, TWIN_POLICIES, type TwinParams, type TwinRunResult } from '../src/engine/digital-twin.js';
import { buildPreview, PREVIEW_HORIZON_MIN, type PreviewResult } from '../src/engine/preview.js';
import { ObservationTracker, parseQueueObservation, type QueueObservation } from './queue-observations.js';
import { FixedCameras } from './fixed-cameras.js';
import { Rewards } from './reward-fund.js';
import { CampaignReports } from './campaign-reports.js';
import { DecisionLog } from './decision-log.js';
import type { CopilotContext, CopilotPlanPreview } from '../src/engine/copilot-engine.js';
import { RadarDb, type CheckinRow } from './sqlite.js';
import { LedgerConflict, PlanLedger, effectPrefix } from './ledger.js';
import { OpsAnalytics } from './ops-analytics.js';
import {
  SponsorLedger,
  holdCents,
  settleCents,
  sourceOfVoucher,
  type EventSource,
  type LedgerEntry,
  type RedeemReview,
} from './settlement.js';

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

export const ORIGIN_ID = 'bar-nord';
export const STAFF_DEMO_CAMPAIGN_ID = 'staff-demo';
/** Claim slots kept free for real phones while modelled fans take Vouchers in the background */
const PHONE_RESERVE_SLOTS = 30;
/** Staff test passes only; fan passes expire by walk + buffer (src/engine/redemption-window.ts) */
export const VOUCHER_TTL_SEC = 15 * 60;
export const CAMPAIGN_TTL_MS = 20 * 60_000;
export const SQUAD_MAX = 8;
/** Mock friends added by the fan demo button; `demo-` marks them as synthetic for settlement */
const DEMO_FRIEND_PREFIX = 'demo-friend-';
const DEMO_FRIENDS: Array<[name: string, zoneId: string | null, minAgo: number]> = [
  ['Ana', 'sunset-bar', 2],
  ['Radu', 'food-court', 9],
  ['Ioana', null, 0],
];
/** Demo friends: the Group tab button (`demo-friend-`) and the fan seed in server/fan-demo.ts (`demo-<tag>-<name>`) */
const isDemoFriend = (id: string) => id.startsWith('demo-');
const DEMO_CLOCK_START_MIN = 22 * 60 + 55; // 22:55
const ARENA_SET_END_MIN = 23 * 60; // 23:00
const CHECKIN_RATE_PER_MIN = 6;
const SHORTCODE_LOOKUPS_PER_MIN = 12;
const FRICTION_COOLDOWN_MS = 60_000;
const SURGE_DEMO_CAP = 220;
/** Largest sim step the queue model takes in one go; faster speeds sub-step */
const MAX_SUBSTEP_SEC = 15;
/** Recompute the crowd feed every N ticks (payload: emitted only when fresh) */
const CROWD_EVERY_TICKS = 2;
/** Longest single timeline skip (sim minutes) */
const MAX_SKIP_MIN = 180;
export const SIM_SPEEDS = [1, 5, 20, 60] as const;

/** Real walkways from the built site model (venue paths, walk grid, gates); null when the file is absent */
function loadSiteWalkways(): WalkwaySite | null {
  for (const p of ['public/site/nibiru-site.json', 'dist/site/nibiru-site.json']) {
    try {
      const m = JSON.parse(readFileSync(resolvePath(process.cwd(), p), 'utf8')) as WalkwaySite;
      if (m.paths) return { paths: m.paths, walkGrid: m.walkGrid, buildings: m.buildings, festival: m.festival };
    } catch {
      // try the next location; the feed falls back to the hub routes
    }
  }
  return null;
}
/** A shared Squad location is dropped after this; older check-ins are rejected */
const CHECKIN_MAX_AGE_MS = 30 * 60_000;

type Policy = WhatIfParams['policy'];

export type ConductorAction =
  | 'reset_calm'
  | 'trigger_surge'
  | 'approve_220'
  | 'simulate_claims'
  | 'toggle_heatwave'
  | 'toggle_offline'
  | 'simulate_broken_sunset'
  | 'simulate_squad_rally'
  | 'set_mode';

export type ServerMessage =
  | { type: 'SNAPSHOT'; state: RadarWorldState }
  | { type: 'VOUCHER_PUSH'; toast: { title: string; body: string; venueId?: string } };

export interface ClaimRequest {
  deviceId: string;
  venueId?: string;
  partySize?: number;
  squadId?: string;
  idempotencyKey?: string;
  /**
   * Authenticated fan claims: a Squad of 2+ needs every member's live consent
   * (RallyConsent) for exactly `venueId`, and never spills over to another bar.
   * Simulations and internal callers leave it off.
   */
  requireConsent?: boolean;
  /** Host or self-declared age band; '16-17' and 'under16' never get a voucher at an alcohol venue */
  ageBand?: string;
}

export interface ClaimResult {
  ok: boolean;
  reason?: string;
  voucher?: IssuedVoucher;
  vouchers?: IssuedVoucher[];
  /** reason ACTIVE_PASS: the fan's live pass from another offer (Voucher or flash pass) to go back to */
  activePass?: IssuedVoucher;
}

export interface RedeemRequest {
  /** Authenticated scan identity, set by the HTTP handler after checking the bar. */
  receipt?: Omit<ScanReceiptInput, 'voucherId' | 'venueId'>;
  voucherId?: string;
  shortCode?: string;
  qrPayload?: string;
  venueId: string;
  method?: 'ed25519_qr' | 'short_code';
  redeemedAtMs?: number;
  offline?: boolean;
  clientTsMs?: number;
}

/**
 * accepted: counted and settled · duplicate: identical retry, nothing changed ·
 * review: honoured (the fan was served) but flagged for reconciliation ·
 * rejected: permanent, keep visible on the scanner · retry: transient, resend later
 */
export type RedeemOutcome = 'accepted' | 'duplicate' | 'review' | 'rejected' | 'retry';

export interface RedeemResult {
  ok: boolean;
  status?: 'duplicate' | 'conflict';
  error?: string;
  duplicate?: boolean;
  voucher?: IssuedVoucher;
  outcome?: RedeemOutcome;
  review?: RedeemReview;
}

/** An operator-approved campaign's frozen terms (server/campaign-drafts.ts) */
export interface ManualCampaignSpec {
  campaignId: string;
  draftId: string;
  originVenueId: string;
  targets: Array<{ venueId: string; quantity: number }>;
  discountPct: number;
  discountCapEur: number;
  sponsorName: string;
  budgetCents: number;
  fanCopyRo: string;
  endsAtMs: number;
}

export interface StoreOptions {
  dbPath?: string;
  /** Sim seconds per real second (default env SIM_SPEED or 6) */
  simSpeed?: number;
  tickMs?: number;
  autoTick?: boolean;
  /** Modelled fans in the Origin line take Vouchers after Approve (default on; SIM_CROWD_UPTAKE=0 turns it off) */
  crowdUptake?: boolean;
  seed?: number;
  now?: () => number;
  /** Simulated sensor fleet (POS, queue cameras, counters) feeding telemetry (default on; SIM_SENSORS=0 turns it off) */
  sensors?: boolean;
  /** Simulated crowd feed (phone pings + cameras -> density grid) (default on; SIM_CROWD_FEED=0 turns it off) */
  crowdFeed?: boolean;
}

interface VenueSim {
  node: (typeof NIBIRU_VENUES)[number];
  est: EstimatorState;
  trueQueue: number;
  posOutage: boolean;
  opStatus: VenueOperationalStatus;
  health: VenueHealthRecord;
  staffOverride: StaffOverrideBand;
  lastTaps: number;
  lastDemand: number;
  flikBuffer: number[];
  flikTotal: number;
  frictionEvents: Array<{ code: FrictionCode; atMs: number }>;
  live: VenueLiveState;
}

interface ModelledRedeem {
  voucherId: string;
  venueId: string;
  dueSimSec: number;
  offline: boolean;
}

/** Share of the Origin line that takes a Voucher per minute once a Campaign is live (twin: 60% uptake × 35% per 90 s) */
const CROWD_UPTAKE_PER_MIN = (0.6 * 0.35) / 1.5;
const CROWD_REDEEM_SHARE = 0.85;

/** A fan walking to a Target bar. Anonymous: the crowd feed draws it as a redirect dot. */
interface Walker {
  id: number;
  fromVenueId: string;
  venueId: string;
  departSimSec: number;
  arriveSimSec: number;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SWATCHES = ['#E85D3A', '#3A8DE8', '#2FB67C', '#C24BD8', '#E8B93A', '#3AD0E8', '#8C6BE8', '#E83A7A'];

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}
function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function bucharestParts(ms: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Bucharest',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { y: p.year, m: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

/** Next 06:00 in Europe/Bucharest, as epoch ms */
export function nextBucharest0600(nowMs: number): number {
  const p = bucharestParts(nowMs);
  // Bucharest's UTC offset at an instant (it changes on DST nights, so read it at the target, not now).
  const offsetAt = (ms: number) => {
    const q = bucharestParts(ms);
    return Date.UTC(q.y, q.m - 1, q.d, q.h, q.mi, q.s) - Math.floor(ms / 1000) * 1000;
  };
  const wall = Date.UTC(p.y, p.m - 1, p.d + (p.h >= 6 ? 1 : 0), 6, 0, 0);
  let target = wall - offsetAt(nowMs);
  target = wall - offsetAt(target);
  return target;
}

function fmtRon(ron: number): string {
  return (Number.isInteger(ron) ? String(ron) : ron.toFixed(1)).replace('.', ',');
}

function clockLabel(totalMin: number): string {
  const m = ((Math.floor(totalMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function normalCdfSample(rand: () => number, mean: number): number {
  // Poisson approx: N(mean, mean), clipped at 0
  if (mean <= 0) return 0;
  const u1 = Math.max(1e-9, rand());
  const u2 = rand();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0, mean + Math.sqrt(mean) * z);
}

function legacyState(status: VoucherStatus, via?: 'online' | 'offline'): IssuedVoucher['state'] {
  if (status === 'claimed') return 'active';
  if (status === 'expired') return 'expired';
  return via === 'offline' ? 'redeemed_offline' : 'redeemed_online';
}

/** Move a Voucher along Claimed -> Redeemed | Expired, keeping the deprecated `state` in sync */
function setVoucherStatus(v: IssuedVoucher, status: VoucherStatus, via?: 'online' | 'offline'): void {
  v.status = status;
  v.redeemedVia = status === 'redeemed' ? via : undefined;
  v.state = legacyState(status, v.redeemedVia);
}

/** Rows written before `status` existed carry only the legacy `state` */
function normalizeVoucher(v: IssuedVoucher): void {
  if (!v.status) {
    const st = v.state as string;
    if (st === 'redeemed_online' || st === 'redeemed_offline') setVoucherStatus(v, 'redeemed', st === 'redeemed_offline' ? 'offline' : 'online');
    else setVoucherStatus(v, st === 'expired' ? 'expired' : 'claimed');
  }
  v.partySize = 1;
}

/** Slots in use against the Cap: Claimed + Redeemed (Expired gave its slot back) */
function committed(a: CampaignAllocation): number {
  return a.claimed + a.redeemed;
}

function severityOf(paused: boolean, outageProb: number, effectiveWaitMin: number): VenueLiveState['severity'] {
  if (paused) return 'paused';
  if (outageProb >= 0.5) return 'outage';
  if (effectiveWaitMin >= 9) return 'jam';
  return effectiveWaitMin >= 5 ? 'build' : 'clear';
}

function emptyFriction(): Record<FrictionCode, number> {
  return { queue_surge: 0, stock_out: 0, heat_water: 0, pos_offline: 0 };
}

const TWIN_AGENTS = 2000;
const TWIN_BARS = ['bar-nord', ...TARGET_BAR_IDS];

function twinBarGoerShare(): number {
  const arena = STAGE_SCHEDULE[0];
  const w = TWIN_BARS.reduce((s, id) => s + (arena.spilloverWeights[id] ?? 0), 0);
  return Math.min(0.95, (arena.expectedExitCrowd * 0.22 * w) / TWIN_AGENTS);
}

function baselineFactor(kind: string, mode: OperatingMode): number {
  if (kind === 'bar') return mode === 'promenade' ? 0.35 : 0.5;
  if (kind === 'food') return mode === 'promenade' ? 0.55 : 0.45;
  if (kind === 'water') return 0.2;
  if (kind === 'toilet') return 0.4;
  return 0;
}

/**
 * The newest `limit` passes by issue time (newest first), skipping ones expired for over 30 min.
 * Keeps a small sorted window instead of sorting every pass ever issued on each tick (#83).
 */
export function newestVisibleVouchers(all: Iterable<IssuedVoucher>, nowMs: number, limit: number): IssuedVoucher[] {
  const top: IssuedVoucher[] = []; // oldest first, so a newly issued pass appends at the end
  for (const v of all) {
    if (v.status === 'expired' && nowMs - v.expiresAtSec * 1000 >= 30 * 60_000) continue;
    if (top.length === limit && v.issuedAtMs <= top[0].issuedAtMs) continue;
    let i = top.length;
    // ties: a later-issued entry goes before its equals, matching the old stable sort's order
    while (i > 0 && top[i - 1].issuedAtMs >= v.issuedAtMs) i--;
    top.splice(i, 0, v);
    if (top.length > limit) top.shift();
  }
  return top.reverse();
}

// ------------------------------------------------------------------
// Store
// ------------------------------------------------------------------

export class RadarStore {
  readonly db: RadarDb;
  /** Plan-schema slots, budgets and ledger effects, written inside the claim / redeem transactions */
  readonly plan: PlanLedger;
  /** Durable per-minute aggregates for /ops/analytics (#37) */
  readonly analytics: OpsAnalytics;
  /** Bumps when the approvable plan changes (proposal, pause, approval, reset); approvals may name it */
  private planRevision = 1;
  readonly rewards: Rewards;
  readonly reports: CampaignReports;
  /** Ops decision review: suggestions, approvals with a frozen baseline, venue wait samples */
  readonly decisions: DecisionLog;
  private lastProposalId: string | null = null;
  private readonly receipts: ScanReceipts;
  private readonly now: () => number;
  private simSpeed: number;
  private readonly defaultSimSpeed: number;
  private simPaused = false;
  /** Wall time the operator paused the simulated timeline; null while it runs */
  private simPausedAtMs: number | null = null;
  /** Per venue, the health.lastTelemetryAtMs the simulated feed last wrote (the reset seed counts) */
  private simTelemetryAtMs = new Map<string, number | null>();
  /** Set by any timeline action: the scheduled Arena set end then fires by itself */
  private timelineArmed = false;
  /** True while a timeline skip replays sim time (wall clock stands still) */
  private skipping = false;
  private readonly tickMs: number;
  private rand: () => number;
  private timer: NodeJS.Timeout | null = null;
  private readonly crypto: VoucherCrypto;
  private listeners = new Set<(msg: ServerMessage) => void>();

  // world
  private tick = 0;
  private simSec = 0; // seconds since DEMO_CLOCK_START
  private mode: OperatingMode = 'surge';
  private surgeActive = false;
  private setEndSimSec: number | null = null;
  private ambientTempC = 27;
  private heatwaveActive = false;
  private simulatedOffline = false;
  /** Ops gate feed (issue #84); null = the simulated demo ramp */
  private attendanceFeed: { reading: AttendanceReading; zones: { inputs: ZoneInput[]; ratios: ZoneRatio[] } | null } | null = null;
  /** Per-tick cache of the resolved attendance */
  private attendanceCache: { key: string; state: SiteAttendanceState; zones: ZoneEstimate[] | null; exits: Record<string, number>; mult: number } | null = null;
  private lastAlertRo: string | null = null;
  private venues = new Map<string, VenueSim>();
  private walkers: Walker[] = [];
  private nextWalkerId = 1;
  private modelledRedeems: ModelledRedeem[] = [];
  /** Fans who left a line with a Voucher since the last tick (known exactly: the Claim) */
  private departures = new Map<string, number>();
  private uptakeCarry = 0;
  private readonly crowdUptake: boolean;
  /** Simulated sensor fleet; own RNG so the crowd simulation's random stream is unchanged */
  private sensorRig: SensorRigState | null = null;
  private readonly sensorRand: () => number;
  /** Simulated crowd feed; own RNG so the queue model's random stream is unchanged */
  private crowdFeedState: CrowdFeedState | null = null;
  private crowdFeed: CrowdFeed | null = null;
  private crowdFresh = false;
  private readonly crowdRand: () => number;

  // campaigns & vouchers
  private campNumSeq = 1;
  private proposedCampaign: VoucherCampaign | null = null;
  private activeCampaign: VoucherCampaign | null = null;
  private stepper: DiscountStepperState = createDiscountStepper();
  private claimTimesMs: number[] = [];
  private vouchers = new Map<string, IssuedVoucher>();
  private byShortCode = new Map<string, string>();
  private idempotency = new Map<string, ClaimResult>();
  private redeemedIds = new Set<string>();
  /** deviceId -> voucherIds claimed by that device (all statuses), for per-device views */
  private vouchersByDevice = new Map<string, Set<string>>();
  /** Holds and settlements in cents, persisted; observed rows drive sponsor balances */
  private readonly ledger = new SponsorLedger();

  // people
  private squads = new Map<string, SquadGroup>();
  private pings: SquadPing[] = [];
  private checkins: CheckinRow[] = [];
  private lastCheckinByDevice = new Map<string, CheckinRow>();
  private checkinRate = new Map<string, number[]>();
  private frictionCooldown = new Map<string, number>();
  private shortCodeLookups = new Map<string, number[]>();
  /** `${squadId}\u001f${deviceId}` -> stop-sharing time; check-ins at or before it never re-share */
  private shareFloorMs = new Map<string, number>();
  /** Squad Rally pre-claim consent (memory only) */
  private rallyConsent = new RallyConsent();
  private readonly observations = new ObservationTracker();
  private readonly simulatedObservations = new ObservationTracker();
  private readonly fixedCameras = new FixedCameras();
  private readonly accuracy = new ForecastAccuracyTracker();

  // modelled outputs
  private observedHistory: Array<{ simMin: number; originWait: number }> = [];
  private twin: TwinRunResult | null = null;
  private whatIfSummary: Record<Policy, WhatIfBranchSummary>;
  private forecast: ForecastPoint[] = [];
  private pendingTimers = new Set<NodeJS.Timeout>();

  constructor(opts: StoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.simSpeed = opts.simSpeed ?? Number(process.env.SIM_SPEED ?? 6);
    this.defaultSimSpeed = this.simSpeed;
    this.tickMs = opts.tickMs ?? 1000;
    this.crowdUptake = opts.crowdUptake ?? process.env.SIM_CROWD_UPTAKE !== '0';
    this.rand = mulberry32(opts.seed ?? 7);
    this.db = new RadarDb(opts.dbPath);
    this.receipts = new ScanReceipts(this.db);
    this.plan = new PlanLedger(this.db.db);
    this.plan.rebuildBalances();
    this.analytics = new OpsAnalytics(this.db.db);
    this.rewards = new Rewards(this.db);
    this.reports = new CampaignReports(this.db);
    this.decisions = new DecisionLog(this.db, (id) => VENUE_BY_ID[id]?.name ?? id);
    this.crypto = createVoucherCrypto(this.db);
    this.resetVenues();
    this.sensorRand = mulberry32((opts.seed ?? 7) ^ 0x5e75);
    if (opts.sensors ?? process.env.SIM_SENSORS !== '0') {
      this.sensorRig = createSensorRig(NIBIRU_VENUES, this.now(), this.sensorRand, {
        faults: process.env.SIM_SENSOR_FAULTS !== '0',
      });
    }
    this.crowdRand = mulberry32((opts.seed ?? 7) ^ 0xc70d);
    if (opts.crowdFeed ?? process.env.SIM_CROWD_FEED !== '0') {
      this.crowdFeedState = createCrowdFeed(loadSiteWalkways());
      this.refreshCrowdFeed(0);
    }
    this.whatIfSummary = this.emptyWhatIf();
    this.hydrate();
    this.runTwin();
    if (opts.autoTick ?? true) this.start();
  }

  // ---------------- lifecycle ----------------

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.step(this.tickMs / 1000), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.pendingTimers) clearTimeout(t);
    this.pendingTimers.clear();
  }

  close(): void {
    this.stop();
    this.db.close();
  }

  subscribe(fn: (msg: ServerMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(msg: ServerMessage): void {
    for (const fn of this.listeners) {
      try {
        fn(msg);
      } catch {
        // a dead socket must not break the tick
      }
    }
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.pendingTimers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.pendingTimers.add(t);
  }

  private hydrate(): void {
    const h = this.db.hydrate(this.now());
    for (const v of h.vouchers) {
      normalizeVoucher(v);
      v.source ??= sourceOfVoucher(v);
      this.vouchers.set(v.voucherId, v);
      this.byShortCode.set(v.shortCode, v.voucherId);
      this.indexDevice(v);
    }
    for (const r of h.redemptions) this.redeemedIds.add(r.voucherId);
    this.ledger.load(h.ledger);
    for (const row of h.venueStatuses) {
      const v = this.venues.get(row.venueId);
      if (!v) continue;
      v.opStatus = row.opStatus as VenueOperationalStatus;
      v.health = applyStaffStatus(
        v.health,
        v.opStatus === 'closed' ? 'closed' : v.opStatus === 'open' ? 'open' : 'paused',
        row.updatedAtMs ?? this.now(),
        v.opStatus,
      );
      v.staffOverride = (row.staffOverride ?? 'none') as StaffOverrideBand;
      v.live.opStatus = v.opStatus;
      v.live.staffOverride = v.staffOverride;
      v.live.manualPause =
        v.opStatus === 'paused_manual' && row.pauseStartedAtMs != null && row.pauseUntilMs != null
          ? {
              startedAtMs: row.pauseStartedAtMs,
              untilMs: row.pauseUntilMs,
              durationMin: Math.round((row.pauseUntilMs - row.pauseStartedAtMs) / 60_000),
            }
          : null;
      if (v.opStatus !== 'open') v.live.severity = 'paused';
    }
    for (const s of h.squads) this.squads.set(s.squadId, s);
    for (const c of h.checkins) {
      this.checkins.push(c);
      this.lastCheckinByDevice.set(c.deviceId, c);
    }
    const live = h.campaigns.find((c) => c.status === 'active' || c.status === 'exhausted');
    if (live && live.expiresAtMs > this.now()) {
      // rows written before the display fields existed
      for (const a of live.allocations) {
        a.walkMin ??= walkMinBetween(live.originVenueId, a.venueId);
        a.walkMeters ??= walkMetersBetween(live.originVenueId, a.venueId);
        a.discountCapRon ??= eurToRon(a.discountCapEur);
        a.currentWaitMin ??= a.expectedWaitBeforeMin;
      }
      this.refreshCampaignLive(live);
      this.activeCampaign = live;
      this.campNumSeq = live.campNum + 1;
    }
    for (const row of h.idempotency) {
      try {
        const saved = JSON.parse(row.json) as { ok: boolean; reason?: string; voucherIds: string[] };
        const vs = saved.voucherIds.map((id) => this.vouchers.get(id));
        if (vs.some((v) => !v)) continue;
        const list = vs as IssuedVoucher[];
        this.idempotency.set(row.key, {
          ok: saved.ok,
          reason: saved.reason,
          voucher: list[0],
          vouchers: saved.voucherIds.length > 1 ? list : undefined,
        });
      } catch {
        // unreadable row: the Claim is simply not replayable
      }
    }
    this.reconcileLedger();
  }

  /** Backfill / repair ledger rows from Voucher states (old databases, or a crash between write-throughs) */
  private reconcileLedger(): void {
    const fixes: LedgerEntry[] = [];
    for (const v of this.vouchers.values()) {
      const e = this.ledger.get(v.voucherId);
      if (v.status === 'redeemed' && !e?.review && (!e || e.settledCents === 0 || e.heldCents !== 0)) fixes.push(this.settledEntry(v, null));
      else if (v.status === 'claimed' && !e) fixes.push(this.heldEntry(v));
      else if (v.status === 'expired' && e && e.heldCents !== 0) fixes.push({ ...e, heldCents: 0, updatedAtMs: this.now() });
    }
    if (!fixes.length) return;
    try {
      this.db.transaction(() => fixes.forEach((e) => this.db.upsertLedger(e)));
    } catch {
      // memory stays authoritative; the next restart repeats the repair
    }
    for (const e of fixes) this.ledger.set(e);
  }

  private heldEntry(v: IssuedVoucher): LedgerEntry {
    return {
      voucherId: v.voucherId,
      sponsorName: v.sponsorName,
      campaignId: v.campaignId,
      source: sourceOfVoucher(v),
      heldCents: holdCents(v.discountCapEur, this.voucherEconomics(v).mediaFee),
      settledCents: 0,
      review: null,
      updatedAtMs: this.now(),
    };
  }

  /**
   * The terms a Voucher was issued under: its campaign's frozen fee and mode, not the
   * current scenario (ops may switch to promenade while a campaign is still live).
   */
  private voucherEconomics(v: IssuedVoucher): { aov: number; mediaFee: number } {
    const c = this.campaignOf(v);
    const econ = this.economicsParams(c?.mode);
    return { aov: econ.aov, mediaFee: c?.mediaFeePerRedeemEur ?? econ.mediaFee };
  }

  private settledEntry(v: IssuedVoucher, review: RedeemReview | null): LedgerEntry {
    const econ = this.voucherEconomics(v);
    return {
      voucherId: v.voucherId,
      sponsorName: v.sponsorName,
      campaignId: v.campaignId,
      source: sourceOfVoucher(v),
      heldCents: 0,
      settledCents: settleCents(econ.aov, v.discountPct, v.discountCapEur, econ.mediaFee),
      review,
      updatedAtMs: this.now(),
    };
  }

  // ---------------- plan ledger mirror ----------------

  private minuteOf(c: Pick<VoucherCampaign, 'createdAtMs'>): number {
    return Math.floor(c.createdAtMs / 60_000);
  }

  /** Mirror allocation caps and pauses into the shared arrival slots */
  private syncSlots(c: VoucherCampaign | null): void {
    if (!c || (c.status !== 'active' && c.status !== 'exhausted')) return;
    for (const a of c.allocations) {
      const open = this.venues.get(a.venueId)?.opStatus === 'open';
      this.plan.syncSlot(a.venueId, this.minuteOf(c), a.cap, open && a.status !== 'withdrawn');
    }
  }

  /** Write one settlement transition as a plan ledger effect (inside the caller's transaction) */
  private ledgerEffect(kind: 'hold' | 'redeem' | 'release' | 'conflict', prev: LedgerEntry | undefined, next: LedgerEntry, nowMs: number): void {
    const held = kind === 'conflict' ? 0 : next.heldCents - (prev?.heldCents ?? 0);
    const spent = kind === 'conflict' ? 0 : next.settledCents - (prev?.settledCents ?? 0);
    this.plan.effect(next.campaignId, `${effectPrefix(next.source)}${kind}:${next.voucherId}`, held, spent, nowMs);
  }

  private campaignOf(v: IssuedVoucher): VoucherCampaign | null {
    return this.activeCampaign?.campaignId === v.campaignId ? this.activeCampaign : null;
  }

  /** Observed Claims need sponsor headroom for every Voucher's maximum liability */
  private hasHeadroom(a: CampaignAllocation, count: number, source: EventSource): boolean {
    if (source !== 'observed') return true;
    // a manual campaign reserved its whole max cost at approval; its budget row caps the spend
    if (this.activeCampaign?.manualDraftId) return true;
    const fee = this.activeCampaign?.mediaFeePerRedeemEur ?? this.economicsParams().mediaFee;
    return this.sponsorAvailableCents(a.sponsorName) >= count * holdCents(a.discountCapEur, fee);
  }

  // ---------------- hooks for other incentives (server/flash-activations.ts) ----------------

  /** Observed sponsor money reserved outside this ledger (flash activations), in cents */
  private sponsorHeldElsewhere: (sponsorName: string) => number = () => 0;

  /** Short codes issued outside the voucher table (flash passes) share the staff lookup, so neither side may reuse one. */
  private externalShortCodeTaken: (code: string) => boolean = () => false;
  setExternalShortCodeCheck(fn: (code: string) => boolean): void {
    this.externalShortCodeTaken = fn;
  }
  isVoucherShortCodeTaken(code: string): boolean {
    return this.byShortCode.has(code);
  }

  /** Passes issued outside the voucher table (flash passes) count toward one active pass per fan. */
  private externalPasses: (deviceId: string) => IssuedVoucher[] = () => [];
  setExternalPasses(fn: (deviceId: string) => IssuedVoucher[]): void {
    this.externalPasses = fn;
  }

  /**
   * The fan's active (Claimed, unexpired) pass from any offer: Campaign Voucher, Squad Rally
   * Voucher or flash pass (src/engine/active-pass.ts). While it exists no other claim is issued.
   */
  activePassFor(deviceId: string, source: EventSource = 'observed'): IssuedVoucher | undefined {
    if (!deviceId) return undefined;
    const nowMs = this.now();
    return activePassOf(this.vouchersForDevice(deviceId), nowMs, source) ?? activePassOf(this.externalPasses(deviceId), nowMs, source);
  }

  setSponsorHoldsElsewhere(fn: (sponsorName: string) => number): void {
    this.sponsorHeldElsewhere = fn;
  }

  /** Observed sponsor budget left after Voucher holds, settlements and other incentives' reservations */
  sponsorAvailableCents(sponsorName: string): number {
    let extra = 0;
    for (const fn of this.extraSponsorHolds) extra += fn(sponsorName);
    return this.ledger.availableCents(sponsorName) - this.sponsorHeldElsewhere(sponsorName) - extra;
  }

  /** More reservations against sponsors (manual campaign drafts); adds to setSponsorHoldsElsewhere */
  private extraSponsorHolds: Array<(sponsorName: string) => number> = [];
  addSponsorHolds(fn: (sponsorName: string) => number): void {
    this.extraSponsorHolds.push(fn);
  }

  /** Observed money one campaign holds or spent (cents): manual drafts reserve only what is left of their max */
  campaignObservedCents(campaignId: string): number {
    let sum = 0;
    for (const v of this.vouchers.values()) {
      if (v.campaignId !== campaignId || sourceOfVoucher(v) !== 'observed') continue;
      const e = this.ledger.get(v.voucherId);
      if (e) sum += e.heldCents + e.settledCents;
    }
    return sum;
  }

  /** Economics a new campaign would be approved with now */
  campaignEconomics(): { aovEur: number; mediaFeeEur: number } {
    const e = this.economicsParams();
    return { aovEur: e.aov, mediaFeeEur: e.mediaFee };
  }

  isTargetOpen(venueId: string): boolean {
    return this.targetIsOpen(venueId);
  }

  /** The campaign that is live now (not expired), if any */
  liveCampaign(): VoucherCampaign | null {
    const c = this.activeCampaign;
    return c && (c.status === 'active' || c.status === 'exhausted') && c.expiresAtMs > this.now() ? c : null;
  }

  /**
   * Simulated crowd response to another incentive: up to `n` fans leave `fromId`'s line
   * (known exactly, like a Claim) and a `joinShare` of them walk on to `toId`'s queue.
   */
  shiftCrowd(fromId: string, toId: string, n: number, joinShare = 0): number {
    const from = this.venues.get(fromId);
    if (!from || !this.venues.has(toId)) return 0;
    const moved = Math.max(0, Math.min(Math.floor(n), Math.floor(from.trueQueue)));
    if (!moved) return 0;
    from.trueQueue -= moved;
    this.departures.set(fromId, (this.departures.get(fromId) ?? 0) + moved);
    const joiners = Math.round(moved * joinShare);
    for (let i = 0; i < joiners; i++) this.addWalker(fromId, toId);
    return moved;
  }

  private addWalker(fromId: string, toId: string): void {
    this.walkers.push({ id: this.nextWalkerId++, fromVenueId: fromId, venueId: toId, departSimSec: this.simSec, arriveSimSec: this.simSec + walkSecBetween(fromId, toId) });
  }

  // ---------------- venues ----------------

  private resetVenues(): void {
    this.venues.clear();
    this.simTelemetryAtMs.clear();
    for (const node of NIBIRU_VENUES) {
      const mu = node.serviceRatePerMin;
      // line wait at reset; the displayed wait adds the time at the counter
      const lineWait = node.kind === 'bar' || node.kind === 'food' || node.kind === 'toilet' ? 0.5 : 0;
      const initialWait = node.kind === 'stage' ? 0 : round1(lineWait + counterMinOf(node));
      const sim: VenueSim = {
        node,
        est: createEstimatorState(lineWait, Math.max(1, mu)),
        trueQueue: lineWait * mu,
        posOutage: false,
        opStatus: 'open',
        health: createVenueHealth(node.id, this.now()),
        staffOverride: 'none',
        lastTaps: 0,
        lastDemand: 0,
        flikBuffer: [],
        flikTotal: 0,
        frictionEvents: [],
        live: {
          id: node.id,
          waitMin: initialWait,
          effectiveWaitMin: initialWait,
          waitVelocityPerMin: 0,
          posTapsPerMin: 0,
          arrivalRatePerMin: 0,
          serviceEfficiencyEta: 1,
          outageProb: 0.02,
          queueLengthEst: Math.round(lineWait * mu),
          severity: 'clear',
          opStatus: 'open',
          staffOverride: 'none',
          flikSamples: 0,
          checkinCount15m: 0,
          frictionCounts: emptyFriction(),
          atRiskGmvEurPerHr: 0,
          waitForecastT15NoAction: initialWait,
          waitForecastT15Capped: initialWait,
          incomingPrewarmCount: 0,
          incomingPrewarmUnder3m: 0,
          incomingSquadsCount: 0,
        },
      };
      this.venues.set(node.id, sim);
      this.simTelemetryAtMs.set(node.id, sim.health.lastTelemetryAtMs);
    }
  }

  private seedWait(id: string, waitMin: number): void {
    const v = this.venues.get(id);
    if (!v) return;
    const mu = Math.max(1, v.node.serviceRatePerMin);
    const line = Math.max(0, waitMin - counterMinOf(v.node));
    v.trueQueue = line * mu;
    v.est = createEstimatorState(line, mu);
    v.live.waitMin = waitMin;
    v.live.effectiveWaitMin = waitMin;
    v.live.queueLengthEst = Math.round(line * mu);
  }

  private minutesSinceSetEnd(): number | null {
    return this.setEndSimSec === null ? null : (this.simSec - this.setEndSimSec) / 60;
  }

  /** Stage-pulse arrivals/min at a venue (what both truth and the estimator prior use) */
  private stageDemand(venueId: string): number {
    const since = this.minutesSinceSetEnd();
    if (since === null) return 0;
    const exits = this.attendance().exits;
    let rate = 0;
    for (const st of STAGE_SCHEDULE) {
      const w = st.spilloverWeights[venueId] ?? 0;
      if (w <= 0) continue;
      const offset = st.stageId === 'nibiru-arena' ? 0 : st.endOffsetMin - STAGE_SCHEDULE[0].endOffsetMin;
      rate += stageOutflowPrior(since - offset, exits[st.stageId] ?? st.expectedExitCrowd, w, walkMinBetween(st.stageId, venueId));
    }
    return rate;
  }

  private baselineDemand(v: VenueSim): number {
    const load = this.mode === 'surge' && v.node.baselineLoad !== undefined ? v.node.baselineLoad : baselineFactor(v.node.kind, this.mode);
    // Gate attendance scales the baseline (1.0x without a feed or with confidence 0)
    let base = v.node.serviceRatePerMin * load * this.attendance().mult;
    if (this.heatwaveActive) {
      if (v.node.kind === 'water') base *= 3;
      if (v.node.kind === 'bar') base *= 1.1;
    }
    return base;
  }

  // ---------------- tick ----------------

  /** Advance the world by `realSec` seconds of wall time (sim runs simSpeed× faster) */
  step(realSec = 1): void {
    this.tick++;
    const nowMs = this.now();
    if (this.fixedCameras.expire(nowMs)) this.crowdFresh = true;
    if (this.simPaused) {
      // sim time stands still; wall-clock duties (expiry, prewarm) keep running
      this.expireVouchers(nowMs);
      this.expireSquads(nowMs);
      this.updatePrewarm(nowMs);
      this.emitSnapshot();
      return;
    }
    const totalSec = realSec * this.simSpeed;
    const n = Math.max(1, Math.ceil(totalSec / MAX_SUBSTEP_SEC));
    const truth = new Map<string, VenueTruth>();
    for (let i = 0; i < n; i++) {
      for (const [id, t] of this.advanceVenues(totalSec / n, nowMs)) {
        const prev = truth.get(id);
        truth.set(id, prev ? { ...t, servedSinceLastStep: prev.servedSinceLastStep + t.servedSinceLastStep } : t);
      }
    }
    const dtMin = totalSec / 60;

    this.stepSensors(truth, nowMs, realSec * 1000);
    this.expireVouchers(nowMs);
    this.expireSquads(nowMs);
    if (this.tick % 10 === 0) {
      this.rewards.expire(nowMs);
      this.reports.captureDue(nowMs);
    }
    this.updatePrewarm(nowMs);
    this.updateCheckinCounts(nowMs);
    this.applyRules(nowMs);
    this.maybeProposeCampaign(nowMs);
    this.syncDecisionLog(nowMs);
    this.campaignControl(nowMs);
    this.crowdStep(dtMin);
    this.recordHistory();

    if (this.tick % 5 === 0) this.runTwin();
    else this.rebuildForecast();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);
    if (this.tick % CROWD_EVERY_TICKS === 0) this.refreshCrowdFeed(CROWD_EVERY_TICKS * totalSec);

    let saved: RadarWorldState | undefined;
    if (this.tick % 10 === 0) {
      try {
        const s = (saved = this.snapshot());
        this.db.saveSnapshot(this.tick, JSON.stringify({ kpis: s.kpis, venues: s.venues, clock: s.simClockLabel }), nowMs);
        this.decisions.sample(
          nowMs,
          Object.values(s.venues).map((v) => ({ venueId: v.id, waitMin: v.effectiveWaitMin, queueLen: v.queueLengthEst })),
        );
        this.analytics.sample(s, nowMs);
      } catch {
        // persistence is best-effort for snapshots
      }
    }

    // the 10th tick reuses the snapshot it just persisted instead of building a second one (#83)
    this.emitSnapshot(saved);
  }

  /** Broadcast; the crowd grid rides along only when it was just recomputed (clients keep the last one) */
  private emitSnapshot(built?: RadarWorldState): void {
    const state = built ? { ...built } : this.snapshot();
    if (!this.crowdFresh) delete state.crowd;
    this.crowdFresh = false;
    this.emit({ type: 'SNAPSHOT', state });
  }

  private recordHistory(): void {
    const simMin = Math.floor(this.simSec / 60);
    const originWait = this.venues.get(ORIGIN_ID)!.live.effectiveWaitMin;
    const last = this.observedHistory[this.observedHistory.length - 1];
    if (!last || last.simMin !== simMin) this.observedHistory.push({ simMin, originWait });
    else last.originWait = originWait;
    if (this.observedHistory.length > 31) this.observedHistory.shift();
  }

  /** Queue model only: walkers, ground truth and estimator for `dtSec` sim seconds */
  private advanceVenues(dtSec: number, nowMs: number): Map<string, VenueTruth> {
    const dtMin = dtSec / 60;
    this.simSec += dtSec;
    this.maybeScheduledSetEnd();

    // walkers arriving this step (Voucher holders on the way to a Target bar)
    const arrivingBy = new Map<string, number>();
    this.walkers = this.walkers.filter((w) => {
      if (w.arriveSimSec <= this.simSec) {
        arrivingBy.set(w.venueId, (arrivingBy.get(w.venueId) ?? 0) + 1);
        return false;
      }
      return true;
    });

    const truth = new Map<string, VenueTruth>();
    for (const v of this.venues.values()) {
      if (v.node.kind === 'stage') {
        truth.set(v.node.id, { queueLen: 0, servedSinceLastStep: 0, posOutage: false, open: v.opStatus === 'open' });
        continue;
      }
      const mu = v.node.serviceRatePerMin;
      const prior = this.baselineDemand(v) + this.stageDemand(v.node.id);
      const walkersHere = arrivingBy.get(v.node.id) ?? 0;

      // ---- ground truth ----
      const trueWait = v.trueQueue / Math.max(0.5, mu);
      const arrivals = normalCdfSample(this.rand, prior * dtMin);
      const joins = arrivals * (1 - barclaycardWalkAwayProb(trueWait)) + walkersHere;
      const paused = v.opStatus !== 'open';
      const muTrue = paused ? 0 : v.posOutage ? mu * 0.1 : mu;
      const served = Math.min(v.trueQueue + joins, muTrue * dtMin);
      v.trueQueue = Math.max(0, v.trueQueue + joins - served);
      truth.set(v.node.id, { queueLen: v.trueQueue, servedSinceLastStep: served, posOutage: v.posOutage, open: !paused });
      const taps = v.posOutage ? normalCdfSample(this.rand, mu * 0.03 * dtMin) / dtMin : served / dtMin;

      // ---- estimator (sees taps, prior, FLIK, staff band) ----
      const knownDemand = prior + walkersHere / dtMin;
      const counter = counterMinOf(v.node);
      const left = this.departures.get(v.node.id) ?? 0;
      if (left > 0) v.est.queueLen = Math.max(0, v.est.queueLen - left);
      const est = stepEstimator(v.est, {
        dtMin,
        posTapsPerMin: taps,
        demandPerMin: knownDemand,
        serviceRatePerMin: mu,
        // FLIK samples include the time at the counter; the filter tracks the line only
        flikWaitSamples: v.flikBuffer.splice(0).map((x) => Math.max(0, x - counter)),
        staffBand: v.staffOverride,
      });
      // displayed waits = line + counter time (one definition for every screen)
      const out = { ...est, waitMin: round1(est.waitMin + counter), effectiveWaitMin: round1(est.effectiveWaitMin + counter) };
      v.lastTaps = taps;
      v.lastDemand = knownDemand;

      const fr = emptyFriction();
      v.frictionEvents = v.frictionEvents.filter((e) => nowMs - e.atMs < 15 * 60_000);
      for (const e of v.frictionEvents) fr[e.code]++;

      const severity = severityOf(paused, out.outageProb, out.effectiveWaitMin);

      v.live = {
        ...v.live,
        waitMin: out.waitMin,
        effectiveWaitMin: out.effectiveWaitMin,
        waitVelocityPerMin: out.waitVelocityPerMin,
        posTapsPerMin: round1(taps),
        arrivalRatePerMin: round1(knownDemand),
        serviceEfficiencyEta: out.serviceEfficiencyEta,
        outageProb: out.outageProb,
        queueLengthEst: out.queueLengthEst,
        severity,
        opStatus: v.opStatus,
        staffOverride: v.staffOverride,
        flikSamples: v.flikTotal,
        frictionCounts: fr,
        atRiskGmvEurPerHr:
          v.node.avgTicketEur > 0 ? lostGmvPerHourEur(this.baselineDemand(v) * 60, out.effectiveWaitMin, v.node.avgTicketEur) : 0,
      };
    }

    this.departures.clear();
    return truth;
  }

  // ---------------- simulated timeline + crowd feed ----------------

  private arenaSetEndSec(): number {
    return (ARENA_SET_END_MIN - DEMO_CLOCK_START_MIN) * 60;
  }

  /** Once the operator drives the timeline, the scheduled Arena set end fires by itself (festival night only) */
  private maybeScheduledSetEnd(): void {
    if (!this.timelineArmed || this.mode !== 'surge' || this.setEndSimSec !== null) return;
    const end = this.arenaSetEndSec();
    if (this.simSec < end) return;
    this.setEndSimSec = end;
    this.planRevision++;
    this.lastAlertRo = 'Sfârșit set Arena 23:00 (cronologie simulată) · valul pornește spre baruri';
  }

  private refreshCrowdFeed(dtSimSec: number): void {
    const st = this.crowdFeedState;
    if (!st) return;
    this.crowdFeed = stepCrowdFeed(
      st,
      {
        mode: this.mode,
        minutesSinceSetEnd: this.minutesSinceSetEnd(),
        venues: [...this.venues.values()].map((v) => ({
          id: v.node.id,
          kind: v.node.kind,
          queueLen: v.trueQueue,
          baselinePerMin: v.node.kind === 'stage' ? 0 : this.baselineDemand(v),
        })),
        simSec: this.simSec,
        redirects: this.walkers.map((w) => ({ id: w.id, fromId: w.fromVenueId, toId: w.venueId, departSimSec: w.departSimSec, arriveSimSec: w.arriveSimSec })),
      },
      dtSimSec,
      this.crowdRand,
    );
    this.crowdFresh = true;
  }

  private simTimeline(): SimTimeline {
    const marks: SimTimeline['marks'] = [];
    if (this.mode === 'surge') {
      const arena = STAGE_SCHEDULE[0];
      const shift = this.setEndSimSec === null ? 0 : this.setEndSimSec / 60 - arena.endOffsetMin;
      for (const st of STAGE_SCHEDULE) {
        const end = st.endOffsetMin + shift;
        const stageName = st.stageId === 'nibiru-arena' ? 'Arena' : 'Central';
        marks.push({ label: `Sfârșit set ${stageName}`, atSimMin: round1(end) });
        // the bar that takes most of this stage's exit wave
        const [barId] = Object.entries(st.spilloverWeights).sort((a, b) => b[1] - a[1])[0] ?? [];
        if (barId) {
          const name = VENUE_BY_ID[barId]?.shortName ?? barId;
          marks.push({ label: `Val la bar · ${name}`, atSimMin: round1(end + exitPeakMin(st.stageId, barId)) });
        }
      }
      marks.sort((a, b) => a.atSimMin - b.atSimMin);
    }
    return {
      speed: this.simSpeed,
      paused: this.simPaused,
      simMinute: round1(this.simSec / 60),
      clockLabel: clockLabel(DEMO_CLOCK_START_MIN + this.simSec / 60),
      marks,
    };
  }

  /** Operator timeline: sim speed (sim seconds per real second) and pause. Simulated world only. */
  setSimSpeed(speed?: number, paused?: boolean): { ok: boolean; error?: string; sim?: SimTimeline } {
    if (speed !== undefined) {
      if (!Number.isFinite(speed) || speed < 1 || speed > 60) return { ok: false, error: 'BAD_SPEED' };
      this.simSpeed = speed;
    }
    if (paused !== undefined && paused !== this.simPaused) {
      if (paused) this.simPausedAtMs = this.now();
      else this.resumeSimFeeds(this.now());
      this.simPaused = paused;
    }
    this.timelineArmed = true;
    this.emitSnapshot();
    return { ok: true, sim: this.simTimeline() };
  }

  /**
   * Venue health for screens and routing. While the operator has paused the timeline, a
   * venue whose newest telemetry came from the simulated feed is judged at the pause
   * moment: it neither ages into 'unknown' nor recovers. A real packet, a staff action or
   * a manual pause / close keeps the wall clock, so genuine stale alerts still fire.
   */
  private healthOf(v: VenueSim, nowMs: number): VenueHealthStatus {
    const p = this.simPausedAtMs;
    const last = v.health.lastTelemetryAtMs;
    const frozen = p !== null && last !== null && this.simTelemetryAtMs.get(v.node.id) === last;
    return evaluateVenueHealth(v.health, frozen ? Math.min(nowMs, p) : nowMs);
  }

  /** End of an intentional pause: simulated feeds and sensor timers resume where they stood. */
  private resumeSimFeeds(nowMs: number): void {
    const p = this.simPausedAtMs;
    this.simPausedAtMs = null;
    if (p === null) return;
    const dt = Math.max(0, nowMs - p);
    if (dt === 0) return;
    for (const v of this.venues.values()) {
      const last = v.health.lastTelemetryAtMs;
      if (last === null || this.simTelemetryAtMs.get(v.node.id) !== last) continue;
      const shifted = Math.min(nowMs, last + dt);
      v.health = { ...v.health, lastTelemetryAtMs: shifted };
      this.simTelemetryAtMs.set(v.node.id, shifted);
    }
    if (this.sensorRig) shiftSensorRig(this.sensorRig, dt);
  }

  /**
   * Jump the simulated clock forward to `toSimMin` (minutes since 22:55). Replays the queue
   * model in 15 s steps with the wall clock standing still, so caps, ledger and budgets go
   * through the same paths as live; sensors stay quiet (no wall time passes). Forward only.
   */
  skipSim(toSimMin: number): { ok: boolean; error?: string; sim?: SimTimeline } {
    if (!Number.isFinite(toSimMin)) return { ok: false, error: 'BAD_TARGET' };
    const target = Math.min(toSimMin * 60, this.simSec + MAX_SKIP_MIN * 60);
    if (target <= this.simSec + 0.5) return { ok: false, error: 'SKIP_BACKWARD' };
    this.timelineArmed = true;
    const nowMs = this.now();
    this.skipping = true;
    try {
      let minuteAcc = 0;
      while (this.simSec < target - 0.001) {
        const dt = Math.min(MAX_SUBSTEP_SEC, target - this.simSec);
        this.advanceVenues(dt, nowMs);
        minuteAcc += dt;
        if (minuteAcc >= 60 || this.simSec >= target - 0.001) {
          this.updatePrewarm(nowMs);
          this.applyRules(nowMs);
          this.maybeProposeCampaign(nowMs);
          this.campaignControl(nowMs);
          this.crowdStep(minuteAcc / 60);
          this.recordHistory();
          minuteAcc = 0;
        }
      }
    } finally {
      this.skipping = false;
    }
    this.runTwin();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);
    this.refreshCrowdFeed(60);
    this.emitSnapshot();
    return { ok: true, sim: this.simTimeline() };
  }

  /** Keep the Campaign's display fields equal to the live venue figures (one number everywhere) */
  private refreshCampaignLive(c: VoucherCampaign | null): void {
    if (!c) return;
    const o = this.venues.get(c.originVenueId);
    if (o) {
      c.originCurrentWaitMin = o.live.effectiveWaitMin;
      c.originForecastNoActionMin = o.live.waitForecastT15NoAction;
      c.originForecastCappedMin = o.live.waitForecastT15Capped;
    }
    for (const a of c.allocations) {
      const v = this.venues.get(a.venueId);
      if (v) a.currentWaitMin = v.live.effectiveWaitMin;
    }
    const first = c.allocations[0];
    if (first) {
      c.discountPct = first.discountPct;
      c.discountCapEur = first.discountCapEur;
      c.discountCapRon = first.discountCapRon;
    }
  }


  private expireVouchers(nowMs: number): void {
    const expired: IssuedVoucher[] = [];
    for (const v of this.vouchers.values()) {
      syncPausedExpiry(v, nowMs);
      if (v.status !== 'claimed' || v.expiresAtSec * 1000 > nowMs) continue;
      setVoucherStatus(v, 'expired');
      const alloc = this.allocFor(v.campaignId, v.venueId);
      if (alloc) {
        alloc.claimed = Math.max(0, alloc.claimed - 1);
        if (alloc.status === 'exhausted' && committed(alloc) < alloc.cap) alloc.status = 'active';
      }
      expired.push(v);
    }
    if (expired.length) this.persistExpired(expired, nowMs);
    const c = this.activeCampaign;
    // An expired pass frees its place: a Campaign closed as "exhausted" offers it again while it still runs.
    if (
      c &&
      c.status === 'exhausted' &&
      c.expiresAtMs > nowMs &&
      c.allocations.some((a) => a.status === 'active' && committed(a) < a.cap)
    ) {
      c.status = 'active';
      this.db.upsertCampaign(c);
    }
    if (c && c.status !== 'expired' && c.expiresAtMs <= nowMs) {
      c.status = 'expired';
      this.db.upsertCampaign(c);
    }
  }

  /** Expiry releases the hold; best-effort write (hydrate's reconcile repairs a lost one) */
  private persistExpired(vs: IssuedVoucher[], nowMs: number): void {
    const releases: LedgerEntry[] = [];
    for (const v of vs) {
      const e = this.ledger.get(v.voucherId);
      if (e && e.heldCents !== 0) releases.push({ ...e, heldCents: 0, updatedAtMs: nowMs });
    }
    try {
      this.db.transaction(() => {
        for (const v of vs) {
          this.db.upsertVoucher(v);
          const c = this.campaignOf(v);
          if (c) this.plan.free(v.venueId, this.minuteOf(c), 1);
        }
        for (const e of releases) {
          this.db.upsertLedger(e);
          this.ledgerEffect('release', this.ledger.get(e.voucherId), e, nowMs);
        }
        if (this.activeCampaign) this.db.upsertCampaign(this.activeCampaign);
      });
    } catch {
      // memory stays authoritative
    }
    for (const e of releases) this.ledger.set(e);
  }

  private expireSquads(nowMs: number): void {
    for (const s of this.squads.values()) {
      if (s.expiresAtMs <= nowMs) {
        this.squads.delete(s.squadId);
        this.db.deleteSquad(s.squadId);
        try {
          this.db.purgeCheckins(nowMs - 6 * 3600_000, s.squadId);
        } catch {
          // the 6 h purge catches it later
        }
        this.rallyConsent.clear(s.squadId);
        continue;
      }
      if (s.activeRally && s.activeRally.expiresAtSec * 1000 <= nowMs) s.activeRally = undefined;
      // a shared location is only meaningful for 30 min
      let stale = false;
      for (const m of s.members) {
        if (m.checkedInAtMs > 0 && nowMs - m.checkedInAtMs > CHECKIN_MAX_AGE_MS) {
          this.clearMemberZone(m);
          stale = true;
        }
      }
      if (stale) {
        try {
          this.db.upsertSquad(s);
        } catch {
          // memory stays authoritative; a restart re-expires it here
        }
      }
    }
    // newest 3 per friend, not 50 for the whole server: one busy Squad must not push everyone else's pings out
    const perTarget = new Map<string, number>();
    this.pings = this.pings
      .filter((p) => nowMs - p.sentAtMs < 10 * 60_000 && this.squads.has(p.squadId))
      .reverse()
      .filter((p) => {
        const k = `${p.squadId}|${p.targetMemberId}`;
        const n = (perTarget.get(k) ?? 0) + 1;
        perTarget.set(k, n);
        return n <= 3;
      })
      .slice(0, 2000)
      .reverse();
  }

  /** Minutes from a claim's known start to its bar; null when the start is unknown (#43). */
  private arrivalWalkMin = (v: IssuedVoucher, nowMs: number): number | null => {
    const origin = (v.source ?? 'observed') === 'observed' ? this.verifiedZoneOf(v.claimedByDeviceId, nowMs) : ORIGIN_ID;
    return origin ? walkMinBetween(origin, v.venueId) : null;
  };

  /** Estimated arrivals at one bar: timing only, safe for that bar's staff (#43). */
  arrivalsFor(venueId: string, nowMs = this.now()): ArrivalList {
    return buildArrivalList(venueId, this.vouchers.values(), nowMs, (v) => this.arrivalWalkMin(v, nowMs));
  }

  private updatePrewarm(nowMs: number): void {
    const byVenue = new Map<string, IssuedVoucher[]>();
    for (const v of this.vouchers.values()) {
      if (!isIncoming(v, nowMs)) continue;
      const list = byVenue.get(v.venueId) ?? [];
      list.push(v);
      byVenue.set(v.venueId, list);
    }
    for (const v of this.venues.values()) {
      const list = byVenue.get(v.node.id);
      const s = list ? buildArrivalList(v.node.id, list, nowMs, (x) => this.arrivalWalkMin(x, nowMs)).summary : null;
      v.live.incomingPrewarmCount = s?.total ?? 0;
      // due within 3 min only: overdue and unknown timing are not "soon"
      v.live.incomingPrewarmUnder3m = s?.soon ?? 0;
      v.live.incomingSquadsCount = s?.groups ?? 0;
    }
  }

  private lastCheckinPurgeMs = 0;

  private updateCheckinCounts(nowMs: number): void {
    this.checkins = this.checkins.filter((c) => nowMs - c.atMs < 6 * 3600_000);
    // Keep location history no longer on disk than in memory (6 h), checked once a minute.
    if (nowMs - this.lastCheckinPurgeMs > 60_000) {
      this.lastCheckinPurgeMs = nowMs;
      for (const [id, c] of this.lastCheckinByDevice) if (nowMs - c.atMs >= 6 * 3600_000) this.lastCheckinByDevice.delete(id);
      try {
        this.db.purgeCheckins(nowMs - 6 * 3600_000);
      } catch {
        // storage hiccup: retry next minute
      }
    }
    const counts = new Map<string, number>();
    for (const c of this.checkins) {
      if (nowMs - c.atMs < 15 * 60_000) counts.set(c.zoneId, (counts.get(c.zoneId) ?? 0) + 1);
    }
    for (const v of this.venues.values()) v.live.checkinCount15m = counts.get(v.node.id) ?? 0;
  }

  /** Friction chips -> alerts; heat chips + temperature -> heatwave rule */
  private applyRules(nowMs: number): void {
    let heatChips = 0;
    for (const v of this.venues.values()) {
      const fr = v.live.frictionCounts;
      heatChips += fr.heat_water;
      if (fr.pos_offline >= 2 && v.est.outageProb < 0.6) {
        // staff reports raise the outage prior; the IMM still has to confirm from taps
        v.est.outageProb = Math.min(0.6, v.est.outageProb + 0.15);
      }
    }
    if (!this.heatwaveActive && (this.ambientTempC >= 30 || (heatChips >= 3 && this.ambientTempC >= 28))) {
      this.heatwaveActive = true;
      this.lastAlertRo = `Caniculă ${this.ambientTempC}°C · apă gratuită Lidl activată la punctele de hidratare`;
    }
    for (const v of this.venues.values()) {
      if (v.node.kind !== 'bar') continue;
      if (v.live.outageProb >= 0.5 && v.opStatus === 'open') {
        const msg = `${v.node.shortName}: casele de marcat par blocate (P=${v.live.outageProb}). Verifică POS-ul.`;
        if (this.lastAlertRo !== msg && !this.lastAlertRo?.startsWith(v.node.shortName)) this.lastAlertRo = msg;
      }
      const fr = v.live.frictionCounts;
      if (fr.stock_out >= 2) this.lastAlertRo = `${v.node.shortName}: fanii raportează stoc epuizat (${fr.stock_out}).`;
      else if (fr.queue_surge >= 3 && !this.lastAlertRo)
        this.lastAlertRo = `${v.node.shortName}: ${fr.queue_surge} semnale de coadă de la fani.`;
    }
    void nowMs;
  }

  // ---------------- campaigns ----------------

  private allocFor(campaignId: string, venueId: string): CampaignAllocation | undefined {
    const c = this.activeCampaign?.campaignId === campaignId ? this.activeCampaign : null;
    return c?.allocations.find((a) => a.venueId === venueId);
  }

  private targetIsOpen(id: string): boolean {
    const v = this.venues.get(id);
    return !!v && v.opStatus === 'open' && v.live.outageProb < 0.8;
  }

  /** Fans the Origin bar cannot serve within 9 min over the next 15 sim-min (backlog + forecast inflow) */
  private originExcess(): number {
    const o = this.venues.get(ORIGIN_ID);
    if (!o) return 0;
    const mu = o.node.serviceRatePerMin;
    const backlog = Math.max(0, o.live.queueLengthEst - 9 * mu);
    const since = this.minutesSinceSetEnd();
    const exits = this.attendance().exits;
    let inflow = 0;
    for (let m = 0; m < 15; m++) {
      let rate = this.baselineDemand(o);
      if (since !== null) {
        for (const st of STAGE_SCHEDULE) {
          const w = st.spilloverWeights[ORIGIN_ID] ?? 0;
          const offset = st.stageId === 'nibiru-arena' ? 0 : st.endOffsetMin - STAGE_SCHEDULE[0].endOffsetMin;
          if (w > 0) rate += stageOutflowPrior(since + m - offset, exits[st.stageId] ?? st.expectedExitCrowd, w, walkMinBetween(st.stageId, ORIGIN_ID));
        }
      }
      inflow += rate;
    }
    return Math.round(backlog + Math.max(0, inflow - 15 * mu));
  }

  private economicsParams(mode: VoucherCampaign['mode'] = this.mode) {
    return mode === 'promenade'
      ? { aov: 15, discountCap: 2.0, mediaFee: 0.75 }
      : { aov: 12, discountCap: 1.5, mediaFee: 0.5 };
  }

  /** Water-fill preview over the current Target bars */
  planPreview(totalFans?: number): CopilotPlanPreview | null {
    const econ = this.economicsParams();
    const excess = totalFans ?? Math.min(SURGE_DEMO_CAP, this.originExcess());
    const plan = waterFill({
      excessFans: excess,
      // same category as the Origin only (drinks → drinks, food → food)
      originCategory: VENUE_BY_ID[ORIGIN_ID]?.kind,
      targets: redirectTargetIds(ORIGIN_ID).map((id) => {
        const v = this.venues.get(id)!;
        return {
          venueId: id,
          waitMin: v.live.effectiveWaitMin,
          serviceRatePerMin: v.node.serviceRatePerMin,
          open: this.targetIsOpen(id),
          category: v.node.kind,
        };
      }),
      budgetEur: SURGE_DEMO_CAP * (econ.discountCap + econ.mediaFee),
      costPerSlotEur: econ.discountCap + econ.mediaFee,
    });
    return {
      originVenueId: ORIGIN_ID,
      totalCap: plan.totalCap,
      waterLevelMin: plan.waterLevelMin,
      allocations: plan.allocations.map((a) => ({
        venueId: a.venueId,
        venueName: VENUE_BY_ID[a.venueId]?.name ?? a.venueId,
        cap: a.cap,
        expectedWaitBeforeMin: a.expectedWaitBeforeMin,
        expectedWaitAfterMin: a.expectedWaitAfterMin,
      })),
    };
  }

  private buildCampaign(totalFans: number, nowMs: number): VoucherCampaign | null {
    const plan = this.planPreview(totalFans);
    if (!plan || plan.totalCap === 0) return null;
    const econ = this.economicsParams();
    const { winnerByVenue } = runSponsorAuction([...TARGET_BAR_IDS], this.ledger.committedEurBySponsor());
    const pct = discountPctForTier(this.stepper.tier);
    const allocations: CampaignAllocation[] = plan.allocations.map((a) => {
      const sponsorName = winnerByVenue[a.venueId] ?? ORGANIZER_FUNDER;
      const seed = SPONSOR_SEEDS.find((s) => s.sponsorName === sponsorName);
      return {
        venueId: a.venueId,
        venueName: a.venueName,
        sponsorName,
        cap: a.cap,
        claimed: 0,
        redeemed: 0,
        discountPct: pct,
        discountCapEur: seed?.discountCapEur ?? econ.discountCap,
        discountCapRon: eurToRon(seed?.discountCapEur ?? econ.discountCap),
        discountTier: this.stepper.tier,
        expectedWaitBeforeMin: a.expectedWaitBeforeMin,
        expectedWaitAfterMin: a.expectedWaitAfterMin,
        currentWaitMin: this.venues.get(a.venueId)?.live.effectiveWaitMin ?? a.expectedWaitBeforeMin,
        walkMin: walkMinBetween(ORIGIN_ID, a.venueId),
        walkMeters: walkMetersBetween(ORIGIN_ID, a.venueId),
        tripWaitMin: round1(walkMinBetween(ORIGIN_ID, a.venueId) + a.expectedWaitAfterMin),
        status: 'proposed',
      };
    });
    const origin = this.venues.get(ORIGIN_ID)!;
    const first = allocations[0];
    const campNum = this.campNumSeq++ & 0xffff;
    return {
      campaignId: `camp-${campNum}-${nowMs.toString(36)}`,
      campNum,
      originVenueId: ORIGIN_ID,
      mode: this.mode,
      status: 'proposed',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + CAMPAIGN_TTL_MS,
      totalCap: plan.totalCap,
      budgetCeilingEur: round2(plan.totalCap * (econ.discountCap + econ.mediaFee)),
      mediaFeePerRedeemEur: econ.mediaFee,
      fanCopyRo: first
        ? `${VENUE_BY_ID[ORIGIN_ID].shortName} e plin. La ${VENUE_BY_ID[first.venueId]?.shortName} aștepți ~${Math.max(1, Math.round(first.currentWaitMin))} min, la ${first.walkMin} min pe jos · −${pct}% (max ${fmtRon(first.discountCapRon)} RON) oferit de ${first.sponsorName}, valabil cât drumul + 10 min la bar.`
        : '',
      allocations,
      originCurrentWaitMin: origin.live.effectiveWaitMin,
      originForecastNoActionMin: origin.live.waitForecastT15NoAction,
      originForecastCappedMin: origin.live.waitForecastT15Capped,
      discountPct: pct,
      discountCapEur: first?.discountCapEur ?? econ.discountCap,
      discountCapRon: first?.discountCapRon ?? eurToRon(econ.discountCap),
    };
  }

  /** Real ms of the T+15 sim-minute forecast horizon (sim runs `simSpeed`× faster) */
  private forecastHorizonMs(): number {
    return (15 * 60_000) / Math.max(1, this.simSpeed);
  }

  /** Log each new copilot suggestion; one replaced or dropped without approval is abandoned */
  private syncDecisionLog(nowMs: number): void {
    const p = this.proposedCampaign;
    const id = p?.campaignId ?? null;
    if (id === this.lastProposalId) return;
    try {
      if (this.lastProposalId && this.activeCampaign?.campaignId !== this.lastProposalId) {
        this.decisions.abandon(this.lastProposalId, nowMs);
      }
      if (p) this.decisions.suggest(p, nowMs, this.forecastHorizonMs());
    } catch {
      // best-effort, like snapshots
    }
    this.lastProposalId = id;
  }

  private maybeProposeCampaign(nowMs: number): void {
    if (this.proposedCampaign || (this.activeCampaign && this.activeCampaign.status === 'active')) return;
    const origin = this.venues.get(ORIGIN_ID);
    if (!origin || origin.live.effectiveWaitMin < 9) return;
    const excess = Math.min(SURGE_DEMO_CAP, this.originExcess());
    if (excess < 20) return;
    this.proposedCampaign = this.buildCampaign(excess, nowMs);
    this.planRevision++;
  }

  approveCampaign(
    forceCap?: number,
    fixedEurTier?: 0 | 1 | 2 | 3,
  ): { ok: boolean; reason?: string; campaign?: VoucherCampaign } {
    const nowMs = this.now();
    if (this.activeCampaign && this.activeCampaign.status === 'active') {
      return { ok: true, campaign: this.activeCampaign, reason: 'ALREADY_ACTIVE' };
    }
    let c = this.proposedCampaign;
    if (!c || (forceCap !== undefined && c.totalCap !== forceCap)) {
      c = this.buildCampaign(forceCap ?? Math.max(SURGE_DEMO_CAP, this.originExcess()), nowMs);
    }
    if (!c) return { ok: false, reason: 'NO_OPEN_TARGETS' };
    if (fixedEurTier !== undefined && [0, 1, 2, 3].includes(fixedEurTier)) {
      const pct = fixedEurTier === 0 ? 0 : Math.min(25, Math.round((fixedEurTier / Math.max(1, this.economicsParams().aov)) * 100));
      const capRon = eurToRon(fixedEurTier);
      c.discountPct = pct;
      c.discountCapEur = fixedEurTier;
      c.discountCapRon = capRon;
      for (const a of c.allocations) {
        a.discountPct = pct;
        a.discountCapEur = fixedEurTier;
        a.discountCapRon = capRon;
      }
      const firstAlloc = c.allocations[0];
      c.fanCopyRo =
        fixedEurTier === 0
          ? `Direcții gratuite: coadă mai scurtă la ${VENUE_BY_ID[firstAlloc.venueId]?.shortName ?? firstAlloc.venueName}.`
          : `-${fixedEurTier} € (${fmtRon(capRon)} lei) la ${VENUE_BY_ID[firstAlloc.venueId]?.shortName ?? firstAlloc.venueName} · ofertă limitată`;
    }
    return this.activateCampaign(c, nowMs, CAMPAIGN_TTL_MS);
  }

  /**
   * Approve exactly the reviewed draft of the current proposal (issue #41).
   * The caller (server/app.ts) already checked staleness; this re-validates the
   * terms against live venues and sponsor balances, then activates them as-is.
   */
  approveReviewedCampaign(
    terms: ReviewedOfferTerms,
  ): { ok: boolean; reason?: string; errors?: OfferTermsIssue[]; campaign?: VoucherCampaign } {
    const nowMs = this.now();
    const base = this.proposedCampaign;
    if (!base || base.status !== 'proposed' || base.campaignId !== terms.baseCampaignId || base.expiresAtMs <= nowMs ||
        (this.activeCampaign && this.activeCampaign.status === 'active')) {
      return { ok: false, reason: 'STALE_PROPOSAL' };
    }
    const errors = offerTermsErrors(terms, {
      venues: Object.fromEntries([...this.venues].map(([id, v]) => [id, { opStatus: v.opStatus, severity: v.live.severity, effectiveWaitMin: v.live.effectiveWaitMin }])),
      fixedOriginVenueId: base.originVenueId,
      sponsorAvailableEur: (name) => this.sponsorAvailableCents(name) / 100,
    });
    if (errors.length) {
      const reason = errors.some((e) => e.code === 'OVER_BUDGET' || e.code === 'OVER_SPONSOR_BUDGET')
        ? 'OVER_BUDGET'
        : errors.some((e) => e.code === 'TARGET_UNAVAILABLE') ? 'TARGET_UNAVAILABLE' : 'INVALID_TERMS';
      return { ok: false, reason, errors };
    }
    const prev = new Map(base.allocations.map((a) => [a.venueId, a]));
    const allocations: CampaignAllocation[] = terms.targets.filter((t) => t.cap > 0).map((t) => {
      const v = this.venues.get(t.venueId)!;
      const old = prev.get(t.venueId);
      const walkMin = walkMinBetween(base.originVenueId, t.venueId);
      const before = old?.expectedWaitBeforeMin ?? v.live.effectiveWaitMin;
      const after = projectedTargetWaitMin(t.venueId, v.live.effectiveWaitMin, t.cap);
      return {
        venueId: t.venueId,
        venueName: VENUE_BY_ID[t.venueId]?.name ?? t.venueId,
        sponsorName: t.sponsorName,
        cap: t.cap,
        claimed: 0,
        redeemed: 0,
        discountPct: t.discountPct,
        discountCapEur: t.discountCapEur,
        discountCapRon: eurToRon(t.discountCapEur),
        discountTier: old?.discountTier ?? this.stepper.tier,
        expectedWaitBeforeMin: before,
        expectedWaitAfterMin: after,
        currentWaitMin: v.live.effectiveWaitMin,
        walkMin,
        walkMeters: walkMetersBetween(base.originVenueId, t.venueId),
        tripWaitMin: round1(walkMin + after),
        status: 'proposed',
      };
    });
    const first = allocations[0];
    const original = termsFromCampaign(base);
    const c: VoucherCampaign = {
      ...base,
      allocations,
      totalCap: allocations.reduce((s, a) => s + a.cap, 0),
      budgetCeilingEur: round2(terms.budgetCeilingEur),
      mediaFeePerRedeemEur: terms.mediaFeePerRedeemEur,
      fanCopyRo: terms.fanCopyRo.trim(),
      discountPct: first.discountPct,
      discountCapEur: first.discountCapEur,
      discountCapRon: first.discountCapRon,
      review: {
        baseCampaignId: base.campaignId,
        revision: terms.revision,
        changed: diffOfferTerms(original, terms).map((d) => d.field),
        approvedAtMs: nowMs,
      },
    };
    return this.activateCampaign(c, nowMs, terms.validityMin * 60_000, Math.round(terms.budgetCeilingEur * 100));
  }

  private activateCampaign(
    c: VoucherCampaign,
    nowMs: number,
    ttlMs: number,
    budgetCapCents?: number,
  ): { ok: boolean; reason?: string; campaign?: VoucherCampaign } {
    c.status = 'active';
    c.createdAtMs = nowMs;
    c.expiresAtMs = nowMs + ttlMs;
    for (const a of c.allocations) a.status = 'active';
    this.activeCampaign = c;
    this.proposedCampaign = null;
    this.stepper = { ...this.stepper, lowTicks: 0, highTicks: 0 };
    this.claimTimesMs = [];
    this.db.upsertCampaign(c);
    try {
      this.decisions.approve(c, nowMs, this.forecastHorizonMs());
    } catch {
      // the review log never blocks an approval
    }
    // funded passes: every place at its maximum liability (discount cap + media fee)
    const maxHold = Math.max(0, ...c.allocations.map((a) => holdCents(a.discountCapEur, c.mediaFeePerRedeemEur)));
    this.plan.ensureBudget(c.campaignId, budgetCapCents ?? c.totalCap * maxHold);
    this.syncSlots(c);
    this.planRevision++;
    const first = c.allocations[0];
    this.lastAlertRo = `Campanie aprobată: ${c.allocations.map((a) => `${a.cap} ${VENUE_BY_ID[a.venueId]?.shortName}`).join(' / ')} = ${c.totalCap}`;
    this.emit({
      type: 'VOUCHER_PUSH',
      toast: {
        title: `Coadă scurtă la ${VENUE_BY_ID[first.venueId]?.shortName ?? first.venueName}`,
        body: c.fanCopyRo,
        venueId: first.venueId,
      },
    });
    return { ok: true, campaign: c };
  }

  /**
   * Start an operator-drafted campaign with exactly the approved terms (server/campaign-drafts.ts).
   * Idempotent per campaignId: a retry or a restart returns the live campaign. Never replaces
   * another live campaign. `persist` runs inside the same SQLite transaction as the campaign row
   * and its budget, so the draft's state and the campaign commit together.
   */
  activateManualCampaign(
    spec: ManualCampaignSpec,
    persist?: () => void,
  ): { ok: boolean; reason?: 'ALREADY_ACTIVE' | 'ACTIVE_CAMPAIGN' | 'STORE_UNAVAILABLE'; campaign?: VoucherCampaign } {
    const nowMs = this.now();
    if (this.activeCampaign?.campaignId === spec.campaignId) {
      try {
        if (persist) this.db.transaction(persist);
      } catch {
        return { ok: false, reason: 'STORE_UNAVAILABLE' };
      }
      return { ok: true, reason: 'ALREADY_ACTIVE', campaign: this.activeCampaign };
    }
    if (this.liveCampaign()) return { ok: false, reason: 'ACTIVE_CAMPAIGN', campaign: this.activeCampaign! };
    const econ = this.economicsParams();
    const capRon = eurToRon(spec.discountCapEur);
    const allocations: CampaignAllocation[] = spec.targets.map((t) => {
      const wait = this.venues.get(t.venueId)?.live.effectiveWaitMin ?? 0;
      return {
        venueId: t.venueId,
        venueName: VENUE_BY_ID[t.venueId]?.name ?? t.venueId,
        sponsorName: spec.sponsorName,
        cap: t.quantity,
        claimed: 0,
        redeemed: 0,
        discountPct: spec.discountPct,
        discountCapEur: spec.discountCapEur,
        discountCapRon: capRon,
        discountTier: this.stepper.tier,
        expectedWaitBeforeMin: wait,
        expectedWaitAfterMin: wait,
        currentWaitMin: wait,
        walkMin: walkMinBetween(spec.originVenueId, t.venueId),
        walkMeters: walkMetersBetween(spec.originVenueId, t.venueId),
        tripWaitMin: round1(walkMinBetween(spec.originVenueId, t.venueId) + wait),
        status: 'active',
      };
    });
    const origin = this.venues.get(spec.originVenueId);
    const campNum = this.campNumSeq & 0xffff;
    const c: VoucherCampaign = {
      campaignId: spec.campaignId,
      campNum,
      originVenueId: spec.originVenueId,
      mode: this.mode,
      status: 'active',
      createdAtMs: nowMs,
      expiresAtMs: spec.endsAtMs,
      totalCap: allocations.reduce((s, a) => s + a.cap, 0),
      budgetCeilingEur: round2(spec.budgetCents / 100),
      mediaFeePerRedeemEur: econ.mediaFee,
      fanCopyRo: spec.fanCopyRo,
      allocations,
      originCurrentWaitMin: origin?.live.effectiveWaitMin ?? 0,
      originForecastNoActionMin: origin?.live.waitForecastT15NoAction ?? 0,
      originForecastCappedMin: origin?.live.waitForecastT15Capped ?? 0,
      discountPct: spec.discountPct,
      discountCapEur: spec.discountCapEur,
      discountCapRon: capRon,
      manualDraftId: spec.draftId,
    };
    try {
      this.db.transaction(() => {
        this.db.upsertCampaign(c);
        this.plan.ensureBudget(c.campaignId, spec.budgetCents);
        persist?.();
      });
    } catch {
      return { ok: false, reason: 'STORE_UNAVAILABLE' };
    }
    this.campNumSeq++;
    this.activeCampaign = c;
    if (this.proposedCampaign) this.lastAlertRo = 'Propunerea Plan AI a fost retrasă: a pornit o ofertă programată de operator.';
    this.proposedCampaign = null;
    this.stepper = { ...this.stepper, lowTicks: 0, highTicks: 0 };
    this.claimTimesMs = [];
    this.syncSlots(c);
    this.planRevision++;
    const first = c.allocations[0];
    this.lastAlertRo = `Ofertă operator pornită: ${c.allocations.map((a) => `${a.cap} ${VENUE_BY_ID[a.venueId]?.shortName}`).join(' / ')} = ${c.totalCap}`;
    if (first) {
      this.emit({
        type: 'VOUCHER_PUSH',
        toast: { title: `Coadă scurtă la ${VENUE_BY_ID[first.venueId]?.shortName ?? first.venueName}`, body: c.fanCopyRo, venueId: first.venueId },
      });
    }
    return { ok: true, campaign: c };
  }

  /**
   * Re-run the allocator over the Campaign's remaining slots. Withdrawn /
   * paused Target bars keep only what is already Claimed; the rest is
   * water-filled over the open ones. Total never exceeds the approved Cap.
   */
  private rebalanceActiveCampaign(): void {
    const c = this.activeCampaign;
    if (!c || c.status !== 'active') return;
    if (c.manualDraftId) {
      // operator-set quantities: a paused bar just stops taking Claims, nothing moves to the others
      for (const a of c.allocations) if (a.status !== 'withdrawn') a.status = committed(a) >= a.cap ? 'exhausted' : 'active';
      this.db.upsertCampaign(c);
      this.syncSlots(c);
      return;
    }
    const open = c.allocations.filter((a) => a.status !== 'withdrawn');
    for (const a of c.allocations) if (a.status === 'withdrawn') a.cap = committed(a);
    const frozen = c.allocations.filter((a) => a.status === 'withdrawn').reduce((s, a) => s + a.cap, 0);
    const claimedOpen = open.reduce((s, a) => s + committed(a), 0);
    const remaining = Math.max(0, c.totalCap - frozen - claimedOpen);
    const plan = waterFill({
      excessFans: remaining,
      originCategory: VENUE_BY_ID[c.originVenueId]?.kind,
      targets: open.map((a) => {
        const v = this.venues.get(a.venueId)!;
        return {
          venueId: a.venueId,
          waitMin: v.live.effectiveWaitMin,
          serviceRatePerMin: v.node.serviceRatePerMin,
          open: true,
          category: v.node.kind,
        };
      }),
    });
    for (const a of open) {
      const p = plan.allocations.find((x) => x.venueId === a.venueId);
      a.cap = committed(a) + (p?.cap ?? 0);
      if (p) a.expectedWaitAfterMin = p.expectedWaitAfterMin;
      a.status = committed(a) >= a.cap ? 'exhausted' : 'active';
    }
    this.db.upsertCampaign(c);
    this.syncSlots(c);
  }

  private campaignControl(nowMs: number): void {
    const c = this.activeCampaign;
    if (!c || c.status !== 'active') return;
    let changed = false;
    for (const a of c.allocations) {
      const v = this.venues.get(a.venueId);
      if (!v) continue;
      const shouldWithdraw =
        v.opStatus !== 'open' || circuitBreakerTripped(v.live.effectiveWaitMin) || v.live.outageProb >= 0.8;
      if (shouldWithdraw && a.status !== 'withdrawn') {
        a.status = 'withdrawn';
        changed = true;
        if (circuitBreakerTripped(v.live.effectiveWaitMin)) {
          this.lastAlertRo = `Siguranță: ${v.node.shortName} a trecut de 9,5 min · retras din campanie, locurile rămase redistribuite.`;
        }
      } else if (
        !shouldWithdraw &&
        a.status === 'withdrawn' &&
        v.live.effectiveWaitMin < 7 &&
        v.opStatus === 'open'
      ) {
        a.status = 'active';
        changed = true;
      }
    }
    if (changed) this.rebalanceActiveCampaign();

    // closed-loop discount every 10 ticks. Approved terms are fixed: the stepper only
    // sets the tier the NEXT proposal starts from (operator approves any change).
    if (this.tick % 10 === 0 && !this.skipping) {
      const windowMs = 10 * this.tickMs;
      this.claimTimesMs = this.claimTimesMs.filter((t) => nowMs - t < windowMs);
      const claimPace = this.claimTimesMs.length / (windowMs / 60_000);
      const used = c.allocations.reduce((s, a) => s + committed(a), 0);
      const remainingMin = Math.max(1, (c.expiresAtMs - nowMs) / 60_000);
      // Once the Origin line has cleared nobody needs moving: never push a deeper discount then
      const originWait = this.venues.get(c.originVenueId)?.live.effectiveWaitMin ?? 0;
      const neededPace = originWait < 5 ? 0 : Math.max(0, c.totalCap - used) / remainingMin;
      if (neededPace > 0) {
        const next = stepDiscount(this.stepper, claimPace, neededPace);
        if (next.tier !== this.stepper.tier) {
          const pct = discountPctForTier(next.tier);
          this.lastAlertRo = `Ritm revendicări ${round1(claimPace)}/min vs ${round1(neededPace)}/min necesar · următoarea propunere: −${pct}% (oferta aprobată rămâne −${c.discountPct}%)`;
        }
        this.stepper = next;
      }
    }

    if (c.allocations.every((a) => a.status === 'exhausted' || a.status === 'withdrawn')) {
      const anyLeft = c.allocations.some((a) => a.status !== 'withdrawn' && committed(a) < a.cap);
      if (!anyLeft) {
        c.status = 'exhausted';
        this.db.upsertCampaign(c);
      }
    }
  }

  /**
   * Simulated crowd (Modelled): once a Campaign is live, a share of the fans in the
   * Origin line take a Voucher, walk to the Target bar and Redeem it there. Real
   * phones keep PHONE_RESERVE_SLOTS free. These go through the same atomic Claim.
   */
  private crowdStep(dtMin: number): void {
    // due Redemptions first (walk + line at the Target bar)
    if (this.modelledRedeems.length) {
      const due = this.modelledRedeems.filter((r) => r.dueSimSec <= this.simSec);
      if (due.length) {
        this.modelledRedeems = this.modelledRedeems.filter((r) => r.dueSimSec > this.simSec);
        for (const r of due) {
          const v = this.vouchers.get(r.voucherId);
          if (v?.status !== 'claimed') continue;
          this.redeem({ voucherId: r.voucherId, venueId: r.venueId, method: 'ed25519_qr', offline: r.offline });
        }
      }
    }
    const c = this.activeCampaign;
    const originId = c && this.venues.has(c.originVenueId) ? c.originVenueId : ORIGIN_ID;
    const origin = this.venues.get(originId);
    if (!this.crowdUptake || !c || c.status !== 'active' || !origin) return;
    if (origin.live.effectiveWaitMin < 5) return;
    const used = c.allocations.reduce((s, a) => s + committed(a), 0);
    const room = c.totalCap - PHONE_RESERVE_SLOTS - used;
    if (room <= 0) return;
    // paced to ~Cap/12 per minute: the allocator's absorb factor assumes Claims trickle in
    this.uptakeCarry += Math.min(origin.trueQueue * CROWD_UPTAKE_PER_MIN, c.totalCap / 12) * dtMin;
    let n = Math.min(room, Math.floor(this.uptakeCarry));
    this.uptakeCarry -= Math.floor(this.uptakeCarry);
    for (; n > 0; n--) {
      const r = this.claimAs({ deviceId: `crowd-${this.tick.toString(36)}-${Math.floor(this.rand() * 1e9).toString(36)}` }, 'simulation');
      if (!r.ok || !r.voucher) break;
      if (this.rand() >= CROWD_REDEEM_SHARE) continue; // some never show up: they Expire and give the slot back
      const target = this.venues.get(r.voucher.venueId);
      const lineMin = target ? Math.max(0, target.live.effectiveWaitMin - counterMinOf(target.node)) : 2;
      this.modelledRedeems.push({
        voucherId: r.voucher.voucherId,
        venueId: r.voucher.venueId,
        dueSimSec: this.simSec + walkSecBetween(originId, r.voucher.venueId) + (lineMin + counterMinOf(target?.node)) * 60,
        offline: this.rand() < 0.25,
      });
    }
  }

  // ---------------- claims ----------------

  private eligibleAllocations(): CampaignAllocation[] {
    const c = this.activeCampaign;
    if (!c || c.status !== 'active') return [];
    return c.allocations
      .filter((a) => a.status === 'active' && committed(a) < a.cap && this.targetIsOpen(a.venueId))
      .sort((a, b) => {
        const ra = (a.cap - committed(a)) / Math.max(1, a.cap);
        const rb = (b.cap - committed(b)) / Math.max(1, b.cap);
        return rb - ra || (a.venueId < b.venueId ? -1 : 1);
      });
  }

  /** Sign and build a Voucher without touching state; `applyIssued` adds it after the write commits */
  private buildVoucher(
    c: VoucherCampaign,
    a: CampaignAllocation,
    deviceId: string,
    rally: { squadId: string; rallyId: string; rallySize: number } | undefined,
    nowMs: number,
    source: EventSource,
    expiresAtSec: number,
    taken: Set<string> = new Set(),
  ): IssuedVoucher {
    const sign = () =>
      this.crypto.signVoucher({
        venueId: a.venueId,
        campNum: c.campNum,
        discountPct: a.discountPct,
        expiresAtSec,
        isSquadRally: !!rally,
      });
    let signed = sign();
    const clash = () =>
      this.vouchers.has(signed.voucherId) || this.byShortCode.has(signed.shortCode) || this.externalShortCodeTaken(signed.shortCode) || taken.has(signed.voucherId) || taken.has(signed.shortCode);
    for (let i = 0; i < 4 && clash(); i++) {
      signed = sign();
    }
    taken.add(signed.voucherId);
    taken.add(signed.shortCode);
    const v: IssuedVoucher = {
      voucherId: signed.voucherId,
      campaignId: c.campaignId,
      campNum: c.campNum,
      venueId: a.venueId,
      venueIdx: signed.venueIdx,
      venueName: a.venueName,
      sponsorName: a.sponsorName,
      discountPct: a.discountPct,
      discountCapEur: a.discountCapEur,
      shortCode: signed.shortCode,
      qrPayload: signed.qrPayload,
      issuedAtMs: nowMs,
      expiresAtSec,
      partySize: 1,
      squadId: rally?.squadId,
      rallyId: rally?.rallyId,
      rallySize: rally?.rallySize,
      status: 'claimed',
      state: 'active',
      claimedByDeviceId: deviceId,
      source,
    };
    return v;
  }

  private indexDevice(v: IssuedVoucher): void {
    const id = v.claimedByDeviceId;
    if (!id) return;
    let set = this.vouchersByDevice.get(id);
    if (!set) this.vouchersByDevice.set(id, (set = new Set()));
    set.add(v.voucherId);
  }

  /** Every Voucher this device claimed (any status, incl. Squad Rally ones issued to it), newest first */
  vouchersForDevice(deviceId: string): IssuedVoucher[] {
    const ids = deviceId ? this.vouchersByDevice.get(deviceId) : undefined;
    if (!ids) return [];
    const out: IssuedVoucher[] = [];
    for (const id of ids) {
      const v = this.vouchers.get(id);
      if (v) out.push(v);
    }
    return out.sort((a, b) => b.issuedAtMs - a.issuedAtMs);
  }

  /**
   * The device's last verified place for a redemption deadline: a fresh poster scan,
   * self-confirm, POS tap or staff scan. A Voucher claim row, or none, gives null (unknown start).
   */
  verifiedZoneOf(deviceId: string, nowMs = this.now()): string | null {
    const last = this.lastCheckinByDevice.get(deviceId);
    if (!last || last.source === 'voucher_claim' || nowMs - last.atMs > VERIFIED_ORIGIN_MAX_AGE_MS) return null;
    return VENUE_BY_ID[last.zoneId] ? last.zoneId : null;
  }

  /** Where a claim starts: the verified place; modelled fans stand in the Origin queue */
  private claimOriginOf(deviceId: string, source: EventSource, nowMs: number): string | null {
    return this.verifiedZoneOf(deviceId, nowMs) ?? (source === 'simulation' ? ORIGIN_ID : null);
  }

  /** True if the store knows this device: it holds Vouchers, is a Squad member or has checked in */
  hasDevice(deviceId: string): boolean {
    if (!deviceId) return false;
    if (this.vouchersByDevice.get(deviceId)?.size) return true;
    if (this.lastCheckinByDevice.has(deviceId)) return true;
    for (const s of this.squads.values()) if (s.members.some((m) => m.memberId === deviceId)) return true;
    return false;
  }

  private applyIssued(v: IssuedVoucher, nowMs: number): void {
    this.vouchers.set(v.voucherId, v);
    this.byShortCode.set(v.shortCode, v.voucherId);
    this.indexDevice(v);
    this.ledger.set(this.heldEntry(v));
    // the fan leaves the Campaign's Origin queue and walks to the Target bar
    const fromId = this.campaignOf(v)?.originVenueId ?? ORIGIN_ID;
    const origin = this.venues.get(fromId);
    if (origin && origin.trueQueue >= 1) {
      origin.trueQueue -= 1;
      this.departures.set(fromId, (this.departures.get(fromId) ?? 0) + 1);
    }
    this.addWalker(this.venues.has(fromId) ? fromId : ORIGIN_ID, v.venueId);
    this.claimTimesMs.push(nowMs);
  }

  /**
   * One SQLite transaction for the Vouchers, their ledger holds, the Campaign counters,
   * the Squad and the idempotency result. Returns false (nothing persisted) on failure.
   */
  private commitClaim(
    c: VoucherCampaign,
    vouchers: IssuedVoucher[],
    result: ClaimResult,
    idemKey: string | null,
    squad: SquadGroup | null,
    nowMs: number,
  ): true | string {
    try {
      this.db.transaction(() => {
        // plan SQL: the slot and the budget hold must each update exactly one row
        this.plan.allocate(vouchers[0].venueId, this.minuteOf(c), vouchers.length);
        for (const v of vouchers) {
          this.db.upsertVoucher(v);
          const held = this.heldEntry(v);
          this.db.upsertLedger(held);
          this.ledgerEffect('hold', undefined, held, nowMs);
        }
        if (squad) {
          this.db.upsertSquad(squad);
          this.rewards.reserveRally(vouchers, nowMs);
        }
        this.db.upsertCampaign(c);
        if (idemKey) {
          this.db.putIdempotency(
            idemKey,
            JSON.stringify({ ok: result.ok, reason: result.reason, voucherIds: vouchers.map((v) => v.voucherId) }),
            nowMs,
          );
        }
      });
    } catch (e) {
      if (e instanceof LedgerConflict) {
        return e.reason === 'budget' ? 'BUDGET_EXHAUSTED' : e.reason === 'paused' ? 'VENUE_PAUSED' : vouchers.length > 1 ? 'NOT_ENOUGH_SEATS' : 'SOLD_OUT';
      }
      return 'STORE_UNAVAILABLE';
    }
    for (const v of vouchers) this.applyIssued(v, nowMs);
    return true;
  }

  /** Atomic Claim: Cap check, sponsor headroom and increment happen in one synchronous block + one transaction */
  claim(req: ClaimRequest): ClaimResult {
    return this.claimAs(req, 'observed');
  }

  /** Fan demo seed (server/fan-demo.ts): a simulated pass on the live Campaign, never counted as observed. */
  claimDemoPass(deviceId: string, skipCampaignId?: string): { campaignId: string; result: ClaimResult } | null {
    const c = this.activeCampaign;
    if (!c || c.status !== 'active' || c.expiresAtMs <= this.now() || c.campaignId === skipCampaignId) return null;
    // demo passes never eat the last quarter of the Cap: every new browser gets one, real fans must still find room
    const used = c.allocations.reduce((sum, a) => sum + committed(a), 0);
    if (c.totalCap - used <= Math.max(PHONE_RESERVE_SLOTS, Math.ceil(c.totalCap / 4))) return null;
    return { campaignId: c.campaignId, result: this.claimAs({ deviceId }, 'simulation') };
  }

  squadOf(deviceId: string): SquadGroup | undefined {
    return [...this.squads.values()].find((s) => s.members.some((m) => m.memberId === deviceId));
  }

  private claimAs(req: ClaimRequest, source: EventSource): ClaimResult {
    const nowMs = this.now();
    // scoped by device so one client's key never replays another client's Voucher
    const idemKey = req.idempotencyKey ? `${req.deviceId ?? ''}\u001f${req.idempotencyKey}` : null;
    if (idemKey) {
      const prev = this.idempotency.get(idemKey);
      if (prev) return prev;
    }
    const remember = (r: ClaimResult) => {
      if (idemKey) {
        this.idempotency.set(idemKey, r);
        if (this.idempotency.size > 5000) {
          const first = this.idempotency.keys().next().value;
          if (first !== undefined) this.idempotency.delete(first);
        }
      }
      return r;
    };
    if (!req.deviceId) return { ok: false, reason: 'MISSING_DEVICE' };
    if (req.squadId) this.ensureDemoCampaign(req.squadId, req.deviceId);
    const c = this.activeCampaign;
    if (!c || c.status !== 'active' || c.expiresAtMs <= nowMs) return remember({ ok: false, reason: 'NO_ACTIVE_CAMPAIGN' });
    // 18+ at alcohol venues: a 16-17 fan keeps free directions but gets no bar voucher (not remembered: the band may change)
    const minor = isMinorForAlcohol(req.ageBand);
    if (minor && (req.venueId ? servesAlcohol(req.venueId) : c.allocations.every((a) => servesAlcohol(a.venueId)))) {
      return { ok: false, reason: 'AGE_GATE_18' };
    }

    if (req.squadId) {
      const r = this.claimRally(c, req, nowMs, source, idemKey);
      // transient refusals are not replayed: a retry after consent / roster / redemption must be re-checked
      return r.reason === 'STORE_UNAVAILABLE' || r.reason === 'CONSENT_REQUIRED' || r.reason === 'MEMBER_HAS_PASS' ? r : remember(r);
    }

    // one live Voucher per device per Campaign, solo or Squad Rally: a retry gets the original back
    const held = this.liveHold(c, req.deviceId, nowMs);
    if (held) return remember({ ok: true, voucher: held, reason: 'ALREADY_CLAIMED' });
    // one active pass per fan across offers (other Campaigns, flash passes); ends at redemption or expiry
    const other = this.activePassFor(req.deviceId, source);
    if (other) return { ok: false, reason: 'ACTIVE_PASS', activePass: other };

    const open = this.eligibleAllocations().filter((x) => !minor || !servesAlcohol(x.venueId));
    const eligible = open.filter((x) => this.hasHeadroom(x, 1, source));
    let a = req.venueId ? eligible.find((x) => x.venueId === req.venueId) : undefined;
    if (!a) a = eligible[0];
    if (!a) return remember({ ok: false, reason: open.length ? 'BUDGET_EXHAUSTED' : 'SOLD_OUT' });
    if (committed(a) + 1 > a.cap) return remember({ ok: false, reason: 'SOLD_OUT' });
    // deadline from the walk to the bar actually issued (spillover included), see redemption-window.ts
    const allowance = redeemAllowance(this.claimOriginOf(req.deviceId, source, nowMs), a.venueId);
    if (!allowance) return remember({ ok: false, reason: 'SOLD_OUT' });
    const expiresAtSec = redeemExpiresAtSec(nowMs, allowance)!;
    const prev = { claimed: a.claimed, status: a.status };
    a.claimed += 1;
    if (committed(a) >= a.cap) a.status = 'exhausted';
    const voucher = this.buildVoucher(c, a, req.deviceId, undefined, nowMs, source, expiresAtSec);
    const result: ClaimResult = { ok: true, voucher, reason: req.venueId && req.venueId !== a.venueId ? 'SPILLOVER' : undefined };
    const committedOk = this.commitClaim(c, [voucher], result, idemKey, null, nowMs);
    if (committedOk !== true) {
      a.claimed = prev.claimed;
      a.status = prev.status;
      return { ok: false, reason: committedOk }; // not remembered: the client may retry
    }
    return remember(result);
  }

  /**
   * Squad Rally: one Voucher per Squad member, all at the same Target bar, in
   * one synchronous block (all-or-nothing). If the preferred bar lacks seats
   * it spills over to the next open bar that has a slot for every member.
   */
  private claimRally(
    c: VoucherCampaign,
    req: ClaimRequest,
    nowMs: number,
    source: EventSource,
    idemKey: string | null,
  ): ClaimResult {
    const squad = this.squads.get(req.squadId!);
    if (!squad) return { ok: false, reason: 'SQUAD_NOT_FOUND' };
    if (!squad.members.some((m) => m.memberId === req.deviceId)) return { ok: false, reason: 'NOT_A_MEMBER' };
    if (squad.activeRally) {
      const existing = [...this.vouchers.values()].filter(
        (v) => v.squadId === squad.squadId && v.status === 'claimed' && v.campaignId === c.campaignId,
      );
      if (existing.length) {
        existing.sort((x, y) => (x.claimedByDeviceId === req.deviceId ? -1 : y.claimedByDeviceId === req.deviceId ? 1 : 0));
        return { ok: true, reason: 'RALLY_ACTIVE', voucher: existing[0], vouchers: existing };
      }
    }
    const members = squad.members.slice(0, SQUAD_MAX);
    const k = members.length;
    // a real multi-member Squad claims only the bar every member agreed to, while that quote is live
    const exact = !!req.requireConsent && k >= 2;
    if (exact && (!req.venueId || !this.rallyConsent.ready(squad, c, req.venueId, nowMs))) {
      return { ok: false, reason: 'CONSENT_REQUIRED' };
    }
    // one active pass per fan: no member may already hold a pass from any offer, or nobody is issued one
    // (the demo conductor re-runs its own Squad; a simulated demo pass never blocks a real Squad Rally)
    if (source !== 'simulation' && members.some((m) => {
      const h = this.activePassFor(m.memberId, source);
      return !!h && sourceOfVoucher(h) === 'observed';
    })) {
      return { ok: false, reason: 'MEMBER_HAS_PASS' };
    }
    const minor = isMinorForAlcohol(req.ageBand);
    const eligible = this.eligibleAllocations().filter((x) => (!exact || x.venueId === req.venueId) && (!minor || !servesAlcohol(x.venueId))).sort((x, y) => {
      if (req.venueId) {
        if (x.venueId === req.venueId) return -1;
        if (y.venueId === req.venueId) return 1;
      }
      const wx = this.venues.get(x.venueId)?.live.effectiveWaitMin ?? 99;
      const wy = this.venues.get(y.venueId)?.live.effectiveWaitMin ?? 99;
      return wx - wy;
    });
    const seated = eligible.filter((x) => x.cap - committed(x) >= k);
    const a = seated.find((x) => this.hasHeadroom(x, k, source));
    if (!a) return { ok: false, reason: seated.length ? 'BUDGET_EXHAUSTED' : 'NOT_ENOUGH_SEATS' };
    // Keep individual start zones private. A suggested meeting time does not extend QR validity.
    const slowest = exact ? this.rallyConsent.view(squad, req.deviceId, c, nowMs).slowestWalkMin : null;
    if (exact && slowest == null) return { ok: false, reason: 'WALK_TOO_LONG' };
    // One expiry for the whole group: the slowest member's walk to the bar actually issued + the buffer.
    // Consented rallies use the confirmed start zones; others each member's verified place (unknown = farthest start).
    const allowances = exact
      ? [{ basis: 'routed' as const, walkSec: slowest! * 60, bufferSec: REDEEM_BUFFER_SEC, allowanceSec: slowest! * 60 + REDEEM_BUFFER_SEC }]
      : members.map((m) => redeemAllowance(this.claimOriginOf(m.memberId, source, nowMs), a.venueId));
    if (allowances.some((x) => !x)) return { ok: false, reason: 'WALK_TOO_LONG' };
    const groupAllowance = allowances.reduce((x, y) => (y!.allowanceSec > x!.allowanceSec ? y : x))!;
    const expiresAtSec = redeemExpiresAtSec(nowMs, groupAllowance)!;
    const startMs = nowMs + (slowest ?? 0) * 60_000;
    const endMs = Math.min(startMs + 3 * 60_000, expiresAtSec * 1000);
    if (exact && startMs >= endMs) return { ok: false, reason: 'WALK_TOO_LONG' };
    const prev = { claimed: a.claimed, status: a.status, rally: squad.activeRally };
    a.claimed += k;
    if (committed(a) >= a.cap) a.status = 'exhausted';
    const rally = { squadId: squad.squadId, rallyId: `rally-${squad.squadId}-${nowMs.toString(36)}`, rallySize: k };
    const taken = new Set<string>();
    const vouchers = members.map((m) => this.buildVoucher(c, a, m.memberId, rally, nowMs, source, expiresAtSec, taken));
    if (exact) for (const voucher of vouchers) voucher.rallyArrival = { startMs, endMs };
    // initiator's Voucher first
    vouchers.sort((x, y) => (x.claimedByDeviceId === req.deviceId ? -1 : y.claimedByDeviceId === req.deviceId ? 1 : 0));
    squad.activeRally = {
      rallyId: rally.rallyId,
      targetVenueId: a.venueId,
      targetVenueName: a.venueName,
      seatsReserved: k,
      discountPct: a.discountPct,
      sponsorName: a.sponsorName,
      expiresAtSec: vouchers[0].expiresAtSec,
      initiatedBy: squad.members.find((m) => m.memberId === req.deviceId)?.displayName ?? 'Squad',
    };
    const result: ClaimResult = {
      ok: true,
      voucher: vouchers[0],
      vouchers,
      reason: req.venueId && req.venueId !== a.venueId ? 'SPILLOVER' : undefined,
    };
    // all members' Vouchers, the Squad and the counters commit together or not at all
    const committedOk = this.commitClaim(c, vouchers, result, idemKey, squad, nowMs);
    if (committedOk !== true) {
      a.claimed = prev.claimed;
      a.status = prev.status;
      squad.activeRally = prev.rally;
      return { ok: false, reason: committedOk };
    }
    this.rallyConsent.clear(squad.squadId);
    return result;
  }

  /** This fan's live (claimed, unexpired) Voucher in the Campaign, solo or Squad, if any */
  private liveHold(c: VoucherCampaign, deviceId: string, nowMs: number): IssuedVoucher | undefined {
    return this.vouchersForDevice(deviceId).find((v) => v.campaignId === c.campaignId && isActivePass(v, nowMs));
  }

  // ---------------- squad rally consent ----------------

  private rallySquad(squadId: string): SquadGroup {
    return this.squads.get(squadId) ?? ({ squadId, members: [] } as unknown as SquadGroup);
  }

  rallyView(fanId: string, squadId: string): RallyView {
    this.ensureDemoCampaign(squadId, fanId);
    return this.rallyConsent.view(this.rallySquad(squadId), fanId, this.activeCampaign, this.now());
  }

  rallyConfirm(fanId: string, squadId: string, params: { venueId: string; fromZoneId?: string; quoteId?: string; vote?: boolean }): RallyView {
    this.ensureDemoCampaign(squadId, fanId);
    const squad = this.rallySquad(squadId);
    const nowMs = this.now();
    const v = this.rallyConsent.confirm(squad, fanId, this.activeCampaign, params, nowMs);
    // a voting invite: mock friends wait for the fan's ballot (rallyVote)
    if (!v.ok || !v.quoteId || isDemoFriend(fanId) || v.state === 'voting') return v;
    // mock friends agree to whatever bar the real fan picked
    const friends = squad.members.filter((m) => isDemoFriend(m.memberId));
    if (!friends.length) return v;
    for (const m of friends) {
      this.rallyConsent.confirm(squad, m.memberId, this.activeCampaign, {
        venueId: params.venueId,
        fromZoneId: m.lastZoneId || undefined,
        quoteId: v.quoteId,
      }, nowMs);
    }
    return this.rallyConsent.view(squad, fanId, this.activeCampaign, nowMs);
  }

  /**
   * Demo: add three mock friends to the caller's Squad (two with a recent zone, one not sharing)
   * and make sure a Campaign runs so the group voucher works. Their IDs start with `demo-`, so
   * their passes count as simulation, never as observed demand or revenue.
   */
  addDemoFriends(fanId: string, squadId: string): { ok: boolean; error?: string; added?: number } {
    const squad = this.squads.get(squadId);
    if (!squad || !squad.members.some((m) => m.memberId === fanId)) return { ok: false, error: 'NOT_A_MEMBER' };
    const nowMs = this.now();
    let added = 0;
    DEMO_FRIENDS.forEach(([name, zoneId, minAgo], i) => {
      const id = `${DEMO_FRIEND_PREFIX}${squadId}-${i}`;
      if (squad.members.some((m) => m.memberId === id) || squad.members.length >= SQUAD_MAX) return;
      const m = this.makeMember(id, name, squad.members.length);
      const zone = zoneId ? VENUE_BY_ID[zoneId] : undefined;
      if (zone) {
        m.lastZoneId = zone.id;
        m.lastZoneName = zone.shortName;
        m.checkedInAtMs = nowMs - minAgo * 60_000;
      }
      squad.members.push(m);
      added++;
    });
    if (added) {
      this.rallyConsent.clear(squadId);
      try {
        this.db.upsertSquad(squad);
      } catch {
        // memory stays authoritative
      }
    }
    this.ensureDemoCampaign(squadId);
    return { ok: true, added };
  }

  /** A Squad with mock friends is a demo Squad: keep a Campaign running for it (only a member's request counts). */
  private ensureDemoCampaign(squadId: string, fanId?: string): void {
    const squad = this.squads.get(squadId);
    if (!squad || !squad.members.some((m) => isDemoFriend(m.memberId))) return;
    if (fanId !== undefined && !squad.members.some((m) => m.memberId === fanId)) return;
    const c = this.activeCampaign;
    if (c && c.status === 'active' && c.expiresAtMs > this.now()) return;
    if (c && c.status === 'active') {
      c.status = 'expired';
      this.db.upsertCampaign(c);
    }
    this.approveCampaign(SURGE_DEMO_CAP);
  }

  /** One ballot on a voting invite (#23); a preference only, it never claims or spends a voucher. */
  rallyVote(fanId: string, squadId: string, params: { quoteId: string; venueId: string }): RallyView {
    const squad = this.rallySquad(squadId);
    const nowMs = this.now();
    const v = this.rallyConsent.vote(squad, fanId, this.activeCampaign, params, nowMs);
    if (!v.ok || isDemoFriend(fanId)) return v;
    // mock friends vote the way the real fan did
    for (const m of squad.members.filter((x) => isDemoFriend(x.memberId))) {
      this.rallyConsent.vote(squad, m.memberId, this.activeCampaign, params, nowMs);
    }
    return this.rallyConsent.view(squad, fanId, this.activeCampaign, nowMs);
  }

  rallyWithdraw(fanId: string, squadId: string): RallyView {
    return this.rallyConsent.withdraw(this.rallySquad(squadId), fanId, this.activeCampaign, this.now());
  }

  // ---------------- redemption ----------------

  /** Counts one short-code lookup at a bar; false once it passes the per-minute limit. */
  shortCodeAllowed(venueId: string, nowMs: number = this.now()): boolean {
    const arr = (this.shortCodeLookups.get(venueId) ?? []).filter((t) => nowMs - t < 60_000);
    if (arr.length >= SHORTCODE_LOOKUPS_PER_MIN) {
      this.shortCodeLookups.set(venueId, arr);
      return false;
    }
    arr.push(nowMs);
    this.shortCodeLookups.set(venueId, arr);
    return true;
  }

  /** `shortCodeCounted`: the caller already counted this short-code lookup against the limit. */
  /**
   * Arrival pause (#21): one GPS fix from the pass owner. The fix is judged against the
   * pass's own redemption point and dropped; only pause intervals are kept on the pass.
   */
  reportArrival(
    fanId: string,
    voucherId: string,
    fix: GeoFix,
  ): (ArrivalResult & { arrivalPause?: IssuedVoucher['arrivalPause']; expiresAtSec?: number }) | { ok: false; error: 'NOT_FOUND' } {
    const v = this.vouchers.get(voucherId.toLowerCase());
    if (!v || v.claimedByDeviceId !== fanId) return { ok: false, error: 'NOT_FOUND' };
    const r = applyFix(v, fix, this.now());
    if (r.ok) {
      try {
        this.db.upsertVoucher(v);
      } catch {
        // Kept in memory; a restart falls back to the issued (shorter) expiry, never a longer one.
      }
      return { ...r, arrivalPause: v.arrivalPause, expiresAtSec: v.expiresAtSec };
    }
    return r;
  }

  redeem(req: RedeemRequest, opts: { shortCodeCounted?: boolean } = {}): RedeemResult {
    const nowMs = this.now();
    const reject = (error: string, voucher?: IssuedVoucher): RedeemResult => ({
      ok: false,
      error,
      voucher,
      outcome: error === 'RATE_LIMITED' ? 'retry' : 'rejected',
    });
    if (!req.venueId) return reject('MISSING_VENUE');
    let voucherId = req.voucherId?.toLowerCase();

    if (req.qrPayload) {
      const ver = verifyVoucherOffline(req.qrPayload, req.venueId, this.crypto.publicKeyHex, Math.floor(nowMs / 1000) + 86_400);
      if (!ver.valid && ver.code !== 'EXPIRED') return reject(ver.code);
      voucherId = ver.payload?.voucherId ?? voucherId;
    }
    if (!voucherId && req.shortCode) {
      if (!opts.shortCodeCounted && !this.shortCodeAllowed(req.venueId, nowMs)) return reject('RATE_LIMITED');
      const norm = normalizeShortCode(req.shortCode);
      voucherId = norm ? this.byShortCode.get(norm) : undefined;
      if (!voucherId) return reject('NOT_FOUND');
    }
    if (!voucherId) return reject('MISSING_VOUCHER');
    const v = this.vouchers.get(voucherId);
    if (!v) return reject('NOT_FOUND');
    if (v.venueId !== req.venueId) return reject('WRONG_VENUE', v);
    syncPausedExpiry(v, nowMs);

    // Bind evidence to the verified pass. A second phone can scan at exactly the same instant.
    const receipt = req.receipt && { ...req.receipt, voucherId: v.voucherId, venueId: v.venueId };
    if (v.status === 'redeemed' || this.redeemedIds.has(v.voucherId)) {
      const verdict = receipt ? this.receipts.classify(receipt) : 'legacy';
      if (verdict === 'conflict') {
        if (receipt) this.receipts.recordConflict({ ...receipt, shortCode: v.shortCode }, nowMs);
        return { ok: false, error: 'ALREADY_REDEEMED', status: 'conflict', outcome: 'rejected', voucher: v };
      }
      return { ok: true, duplicate: true, voucher: v, outcome: 'duplicate',
        status: verdict === 'duplicate' ? 'duplicate' : undefined,
        review: this.ledger.get(v.voucherId)?.review ?? undefined };
    }
    // Staff may reconnect late. Reject implausible clocks instead of accepting arbitrary backdating.
    const scanned = req.redeemedAtMs ?? req.clientTsMs ?? nowMs;
    if (!Number.isFinite(scanned) || scanned < v.issuedAtMs - 30_000 || scanned > nowMs + 120_000) {
      return reject('BAD_SCAN_TIME');
    }
    if (nowMs > v.expiresAtSec * 1000 + 45 * 60_000) return reject('SYNC_WINDOW_CLOSED');
    const redeemedAtMs = Math.max(v.issuedAtMs, Math.min(nowMs, scanned));
    const alloc = this.allocFor(v.campaignId, v.venueId);
    // a Voucher shown before it expired counts even if the till synced later (grace 30 s)
    if (redeemedAtMs > v.expiresAtSec * 1000 + 30_000) {
      if (v.status === 'claimed') {
        setVoucherStatus(v, 'expired');
        if (alloc) alloc.claimed = Math.max(0, alloc.claimed - 1);
        this.persistExpired([v], nowMs);
      }
      return reject('EXPIRED', v);
    }

    // Capacity. Claimed -> Redeemed moves the slot from `claimed` to `redeemed`. An Expired
    // Voucher synced late already gave its slot back (it may have been reused): it takes free
    // headroom at its bar, else borrows one unit of Cap from a sibling bar (total unchanged),
    // else it is honoured but flagged OVER_CAP and kept out of the Cap counters.
    const camp = alloc ? this.activeCampaign : null;
    const capBefore = camp?.allocations.map((x) => ({ x, cap: x.cap, claimed: x.claimed, redeemed: x.redeemed, status: x.status })) ?? [];
    let review: RedeemReview | null = null;
    if (alloc && camp) {
      if (v.status === 'claimed') {
        alloc.claimed = Math.max(0, alloc.claimed - 1);
        alloc.redeemed += 1;
      } else if (committed(alloc) < alloc.cap) {
        alloc.redeemed += 1;
      } else {
        const donor = camp.allocations.find((x) => x !== alloc && committed(x) < x.cap);
        if (donor) {
          donor.cap -= 1;
          if (donor.status === 'active' && committed(donor) >= donor.cap) donor.status = 'exhausted';
          alloc.cap += 1;
          alloc.redeemed += 1;
        } else {
          review = 'OVER_CAP';
        }
      }
      if (alloc.status === 'active' && committed(alloc) >= alloc.cap) alloc.status = 'exhausted';
    }

    // Money: release the hold and settle; a late sync without a hold must fit the observed budget
    const prevEntry = this.ledger.get(v.voucherId);
    const entry = this.settledEntry(v, null);
    if (entry.source === 'observed' && entry.settledCents > this.sponsorAvailableCents(v.sponsorName) + (prevEntry?.heldCents ?? 0)) {
      review ??= 'OVER_BUDGET';
    }
    entry.review = review;
    // A provisional scan can require review. Never charge the sponsor for it automatically.
    if (review) entry.settledCents = 0;

    const before = { status: v.status, redeemedVia: v.redeemedVia, state: v.state, redeemedAtMs: v.redeemedAtMs };
    const offline = !!req.offline || (req.redeemedAtMs !== undefined && nowMs - req.redeemedAtMs > 5_000);
    setVoucherStatus(v, 'redeemed', offline ? 'offline' : 'online');
    v.redeemedAtMs = redeemedAtMs;
    try {
      this.db.transaction(() => {
        this.db.upsertVoucher(v);
        this.db.insertRedemption({
          voucherId: v.voucherId,
          venueId: v.venueId,
          method: req.method ?? (req.shortCode ? 'short_code' : 'ed25519_qr'),
          offline,
          redeemedAtMs,
          syncedAtMs: nowMs,
          review,
        });
        if (receipt) this.receipts.record(receipt, nowMs);
        this.db.upsertLedger(entry);
        // a late scan without free capacity takes back its place only if one is left; review = no debit
        const camp = this.campaignOf(v);
        if (camp && !review && before.status !== 'claimed') {
          this.syncSlots(camp);
          try {
            this.plan.allocate(v.venueId, this.minuteOf(camp), 1);
          } catch {
            // the in-memory cap logic already decided; the slot stays at capacity
          }
        }
        if (review) {
          this.ledgerEffect('conflict', prevEntry, entry, nowMs);
          if (prevEntry?.heldCents) this.ledgerEffect('release', prevEntry, { ...entry, heldCents: 0, settledCents: prevEntry.settledCents }, nowMs);
        } else {
          this.ledgerEffect('redeem', prevEntry, entry, nowMs);
        }
        if (v.rallyId && !review && entry.source === 'observed') {
          this.rewards.recordRallyScan(v.voucherId, redeemedAtMs, nowMs);
        }
        if (this.activeCampaign) this.db.upsertCampaign(this.activeCampaign);
      });
    } catch {
      Object.assign(v, before);
      for (const b of capBefore) Object.assign(b.x, { cap: b.cap, claimed: b.claimed, redeemed: b.redeemed, status: b.status });
      return { ok: false, error: 'STORE_UNAVAILABLE', voucher: v, outcome: 'retry' };
    }
    this.redeemedIds.add(v.voucherId);
    this.ledger.set(entry);

    // FLIK sample: claim->redeem minus walking time = queue wait at the Target bar
    const venue = this.venues.get(v.venueId);
    if (venue && entry.source !== 'staff-demo') {
      const sample = (redeemedAtMs - v.issuedAtMs) / 60_000 * this.simSpeed - walkMinBetween(ORIGIN_ID, v.venueId);
      if (sample >= 0 && sample < 45) {
        venue.flikBuffer.push(sample);
        venue.flikTotal += 1;
      }
    }
    return { ok: true, voucher: v, outcome: review ? 'review' : 'accepted', review: review ?? undefined };
  }

  redeemBatch(items: RedeemRequest[]): { ok: boolean; results: RedeemResult[] } {
    const results = items.map((i) => this.redeem(i));
    return { ok: true, results };
  }

  // ---------------- signing helpers for the UI (secrets stay here) ----------------

  get publicKeyHex(): string {
    return this.crypto.publicKeyHex;
  }

  /** Signed `/z/<zone>?p=<poster>&s=<sig>` link, as printed on a Zone poster (demo "Scanează QR") */
  posterLink(zoneId: string, posterId = 'poster-demo'): { ok: boolean; error?: string; zoneId?: string; posterId?: string; sig?: string; path?: string } {
    if (!VENUE_BY_ID[zoneId]) return { ok: false, error: 'UNKNOWN_ZONE' };
    const pid = (posterId || 'poster-demo').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'poster-demo';
    const sig = this.crypto.signPoster(zoneId, pid);
    return { ok: true, zoneId, posterId: pid, sig, path: `/z/${encodeURIComponent(zoneId)}?p=${encodeURIComponent(pid)}&s=${sig}` };
  }

  verifyPoster(zoneId: string, posterId: string, sig: string): boolean {
    return this.crypto.verifyPoster(zoneId, posterId, sig);
  }

  /**
   * /staff demo panel: a dedicated test pass for this bar,
   * the same token with a broken signature, and a valid token for another bar.
   * Demo Vouchers use campaignId 'staff-demo' and stay out of the KPIs.
   */
  demoTokens(venueId: string): {
    ok: boolean;
    error?: string;
    venueId?: string;
    publicKeyHex?: string;
    valid?: { voucherId: string; qrPayload: string; shortCode: string; expiresAtSec: number; discountPct: number; isLiveVoucher: boolean };
    tampered?: { qrPayload: string };
    wrongBar?: { qrPayload: string; shortCode: string; venueId: string };
  } {
    const node = VENUE_BY_ID[venueId];
    if (!node || node.kind !== 'bar') return { ok: false, error: 'UNKNOWN_VENUE' };
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const c = this.activeCampaign;
    const alloc = c?.allocations.find((a) => a.venueId === venueId);
    const discountPct = alloc?.discountPct ?? discountPctForTier(this.stepper.tier);
    const live = [...this.vouchers.values()].find(
      (v) => v.campaignId === STAFF_DEMO_CAMPAIGN_ID && v.venueId === venueId && v.status === 'claimed' && v.expiresAtSec > nowSec + 60,
    );
    let valid: NonNullable<ReturnType<RadarStore['demoTokens']>['valid']>;
    if (live) {
      valid = { voucherId: live.voucherId, qrPayload: live.qrPayload, shortCode: live.shortCode, expiresAtSec: live.expiresAtSec, discountPct: live.discountPct, isLiveVoucher: false };
    } else {
      const expiresAtSec = nowSec + VOUCHER_TTL_SEC;
      const signed = this.crypto.signVoucher({ venueId, campNum: 0, discountPct, expiresAtSec, isSquadRally: false });
      const sponsorName = alloc?.sponsorName ?? node.sponsorAffinity ?? ORGANIZER_FUNDER;
      const v: IssuedVoucher = {
        voucherId: signed.voucherId,
        campaignId: STAFF_DEMO_CAMPAIGN_ID,
        campNum: 0,
        venueId,
        venueIdx: signed.venueIdx,
        venueName: node.name,
        sponsorName,
        discountPct,
        discountCapEur: alloc?.discountCapEur ?? this.economicsParams().discountCap,
        shortCode: signed.shortCode,
        qrPayload: signed.qrPayload,
        issuedAtMs: nowMs,
        expiresAtSec,
        partySize: 1,
        status: 'claimed',
        state: 'active',
        claimedByDeviceId: 'staff-demo',
        source: 'staff-demo',
      };
      this.vouchers.set(v.voucherId, v);
      this.byShortCode.set(v.shortCode, v.voucherId);
      this.indexDevice(v);
      this.db.upsertVoucher(v);
      valid = { voucherId: v.voucherId, qrPayload: v.qrPayload, shortCode: v.shortCode, expiresAtSec, discountPct, isLiveVoucher: false };
    }
    const otherId = TARGET_BAR_IDS.find((id) => id !== venueId) ?? 'sunset-bar';
    const other = this.crypto.signVoucher({ venueId: otherId, campNum: c?.campNum ?? 0, discountPct, expiresAtSec: nowSec + VOUCHER_TTL_SEC, isSquadRally: false });
    return {
      ok: true,
      venueId,
      publicKeyHex: this.crypto.publicKeyHex,
      valid,
      tampered: { qrPayload: tamperToken(valid.qrPayload) },
      wrongBar: { qrPayload: other.qrPayload, shortCode: other.shortCode, venueId: otherId },
    };
  }

  // ---------------- staff ----------------

  /**
   * Staff/Ops status change. `opStatus` undefined keeps the current one (a wait-band tap).
   * `pause.minutes` sets or changes the staff pause length (paused_manual only). `ifOpStatus` /
   * `ifPauseStartedAtMs` reject a change made from a stale view with PAUSE_CHANGED, so an old
   * tap or timer never reopens or reshapes a newer pause, a POS fault, an ice pause or a close.
   */
  setVenueStatus(
    venueId: string,
    opStatusIn: VenueOperationalStatus | undefined,
    staffOverride?: StaffOverrideBand,
    pause?: { minutes?: number; ifOpStatus?: VenueOperationalStatus; ifPauseStartedAtMs?: number | null },
  ): { ok: boolean; error?: string } {
    const v = this.venues.get(venueId);
    if (!v) return { ok: false, error: 'UNKNOWN_VENUE' };
    const nowMs = this.now();
    const cur = v.opStatus === 'paused_manual' ? (v.live.manualPause ?? null) : null;
    if (pause?.ifOpStatus !== undefined && pause.ifOpStatus !== v.opStatus) return { ok: false, error: 'PAUSE_CHANGED' };
    if (pause?.ifPauseStartedAtMs !== undefined && pause.ifPauseStartedAtMs !== (cur?.startedAtMs ?? null)) {
      return { ok: false, error: 'PAUSE_CHANGED' };
    }
    const opStatus = opStatusIn ?? v.opStatus;
    if (pause?.minutes !== undefined && (opStatus !== 'paused_manual' || !isValidPauseMin(pause.minutes))) {
      return { ok: false, error: 'INVALID_PAUSE_DURATION' };
    }
    const manualPause: ManualPause | null =
      opStatus !== 'paused_manual' ? null : pause?.minutes !== undefined ? choosePause(cur, pause.minutes, nowMs) : cur;
    try {
      this.db.upsertVenueStatus({
        venueId,
        opStatus,
        staffOverride: staffOverride ?? v.staffOverride,
        updatedAtMs: nowMs,
        pauseStartedAtMs: manualPause?.startedAtMs ?? null,
        pauseUntilMs: manualPause?.untilMs ?? null,
      });
    } catch {
      return { ok: false, error: 'STORE_UNAVAILABLE' };
    }
    v.live.manualPause = manualPause;
    v.opStatus = opStatus;
    v.health = applyStaffStatus(
      v.health,
      opStatus === 'closed' ? 'closed' : opStatus === 'open' ? 'open' : 'paused',
      nowMs,
      opStatus,
    );
    if (staffOverride) v.staffOverride = staffOverride;
    v.live.opStatus = opStatus;
    v.live.healthStatus = this.healthOf(v, nowMs);
    v.live.staffOverride = v.staffOverride;
    if (opStatus !== 'open') v.live.severity = 'paused';
    // kill switch: withdraw immediately and re-run the allocator now, not at the next tick
    const c = this.activeCampaign;
    if (c && c.status === 'active') {
      const a = c.allocations.find((x) => x.venueId === venueId);
      if (a) {
        a.status = opStatus === 'open' ? (committed(a) >= a.cap ? 'exhausted' : 'active') : 'withdrawn';
        this.rebalanceActiveCampaign();
      }
    }
    this.syncSlots(this.activeCampaign);
    this.planRevision++;
    if (opStatus === 'closed') this.lastAlertRo = `${v.node.shortName} închis de staff.`;
    else if (opStatus !== 'open') {
      const why = opStatus === 'paused_pos' ? 'POS căzut' : opStatus === 'paused_ice' ? 'fără gheață' : 'pauză manuală';
      this.lastAlertRo = `${v.node.shortName} pus pe pauză de staff (${why}).`;
    }
    return { ok: true };
  }

  listScanConflicts(): ScanConflictItem[] {
    return this.receipts.listConflicts();
  }

  resolveScanConflict(id: string, resolution: ScanConflictResolution): boolean {
    return this.receipts.resolveConflict(id, resolution, this.now());
  }

  /** Live feed: ingest real POS / completed-order telemetry without ever reopening a paused or closed venue. */
  ingestTerminalFeed(input: {
    venueId: string;
    completedOrdersPerMin?: number;
    posStatus?: 'ok' | 'fault';
    observedAtMs?: number;
  }): { ok: boolean; error?: string; healthStatus?: VenueHealthStatus } {
    const v = this.venues.get(input.venueId);
    if (!v || v.node.kind !== 'bar') return { ok: false, error: 'UNKNOWN_VENUE' };
    const nowMs = this.now();
    // A till with a fast clock must not push the venue's last-seen time into the future (it would never go stale).
    const atMs =
      typeof input.observedAtMs === 'number' && Number.isFinite(input.observedAtMs)
        ? Math.min(input.observedAtMs, nowMs + 5_000)
        : nowMs;
    const fault = input.posStatus === 'fault';
    v.health = applySensorPacket(
      v.health,
      { observedAtMs: atMs, posOk: input.posStatus === 'ok', suspectedFault: fault, hasTelemetry: true },
      nowMs,
    );
    const status = evaluateVenueHealth(v.health, nowMs);
    v.live.healthStatus = status;
    // Never overwrite a manually paused or closed bar from a sensor packet
    if (v.opStatus === 'open') {
      if (typeof input.completedOrdersPerMin === 'number' && Number.isFinite(input.completedOrdersPerMin) && input.completedOrdersPerMin >= 0) {
        const clamped = Math.min(60, input.completedOrdersPerMin);
        v.lastTaps = clamped;
        v.live.posTapsPerMin = round1(clamped);
        v.est.tapsEma = clamped;
        if (clamped > 0 && v.node.serviceRatePerMin > 0) {
          v.est.eta = Math.max(0.4, Math.min(1.25, clamped / v.node.serviceRatePerMin));
        }
      }
      if (fault) {
        v.posOutage = true;
        v.est.outageProb = Math.max(v.est.outageProb, 0.85);
        v.live.outageProb = v.est.outageProb;
        v.live.severity = 'outage';
      } else if (input.posStatus === 'ok' && status === 'open') {
        v.posOutage = false;
        v.est.outageProb = Math.min(v.est.outageProb, 0.1);
        v.live.outageProb = v.est.outageProb;
      }
    }
    this.planRevision++;
    this.runTwin();
    this.emit({ type: 'SNAPSHOT', state: this.snapshot() });
    return { ok: true, healthStatus: status };
  }

  // ---------------- gate attendance (issue #84) ----------------

  /** Resolved attendance: the Ops feed, else the simulated ramp for the demo clock. Cached per sim minute. */
  private attendance(): { state: SiteAttendanceState; zones: ZoneEstimate[] | null; exits: Record<string, number>; mult: number } {
    const nowMs = this.now();
    const clockMin = DEMO_CLOCK_START_MIN + this.simSec / 60;
    const feed = this.attendanceFeed;
    const key = feed ? `f:${feed.reading.updatedAtMs}:${Math.floor(clockMin)}:${Math.floor((nowMs - feed.reading.updatedAtMs) / 60_000)}` : `s:${Math.floor(clockMin)}`;
    if (this.attendanceCache?.key === key) return this.attendanceCache;
    let state: SiteAttendanceState;
    let zones: ZoneEstimate[] | null = null;
    if (feed) {
      state = buildAttendance({ ...feed.reading, clockMin, ageMin: Math.max(0, (nowMs - feed.reading.updatedAtMs) / 60_000) });
      if (feed.zones && state.confidence > 0) {
        const stagePriors = stageZonePriors(state).filter((p) => !feed.zones!.inputs.some((z) => z.zoneId === p.zoneId));
        zones = estimateZoneCrowds({
          total: { value: state.insideCount, sd: gateTotalSd(state) },
          zones: [...stagePriors, ...feed.zones.inputs],
          ratios: feed.zones.ratios,
        });
      }
    } else {
      // Simulated ramp: sold out (1.0x) through the headliner, so the demo wave is unchanged
      state = simulatedAttendance(clockMin, nowMs);
    }
    this.attendanceCache = { key, state, zones, exits: stageExitCrowds(STAGE_SCHEDULE, state, zones), mult: attendanceDemandMultiplier(state) };
    return this.attendanceCache;
  }

  attendanceSnapshot(): SiteAttendanceView {
    const a = this.attendance();
    return attendanceView(STAGE_SCHEDULE, a.state, a.zones);
  }

  /**
   * Ops gate feed: aggregate check-ins/outs (never per-attendee data), optional zone signals/counts and
   * pairwise ratios for the stage crowds. `reset: true` returns to the simulated ramp.
   */
  setAttendance(input: unknown): { ok: true; attendance: SiteAttendanceView } | { ok: false; error: string } {
    const b = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
    if (b.reset === true) {
      this.attendanceFeed = null;
    } else {
      const checkedIn = num(b.checkedIn);
      if (checkedIn === undefined || checkedIn < 0) return { ok: false, error: 'checkedIn must be a number >= 0' };
      const sources: SiteAttendanceSource[] = ['turnstile', 'checkin_only', 'manual'];
      const source = sources.includes(b.source as SiteAttendanceSource) ? (b.source as SiteAttendanceSource) : 'manual';
      const zoneRows = Array.isArray(b.zones) ? (b.zones as Record<string, unknown>[]) : [];
      const inputs: ZoneInput[] = [];
      for (const z of zoneRows) {
        if (!z || typeof z.zoneId !== 'string' || !z.zoneId) continue;
        const expected = num(z.expected);
        const isStage = STAGE_SCHEDULE.some((st) => st.stageId === z.zoneId);
        if (!isStage && expected === undefined) continue; // other zones need their own prior
        const signal = num(z.signal);
        const count = num(z.count);
        const prior = expected !== undefined ? { mean: expected, sd: Math.max(100, expected * 0.35) } : null;
        inputs.push({
          zoneId: z.zoneId,
          prior: prior ?? { mean: 0, sd: 0 },
          ...(signal !== undefined && signal > 0 ? { signal } : {}),
          ...(count !== undefined && count >= 0 ? { count: { value: count, sd: num(z.countSd) ?? Math.max(50, count * 0.1) } } : {}),
        });
      }
      const ratios: ZoneRatio[] = (Array.isArray(b.ratios) ? (b.ratios as Record<string, unknown>[]) : [])
        .filter((r) => r && typeof r.a === 'string' && typeof r.b === 'string' && (num(r.ratio) ?? 0) > 0)
        .map((r) => ({ a: r.a as string, b: r.b as string, ratio: r.ratio as number }));
      const reading: AttendanceReading = {
        checkedIn,
        checkedOut: num(b.checkedOut),
        peakCapacity: num(b.peakCapacity),
        source,
        updatedAtMs: this.now(),
        ...(num(b.confidence) !== undefined ? { confidence: num(b.confidence) } : {}),
      };
      // Stage zones without an explicit prior take nominal x occupancy at read time
      const occ = buildAttendance(reading);
      const stagePrior = Object.fromEntries(stageZonePriors(occ).map((p) => [p.zoneId, p.prior]));
      for (const z of inputs) if (z.prior.sd === 0) z.prior = stagePrior[z.zoneId] ?? { mean: 0, sd: 100 };
      this.attendanceFeed = { reading, zones: inputs.length || ratios.length ? { inputs, ratios } : null };
    }
    this.attendanceCache = null;
    this.planRevision++;
    this.emit({ type: 'SNAPSHOT', state: this.snapshot() });
    return { ok: true, attendance: this.attendanceSnapshot() };
  }

  /** Live feed: shift the stage set end when a set finishes early/late so the demand wave moves immediately. */
  reportSetEnd(input: { delayMin?: number; actualSetEndSimSec?: number }): { ok: boolean; setEndSimSec: number } {
    const baseEnd = (ARENA_SET_END_MIN - DEMO_CLOCK_START_MIN) * 60;
    const next =
      typeof input.actualSetEndSimSec === 'number' && Number.isFinite(input.actualSetEndSimSec)
        ? Math.max(0, input.actualSetEndSimSec)
        : Math.max(0, (this.setEndSimSec ?? baseEnd) + Math.round((input.delayMin ?? 0) * 60));
    this.setEndSimSec = next;
    this.planRevision++;
    this.runTwin();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);
    this.emit({ type: 'SNAPSHOT', state: this.snapshot() });
    return { ok: true, setEndSimSec: next };
  }

  // ---------------- squads ----------------

  private newJoinCode(): string {
    for (;;) {
      let s = '';
      // Not the simulation's seeded RNG: join codes must not be guessable.
      for (let i = 0; i < 6; i++) s += CROCKFORD[randomInt(32)];
      if (![...this.squads.values()].some((q) => q.joinCode === s)) return s;
    }
  }

  /** A new member shares nothing until they check in on purpose */
  private makeMember(deviceId: string, displayName: string, idx: number): SquadMember {
    return {
      memberId: deviceId,
      displayName: (displayName || 'Prieten').slice(0, 24),
      swatch: SWATCHES[idx % SWATCHES.length],
      lastZoneId: '',
      lastZoneName: '',
      source: 'self_confirm',
      checkedInAtMs: 0,
    };
  }

  private clearMemberZone(m: SquadMember): void {
    m.lastZoneId = '';
    m.lastZoneName = '';
    m.source = 'self_confirm';
    m.checkedInAtMs = 0;
  }

  /**
   * Stop sharing my location with this Squad: clears the persisted zone and blocks any
   * replay of a check-in made before now. A later explicit check-in shares again.
   */
  stopSharing(deviceId: string, squadId: string): { ok: boolean; error?: string } {
    if (!deviceId || !squadId) return { ok: false, error: 'MISSING_FIELDS' };
    const squad = this.squads.get(squadId);
    if (!squad) return { ok: false, error: 'SQUAD_NOT_FOUND' };
    const m = squad.members.find((x) => x.memberId === deviceId);
    if (!m) return { ok: false, error: 'NOT_A_MEMBER' };
    const before = { ...m };
    this.clearMemberZone(m);
    try {
      this.db.upsertSquad(squad);
    } catch {
      Object.assign(m, before);
      return { ok: false, error: 'STORE_UNAVAILABLE' };
    }
    this.shareFloorMs.set(`${squadId}\u001f${deviceId}`, this.now());
    return { ok: true };
  }

  createSquad(deviceId: string, displayName: string, ageBand?: string): { ok: boolean; error?: string; squad?: SquadGroup } {
    if (!deviceId) return { ok: false, error: 'MISSING_DEVICE' };
    if (ageBand === 'under16') return { ok: false, error: 'AGE_GATE_16' };
    const existing = [...this.squads.values()].find((s) => s.members.some((m) => m.memberId === deviceId));
    if (existing) return { ok: true, squad: existing };
    const nowMs = this.now();
    const squad: SquadGroup = {
      squadId: `sq-${nowMs.toString(36)}-${randomInt(2 ** 40).toString(36)}`,
      joinCode: this.newJoinCode(),
      createdAtMs: nowMs,
      expiresAtMs: nextBucharest0600(nowMs),
      members: [this.makeMember(deviceId, displayName, 0)],
    };
    this.squads.set(squad.squadId, squad);
    this.db.upsertSquad(squad);
    return { ok: true, squad };
  }

  joinSquad(deviceId: string, joinCode: string, displayName: string, ageBand?: string): { ok: boolean; error?: string; squad?: SquadGroup } {
    if (!deviceId) return { ok: false, error: 'MISSING_DEVICE' };
    if (ageBand === 'under16') return { ok: false, error: 'AGE_GATE_16' };
    const code = (joinCode || '').toUpperCase().trim();
    const squad = [...this.squads.values()].find((s) => s.joinCode === code);
    if (!squad) return { ok: false, error: 'NOT_FOUND' };
    if (squad.members.some((m) => m.memberId === deviceId)) return { ok: true, squad };
    if (squad.members.length >= SQUAD_MAX) return { ok: false, error: 'SQUAD_FULL' };
    squad.members.push(this.makeMember(deviceId, displayName, squad.members.length));
    this.rallyConsent.clear(squad.squadId);
    this.db.upsertSquad(squad);
    return { ok: true, squad };
  }

  leaveSquad(deviceId: string, squadId: string): { ok: boolean } {
    const squad = this.squads.get(squadId);
    if (!squad) return { ok: true };
    const before = squad.members.length;
    squad.members = squad.members.filter((m) => m.memberId !== deviceId);
    if (squad.members.length !== before) this.rallyConsent.clear(squadId);
    if (squad.members.length === 0) {
      this.squads.delete(squadId);
      this.db.deleteSquad(squadId);
    } else {
      this.db.upsertSquad(squad);
    }
    return { ok: true };
  }

  pingMember(squadId: string, targetMemberId: string, fromName: string): { ok: boolean; error?: string } {
    const squad = this.squads.get(squadId);
    if (!squad) return { ok: false, error: 'SQUAD_NOT_FOUND' };
    if (!squad.members.some((m) => m.memberId === targetMemberId)) return { ok: false, error: 'NOT_A_MEMBER' };
    const nowMs = this.now();
    const recent = this.pings.find(
      (p) => p.squadId === squadId && p.targetMemberId === targetMemberId && nowMs - p.sentAtMs < 10_000,
    );
    if (recent) return { ok: true };
    this.pings.push({
      id: `ping-${nowMs.toString(36)}-${this.pings.length}`,
      squadId,
      fromName: (fromName || 'Prieten').slice(0, 24),
      targetMemberId,
      sentAtMs: nowMs,
    });
    return { ok: true };
  }

  // ---------------- check-ins & friction ----------------

  checkin(body: {
    deviceId: string;
    zoneId: string;
    posterId?: string;
    sig?: string;
    squadId?: string;
    source?: string;
    clientTsMs?: number;
  }): { ok: boolean; error?: string; duplicate?: boolean } {
    const nowMs = this.now();
    const { deviceId, zoneId } = body;
    if (!deviceId || !zoneId) return { ok: false, error: 'MISSING_FIELDS' };
    const zone = VENUE_BY_ID[zoneId];
    if (!zone) return { ok: false, error: 'UNKNOWN_ZONE' };
    let source: SquadMember['source'] = 'self_confirm';
    if (body.posterId || body.sig) {
      if (!this.crypto.verifyPoster(zoneId, body.posterId ?? '', body.sig ?? '')) return { ok: false, error: 'BAD_SIGNATURE' };
      source = 'qr_poster';
    } else if (body.source === 'voucher_claim' || body.source === 'voucher_redeem' || body.source === 'pos_tap') {
      source = body.source;
    }
    // a Squad may only be named by one of its members
    if (body.squadId && !this.squads.get(body.squadId)?.members.some((m) => m.memberId === deviceId)) {
      return { ok: false, error: 'NOT_A_MEMBER' };
    }

    const clientTs = typeof body.clientTsMs === 'number' && Number.isFinite(body.clientTsMs) ? body.clientTsMs : nowMs;
    const atMs = Math.min(nowMs, clientTs);
    // stale outbox replays and retries never reach the rate counters or the DB
    if (nowMs - atMs > CHECKIN_MAX_AGE_MS) return { ok: false, error: 'STALE' };
    const rowId = `ci-${atMs.toString(36)}-${deviceId}`.slice(0, 64);
    if (this.checkins.some((c) => c.id === rowId)) return { ok: true, duplicate: true };
    // rate limit per device
    const times = (this.checkinRate.get(deviceId) ?? []).filter((t) => nowMs - t < 60_000);
    if (times.length >= CHECKIN_RATE_PER_MIN) return { ok: false, error: 'RATE_LIMITED' };
    times.push(nowMs);
    this.checkinRate.set(deviceId, times);

    // impossible travel: faster than 2× walking speed between zones
    const last = this.lastCheckinByDevice.get(deviceId);
    if (last && last.zoneId !== zoneId && atMs >= last.atMs) {
      const minSec = walkSecBetween(last.zoneId, zoneId) * 0.5;
      if ((atMs - last.atMs) / 1000 < minSec) return { ok: false, error: 'IMPOSSIBLE_TRAVEL' };
    }

    const row: CheckinRow = {
      id: rowId,
      deviceId,
      zoneId,
      squadId: body.squadId ?? null,
      source,
      atMs,
    };
    try {
      this.db.insertCheckin(row);
    } catch {
      return { ok: false, error: 'STORE_UNAVAILABLE' };
    }
    this.checkins.push(row);
    if (!last || atMs >= last.atMs) this.lastCheckinByDevice.set(deviceId, row);

    // Squad location = the member's own latest EXPLICIT check-in (poster scan or self-confirm).
    // Voucher / POS events still count for zone crowding but are never shared with friends.
    if (!body.squadId || (source !== 'qr_poster' && source !== 'self_confirm')) return { ok: true };
    for (const s of this.squads.values()) {
      if (body.squadId && s.squadId !== body.squadId) continue;
      const m = s.members.find((x) => x.memberId === deviceId);
      if (!m) continue;
      const floor = this.shareFloorMs.get(`${s.squadId}\u001f${deviceId}`) ?? 0;
      if (atMs <= floor || atMs < m.checkedInAtMs) continue; // replay from before stop-sharing / superseded
      m.lastZoneId = zone.id;
      m.lastZoneName = zone.shortName;
      m.source = source;
      m.checkedInAtMs = atMs;
      try {
        this.db.upsertSquad(s);
      } catch {
        // memory stays authoritative
      }
    }
    return { ok: true };
  }

  friction(body: { deviceId: string; venueId: string; code: FrictionCode; clientTsMs?: number }): { ok: boolean; error?: string } {
    const nowMs = this.now();
    // a report queued offline counts from when the till saw the problem, never from when it synced
    const atMs = Number.isFinite(body.clientTsMs) ? Math.min(nowMs, body.clientTsMs as number) : nowMs;
    const v = this.venues.get(body.venueId);
    if (!v) return { ok: false, error: 'UNKNOWN_VENUE' };
    const codes: FrictionCode[] = ['queue_surge', 'stock_out', 'heat_water', 'pos_offline'];
    if (!codes.includes(body.code)) return { ok: false, error: 'BAD_CODE' };
    if (nowMs - atMs >= 15 * 60_000) return { ok: true }; // older than the alert window: accepted, not counted
    const key = `${body.deviceId}|${body.venueId}|${body.code}`;
    const last = this.frictionCooldown.get(key);
    if (last && nowMs - last < FRICTION_COOLDOWN_MS) return { ok: true };
    this.frictionCooldown.set(key, nowMs);
    v.frictionEvents.push({ code: body.code, atMs });
    v.live.frictionCounts = { ...v.live.frictionCounts, [body.code]: v.live.frictionCounts[body.code] + 1 };
    return { ok: true };
  }

  // ---------------- digital twin & forecast ----------------

  private emptyWhatIf(): Record<Policy, WhatIfBranchSummary> {
    const e = (policy: Policy): WhatIfBranchSummary => ({
      policy,
      originPeakWaitMin: 0,
      originEndWaitMin: 0,
      targetMaxWaitMin: 0,
      herdingOccurred: false,
      redemptions: 0,
      directVerifiedGmvEur: 0,
      netIncrementalGmvEur: 0,
      sponsorSpendEur: 0,
      directRoas: 0,
      netRoas: 0,
      lostGmvEur: 0,
      waitsByVenue: {},
    });
    return { NO_ACTION: e('NO_ACTION'), MAP_ONLY: e('MAP_ONLY'), CAPPED_VOUCHERS: e('CAPPED_VOUCHERS') };
  }

  private twinInputs() {
    const initialQueues: Record<string, number> = {};
    const baseline: Record<string, number> = {};
    for (const id of ['bar-nord', ...TARGET_BAR_IDS]) {
      const v = this.venues.get(id)!;
      initialQueues[id] = v.live.queueLengthEst;
      baseline[id] = this.baselineDemand(v);
    }
    const since = this.minutesSinceSetEnd();
    const broken = [...this.venues.values()].find((v) => v.node.kind === 'bar' && (v.posOutage || v.live.outageProb >= 0.5));
    return {
      initialQueues,
      baselineArrivalsPerMin: baseline,
      minutesSinceSetEnd: since === null ? -999 : since,
      brokenVenueId: broken?.node.id ?? null,
      ambientTempC: this.ambientTempC,
      aovEur: this.economicsParams().aov,
      // same crowd as the live stage prior: Arena exits × 22% × the 4 twin bars' spillover share
      barGoerShare: twinBarGoerShare(),
    };
  }

  /** Live twin inputs + optional overrides + the active Campaign's remaining slots. Reads state only. */
  private twinParams(params: Partial<Omit<WhatIfParams, 'policy'>> | undefined, horizonMin: number): TwinParams {
    const base = this.twinInputs();
    const broken = params?.brokenVenueId !== undefined ? params.brokenVenueId : base.brokenVenueId;
    const capPlan =
      this.activeCampaign && this.activeCampaign.status === 'active'
        ? Object.fromEntries(
            this.activeCampaign.allocations.map((a) => [
              a.venueId,
              a.status === 'withdrawn' || a.venueId === broken ? 0 : Math.max(0, a.cap - committed(a)),
            ]),
          )
        : undefined;
    return {
      ...base,
      horizonMin,
      setDelayMin: params?.setDelayMin ?? 0,
      ambientTempC: params?.ambientTempC ?? base.ambientTempC,
      brokenVenueId: broken,
      capPlan,
    };
  }

  /** Clamp what-if overrides. Omitted fields keep the live value; brokenVenueId null/'' = no outage. */
  private sanitizeWhatIf(p: Partial<Omit<WhatIfParams, 'policy'>> | null | undefined): Partial<Omit<WhatIfParams, 'policy'>> {
    const out: Partial<Omit<WhatIfParams, 'policy'>> = {};
    const delay = Number(p?.setDelayMin);
    out.setDelayMin = Number.isFinite(delay) ? Math.max(0, Math.min(30, delay)) : 0;
    const temp = Number(p?.ambientTempC);
    if (p?.ambientTempC !== undefined && p?.ambientTempC !== null && Number.isFinite(temp)) {
      out.ambientTempC = Math.max(24, Math.min(38, temp));
    }
    const b = p?.brokenVenueId;
    if (b === null || b === '') out.brokenVenueId = null;
    else if (typeof b === 'string') out.brokenVenueId = TWIN_BARS.includes(b) ? b : null;
    return out;
  }

  /** Live 20-min forecast: the only writer of the public twin, summaries and T+15 venue forecasts */
  runTwin(horizonMin = 20): TwinRunResult {
    const r = runDigitalTwin(this.twinParams(undefined, horizonMin));
    this.twin = r;
    this.whatIfSummary = {
      NO_ACTION: r.branches.NO_ACTION.summary,
      MAP_ONLY: r.branches.MAP_ONLY.summary,
      CAPPED_VOUCHERS: r.branches.CAPPED_VOUCHERS.summary,
    };
    for (const v of this.venues.values()) {
      const na = r.branches.NO_ACTION.waitSeries[v.node.id];
      const cv = r.branches.CAPPED_VOUCHERS.waitSeries[v.node.id];
      v.live.waitForecastT15NoAction = na ? (na[15] ?? na[na.length - 1]) : v.live.effectiveWaitMin;
      v.live.waitForecastT15Capped = cv ? (cv[15] ?? cv[cv.length - 1]) : v.live.effectiveWaitMin;
    }
    this.rebuildForecast();
    return r;
  }

  /**
   * Private ops what-if (pure): a 15-min preview from the live inputs + sanitized overrides.
   * Never touches the public twin, forecast, summaries or venue state.
   */
  whatIf(params?: Partial<Omit<WhatIfParams, 'policy'>> | null): PreviewResult {
    const p = this.twinParams(this.sanitizeWhatIf(params), PREVIEW_HORIZON_MIN);
    return buildPreview(p, clockLabel(DEMO_CLOCK_START_MIN + Math.floor(this.simSec / 60)));
  }

  copilotContext(): CopilotContext {
    return {
      state: this.snapshot(),
      runWhatIf: (p) => this.whatIf(p).summary,
      previewPlan: () => this.planPreview(),
    };
  }

  /**
   * Ingest a measured queue count (camera aggregate or manual). The count replaces the
   * modelled line length (occupancy, not arrivals); wait, severity and the live forecast
   * refresh immediately. Pause / outage state is kept. Duplicates are no-ops.
   */
  observeQueue(input: unknown, opts: { deferRefresh?: boolean; fixedCameraId?: string } = {}): { ok: boolean; error?: string; duplicate?: boolean } {
    const nowMs = this.now();
    const fixed = opts.fixedCameraId !== undefined;
    const parsed = parseQueueObservation(input, nowMs, (id) => fixed
      ? !!this.crowdFeedState?.cams.some(c => c.id === opts.fixedCameraId && c.venueId === id)
      : this.venues.get(id)?.node.kind === 'bar');
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const obs = parsed.obs;
    if (fixed && obs.source !== 'camera') return { ok: false, error: 'BAD_SOURCE' };
    const seen = this.observations.check(obs);
    if (seen === 'duplicate') return { ok: true, duplicate: true };
    if (seen === 'out_of_order') return { ok: false, error: 'OUT_OF_ORDER' };
    this.observations.commit(obs, nowMs);
    if (fixed) this.fixedCameras.record(obs);
    // Food and stage cones measure crowds. Only bar queues drive wait forecasts.
    if (this.venues.get(obs.venueId)?.node.kind === 'bar') {
      this.applyQueueCount(obs, nowMs, true);
      this.planRevision++;
    }
    // A batch (offline outbox flush) refreshes once at the end via refreshAfterObservations.
    if (!opts.deferRefresh) this.refreshAfterObservations();
    return { ok: true };
  }

  /** Twin, campaign and snapshot refresh after one or more accepted queue counts. */
  refreshAfterObservations(): void {
    this.runTwin();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);
    this.emit({ type: 'SNAPSHOT', state: this.snapshot() });
  }

  /**
   * Apply one accepted queue count to the estimator and the live state. A real count also
   * replaces the simulated truth; a simulated camera sample (`setsTruth` false) only informs
   * the estimator, so sensor noise never leaks back into the world it measures.
   */
  private applyQueueCount(obs: QueueObservation, nowMs: number, setsTruth: boolean): void {
    const v = this.venues.get(obs.venueId)!;
    const prevPredictedWait = v.live.effectiveWaitMin;
    v.health = applySensorPacket(v.health, { observedAtMs: obs.observedAtMs, hasTelemetry: true }, nowMs);
    const mu = Math.max(0.1, v.node.serviceRatePerMin);
    const st = v.est;
    // same effective service rate the estimator uses to turn a line into a wait
    const pO = st.outageProb;
    const effMu = Math.max(0.3, (1 - pO) * mu * Math.max(0.6, Math.min(1.25, st.eta)) + pO * Math.max(st.tapsEma ?? 0, mu * 0.06));
    const lineMin = Math.min(60, obs.value / effMu);
    if (setsTruth) v.trueQueue = obs.value;
    st.queueLen = obs.value;
    st.W = lineMin;
    st.P = [0.25, 0, 0, st.P[3]]; // a direct count is a tight measurement of W
    const counter = counterMinOf(v.node);
    const waitMin = round1(lineMin + counter);
    const effectiveWaitMin = round1(effectiveWait(lineMin, st.dW) + counter);
    this.accuracy.record({
      venueId: obs.venueId,
      predictedWaitMin: prevPredictedWait,
      observedWaitMin: waitMin,
      observedAtMs: obs.observedAtMs,
      source: obs.source,
    });
    v.live = {
      ...v.live,
      lastObservation: { source: obs.source, observedAtMs: obs.observedAtMs, count: obs.value },
      healthStatus: this.healthOf(v, nowMs),
      waitMin,
      effectiveWaitMin,
      queueLengthEst: obs.value,
      severity: severityOf(v.opStatus !== 'open', v.live.outageProb, effectiveWaitMin),
      atRiskGmvEurPerHr:
        v.node.avgTicketEur > 0 ? lostGmvPerHourEur(this.baselineDemand(v) * 60, effectiveWaitMin, v.node.avgTicketEur) : 0,
    };
    const last = this.observedHistory[this.observedHistory.length - 1];
    if (last && last.simMin === Math.floor(this.simSec / 60)) last.originWait = this.venues.get(ORIGIN_ID)!.live.effectiveWaitMin;
  }

  /**
   * Run the simulated sensor fleet and feed its packets through the same rules as real
   * hardware: heartbeats and POS status into venue health, camera counts through the
   * dedupe / ordering / age checks into the estimator. Nothing here bumps the plan revision.
   */
  private stepSensors(truth: ReadonlyMap<string, VenueTruth>, nowMs: number, dtMs: number): void {
    const rig = this.sensorRig;
    if (!rig) return;
    for (const p of stepSensorRig(rig, truth, nowMs, dtMs, this.sensorRand)) {
      const v = this.venues.get(p.venueId);
      if (!v) continue;
      const seenAtMs = v.health.lastTelemetryAtMs;
      if (p.kind === 'pos') {
        const fault = p.posStatus === 'fault';
        v.health = applySensorPacket(v.health, { observedAtMs: p.observedAtMs, posOk: !fault, suspectedFault: fault }, nowMs);
        if (v.health.lastTelemetryAtMs !== seenAtMs) this.simTelemetryAtMs.set(v.node.id, v.health.lastTelemetryAtMs);
        continue;
      }
      v.health = applySensorPacket(v.health, { observedAtMs: p.observedAtMs, hasTelemetry: true }, nowMs);
      if (v.health.lastTelemetryAtMs !== seenAtMs) this.simTelemetryAtMs.set(v.node.id, v.health.lastTelemetryAtMs);
      if (p.kind !== 'queue_count') continue;
      const parsed = parseQueueObservation(
        { eventId: p.eventId, venueId: p.venueId, kind: 'queue_count', source: 'camera', value: p.value, observedAtMs: p.observedAtMs },
        nowMs,
        (id) => this.venues.get(id)?.node.kind === 'bar',
      );
      if (!parsed.ok) continue;
      if (this.fixedCameras.active(p.venueId, nowMs)) continue;
      if (this.simulatedObservations.check(parsed.obs) !== 'new') continue;
      this.simulatedObservations.commit(parsed.obs, nowMs);
      this.applyQueueCount(parsed.obs, nowMs, false);
    }
    for (const [id, sum] of summarizeSensorRig(rig, nowMs)) {
      const v = this.venues.get(id);
      if (v) v.live.telemetry = sum;
    }
  }

  private rebuildForecast(): void {
    const nowSimMin = this.simSec / 60;
    const pts: ForecastPoint[] = [];
    const hist = this.observedHistory;
    const originWait = this.venues.get(ORIGIN_ID)!.live.effectiveWaitMin;
    const currentMin = Math.floor(nowSimMin);
    for (let off = -30; off <= 0; off++) {
      const h = hist.find((x) => x.simMin === currentMin + off);
      if (!h && off !== 0) continue;
      pts.push({
        minuteOffset: off,
        label: clockLabel(DEMO_CLOCK_START_MIN + currentMin + off),
        observedMin: h?.originWait ?? originWait,
        noActionMin: off === 0 ? originWait : null,
        mapOnlyMin: off === 0 ? originWait : null,
        cappedVouchersMin: off === 0 ? originWait : null,
      });
    }
    const t = this.twin;
    for (let off = 1; off <= 20; off++) {
      pts.push({
        minuteOffset: off,
        label: clockLabel(DEMO_CLOCK_START_MIN + currentMin + off),
        observedMin: null,
        noActionMin: t?.branches.NO_ACTION.waitSeries[ORIGIN_ID]?.[off] ?? null,
        mapOnlyMin: t?.branches.MAP_ONLY.waitSeries[ORIGIN_ID]?.[off] ?? null,
        cappedVouchersMin: t?.branches.CAPPED_VOUCHERS.waitSeries[ORIGIN_ID]?.[off] ?? null,
      });
    }
    this.forecast = pts;
  }

  // ---------------- snapshot ----------------

  /** Cheap reads for callers that only need one number, not a whole snapshot (#83) */
  get currentTick(): number {
    return this.tick;
  }

  get currentPlanRevision(): number {
    return this.planRevision;
  }

  snapshot(): RadarWorldState {
    const nowMs = this.now();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);
    const venues: Record<string, VenueLiveState> = {};
    const healthStatuses: Record<string, VenueHealthStatus> = {};
    for (const [id, v] of this.venues) {
      const hs = this.healthOf(v, nowMs);
      v.live.healthStatus = hs;
      healthStatuses[id] = hs;
      venues[id] = v.live;
    }

    // One pass over every pass ever issued (#83): the Map only grows during a run, so the old
    // 4 filters + a full sort ran on every 1 s tick. Staff demo tokens are not fan Vouchers.
    const real: IssuedVoucher[] = [];
    const redeemed: IssuedVoucher[] = [];
    let simulatedRedeemed = 0;
    for (const v of this.vouchers.values()) {
      if (v.campaignId === STAFF_DEMO_CAMPAIGN_ID) continue;
      real.push(v);
      if (v.status !== 'redeemed' || this.ledger.get(v.voucherId)?.review) continue;
      // observed money and counts exclude the store's own synthetic crowd / conductor / demo squad
      const src = sourceOfVoucher(v);
      if (src === 'observed') redeemed.push(v);
      else if (src === 'simulation') simulatedRedeemed++;
    }
    const affectedPassAlerts = findAffectedActivePasses(
      real
        .map((v) => ({
          id: v.voucherId,
          shortCode: v.shortCode,
          targetVenueId: v.venueId,
          status: v.status,
          deviceId: v.claimedByDeviceId,
          expiresAt: v.expiresAtSec * 1000,
        })),
      healthStatuses,
      nowMs,
    );
    const offlineRedeemed = redeemed.filter((v) => v.redeemedVia === 'offline').length;
    const econ = this.economicsParams();
    const c = this.activeCampaign;
    const origin = this.venues.get(ORIGIN_ID)!;
    const avgPct = redeemed.length ? redeemed.reduce((s, v) => s + v.discountPct, 0) / redeemed.length : 10;
    const target = c?.allocations[0] ? this.venues.get(c.allocations[0].venueId) : undefined;
    const e = computeWaveEconomics({
      capSlots: c?.totalCap ?? 0,
      redeemedCount: redeemed.length,
      aovEur: econ.aov,
      discountRate: avgPct / 100,
      discountCapEur: econ.discountCap,
      mediaFeePerRedeemEur: econ.mediaFee,
      originDemandPerHour: origin.live.arrivalRatePerMin * 60,
      originCapacityPerHour: origin.node.serviceRatePerMin * 60,
      originWaitMin: origin.live.effectiveWaitMin,
      destWaitMin: target?.live.effectiveWaitMin ?? 3,
      mode: this.mode,
    });
    // Longest queue and sales at risk read the same eligible venues (open bars and food, #36)
    const kpiNodes = [...this.venues.values()].map((v) => v.node);
    const longest = longestQueue(kpiNodes, venues);
    const fansShifted = redeemed.length + simulatedRedeemed;
    const settled = redeemed.reduce((sum, v) => sum + (this.ledger.get(v.voucherId)?.settledCents ?? 0), 0) / 100;
    const mediaFees = Math.min(settled, e.mediaFeeRevenueEur);
    const { bids } = runSponsorAuction([...TARGET_BAR_IDS], this.ledger.committedEurBySponsor());

    const visibleVouchers = newestVisibleVouchers(this.vouchers.values(), nowMs, 600);

    return {
      tick: this.tick,
      serverTimeMs: nowMs,
      simClockLabel: clockLabel(DEMO_CLOCK_START_MIN + this.simSec / 60),
      simSec: this.simSec,
      setEndSimSec: this.setEndSimSec,
      simSpeed: this.simSpeed,
      mode: this.mode,
      surgeActive: this.surgeActive,
      ambientTempC: this.ambientTempC,
      heatwaveActive: this.heatwaveActive,
      simulatedOffline: this.simulatedOffline,
      ed25519PublicKeyHex: this.crypto.publicKeyHex,
      venues,
      forecast: this.forecast,
      proposedCampaign: this.proposedCampaign,
      activeCampaign: this.activeCampaign,
      vouchers: visibleVouchers,
      squads: Object.fromEntries(this.squads),
      pings: this.pings,
      sponsorAuction: bids,
      whatIfSummary: this.whatIfSummary,
      kpis: {
        worstWaitMin: longest?.waitMin ?? 0,
        worstVenueId: longest?.venueId ?? null,
        atRiskGmvEurPerHr: salesAtRiskEurPerHr(kpiNodes, venues),
        directVerifiedGmvEur: e.directVerifiedGmvEur,
        netIncrementalGmvEur: e.netIncrementalDirectGmvEur,
        sponsorDiscountSpendEur: round2(settled - mediaFees),
        mediaFeeRevenueEur: mediaFees,
        totalSponsorSpendEur: settled,
        // no settled spend yet: ratios are undefined (null), never a real 0
        directRoasAllIn: ratioOrNull(e.directVerifiedGmvEur, settled),
        netRoasAllIn: ratioOrNull(e.netIncrementalDirectGmvEur, settled),
        allInCpaEur: settled > 0 ? ratioOrNull(settled, redeemed.length) : null,
        verifiedRedemptions: redeemed.length,
        offlineVerifiedRedemptions: offlineRedeemed,
        fansShifted,
        modeled: true,
        // simulated totals, labelled separately; GMV is the assumed basket × count (estimate)
        simulatedRedemptions: simulatedRedeemed,
        simulatedGmvEur: round2(simulatedRedeemed * econ.aov),
      },
      lastAlertRo: this.lastAlertRo,
      planRevision: this.planRevision,
      affectedPassAlerts,
      forecastAccuracy: this.accuracy.report(),
      ...(this.crowdFeed && this.crowdFeedState
        ? { crowd: this.fixedCameras.project(this.crowdFeed, this.crowdFeedState, nowMs) } : {}),
      sim: this.simTimeline(),
      attendance: this.attendanceSnapshot(),
    };
  }

  // ---------------- demo conductor ----------------

  conductor(action: ConductorAction | string, extra: Record<string, unknown> = {}): { ok: boolean; error?: string } {
    switch (action) {
      case 'reset_calm':
        this.resetCalm();
        return { ok: true };
      case 'trigger_surge':
        this.triggerSurge();
        return { ok: true };
      case 'approve_220': {
        if (!this.surgeActive) this.triggerSurge();
        const r = this.approveCampaign(SURGE_DEMO_CAP);
        return { ok: r.ok, error: r.ok ? undefined : r.reason };
      }
      case 'simulate_claims':
        this.simulateClaims(Number(extra.count ?? 40), Number(extra.durationMs ?? 12_000));
        return { ok: true };
      case 'toggle_heatwave':
        this.heatwaveActive = !this.heatwaveActive;
        this.ambientTempC = this.heatwaveActive ? 34 : 27;
        this.lastAlertRo = this.heatwaveActive
          ? 'Caniculă 34°C · apă gratuită Lidl la toate punctele de hidratare'
          : 'Caniculă dezactivată';
        return { ok: true };
      case 'toggle_offline':
        this.simulatedOffline = !this.simulatedOffline;
        return { ok: true };
      case 'simulate_broken_sunset': {
        const v = this.venues.get('sunset-bar')!;
        v.posOutage = !v.posOutage;
        if (v.posOutage && v.trueQueue < 25) v.trueQueue += 25; // fans keep coming while tills are down
        this.lastAlertRo = v.posOutage ? null : 'Ursus Remix: POS repornit.';
        return { ok: true };
      }
      case 'simulate_squad_rally':
        return this.simulateSquadRally();
      case 'set_mode': {
        const m = extra.mode === 'promenade' ? 'promenade' : 'surge';
        if (m === this.mode) return { ok: true };
        this.mode = m;
        if (m === 'promenade') {
          // Daytime promenade: no concerts, so no exit waves; bars run quieter, food and water busier
          this.surgeActive = false;
          this.setEndSimSec = null;
          this.proposedCampaign = null;
          for (const v of this.venues.values()) {
            if (v.node.kind !== 'bar') continue;
            const calm = counterMinOf(v.node) + 1.5;
            if (v.live.effectiveWaitMin > calm) this.seedWait(v.node.id, calm);
          }
          this.lastAlertRo = 'Scenariu: promenadă de zi · fără concerte, fără valuri; barurile mai liniștite, food și apă mai căutate';
        } else {
          this.lastAlertRo = 'Scenariu: noapte de festival · valuri după fiecare set (vezi marcajele din cronologie)';
        }
        this.planRevision++;
        this.refreshCrowdFeed(0);
        this.runTwin();
        return { ok: true };
      }
      default:
        return { ok: false, error: 'UNKNOWN_ACTION' };
    }
  }

  private resetCalm(): void {
    for (const t of this.pendingTimers) clearTimeout(t);
    this.pendingTimers.clear();
    this.simSec = 0;
    this.simSpeed = this.defaultSimSpeed;
    this.simPaused = false;
    this.simPausedAtMs = null;
    this.timelineArmed = false;
    this.mode = 'surge';
    this.surgeActive = false;
    this.setEndSimSec = null;
    this.ambientTempC = 27;
    this.heatwaveActive = false;
    this.simulatedOffline = false;
    this.lastAlertRo = null;
    this.walkers = [];
    this.modelledRedeems = [];
    this.uptakeCarry = 0;
    this.proposedCampaign = null;
    this.activeCampaign = null;
    this.stepper = createDiscountStepper();
    this.claimTimesMs = [];
    this.vouchers.clear();
    this.byShortCode.clear();
    this.vouchersByDevice.clear();
    this.idempotency.clear();
    this.redeemedIds.clear();
    this.ledger.clear();
    this.observations.clear();
    this.simulatedObservations.clear();
    this.fixedCameras.clear();
    this.observedHistory = [];
    for (const s of this.squads.values()) s.activeRally = undefined;
    this.rallyConsent = new RallyConsent();
    this.db.transaction(() => {
      const ids = (this.db.db.prepare('SELECT campaign_id FROM campaigns').all() as Array<{ campaign_id: string }>).map((r) => r.campaign_id);
      this.plan.resetCampaigns(ids);
      this.db.resetCampaignData();
      this.receipts.reset();
      this.rewards.reset();
      this.reports.reset();
      this.decisions.reset();
    });
    this.lastProposalId = null;
    this.db.clearVenueStatuses();
    this.planRevision++;
    this.resetVenues();
    this.crowdFeedState?.agents.clear();
    this.refreshCrowdFeed(0);
    this.runTwin();
  }

  /** Headliner just ended at 23:00: BAR 13 jams, Target bars still calm */
  private triggerSurge(): void {
    this.mode = 'surge';
    this.surgeActive = true;
    const setEndSim = (ARENA_SET_END_MIN - DEMO_CLOCK_START_MIN) * 60;
    // jump the clock to 2 sim-min after the set ended so the pulse is already flowing
    this.simSec = Math.max(this.simSec, setEndSim + 120);
    this.setEndSimSec = this.simSec - 120;
    this.observedHistory = [];
    this.seedWait('bar-nord', 16);
    this.seedWait('sunset-bar', 3);
    this.seedWait('beer-garden', 4);
    this.seedWait('motans-bar', 4.5);
    this.seedWait('food-court', 5);
    this.lastAlertRo = 'Headliner terminat la 23:00 · BAR 13 se aglomerează';
    this.proposedCampaign = null;
    if (!this.activeCampaign || this.activeCampaign.status !== 'active') {
      this.proposedCampaign = this.buildCampaign(SURGE_DEMO_CAP, this.now());
    }
    this.runTwin();
  }

  private simulateClaims(count: number, durationMs: number): void {
    if (!this.activeCampaign || this.activeCampaign.status !== 'active') {
      if (!this.surgeActive) this.triggerSurge();
      this.approveCampaign(SURGE_DEMO_CAP);
    }
    const n = Math.max(1, Math.min(200, Math.floor(count)));
    const gap = Math.max(20, Math.floor(durationMs / n));
    for (let i = 0; i < n; i++) {
      this.later(i * gap, () => {
        const deviceId = `sim-${Math.floor(this.rand() * 1e9).toString(36)}`;
        const r = this.claimAs({ deviceId, idempotencyKey: `${deviceId}-${i}` }, 'simulation');
        if (!r.ok || !r.voucher) return;
        const voucher = r.voucher;
        // ~70% redeem within a few seconds; a third of those through an offline till
        if (this.rand() < 0.7) {
          const offline = this.rand() < 0.3;
          const delay = 3_000 + Math.floor(this.rand() * 9_000);
          this.later(delay, () => {
            const at = this.now() - (offline ? 4_000 : 0);
            this.redeem({ voucherId: voucher.voucherId, venueId: voucher.venueId, method: 'ed25519_qr', redeemedAtMs: at, offline });
          });
        }
      });
    }
  }

  private simulateSquadRally(): { ok: boolean; error?: string } {
    if (!this.activeCampaign || this.activeCampaign.status !== 'active') {
      if (!this.surgeActive) this.triggerSurge();
      this.approveCampaign(SURGE_DEMO_CAP);
    }
    let squad = [...this.squads.values()].find((s) => s.joinCode === 'DEMO42');
    if (!squad) {
      const created = this.createSquad('demo-ana', 'Ana');
      if (!created.squad) return { ok: false, error: created.error };
      squad = created.squad;
      squad.joinCode = 'DEMO42';
      for (const [id, nm] of [
        ['demo-radu', 'Radu'],
        ['demo-ioana', 'Ioana'],
        ['demo-mihai', 'Mihai'],
      ]) {
        this.joinSquad(id, 'DEMO42', nm);
      }
    }
    squad.activeRally = undefined;
    const r = this.claimAs({ deviceId: squad.members[0].memberId, squadId: squad.squadId, venueId: 'sunset-bar' }, 'simulation');
    return { ok: r.ok, error: r.reason && !r.ok ? r.reason : undefined };
  }
}
