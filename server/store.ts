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
  FrictionCode,
  ForecastPoint,
  IssuedVoucher,
  OperatingMode,
  RadarWorldState,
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
import {
  NIBIRU_VENUES,
  SPONSOR_SEEDS,
  STAGE_SCHEDULE,
  TARGET_BAR_IDS,
  VENUE_BY_ID,
  counterMinOf,
  walkMetersBetween,
  walkMinBetween,
  walkSecBetween,
} from '../src/engine/nibiru-venues.js';
import {
  barclaycardWalkAwayProb,
  computeWaveEconomics,
  eurToRon,
  lostGmvPerHourEur,
  runSponsorAuction,
} from '../src/engine/economics.js';
import { normalizeShortCode, verifyVoucherOffline } from '../src/engine/crypto-voucher.js';
import { createVoucherCrypto, tamperToken, type VoucherCrypto } from './crypto-secrets.js';
import {
  createEstimatorState,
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
import { mulberry32, runDigitalTwin, TWIN_POLICIES, type TwinRunResult } from '../src/engine/digital-twin.js';
import type { CopilotContext, CopilotPlanPreview } from '../src/engine/copilot-engine.js';
import { RadarDb, type CheckinRow } from './sqlite.js';
import { createHash, randomBytes } from 'node:crypto';
import { buildPreview } from '../src/engine/preview.js';
import { Ledger, LedgerConflict, effectPrefix, type ClaimConflict, type PassSource } from './ledger.js';

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

export const ORIGIN_ID = 'bar-nord';
export const STAFF_DEMO_CAMPAIGN_ID = 'staff-demo';
/** Claim slots kept free for real phones while modelled fans take Vouchers in the background */
const PHONE_RESERVE_SLOTS = 30;
export const VOUCHER_TTL_SEC = 15 * 60;
export const CAMPAIGN_TTL_MS = 20 * 60_000;
export const SQUAD_MAX = 8;
const DEMO_CLOCK_START_MIN = 22 * 60 + 55; // 22:55
const ARENA_SET_END_MIN = 23 * 60; // 23:00
const CHECKIN_RATE_PER_MIN = 6;
const SHORTCODE_LOOKUPS_PER_MIN = 12;
const FRICTION_COOLDOWN_MS = 60_000;
const SURGE_DEMO_CAP = 220;
/** Offline scans may sync this long after a pass expires before its hold is released */
export const RECONCILE_GRACE_MS = 10 * 60_000;
/** Group bonus per member when every member of a party of >= 3 redeems */
export const GROUP_BONUS_CENTS = 50;
const SCAN_SKEW_MS = 60_000;

export type RedeemStatus = 'accepted' | 'duplicate' | 'conflict' | 'rejected';

/** Who produced a pass: modelled crowd / demo conductor, staff demo token, or a real fan */
export function voucherSource(v: IssuedVoucher): PassSource {
  if (v.source) return v.source;
  if (v.campaignId === STAFF_DEMO_CAMPAIGN_ID) return 'staff-demo';
  return /^(crowd|sim|demo)-/.test(v.claimedByDeviceId) ? 'simulation' : 'observed';
}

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
  /** Roster hash the members confirmed; a different current roster is a 409 roster_changed */
  rosterHash?: string;
  source?: PassSource;
}

export interface ClaimResult {
  ok: boolean;
  reason?: string;
  /** Machine reason for HTTP 409 (or 422 idempotency_mismatch) */
  code?: ClaimConflict | 'idempotency_mismatch';
  /** Funds held for this claim (base + maximum group bonus) */
  heldCents?: number;
  voucher?: IssuedVoucher;
  vouchers?: IssuedVoucher[];
}

export interface RedeemRequest {
  voucherId?: string;
  shortCode?: string;
  qrPayload?: string;
  venueId: string;
  method?: 'ed25519_qr' | 'short_code';
  redeemedAtMs?: number;
  offline?: boolean;
  clientTsMs?: number;
  /** Scanner's own event id: an exact retry returns the saved outcome */
  eventId?: string;
  /** Scanner session subject (defaults to 'server' for internal calls) */
  scannerId?: string;
}

export interface RedeemResult {
  ok: boolean;
  error?: string;
  duplicate?: boolean;
  voucher?: IssuedVoucher;
  /** Terminal outcome (HTTP 200); `retryable` results map to 429/5xx */
  status: RedeemStatus;
  reason?: string;
  eventId: string;
  retryable?: boolean;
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
}

interface VenueSim {
  node: (typeof NIBIRU_VENUES)[number];
  est: EstimatorState;
  trueQueue: number;
  posOutage: boolean;
  opStatus: VenueOperationalStatus;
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

interface Walker {
  venueId: string;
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
  const offset = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(nowMs / 1000) * 1000;
  let target = Date.UTC(p.y, p.m - 1, p.d, 6, 0, 0) - offset;
  if (p.h >= 6) target += 86_400_000;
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

// ------------------------------------------------------------------
// Store
// ------------------------------------------------------------------

export class RadarStore {
  readonly db: RadarDb;
  private readonly now: () => number;
  private readonly simSpeed: number;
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
  private lastAlertRo: string | null = null;
  private venues = new Map<string, VenueSim>();
  private walkers: Walker[] = [];
  private modelledRedeems: ModelledRedeem[] = [];
  /** Fans who left a line with a Voucher since the last tick (known exactly: the Claim) */
  private departures = new Map<string, number>();
  private uptakeCarry = 0;
  private readonly crowdUptake: boolean;

  // campaigns & vouchers
  private campNumSeq = 1;
  private proposedCampaign: VoucherCampaign | null = null;
  private activeCampaign: VoucherCampaign | null = null;
  private stepper: DiscountStepperState = createDiscountStepper();
  private claimTimesMs: number[] = [];
  private vouchers = new Map<string, IssuedVoucher>();
  private byShortCode = new Map<string, string>();
  readonly ledger: Ledger;
  /** Bumps whenever the approvable plan changes (proposal, pause, reset); approvals must name it */
  private planRevision = 1;
  private redeemedIds = new Set<string>();
  /** voucherId -> scanner that redeemed it (a different scanner is a conflict) */
  private redeemedBy = new Map<string, string>();
  private spentBySponsor: Record<string, number> = {};

  // people
  private squads = new Map<string, SquadGroup>();
  private pings: SquadPing[] = [];
  private checkins: CheckinRow[] = [];
  private lastCheckinByDevice = new Map<string, CheckinRow>();
  private checkinRate = new Map<string, number[]>();
  private frictionCooldown = new Map<string, number>();
  private shortCodeLookups = new Map<string, number[]>();

  // modelled outputs
  private observedHistory: Array<{ simMin: number; worst: number }> = [];
  private twin: TwinRunResult | null = null;
  private twinPinnedUntilMs = 0;
  private whatIfSummary: Record<Policy, WhatIfBranchSummary>;
  private forecast: ForecastPoint[] = [];
  private pendingTimers = new Set<NodeJS.Timeout>();

  constructor(opts: StoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.simSpeed = opts.simSpeed ?? Number(process.env.SIM_SPEED ?? 6);
    this.tickMs = opts.tickMs ?? 1000;
    this.crowdUptake = opts.crowdUptake ?? process.env.SIM_CROWD_UPTAKE !== '0';
    this.rand = mulberry32(opts.seed ?? 7);
    this.db = new RadarDb(opts.dbPath);
    this.ledger = new Ledger(this.db.db);
    this.crypto = createVoucherCrypto(this.db);
    this.resetVenues();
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

  /** The injected clock (UTC ms) */
  nowMs(): number {
    return this.now();
  }

  /** One holder's passes, newest first (not capped like the snapshot list) */
  passesFor(subjectId: string): IssuedVoucher[] {
    return [...this.vouchers.values()]
      .filter((v) => v.claimedByDeviceId === subjectId)
      .sort((a, b) => b.issuedAtMs - a.issuedAtMs);
  }

  /** Sponsors funding a campaign (active one in memory, else the stored row) */
  campaignSponsors(campaignId: string): string[] {
    const c =
      this.activeCampaign?.campaignId === campaignId
        ? this.activeCampaign
        : (() => {
            const r = this.db.db.prepare('SELECT json FROM campaigns WHERE campaign_id = ?').get(campaignId) as { json?: string } | undefined;
            return r?.json ? (JSON.parse(r.json) as VoucherCampaign) : null;
          })();
    return c ? [...new Set(c.allocations.map((a) => a.sponsorName))] : [];
  }

  isSquadMember(squadId: string, subjectId: string): boolean {
    return !!this.squads.get(squadId)?.members.some((m) => m.memberId === subjectId);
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
      this.vouchers.set(v.voucherId, v);
      this.byShortCode.set(v.shortCode, v.voucherId);
    }
    for (const r of h.redemptions) {
      this.redeemedIds.add(r.voucherId);
      this.redeemedBy.set(r.voucherId, r.scannerId ?? 'server');
    }
    // durable pauses, and balances rebuilt from the ledger (not the cached rows)
    for (const p of this.ledger.pauses()) {
      const v = this.venues.get(p.venueId);
      if (!v) continue;
      v.opStatus = p.opStatus as VenueOperationalStatus;
      v.staffOverride = p.staffOverride as StaffOverrideBand;
      v.live.opStatus = v.opStatus;
      v.live.staffOverride = v.staffOverride;
      if (v.opStatus !== 'open') v.live.severity = 'paused';
    }
    this.ledger.rebuildBalances();
    this.spentBySponsor = Object.fromEntries(Object.entries(this.ledger.spentBySponsor()).map(([k, c]) => [k, c / 100]));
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
      // allocation counts are a projection of the passes table
      const counts = this.ledger.passCounts(live.campaignId);
      if (counts.size) {
        for (const a of live.allocations) {
          const n = counts.get(a.venueId);
          a.redeemed = n?.spent ?? 0;
          a.claimed = [...this.vouchers.values()].filter(
            (v) => v.campaignId === live.campaignId && v.venueId === a.venueId && v.status === 'claimed',
          ).length;
        }
      }
      this.ledger.ensureBudget(live.campaignId, Math.round(live.budgetCeilingEur * 100));
      this.refreshCampaignLive(live);
      this.activeCampaign = live;
      this.campNumSeq = live.campNum + 1;
    }
  }

  // ---------------- venues ----------------

  private resetVenues(): void {
    this.venues.clear();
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
    let rate = 0;
    for (const st of STAGE_SCHEDULE) {
      const w = st.spilloverWeights[venueId] ?? 0;
      if (w <= 0) continue;
      const offset = st.stageId === 'nibiru-arena' ? 0 : st.endOffsetMin - STAGE_SCHEDULE[0].endOffsetMin;
      rate += stageOutflowPrior(since - offset, st.expectedExitCrowd, w, walkMinBetween(st.stageId, venueId));
    }
    return rate;
  }

  private baselineDemand(v: VenueSim): number {
    const load = this.mode === 'surge' && v.node.baselineLoad !== undefined ? v.node.baselineLoad : baselineFactor(v.node.kind, this.mode);
    let base = v.node.serviceRatePerMin * load;
    if (this.heatwaveActive) {
      if (v.node.kind === 'water') base *= 3;
      if (v.node.kind === 'bar') base *= 1.1;
    }
    return base;
  }

  // ---------------- tick ----------------

  /** Advance the world by `realSec` seconds of wall time (sim runs simSpeed× faster) */
  step(realSec = 1): void {
    const dtSec = realSec * this.simSpeed;
    const dtMin = dtSec / 60;
    this.tick++;
    this.simSec += dtSec;
    const nowMs = this.now();

    // walkers arriving this step (Voucher holders on the way to a Target bar)
    const arrivingBy = new Map<string, number>();
    this.walkers = this.walkers.filter((w) => {
      if (w.arriveSimSec <= this.simSec) {
        arrivingBy.set(w.venueId, (arrivingBy.get(w.venueId) ?? 0) + 1);
        return false;
      }
      return true;
    });

    for (const v of this.venues.values()) {
      if (v.node.kind === 'stage') continue;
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

      const severity = paused
        ? 'paused'
        : out.outageProb >= 0.5
          ? 'outage'
          : out.effectiveWaitMin >= 9
            ? 'jam'
            : out.effectiveWaitMin >= 5
              ? 'build'
              : 'clear';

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
    this.expireVouchers(nowMs);
    this.expireSquads(nowMs);
    this.updatePrewarm(nowMs);
    this.updateCheckinCounts(nowMs);
    this.applyRules(nowMs);
    this.maybeProposeCampaign(nowMs);
    this.campaignControl(nowMs);
    this.crowdStep(dtMin);

    // history (per sim minute)
    const simMin = Math.floor(this.simSec / 60);
    const worst = this.worstBarWait();
    const last = this.observedHistory[this.observedHistory.length - 1];
    if (!last || last.simMin !== simMin) this.observedHistory.push({ simMin, worst });
    else last.worst = worst;
    if (this.observedHistory.length > 31) this.observedHistory.shift();

    if (this.tick % 5 === 0 && nowMs > this.twinPinnedUntilMs) this.runTwin();
    else this.rebuildForecast();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);

    if (this.tick % 10 === 0) {
      try {
        const s = this.snapshot();
        this.db.saveSnapshot(this.tick, JSON.stringify({ kpis: s.kpis, venues: s.venues, clock: s.simClockLabel }), nowMs);
      } catch {
        // persistence is best-effort for snapshots
      }
    }

    this.emit({ type: 'SNAPSHOT', state: this.snapshot() });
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

  private worstBarWait(): number {
    let worst = 0;
    for (const v of this.venues.values()) {
      if (v.node.kind === 'bar' && v.live.effectiveWaitMin > worst) worst = v.live.effectiveWaitMin;
    }
    return worst;
  }

  private expireVouchers(nowMs: number): void {
    for (const v of this.vouchers.values()) {
      if (v.status !== 'claimed' || v.expiresAtSec * 1000 > nowMs) continue;
      setVoucherStatus(v, 'expired');
      // the arrival slot and the hold stay reserved: an offline scan may still sync
      if (this.ledger.passState(v.voucherId) === 'held') {
        this.ledger.effect(v.campaignId, `${effectPrefix(voucherSource(v))}pending:${v.voucherId}`, 0, 0, nowMs);
      }
      const alloc = this.allocFor(v.campaignId, v.venueId);
      if (alloc) {
        alloc.claimed = Math.max(0, alloc.claimed - 1);
        if (alloc.status === 'exhausted' && committed(alloc) < alloc.cap) alloc.status = 'active';
      }
      this.db.upsertVoucher(v);
    }
    const c = this.activeCampaign;
    if (c && c.status !== 'expired' && c.expiresAtMs <= nowMs) {
      c.status = 'expired';
      this.db.upsertCampaign(c);
    }
    // reconciliation close: release unused base + unearned bonus after the grace
    this.ledger.releaseDue(nowMs - RECONCILE_GRACE_MS, nowMs);
  }

  // ---------------- ledger helpers ----------------

  private minuteOf(c: VoucherCampaign): number {
    return Math.floor(c.createdAtMs / 60_000);
  }

  /** Funds per pass: the campaign's per-slot budget (max discount + media fee), in cents */
  private baseCents(c: VoucherCampaign): number {
    return Math.round((c.budgetCeilingEur * 100) / Math.max(1, c.totalCap));
  }

  /** Mirror allocation caps and pauses into the shared arrival slots */
  private syncSlots(c: VoucherCampaign | null): void {
    if (!c || (c.status !== 'active' && c.status !== 'exhausted')) return;
    for (const a of c.allocations) {
      const open = this.venues.get(a.venueId)?.opStatus === 'open';
      this.ledger.syncSlot(a.venueId, this.minuteOf(c), a.cap, open && a.status !== 'withdrawn');
    }
  }

  private bumpPlan(): void {
    this.planRevision++;
  }

  private expireSquads(nowMs: number): void {
    for (const s of this.squads.values()) {
      if (s.expiresAtMs <= nowMs) {
        this.squads.delete(s.squadId);
        this.db.deleteSquad(s.squadId);
      } else if (s.activeRally && s.activeRally.expiresAtSec * 1000 <= nowMs) {
        s.activeRally = undefined;
      }
    }
    this.pings = this.pings.filter((p) => nowMs - p.sentAtMs < 10 * 60_000 && this.squads.has(p.squadId)).slice(-50);
  }

  private updatePrewarm(nowMs: number): void {
    const counts = new Map<string, { all: number; u3: number; squads: Set<string> }>();
    for (const v of this.vouchers.values()) {
      if (v.status !== 'claimed') continue;
      const etaMs = v.issuedAtMs + walkMinBetween(ORIGIN_ID, v.venueId) * 60_000 - nowMs;
      const c = counts.get(v.venueId) ?? { all: 0, u3: 0, squads: new Set<string>() };
      c.all++;
      if (etaMs < 3 * 60_000) c.u3++;
      if (v.squadId) c.squads.add(v.squadId);
      counts.set(v.venueId, c);
    }
    for (const v of this.venues.values()) {
      const c = counts.get(v.node.id);
      v.live.incomingPrewarmCount = c?.all ?? 0;
      v.live.incomingPrewarmUnder3m = c?.u3 ?? 0;
      v.live.incomingSquadsCount = c?.squads.size ?? 0;
    }
  }

  private updateCheckinCounts(nowMs: number): void {
    this.checkins = this.checkins.filter((c) => nowMs - c.atMs < 6 * 3600_000);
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
        // staff/fan reports raise the outage prior; the IMM still has to confirm from taps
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
    let inflow = 0;
    for (let m = 0; m < 15; m++) {
      let rate = this.baselineDemand(o);
      if (since !== null) {
        for (const st of STAGE_SCHEDULE) {
          const w = st.spilloverWeights[ORIGIN_ID] ?? 0;
          const offset = st.stageId === 'nibiru-arena' ? 0 : st.endOffsetMin - STAGE_SCHEDULE[0].endOffsetMin;
          if (w > 0) rate += stageOutflowPrior(since + m - offset, st.expectedExitCrowd, w, walkMinBetween(st.stageId, ORIGIN_ID));
        }
      }
      inflow += rate;
    }
    return Math.round(backlog + Math.max(0, inflow - 15 * mu));
  }

  private economicsParams() {
    return this.mode === 'promenade'
      ? { aov: 15, discountCap: 2.0, mediaFee: 0.75 }
      : { aov: 12, discountCap: 1.5, mediaFee: 0.5 };
  }

  /** Water-fill preview over the current Target bars */
  planPreview(totalFans?: number): CopilotPlanPreview | null {
    const econ = this.economicsParams();
    const excess = totalFans ?? Math.min(SURGE_DEMO_CAP, this.originExcess());
    const plan = waterFill({
      excessFans: excess,
      targets: TARGET_BAR_IDS.map((id) => {
        const v = this.venues.get(id)!;
        return {
          venueId: id,
          waitMin: v.live.effectiveWaitMin,
          serviceRatePerMin: v.node.serviceRatePerMin,
          open: this.targetIsOpen(id),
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
    const { winnerByVenue } = runSponsorAuction([...TARGET_BAR_IDS], this.spentBySponsor);
    const pct = discountPctForTier(this.stepper.tier);
    const allocations: CampaignAllocation[] = plan.allocations.map((a) => {
      const sponsorName = winnerByVenue[a.venueId] ?? 'Ursus';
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
        ? `${VENUE_BY_ID[ORIGIN_ID].shortName} e plin. La ${VENUE_BY_ID[first.venueId]?.shortName} aștepți ~${Math.max(1, Math.round(first.currentWaitMin))} min, la ${first.walkMin} min pe jos · −${pct}% (max ${fmtRon(first.discountCapRon)} RON) oferit de ${first.sponsorName}, valabil 15 min.`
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

  private maybeProposeCampaign(nowMs: number): void {
    if (this.proposedCampaign || (this.activeCampaign && this.activeCampaign.status === 'active')) return;
    const origin = this.venues.get(ORIGIN_ID);
    if (!origin || origin.live.effectiveWaitMin < 9) return;
    const excess = Math.min(SURGE_DEMO_CAP, this.originExcess());
    if (excess < 20) return;
    this.proposedCampaign = this.buildCampaign(excess, nowMs);
    this.bumpPlan();
  }

  /**
   * Approve. With `reviewed`, only the exact candidate the operator saw at that
   * input revision is approved (else `stale_plan`); without it (demo conductor)
   * the current proposal or a fresh one is used.
   */
  approveCampaign(
    forceCap?: number,
    reviewed?: { candidateId: string; inputRevision: number },
  ): { ok: boolean; reason?: string; campaign?: VoucherCampaign; planRevision?: number } {
    const nowMs = this.now();
    if (this.activeCampaign && this.activeCampaign.status === 'active') {
      return { ok: true, campaign: this.activeCampaign, reason: 'ALREADY_ACTIVE' };
    }
    let c = this.proposedCampaign;
    if (reviewed) {
      if (!c || c.campaignId !== reviewed.candidateId || reviewed.inputRevision !== this.planRevision) {
        return { ok: false, reason: 'stale_plan', planRevision: this.planRevision };
      }
    } else if (!c || (forceCap !== undefined && c.totalCap !== forceCap)) {
      c = this.buildCampaign(forceCap ?? Math.max(SURGE_DEMO_CAP, this.originExcess()), nowMs);
    }
    if (!c) return { ok: false, reason: 'NO_OPEN_TARGETS' };
    c.status = 'active';
    c.createdAtMs = nowMs;
    c.expiresAtMs = nowMs + CAMPAIGN_TTL_MS;
    for (const a of c.allocations) a.status = 'active';
    this.activeCampaign = c;
    this.proposedCampaign = null;
    this.stepper = { ...this.stepper, lowTicks: 0, highTicks: 0 };
    this.claimTimesMs = [];
    this.db.upsertCampaign(c);
    this.ledger.ensureBudget(c.campaignId, Math.round(c.budgetCeilingEur * 100));
    this.syncSlots(c);
    this.bumpPlan();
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
    return { ok: true, campaign: c, planRevision: this.planRevision };
  }

  /**
   * Re-run the allocator over the Campaign's remaining slots. Withdrawn /
   * paused Target bars keep only what is already Claimed; the rest is
   * water-filled over the open ones. Total never exceeds the approved Cap.
   */
  private rebalanceActiveCampaign(): void {
    const c = this.activeCampaign;
    if (!c || c.status !== 'active') return;
    const open = c.allocations.filter((a) => a.status !== 'withdrawn');
    for (const a of c.allocations) if (a.status === 'withdrawn') a.cap = committed(a);
    const frozen = c.allocations.filter((a) => a.status === 'withdrawn').reduce((s, a) => s + a.cap, 0);
    const claimedOpen = open.reduce((s, a) => s + committed(a), 0);
    const remaining = Math.max(0, c.totalCap - frozen - claimedOpen);
    const plan = waterFill({
      excessFans: remaining,
      targets: open.map((a) => {
        const v = this.venues.get(a.venueId)!;
        return {
          venueId: a.venueId,
          waitMin: v.live.effectiveWaitMin,
          serviceRatePerMin: v.node.serviceRatePerMin,
          open: true,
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

    // closed-loop discount every 10 ticks
    if (this.tick % 10 === 0) {
      const windowMs = 10 * this.tickMs;
      this.claimTimesMs = this.claimTimesMs.filter((t) => nowMs - t < windowMs);
      const claimPace = this.claimTimesMs.length / (windowMs / 60_000);
      const used = c.allocations.reduce((s, a) => s + committed(a), 0);
      const remainingMin = Math.max(1, (c.expiresAtMs - nowMs) / 60_000);
      const neededPace = Math.max(0, c.totalCap - used) / remainingMin;
      if (neededPace > 0) {
        const next = stepDiscount(this.stepper, claimPace, neededPace);
        if (next.tier !== this.stepper.tier) {
          const pct = discountPctForTier(next.tier);
          for (const a of c.allocations) {
            a.discountPct = pct;
            a.discountTier = next.tier;
          }
          c.discountPct = pct;
          this.lastAlertRo = `Ritm revendicări ${round1(claimPace)}/min vs ${round1(neededPace)}/min necesar · reducere ajustată la −${pct}%`;
          this.db.upsertCampaign(c);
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
    const origin = this.venues.get(ORIGIN_ID);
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
      const r = this.claim({ deviceId: `crowd-${this.tick.toString(36)}-${Math.floor(this.rand() * 1e9).toString(36)}` });
      if (!r.ok || !r.voucher) break;
      if (this.rand() >= CROWD_REDEEM_SHARE) continue; // some never show up: they Expire and give the slot back
      const target = this.venues.get(r.voucher.venueId);
      const lineMin = target ? Math.max(0, target.live.effectiveWaitMin - counterMinOf(target.node)) : 2;
      this.modelledRedeems.push({
        voucherId: r.voucher.voucherId,
        venueId: r.voucher.venueId,
        dueSimSec: this.simSec + walkSecBetween(ORIGIN_ID, r.voucher.venueId) + (lineMin + counterMinOf(target?.node)) * 60,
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

  /** Sign one pass (pure: nothing is registered until the claim commits) */
  private buildVoucher(
    c: VoucherCampaign,
    a: CampaignAllocation,
    deviceId: string,
    rally: { squadId: string; rallyId: string; rallySize: number } | undefined,
    nowMs: number,
    source: PassSource,
  ): IssuedVoucher {
    const expiresAtSec = Math.floor(nowMs / 1000) + VOUCHER_TTL_SEC;
    const sign = () =>
      this.crypto.signVoucher({
        venueId: a.venueId,
        campNum: c.campNum,
        discountPct: a.discountPct,
        expiresAtSec,
        isSquadRally: !!rally,
      });
    let signed = sign();
    for (let i = 0; i < 4 && (this.vouchers.has(signed.voucherId) || this.byShortCode.has(signed.shortCode)); i++) {
      signed = sign();
    }
    return {
      source,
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
    };
  }

  /** Inside the claim transaction: the pass row and the voucher row */
  private persistPass(c: VoucherCampaign, v: IssuedVoucher, baseCents: number, bonusCents: number): void {
    this.ledger.insertPass({
      tokenId: v.voucherId,
      campaignId: c.campaignId,
      venueId: v.venueId,
      minuteUtc: this.minuteOf(c),
      rallyId: v.rallyId ?? null,
      rallySize: v.rallySize ?? 1,
      subjectId: v.claimedByDeviceId,
      sponsor: v.sponsorName,
      baseCents,
      bonusCents,
      source: voucherSource(v),
      issuedMs: v.issuedAtMs,
      expiresMs: v.expiresAtSec * 1000,
    });
    this.db.upsertVoucher(v);
  }

  /** After commit: in-memory projection + the walk to the Target bar */
  private registerVoucher(v: IssuedVoucher, nowMs: number): void {
    this.vouchers.set(v.voucherId, v);
    this.byShortCode.set(v.shortCode, v.voucherId);
    const origin = this.venues.get(ORIGIN_ID);
    if (origin && origin.trueQueue >= 1) {
      origin.trueQueue -= 1;
      this.departures.set(ORIGIN_ID, (this.departures.get(ORIGIN_ID) ?? 0) + 1);
    }
    this.walkers.push({ venueId: v.venueId, arriveSimSec: this.simSec + walkSecBetween(ORIGIN_ID, v.venueId) });
    this.claimTimesMs.push(nowMs);
  }

  private conflict(code: ClaimConflict, legacy: string): ClaimResult {
    return { ok: false, reason: legacy, code };
  }

  /**
   * Claim = one BEGIN IMMEDIATE transaction: idempotency record, conditional
   * slot + budget updates (exactly one row each), one pass per member, the hold
   * effect. Any failure (incl. signing) rolls everything back.
   */
  claim(req: ClaimRequest): ClaimResult {
    const nowMs = this.now();
    if (!req.deviceId) return { ok: false, reason: 'MISSING_DEVICE' };
    const reqHash = createHash('sha256')
      .update(JSON.stringify([req.venueId ?? null, req.squadId ?? null, req.partySize ?? null, req.rosterHash ?? null]))
      .digest('hex');
    if (req.idempotencyKey) {
      const prev = this.ledger.findRequest(req.deviceId, req.idempotencyKey);
      if (prev) {
        if (prev.hash !== reqHash) return { ok: false, reason: 'IDEMPOTENCY_KEY_REUSED', code: 'idempotency_mismatch' };
        return JSON.parse(prev.result) as ClaimResult;
      }
    }
    const c = this.activeCampaign;
    if (!c || c.status !== 'active' || c.expiresAtMs <= nowMs) return { ok: false, reason: 'NO_ACTIVE_CAMPAIGN' };

    if (req.squadId) return this.claimRally(c, req, reqHash, nowMs);

    // one live Voucher per device per Campaign
    for (const v of this.vouchers.values()) {
      if (v.campaignId === c.campaignId && v.claimedByDeviceId === req.deviceId && v.status === 'claimed' && !v.squadId) {
        return { ok: true, voucher: v, reason: 'ALREADY_CLAIMED' };
      }
    }

    const eligible = this.eligibleAllocations();
    let a = req.venueId ? eligible.find((x) => x.venueId === req.venueId) : undefined;
    if (!a) a = eligible[0];
    if (!a || committed(a) + 1 > a.cap) {
      const paused = c.allocations.some((x) => x.status === 'withdrawn');
      return this.conflict(paused && !eligible.length ? 'paused' : 'capacity', 'SOLD_OUT');
    }
    const base = this.baseCents(c);
    const source = req.source ?? (/^(crowd|sim|demo)-/.test(req.deviceId) ? 'simulation' : 'observed');
    let result: ClaimResult;
    try {
      result = this.ledger.tx(() => {
        this.ledger.allocate(a.venueId, this.minuteOf(c), 1);
        const voucher = this.buildVoucher(c, a, req.deviceId, undefined, nowMs, source);
        this.ledger.hold(c.campaignId, base, `${effectPrefix(source)}hold:${voucher.voucherId}`, nowMs);
        this.persistPass(c, voucher, base, 0);
        const r: ClaimResult = {
          ok: true,
          voucher,
          heldCents: base,
          reason: req.venueId && req.venueId !== a.venueId ? 'SPILLOVER' : undefined,
        };
        if (req.idempotencyKey) this.ledger.saveRequest(req.deviceId, req.idempotencyKey, reqHash, r, nowMs);
        return r;
      });
    } catch (e) {
      if (e instanceof LedgerConflict) return this.conflict(e.reason, e.reason === 'budget' ? 'BUDGET_EXHAUSTED' : 'SOLD_OUT');
      throw e;
    }
    a.claimed += 1;
    if (committed(a) >= a.cap) a.status = 'exhausted';
    this.registerVoucher(result.voucher!, nowMs);
    this.db.upsertCampaign(c);
    return result;
  }

  /** Members' ids in join order; a different hash at claim time means the roster changed */
  rosterHash(squad: SquadGroup): string {
    return createHash('sha256')
      .update(squad.members.map((m) => m.memberId).join('|'))
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * Squad Rally: one Voucher per Squad member, all at the same Target bar, in
   * one transaction (all-or-nothing). If the preferred bar lacks seats it
   * spills over to the next open bar that has a slot for every member. A party
   * of >= 3 also holds the maximum group bonus.
   */
  private claimRally(c: VoucherCampaign, req: ClaimRequest, reqHash: string, nowMs: number): ClaimResult {
    const squad = this.squads.get(req.squadId!);
    if (!squad) return { ok: false, reason: 'SQUAD_NOT_FOUND' };
    if (!squad.members.some((m) => m.memberId === req.deviceId)) return { ok: false, reason: 'NOT_A_MEMBER' };
    if (req.rosterHash && req.rosterHash !== this.rosterHash(squad)) return this.conflict('roster_changed', 'ROSTER_CHANGED');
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
    const eligible = this.eligibleAllocations().sort((x, y) => {
      if (req.venueId) {
        if (x.venueId === req.venueId) return -1;
        if (y.venueId === req.venueId) return 1;
      }
      const wx = this.venues.get(x.venueId)?.live.effectiveWaitMin ?? 99;
      const wy = this.venues.get(y.venueId)?.live.effectiveWaitMin ?? 99;
      return wx - wy;
    });
    const a = eligible.find((x) => x.cap - committed(x) >= k);
    if (!a) return this.conflict('capacity', 'NOT_ENOUGH_SEATS');
    const base = this.baseCents(c);
    const bonus = k >= 3 ? GROUP_BONUS_CENTS : 0;
    const source = req.source ?? (/^(crowd|sim|demo)-/.test(req.deviceId) ? 'simulation' : 'observed');
    const rally = { squadId: squad.squadId, rallyId: `rally-${nowMs.toString(36)}-${randomBytes(3).toString('hex')}`, rallySize: k };
    let result: ClaimResult;
    try {
      result = this.ledger.tx(() => {
        this.ledger.allocate(a.venueId, this.minuteOf(c), k);
        this.ledger.hold(c.campaignId, k * (base + bonus), `${effectPrefix(source)}hold:${rally.rallyId}`, nowMs);
        const vouchers = members.map((m) => this.buildVoucher(c, a, m.memberId, rally, nowMs, source));
        for (const v of vouchers) this.persistPass(c, v, base, bonus);
        // initiator's Voucher first
        vouchers.sort((x, y) => (x.claimedByDeviceId === req.deviceId ? -1 : y.claimedByDeviceId === req.deviceId ? 1 : 0));
        const r: ClaimResult = {
          ok: true,
          voucher: vouchers[0],
          vouchers,
          heldCents: k * (base + bonus),
          reason: req.venueId && req.venueId !== a.venueId ? 'SPILLOVER' : undefined,
        };
        if (req.idempotencyKey) this.ledger.saveRequest(req.deviceId, req.idempotencyKey, reqHash, r, nowMs);
        return r;
      });
    } catch (e) {
      if (e instanceof LedgerConflict) return this.conflict(e.reason, e.reason === 'budget' ? 'BUDGET_EXHAUSTED' : 'NOT_ENOUGH_SEATS');
      throw e;
    }
    a.claimed += k;
    if (committed(a) >= a.cap) a.status = 'exhausted';
    for (const v of result.vouchers!) this.registerVoucher(v, nowMs);
    squad.activeRally = {
      rallyId: rally.rallyId,
      targetVenueId: a.venueId,
      targetVenueName: a.venueName,
      seatsReserved: k,
      discountPct: a.discountPct,
      sponsorName: a.sponsorName,
      expiresAtSec: result.vouchers![0].expiresAtSec,
      initiatedBy: squad.members.find((m) => m.memberId === req.deviceId)?.displayName ?? 'Squad',
    };
    this.db.upsertSquad(squad);
    this.db.upsertCampaign(c);
    return result;
  }

  // ---------------- redemption ----------------

  private shortCodeAllowed(venueId: string, nowMs: number): boolean {
    const arr = (this.shortCodeLookups.get(venueId) ?? []).filter((t) => nowMs - t < 60_000);
    if (arr.length >= SHORTCODE_LOOKUPS_PER_MIN) {
      this.shortCodeLookups.set(venueId, arr);
      return false;
    }
    arr.push(nowMs);
    this.shortCodeLookups.set(venueId, arr);
    return true;
  }

  /**
   * Reconcile one scan. Re-verifies the signed QR, checks the scanner venue and
   * the observed time against issuance and expiry, then settles the held base
   * (and the group bonus on the final distinct member) exactly once. Terminal
   * outcomes: accepted | duplicate (same scanner) | conflict (another scanner,
   * or after reconciliation closed) | rejected. Only `retryable` is not final.
   */
  redeem(req: RedeemRequest): RedeemResult {
    const nowMs = this.now();
    const scannerId = req.scannerId || 'server';
    const eventId = req.eventId || `ev-${nowMs.toString(36)}-${randomBytes(4).toString('hex')}`;
    if (req.eventId) {
      const prev = this.ledger.findScan(scannerId, req.eventId);
      if (prev) {
        const v = prev.tokenId ? this.vouchers.get(prev.tokenId) : undefined;
        const status = prev.status as RedeemStatus;
        const ok = status === 'accepted' || status === 'duplicate';
        return { ok, status, reason: prev.reason ?? undefined, eventId, voucher: v, duplicate: status === 'duplicate' || undefined, error: ok ? undefined : prev.reason?.toUpperCase() };
      }
    }
    const finish = (status: RedeemStatus, reason: string | undefined, v?: IssuedVoucher, extra: Partial<RedeemResult> = {}): RedeemResult => {
      this.ledger.recordScan(scannerId, eventId, v?.voucherId ?? null, status, reason ?? null, nowMs);
      if (status === 'conflict' && v) this.ledger.effect(v.campaignId, `${effectPrefix(voucherSource(v))}conflict:${eventId}`, 0, 0, nowMs);
      const ok = status === 'accepted' || status === 'duplicate';
      return { ok, status, reason, eventId, voucher: v, error: ok ? undefined : reason?.toUpperCase(), ...extra };
    };
    if (!req.venueId) return finish('rejected', 'missing_venue');
    let voucherId = req.voucherId?.toLowerCase();

    if (req.qrPayload) {
      const ver = verifyVoucherOffline(req.qrPayload, req.venueId, this.crypto.publicKeyHex, Math.floor(nowMs / 1000) + 86_400);
      if (!ver.valid && ver.code !== 'EXPIRED') return finish('rejected', ver.code.toLowerCase());
      voucherId = ver.payload?.voucherId ?? voucherId;
    }
    if (!voucherId && req.shortCode) {
      if (!this.shortCodeAllowed(req.venueId, nowMs)) {
        return { ok: false, status: 'rejected', reason: 'rate_limited', error: 'RATE_LIMITED', eventId, retryable: true };
      }
      const norm = normalizeShortCode(req.shortCode);
      voucherId = norm ? this.byShortCode.get(norm) : undefined;
      if (!voucherId) return finish('rejected', 'not_found');
    }
    if (!voucherId) return finish('rejected', 'missing_voucher');
    const v = this.vouchers.get(voucherId);
    if (!v) return finish('rejected', 'not_found');
    if (v.venueId !== req.venueId) return finish('rejected', 'wrong_venue', v);

    // one accepted redemption per token: same scanner = identical retry, another = conflict
    if (v.status === 'redeemed' || this.redeemedIds.has(v.voucherId)) {
      const by = this.redeemedBy.get(v.voucherId) ?? 'server';
      return by === scannerId ? finish('duplicate', 'already_redeemed', v, { duplicate: true }) : finish('conflict', 'redeemed_elsewhere', v);
    }
    const redeemedAtMs = Math.min(nowMs, req.redeemedAtMs ?? req.clientTsMs ?? nowMs);
    // a Voucher shown before it expired counts even if the till synced later (grace 30 s)
    if (redeemedAtMs > v.expiresAtSec * 1000 + 30_000) return finish('rejected', 'expired', v);
    if (redeemedAtMs < v.issuedAtMs - SCAN_SKEW_MS) return finish('rejected', 'before_issue', v);
    // reconciliation already closed: flag for review, never an automatic debit
    if (this.ledger.passState(v.voucherId) === 'released') return finish('conflict', 'late_after_close', v);

    const offline = !!req.offline || (req.redeemedAtMs !== undefined && nowMs - req.redeemedAtMs > 5_000);
    const source = voucherSource(v);
    const wasClaimed = v.status === 'claimed';
    const prevState = { status: v.status, via: v.redeemedVia, at: v.redeemedAtMs };
    setVoucherStatus(v, 'redeemed', offline ? 'offline' : 'online');
    v.redeemedAtMs = redeemedAtMs;
    let settled = 0;
    try {
      settled = this.ledger.tx(() => {
        const cents = this.ledger.settle(v.voucherId, nowMs);
        this.db.upsertVoucher(v);
        this.db.insertRedemption({
          voucherId: v.voucherId,
          venueId: v.venueId,
          method: req.method ?? (req.shortCode ? 'short_code' : 'ed25519_qr'),
          offline,
          redeemedAtMs,
          syncedAtMs: nowMs,
          source,
          scannerId,
        });
        this.ledger.recordScan(scannerId, eventId, v.voucherId, 'accepted', null, nowMs);
        return cents;
      });
    } catch {
      v.status = prevState.status;
      v.redeemedVia = prevState.via;
      v.state = legacyState(prevState.status, prevState.via);
      v.redeemedAtMs = prevState.at;
      return { ok: false, status: 'rejected', reason: 'storage_busy', error: 'STORAGE_BUSY', eventId, retryable: true };
    }
    this.redeemedIds.add(v.voucherId);
    this.redeemedBy.set(v.voucherId, scannerId);
    // Claimed -> Redeemed moves the slot from `claimed` to `redeemed` (an expired pass already left `claimed`)
    const alloc = this.allocFor(v.campaignId, v.venueId);
    if (alloc) {
      if (wasClaimed) alloc.claimed = Math.max(0, alloc.claimed - 1);
      alloc.redeemed += 1;
    }
    if (settled > 0) this.spentBySponsor[v.sponsorName] = (this.spentBySponsor[v.sponsorName] ?? 0) + settled / 100;

    // FLIK sample: claim->redeem minus walking time = queue wait at the Target bar
    const venue = this.venues.get(v.venueId);
    if (venue && v.campaignId !== STAFF_DEMO_CAMPAIGN_ID) {
      const sample = (redeemedAtMs - v.issuedAtMs) / 60_000 * this.simSpeed - walkMinBetween(ORIGIN_ID, v.venueId);
      if (sample >= 0 && sample < 45) {
        venue.flikBuffer.push(sample);
        venue.flikTotal += 1;
      }
    }
    if (this.activeCampaign) this.db.upsertCampaign(this.activeCampaign);
    return { ok: true, status: 'accepted', eventId, voucher: v };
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
   * /staff demo panel: a valid token for this bar (an unredeemed live Voucher if one
   * exists, otherwise a demo Voucher the server registers so it redeems online too),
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
      (v) => v.venueId === venueId && v.status === 'claimed' && v.expiresAtSec > nowSec + 60,
    );
    let valid: NonNullable<ReturnType<RadarStore['demoTokens']>['valid']>;
    if (live) {
      valid = { voucherId: live.voucherId, qrPayload: live.qrPayload, shortCode: live.shortCode, expiresAtSec: live.expiresAtSec, discountPct: live.discountPct, isLiveVoucher: true };
    } else {
      const expiresAtSec = nowSec + VOUCHER_TTL_SEC;
      const signed = this.crypto.signVoucher({ venueId, campNum: 0, discountPct, expiresAtSec, isSquadRally: false });
      const sponsorName = alloc?.sponsorName ?? node.sponsorAffinity ?? 'Ursus';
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
      };
      this.vouchers.set(v.voucherId, v);
      this.byShortCode.set(v.shortCode, v.voucherId);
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

  setVenueStatus(venueId: string, opStatus: VenueOperationalStatus, staffOverride?: StaffOverrideBand): { ok: boolean; error?: string } {
    const v = this.venues.get(venueId);
    if (!v) return { ok: false, error: 'UNKNOWN_VENUE' };
    v.opStatus = opStatus;
    if (staffOverride) v.staffOverride = staffOverride;
    v.live.opStatus = opStatus;
    v.live.staffOverride = v.staffOverride;
    if (opStatus !== 'open') v.live.severity = 'paused';
    // durable: a restart keeps the pause; new claims stop at the slot immediately
    this.ledger.savePause(venueId, opStatus, v.staffOverride, this.now());
    this.ledger.setVenueAccepting(venueId, opStatus === 'open');
    this.bumpPlan();
    // kill switch: withdraw immediately and re-run the allocator now, not at the next tick
    const c = this.activeCampaign;
    if (c && c.status === 'active') {
      const a = c.allocations.find((x) => x.venueId === venueId);
      if (a) {
        a.status = opStatus === 'open' ? (committed(a) >= a.cap ? 'exhausted' : 'active') : 'withdrawn';
        this.rebalanceActiveCampaign();
      }
    }
    if (opStatus !== 'open') this.lastAlertRo = `${v.node.shortName} pus pe pauză de staff (${opStatus}).`;
    return { ok: true };
  }

  // ---------------- squads ----------------

  private newJoinCode(): string {
    for (;;) {
      let s = '';
      for (let i = 0; i < 6; i++) s += CROCKFORD[Math.floor(this.rand() * 32)];
      if (![...this.squads.values()].some((q) => q.joinCode === s)) return s;
    }
  }

  private makeMember(deviceId: string, displayName: string, idx: number): SquadMember {
    const origin = VENUE_BY_ID[ORIGIN_ID];
    return {
      memberId: deviceId,
      displayName: (displayName || 'Prieten').slice(0, 24),
      swatch: SWATCHES[idx % SWATCHES.length],
      lastZoneId: origin.id,
      lastZoneName: origin.shortName,
      source: 'self_confirm',
      checkedInAtMs: this.now(),
    };
  }

  createSquad(deviceId: string, displayName: string, ageBand?: string): { ok: boolean; error?: string; squad?: SquadGroup } {
    if (!deviceId) return { ok: false, error: 'MISSING_DEVICE' };
    if (ageBand === 'under16') return { ok: false, error: 'AGE_GATE_16' };
    const existing = [...this.squads.values()].find((s) => s.members.some((m) => m.memberId === deviceId));
    if (existing) return { ok: true, squad: existing };
    const nowMs = this.now();
    const squad: SquadGroup = {
      squadId: `sq-${nowMs.toString(36)}-${Math.floor(this.rand() * 1e6).toString(36)}`,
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
    this.db.upsertSquad(squad);
    return { ok: true, squad };
  }

  leaveSquad(deviceId: string, squadId: string): { ok: boolean } {
    const squad = this.squads.get(squadId);
    if (!squad) return { ok: true };
    squad.members = squad.members.filter((m) => m.memberId !== deviceId);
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
  }): { ok: boolean; error?: string } {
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

    const atMs = Math.min(nowMs, body.clientTsMs ?? nowMs);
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
      id: `ci-${atMs.toString(36)}-${deviceId}`.slice(0, 64),
      deviceId,
      zoneId,
      squadId: body.squadId ?? null,
      source,
      atMs,
    };
    this.checkins.push(row);
    if (!last || atMs >= last.atMs) this.lastCheckinByDevice.set(deviceId, row);
    this.db.insertCheckin(row);

    // squad location = zone of the last check-in (only for members of that squad)
    for (const s of this.squads.values()) {
      if (body.squadId && s.squadId !== body.squadId) continue;
      const m = s.members.find((x) => x.memberId === deviceId);
      if (m && atMs >= m.checkedInAtMs - 1000) {
        m.lastZoneId = zone.id;
        m.lastZoneName = zone.shortName;
        m.source = source;
        m.checkedInAtMs = atMs;
        this.db.upsertSquad(s);
      }
    }
    return { ok: true };
  }

  friction(body: { deviceId: string; venueId: string; code: FrictionCode }): { ok: boolean; error?: string } {
    const nowMs = this.now();
    const v = this.venues.get(body.venueId);
    if (!v) return { ok: false, error: 'UNKNOWN_VENUE' };
    const codes: FrictionCode[] = ['queue_surge', 'stock_out', 'heat_water', 'pos_offline'];
    if (!codes.includes(body.code)) return { ok: false, error: 'BAD_CODE' };
    const key = `${body.deviceId}|${body.venueId}|${body.code}`;
    const last = this.frictionCooldown.get(key);
    if (last && nowMs - last < FRICTION_COOLDOWN_MS) return { ok: true };
    this.frictionCooldown.set(key, nowMs);
    v.frictionEvents.push({ code: body.code, atMs: nowMs });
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

  /** Remaining Vouchers per open Target bar for the CAPPED_VOUCHERS branch */
  private capPlan(brokenVenueId: string | null): Record<string, number> | undefined {
    const c = this.activeCampaign;
    if (!c || c.status !== 'active') return undefined;
    return Object.fromEntries(
      c.allocations.map((a) => [a.venueId, a.status === 'withdrawn' || a.venueId === brokenVenueId ? 0 : Math.max(0, a.cap - committed(a))]),
    );
  }

  runTwin(params?: Partial<Omit<WhatIfParams, 'policy'>>, horizonMin = 20): TwinRunResult {
    const base = this.twinInputs();
    const capPlan = this.capPlan(params?.brokenVenueId ?? base.brokenVenueId);
    const r = runDigitalTwin({
      ...base,
      horizonMin,
      setDelayMin: params?.setDelayMin ?? 0,
      ambientTempC: params?.ambientTempC ?? base.ambientTempC,
      brokenVenueId: params?.brokenVenueId !== undefined ? params.brokenVenueId : base.brokenVenueId,
      capPlan,
    });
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
   * Ops what-if on a copy of the live inputs. Nothing in the store changes: the
   * public forecast stays the approved one. Returns a private scenario id, the
   * named per-venue series per policy and the input revision it was built on.
   */
  whatIf(params: Omit<WhatIfParams, 'policy'>): {
    scenarioId: string;
    inputRevision: number;
    horizonMin: number;
    summary: Record<Policy, WhatIfBranchSummary>;
    series: Record<Policy, Record<string, number[]>>;
    forecast: ForecastPoint[];
    elapsedMs: number;
  } {
    const base = this.twinInputs();
    const brokenVenueId = params.brokenVenueId && VENUE_BY_ID[params.brokenVenueId] ? params.brokenVenueId : null;
    const p = buildPreview(
      {
        ...base,
        horizonMin: 15,
        setDelayMin: Math.max(0, Math.min(30, Number(params.setDelayMin) || 0)),
        ambientTempC: Math.max(24, Math.min(38, Number(params.ambientTempC) || this.ambientTempC)),
        brokenVenueId: brokenVenueId ?? base.brokenVenueId,
        capPlan: this.capPlan(brokenVenueId ?? base.brokenVenueId),
      },
      clockLabel(DEMO_CLOCK_START_MIN + this.simSec / 60),
    );
    return {
      scenarioId: `scn-${this.planRevision}-${randomBytes(4).toString('hex')}`,
      inputRevision: this.planRevision,
      horizonMin: 15,
      summary: p.summary,
      series: {
        NO_ACTION: p.branches.NO_ACTION.waitSeries,
        MAP_ONLY: p.branches.MAP_ONLY.waitSeries,
        CAPPED_VOUCHERS: p.branches.CAPPED_VOUCHERS.waitSeries,
      },
      forecast: p.forecast,
      elapsedMs: p.elapsedMs,
    };
  }

  copilotContext(): CopilotContext {
    return {
      state: this.snapshot(),
      runWhatIf: (p) => {
        const r = runDigitalTwin({ ...this.twinInputs(), ...p, horizonMin: 15 });
        return {
          NO_ACTION: r.branches.NO_ACTION.summary,
          MAP_ONLY: r.branches.MAP_ONLY.summary,
          CAPPED_VOUCHERS: r.branches.CAPPED_VOUCHERS.summary,
        };
      },
      previewPlan: () => this.planPreview(),
    };
  }

  private rebuildForecast(): void {
    const nowSimMin = this.simSec / 60;
    const pts: ForecastPoint[] = [];
    const hist = this.observedHistory;
    const currentMin = Math.floor(nowSimMin);
    for (let off = -30; off <= 0; off++) {
      const h = hist.find((x) => x.simMin === currentMin + off);
      if (!h && off !== 0) continue;
      pts.push({
        minuteOffset: off,
        label: clockLabel(DEMO_CLOCK_START_MIN + currentMin + off),
        observedMin: h ? h.worst : this.worstBarWait(),
        noActionMin: off === 0 ? this.worstBarWait() : null,
        mapOnlyMin: off === 0 ? this.worstBarWait() : null,
        cappedVouchersMin: off === 0 ? this.worstBarWait() : null,
      });
    }
    const t = this.twin;
    for (let off = 1; off <= 20; off++) {
      pts.push({
        minuteOffset: off,
        label: clockLabel(DEMO_CLOCK_START_MIN + currentMin + off),
        observedMin: null,
        noActionMin: t?.branches.NO_ACTION.worstSeries[off] ?? null,
        mapOnlyMin: t?.branches.MAP_ONLY.worstSeries[off] ?? null,
        cappedVouchersMin: t?.branches.CAPPED_VOUCHERS.worstSeries[off] ?? null,
      });
    }
    this.forecast = pts;
  }

  // ---------------- snapshot ----------------

  snapshot(): RadarWorldState {
    const nowMs = this.now();
    this.refreshCampaignLive(this.proposedCampaign);
    this.refreshCampaignLive(this.activeCampaign);
    const venues: Record<string, VenueLiveState> = {};
    for (const [id, v] of this.venues) venues[id] = v.live;

    const all = [...this.vouchers.values()];
    // staff demo tokens are not fan Vouchers: keep them out of Live figures
    const real = all.filter((v) => v.campaignId !== STAFF_DEMO_CAMPAIGN_ID);
    // observed = real fans at real tills; simulated and staff tests stay in their own counts
    const allRedeemed = all.filter((v) => v.status === 'redeemed');
    const redeemed = allRedeemed.filter((v) => voucherSource(v) === 'observed');
    const simulated = allRedeemed.filter((v) => voucherSource(v) === 'simulation').length;
    const staffDemo = allRedeemed.filter((v) => voucherSource(v) === 'staff-demo').length;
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
    // Revenue at risk (Modelled): lost orders/h × AOV, only at jammed bars
    const atRisk = Object.values(venues).reduce((s, v) => s + (v.severity === 'jam' ? v.atRiskGmvEurPerHr : 0), 0);
    const fansShifted = real.filter((v) => v.status !== 'expired').length;
    const { bids } = runSponsorAuction([...TARGET_BAR_IDS], this.spentBySponsor);

    const visibleVouchers = all
      .filter((v) => v.status !== 'expired' || nowMs - v.expiresAtSec * 1000 < 30 * 60_000)
      .sort((a, b) => b.issuedAtMs - a.issuedAtMs)
      .slice(0, 600);

    return {
      tick: this.tick,
      serverTimeMs: nowMs,
      simClockLabel: clockLabel(DEMO_CLOCK_START_MIN + this.simSec / 60),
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
        worstWaitMin: this.worstBarWait(),
        atRiskGmvEurPerHr: Math.round(atRisk),
        directVerifiedGmvEur: e.directVerifiedGmvEur,
        netIncrementalGmvEur: e.netIncrementalDirectGmvEur,
        sponsorDiscountSpendEur: e.sponsorDiscountSpendEur,
        mediaFeeRevenueEur: e.mediaFeeRevenueEur,
        totalSponsorSpendEur: e.totalSponsorSpendEur,
        directRoasAllIn: e.directRoasAllIn,
        netRoasAllIn: e.netIncrementalRoasAllIn,
        allInCpaEur: e.allInCpaEur,
        verifiedRedemptions: redeemed.length,
        observedRedemptions: redeemed.length,
        estimatedGmvEur: e.directVerifiedGmvEur,
        simulatedRedemptions: simulated,
        simulatedGmvEur: round2(simulated * econ.aov),
        staffDemoRedemptions: staffDemo,
        offlineVerifiedRedemptions: offlineRedeemed,
        fansShifted,
        modeled: true,
      },
      lastAlertRo: this.lastAlertRo,
      planRevision: this.planRevision,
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
        this.lastAlertRo = v.posOutage ? null : 'Sunset Bar: POS repornit.';
        return { ok: true };
      }
      case 'simulate_squad_rally':
        return this.simulateSquadRally();
      case 'set_mode': {
        const m = extra.mode === 'promenade' ? 'promenade' : 'surge';
        this.mode = m;
        if (m === 'promenade') {
          this.surgeActive = false;
          this.setEndSimSec = null;
          this.proposedCampaign = null;
        }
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
    this.redeemedIds.clear();
    this.redeemedBy.clear();
    this.ledger.resetRun();
    this.bumpPlan();
    this.spentBySponsor = {};
    this.observedHistory = [];
    this.twinPinnedUntilMs = 0;
    for (const s of this.squads.values()) s.activeRally = undefined;
    this.db.resetCampaignData();
    this.resetVenues();
    this.runTwin();
  }

  /** Headliner just ended at 23:00: Bar Nord jams, Target bars still calm */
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
    this.lastAlertRo = 'Headliner terminat la 23:00 · Bar Nord se aglomerează';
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
        const r = this.claim({ deviceId, idempotencyKey: `${deviceId}-${i}` });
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
    const r = this.claim({ deviceId: squad.members[0].memberId, squadId: squad.squadId, venueId: 'sunset-bar' });
    return { ok: r.ok, error: r.reason && !r.ok ? r.reason : undefined };
  }
}
