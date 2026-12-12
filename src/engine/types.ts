export type VenueKind = 'stage' | 'bar' | 'food' | 'water' | 'toilet';

export type VenueOperationalStatus =
  | 'open'
  | 'paused_ice'
  | 'paused_pos'
  | 'paused_manual';

export type QueueSeverity = 'clear' | 'build' | 'jam' | 'outage' | 'paused';

export type StaffOverrideBand = 'none' | 'green' | 'amber' | 'red';

export type FrictionCode = 'queue_surge' | 'stock_out' | 'heat_water' | 'pos_offline';

export type OperatingMode = 'surge' | 'promenade';

export type DiscountTier = 0 | 1 | 2;

export interface VenueNode {
  idx: number; // 0..255 uint8 used inside 81-byte Ed25519 voucher payload
  id: string; // matches nibiru.net/harta __nibiruSelectFeature featureId
  name: string;
  shortName: string;
  zoneLabel: string;
  kind: VenueKind;
  x_m: number; // 0..420 meters (east = Marea Neagra)
  z_m: number; // 0..560 meters (south = entrance)
  svgX: number; // 0..344
  svgY: number; // 0..520
  footprint_m: [number, number];
  serviceRatePerMin: number; // nominal orders/min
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
}

export interface CampaignAllocation {
  venueId: string;
  venueName: string;
  sponsorName: string;
  cap: number;
  claimed: number;
  redeemed: number;
  discountPct: number;
  discountCapEur: number;
  discountTier: DiscountTier;
  expectedWaitBeforeMin: number;
  expectedWaitAfterMin: number;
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
}

export interface IssuedVoucher {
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
  partySize: number; // 1 for solo, 2..8 for Squad Rally
  squadId?: string;
  state: 'active' | 'redeemed_online' | 'redeemed_offline' | 'expired';
  redeemedAtMs?: number;
  claimedByDeviceId: string;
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

export interface RadarWorldState {
  tick: number;
  serverTimeMs: number;
  simClockLabel: string;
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
    worstWaitMin: number;
    atRiskGmvEurPerHr: number;
    directVerifiedGmvEur: number;
    netIncrementalGmvEur: number;
    sponsorDiscountSpendEur: number;
    mediaFeeRevenueEur: number;
    totalSponsorSpendEur: number;
    directRoasAllIn: number;
    netRoasAllIn: number;
    allInCpaEur: number;
    verifiedRedemptions: number;
    offlineVerifiedRedemptions: number;
    fansShifted: number;
    modeled: true;
  };
  lastAlertRo: string | null;
}
