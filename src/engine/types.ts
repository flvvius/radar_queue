import type { ManualPause } from './staff-pause.js';

export type VenueKind = 'stage' | 'bar' | 'food' | 'water' | 'toilet';

export type VenueOperationalStatus =
  | 'open'
  | 'paused_ice'
  | 'paused_pos'
  | 'paused_manual'
  | 'closed';

export type VenueHealthStatus = 'open' | 'unknown' | 'suspected_fault' | 'paused' | 'closed';

export interface AffectedPassAlertView {
  voucherId: string;
  shortCode: string;
  venueId: string;
  venueStatus: Exclude<VenueHealthStatus, 'open'>;
  holderDeviceId: string;
  expiresAt: number;
  message: string;
}

export interface ForecastAccuracyView {
  sampleCount: number;
  maeMin: number | null;
  biasMin: number | null;
  status: 'ready' | 'insufficient_data';
  minSamples: number;
  perVenue: Array<{ venueId: string; sampleCount: number; maeMin: number; biasMin: number }>;
  lastSampleAtMs: number | null;
}

export type QueueSeverity = 'clear' | 'build' | 'jam' | 'outage' | 'paused';

export type StaffOverrideBand = 'none' | 'green' | 'amber' | 'red';

export type FrictionCode = 'queue_surge' | 'stock_out' | 'heat_water' | 'pos_offline';

export type OperatingMode = 'surge' | 'promenade';

export type DiscountTier = 0 | 1 | 2;

export interface VenueNode {
  idx: number; // 0..255 uint8 used inside 81-byte Ed25519 voucher payload
  id: string; // stable internal id (also inside voucher payloads)
  name: string;
  shortName: string;
  zoneLabel: string;
  kind: VenueKind;
  x_m: number; // metres east of the official map origin (east = Marea Neagră)
  z_m: number; // metres south of the official map origin (south = Costinești village)
  svgX: number; // attendee map, 0..344
  svgY: number; // attendee map, 0..560
  footprint_m: [number, number]; // real footprint: long side, short side
  mapFeatureIds: string[]; // nibiru.net/harta feature ids this venue sits on
  lat: number;
  lng: number;
  serviceRatePerMin: number; // nominal orders/min
  /** Festival-night background demand as a multiple of serviceRatePerMin (surge mode).
   *  Below 1 leaves spare capacity; slightly above 1 holds a steady line in place by walk-aways. */
  baselineLoad?: number;
  /** Minutes at the counter once you reach it (order, pay, pour). Every displayed wait = line + this. */
  counterMin?: number;
  capacityPersons: number;
  avgTicketEur: number;
  targetEligible: boolean;
  sponsorAffinity?: string;
  promenadePerkRo?: string;
}

export interface VenueLiveState {
  id: string;
  waitMin: number;
  effectiveWaitMin: number; // velocity-weighted W + delta * clip(dW/dt)
  waitVelocityPerMin: number; // dW/dt
  posTapsPerMin: number;
  arrivalRatePerMin: number;
  serviceEfficiencyEta: number; // [0.05..1.25]
  outageProb: number; // IMM posterior P(POS_OUTAGE)
  queueLengthEst: number;
  severity: QueueSeverity;
  opStatus: VenueOperationalStatus;
  staffOverride: StaffOverrideBand;
  /** Staff pause length and deadline; set only while opStatus is paused_manual (issue #44). */
  manualPause?: ManualPause | null;
  flikSamples: number;
  checkinCount15m: number;
  frictionCounts: Record<FrictionCode, number>;
  atRiskGmvEurPerHr: number;
  waitForecastT15NoAction: number;
  waitForecastT15Capped: number;
  incomingPrewarmCount: number;
  incomingPrewarmUnder3m: number;
  incomingSquadsCount: number;
  isOfflineEstimate?: boolean;
  lastObservation?: { source: 'manual' | 'camera'; observedAtMs: number; count: number };
  /** 5-state operational health: open | unknown | suspected_fault | paused | closed */
  healthStatus?: VenueHealthStatus;  /** Sensor fleet as the server hears it; `simulated` marks the demo sensor rig */
  telemetry?: { simulated: boolean; sensorsOnline: number; sensorsTotal: number; lastPacketAtMs: number | null };
}

export interface CampaignAllocation {
  venueId: string;
  venueName: string;
  sponsorName: string;
  /** Most Vouchers committed at once (Claimed + Redeemed). Expired gives its slot back. */
  cap: number;
  /** Vouchers currently Claimed and not yet Redeemed or Expired */
  claimed: number;
  redeemed: number;
  /** Live discount % (closed-loop stepper: 10 -> 15 -> 20). Show this, never a constant. */
  discountPct: number;
  /** Most the discount can be worth, in EUR */
  discountCapEur: number;
  /** Same cap in RON (display currency for fans and staff) */
  discountCapRon: number;
  discountTier: DiscountTier;
  /** Target bar wait when the plan was made (Modelled) */
  expectedWaitBeforeMin: number;
  /** Projected Target bar wait once its Cap fills (Modelled) */
  expectedWaitAfterMin: number;
  /** Live display wait at this Target bar = venues[venueId].effectiveWaitMin, refreshed every tick */
  currentWaitMin: number;
  /** Walking time Origin bar -> this Target bar, minutes (show this as "min pe jos") */
  walkMin: number;
  walkMeters: number;
  /** walkMin + expectedWaitAfterMin: door-to-drink time. Not a walking time. */
  tripWaitMin: number;
  status: 'proposed' | 'active' | 'withdrawn' | 'exhausted';
}

export interface VoucherCampaign {
  campaignId: string;
  campNum: number; // uint16 for 81-byte Ed25519 binary token
  originVenueId: string;
  mode: OperatingMode;
  status: 'proposed' | 'active' | 'exhausted' | 'expired';
  createdAtMs: number;
  expiresAtMs: number;
  totalCap: number;
  budgetCeilingEur: number;
  mediaFeePerRedeemEur: number;
  fanCopyRo: string;
  allocations: CampaignAllocation[];
  /** Live display wait at the Origin bar = venues[originVenueId].effectiveWaitMin */
  originCurrentWaitMin: number;
  /** T+15 forecast at the Origin bar, no action / capped Vouchers (Modelled) */
  originForecastNoActionMin: number;
  originForecastCappedMin: number;
  /** Current discount of the Campaign (all Allocations share the stepper tier) */
  discountPct: number;
  discountCapEur: number;
  discountCapRon: number;
  /** Set when Ops edited and approved a reviewed draft (src/engine/offer-review.ts) */
  review?: { baseCampaignId: string; revision: number; changed: string[]; approvedAtMs: number };
  /** Set when an operator drafted it (server/campaign-drafts.ts): per-bar caps are kept as approved, never re-allocated */
  manualDraftId?: string;
}

/** Voucher lifecycle (GLOSSARY): Claimed -> Redeemed | Expired */
export type VoucherStatus = 'claimed' | 'redeemed' | 'expired';
/** @deprecated legacy state names; read `status` + `redeemedVia` instead */
export type LegacyVoucherState = 'active' | 'redeemed_online' | 'redeemed_offline' | 'expired';

export interface IssuedVoucher {
  source?: 'observed' | 'simulation' | 'staff-demo';
  voucherId: string; // 12-char hex (6 bytes)
  campaignId: string;
  campNum: number;
  venueId: string;
  venueIdx: number;
  venueName: string;
  sponsorName: string;
  discountPct: number;
  discountCapEur: number;
  shortCode: string; // Crockford Base32 e.g. NIB-7K4M
  qrPayload: string; // Q1:<108 b64url chars> = 111 chars total
  issuedAtMs: number;
  expiresAtSec: number;
  /** @deprecated always 1: a Voucher is for one fan. A Squad Rally issues one Voucher per member (see rallyId / rallySize). */
  partySize: number;
  squadId?: string;
  /** Set on every Voucher of one Squad Rally; rallySize = how many Vouchers that Rally issued */
  rallyId?: string;
  rallySize?: number;
  /** Shared suggested arrival, calculated from the longest walk. QR validity is independent. */
  rallyArrival?: { startMs: number; endMs: number };
  status: VoucherStatus;
  /** Only when status === 'redeemed': whether the till was online or offline at that moment */
  redeemedVia?: 'online' | 'offline';
  /** @deprecated derived from status + redeemedVia ('claimed' -> 'active') */
  state: LegacyVoucherState;
  redeemedAtMs?: number;
  claimedByDeviceId: string;
  /** Server-confirmed arrival pauses (#21). No coordinates; expiresAtSec already includes them. */
  arrivalPause?: import('./arrival-pause.js').ArrivalPause;
}

export interface SquadMember {
  memberId: string;
  displayName: string;
  swatch: string;
  lastZoneId: string;
  lastZoneName: string;
  source: 'qr_poster' | 'voucher_claim' | 'voucher_redeem' | 'pos_tap' | 'self_confirm';
  checkedInAtMs: number;
}

export interface SquadGroup {
  squadId: string;
  joinCode: string; // 6-char invite code
  createdAtMs: number;
  expiresAtMs: number; // next 06:00 Bucharest
  members: SquadMember[];
  activeRally?: {
    rallyId: string;
    targetVenueId: string;
    targetVenueName: string;
    seatsReserved: number;
    discountPct: number;
    sponsorName: string;
    expiresAtSec: number;
    initiatedBy: string;
  };
}

export interface SquadPing {
  id: string;
  squadId: string;
  fromName: string;
  targetMemberId: string;
  sentAtMs: number;
}

export interface ForecastPoint {
  minuteOffset: number; // -30..+20
  label: string;
  observedMin: number | null;
  noActionMin: number | null;
  mapOnlyMin: number | null;
  cappedVouchersMin: number | null;
}

export interface WhatIfParams {
  setDelayMin: number; // 0..30
  ambientTempC: number; // 24..38
  brokenVenueId: string | null; // e.g. 'sunset-bar'
  policy: 'NO_ACTION' | 'MAP_ONLY' | 'CAPPED_VOUCHERS';
}

export interface WhatIfBranchSummary {
  policy: 'NO_ACTION' | 'MAP_ONLY' | 'CAPPED_VOUCHERS';
  originPeakWaitMin: number;
  originEndWaitMin: number;
  targetMaxWaitMin: number;
  herdingOccurred: boolean;
  redemptions: number;
  directVerifiedGmvEur: number;
  netIncrementalGmvEur: number;
  sponsorSpendEur: number;
  directRoas: number;
  netRoas: number;
  lostGmvEur: number;
  waitsByVenue: Record<string, number>;
}

export interface SponsorAuctionBid {
  sponsorId: string;
  sponsorName: string;
  category: string;
  bidCpaEur: number;
  discountCapEur: number;
  mediaFeeEur: number;
  budgetTotalEur: number;
  budgetRemainingEur: number;
  relevanceScore: number;
  eScore: number;
  wonVenueIds: string[];
  guardrailNote: string;
}

export interface CopilotToolArtifact {
  tool:
    | 'get_live_venue_telemetry'
    | 'inspect_anomalies'
    | 'run_digital_twin_what_if'
    | 'compute_rebalance_plan'
    | 'get_sponsor_roi_report'
    | 'draft_attendee_copy';
  summary: string;
  metrics: Record<string, string | number>;
}

export interface CopilotResponse {
  id: string;
  query: string;
  locale: 'ro' | 'en';
  engineMode: 'llm_tools' | 'deterministic_fallback';
  latencyMs: number;
  headline: string;
  bullets: string[];
  artifacts: CopilotToolArtifact[];
  suggestedAction?: {
    type: 'APPROVE_CAMPAIGN' | 'TRIGGER_HEATWAVE' | 'PAUSE_BROKEN_BAR' | 'SWITCH_PROMENADE';
    label: string;
    venueId?: string;
  };
}

/** A measured count carries a timestamp. The other camera counts are simulated. */
export interface CrowdCamera { id: string; label: string; x_m: number; z_m: number; headingDeg: number; fovDeg: number; rangeM: number; count: number; venueId?: string; observedAtMs?: number }

/**
 * Simulated live crowd feed: phone location pings + fixed camera counts, fused into
 * a density grid in site metres (x_m/z_m frame of src/lib/site-model.ts).
 * Grid is row-major: index = row*cols+col; cell centre x = originX_m+(col+0.5)*cellM,
 * z = originZ_m+(row+0.5)*cellM. Densities are people/m².
 */
export interface CrowdFeed {
  simulated: true;
  cellM: number; originX_m: number; originZ_m: number; cols: number; rows: number;
  /** people/m² estimated from phone pings */
  phone: number[];
  /** people/m² from camera cones; -1 where no camera covers the cell */
  camera: number[];
  /** best estimate people/m² */
  fused: number[];
  cameras: CrowdCamera[];
  /** Latest sample of phone positions, capped (~600), for drawing people dots */
  pings: CrowdPing[];
  /** Walkway keys `a>b` (src/engine/site-walkways.ts) that moving pings point at by index */
  routes?: string[];
  phonePingsPerMin: number; peopleTotal: number;
}

/**
 * One people dot. A moving dot also carries a stable id, its walkway (index into
 * CrowdFeed.routes) and progress u 0..1 so the twin can glide it between feeds.
 * g = 1: a fan walking a Voucher redirect, t = that walk's total sim seconds.
 * Anonymous by design: never a device, Voucher or pass id.
 */
export interface CrowdPing { x_m: number; z_m: number; id?: number; r?: number; u?: number; g?: 1; t?: number }

/** Simulated timeline state for the ops fast-forward bar */
/** Where the gate headcount comes from (issue #84). Aggregate counts only, never per-attendee data. */
export type SiteAttendanceSource = 'turnstile' | 'checkin_only' | 'manual' | 'simulated';

/** Live site attendance from gate check-ins/outs (src/engine/site-attendance.ts) */
export interface SiteAttendanceState {
  checkedIn: number;
  checkedOut: number;
  /** checkedIn - checkedOut, never below 0 */
  insideCount: number;
  peakCapacity: number;
  /** clamp(insideCount / peakCapacity, 0, 1.2) */
  occupancyRatio: number;
  source: SiteAttendanceSource;
  /** 0..1; check-in-only feeds lose confidence late at night (unmetered exits) */
  confidence: number;
  updatedAtMs: number;
}

/** What the store sends: the attendance, its demand multiplier and the stage exit crowds it implies */
export interface SiteAttendanceView extends SiteAttendanceState {
  /** Confidence-weighted demand scaling vs nominal peak (1 = constants unchanged) */
  demandMultiplier: number;
  /** Expected exit crowd per stage after attendance / live zone estimates */
  stageExitCrowd: Record<string, number>;
  /** True when stage exit crowds come from a live zone estimate rather than the scaled constant */
  zoneEstimated: boolean;
  /** True for the demo ramp: always shown as simulated */
  simulated: boolean;
}

export interface SimTimeline { speed: number; paused: boolean; simMinute: number; clockLabel: string; marks: { label: string; atSimMin: number }[] }

export interface RadarWorldState {
  tick: number;
  serverTimeMs: number;
  simClockLabel: string;
  simSec?: number;
  setEndSimSec?: number | null;
  simSpeed?: number;
  mode: OperatingMode;
  surgeActive: boolean;
  ambientTempC: number;
  heatwaveActive: boolean;
  simulatedOffline: boolean;
  ed25519PublicKeyHex: string;
  venues: Record<string, VenueLiveState>;
  forecast: ForecastPoint[];
  proposedCampaign: VoucherCampaign | null;
  activeCampaign: VoucherCampaign | null;
  vouchers: IssuedVoucher[];
  squads: Record<string, SquadGroup>;
  pings: SquadPing[];
  sponsorAuction: SponsorAuctionBid[];
  whatIfSummary: Record<'NO_ACTION' | 'MAP_ONLY' | 'CAPPED_VOUCHERS', WhatIfBranchSummary>;
  kpis: {
    /** Longest wait at an open bar or food stand (src/engine/ops-kpis.ts), min; 0 when none is eligible */
    worstWaitMin: number;
    /** Venue of `worstWaitMin`, from the same record; null when none is eligible */
    worstVenueId?: string | null;
    /** Modelled €/h: current arrivals × walk-away at current wait × assumed basket, open bars and food */
    atRiskGmvEurPerHr: number;
    directVerifiedGmvEur: number;
    netIncrementalGmvEur: number;
    sponsorDiscountSpendEur: number;
    mediaFeeRevenueEur: number;
    totalSponsorSpendEur: number;
    /** null = no settled spend yet (undefined), distinct from a real 0 */
    directRoasAllIn: number | null;
    netRoasAllIn: number | null;
    allInCpaEur: number | null;
    verifiedRedemptions: number;
    simulatedRedemptions?: number;
    simulatedGmvEur?: number;
    offlineVerifiedRedemptions: number;
    fansShifted: number;
    modeled: true;
  };
  lastAlertRo: string | null;
  /** Input revision of the approvable plan; /api/ops/approve may send it as inputRevision */
  planRevision?: number;
  /** Active passes targeting a bar that is paused, closed, faulted or unknown (session-scoped) */
  affectedPassAlerts?: AffectedPassAlertView[];
  /** Observed-vs-predicted forecast wait accuracy (MAE & bias) */
  forecastAccuracy?: ForecastAccuracyView;
  /** Simulated live crowd feed (phone pings + cameras, fused density grid); sent at most every ~1.5 s */
  crowd?: CrowdFeed;
  /** Simulated timeline (speed, pause, skip marks) */
  sim?: SimTimeline;
  /** Live gate attendance (issue #84); absent = constants unchanged (1.0x) */
  attendance?: SiteAttendanceView;
}
