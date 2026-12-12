import type { VenueNode } from './types.js';

export const NIBIRU_VENUES: VenueNode[] = [
  {
    idx: 0,
    id: 'nibiru-arena',
    name: 'Nibiru Arena',
    shortName: 'Nibiru Arena',
    zoneLabel: 'Scena Principală · Nord-Vest',
    kind: 'stage',
    x_m: 100,
    z_m: 135,
    svgX: 82,
    svgY: 164,
    footprint_m: [88, 44],
    serviceRatePerMin: 0,
    capacityPersons: 18000,
    avgTicketEur: 0,
    targetEligible: false,
  },
  {
    idx: 1,
    id: 'center-stage',
    name: 'Center Stage',
    shortName: 'Center Stage',
    zoneLabel: 'Plajă · Est',
    kind: 'stage',
    x_m: 268,
    z_m: 128,
    svgX: 224,
    svgY: 152,
    footprint_m: [52, 34],
    serviceRatePerMin: 0,
    capacityPersons: 7000,
    avgTicketEur: 0,
    targetEligible: false,
  },
  {
    idx: 2,
    id: 'bar-nord',
    name: 'Bar Nord · Arena',
    shortName: 'Bar Nord',
    zoneLabel: 'Nibiru Arena · 60 m',
    kind: 'bar',
    x_m: 144,
    z_m: 204,
    svgX: 118,
    svgY: 228,
    footprint_m: [34, 18],
    serviceRatePerMin: 10.0,
    baselineLoad: 1.03,
    counterMin: 2,
    capacityPersons: 380,
    avgTicketEur: 12.0,
    targetEligible: false,
    sponsorAffinity: 'Ursus',
  },
  {
    idx: 3,
    id: 'sunset-bar',
    name: 'Sunset Bar',
    shortName: 'Sunset Bar',
    zoneLabel: 'Plajă Sud · 170 m',
    kind: 'bar',
    x_m: 292,
    z_m: 312,
    svgX: 240,
    svgY: 326,
    footprint_m: [38, 20],
    serviceRatePerMin: 15.0,
    baselineLoad: 0.7,
    counterMin: 2,
    capacityPersons: 320,
    avgTicketEur: 12.0,
    targetEligible: true,
    sponsorAffinity: 'Ursus',
    promenadePerkRo: 'Masă rezervată 15 min + −15% (max 7,5 RON) oferit de Ursus',
  },
  {
    idx: 4,
    id: 'beer-garden',
    name: 'Nibiru Beer Garden',
    shortName: 'Beer Garden',
    zoneLabel: 'Promenadă · 205 m',
    kind: 'bar',
    x_m: 178,
    z_m: 356,
    svgX: 146,
    svgY: 368,
    footprint_m: [42, 22],
    serviceRatePerMin: 10.0,
    baselineLoad: 0.65,
    counterMin: 2,
    capacityPersons: 260,
    avgTicketEur: 12.0,
    targetEligible: true,
    sponsorAffinity: 'Ursus',
    promenadePerkRo: 'Draught rece fără coadă · −15% plafonat la 7,5 RON (Ursus)',
  },
  {
    idx: 5,
    id: 'motans-bar',
    name: 'The Motans Karaoke Bar',
    shortName: 'The Motans Bar',
    zoneLabel: 'Promenadă Centru · 235 m',
    kind: 'bar',
    x_m: 234,
    z_m: 392,
    svgX: 196,
    svgY: 404,
    footprint_m: [34, 20],
    serviceRatePerMin: 8.0,
    baselineLoad: 0.65,
    counterMin: 2,
    capacityPersons: 180,
    avgTicketEur: 12.0,
    targetEligible: true,
    sponsorAffinity: 'Red Bull',
    promenadePerkRo: 'Intrare prioritară + mixer din partea Red Bull · fără coadă',
  },
  {
    idx: 6,
    id: 'food-court',
    name: 'Food Court · KFC / Taco Bell',
    shortName: 'Food Court',
    zoneLabel: 'Promenadă Vest · 165 m',
    kind: 'food',
    x_m: 86,
    z_m: 334,
    svgX: 72,
    svgY: 344,
    footprint_m: [54, 32],
    serviceRatePerMin: 12.0,
    baselineLoad: 0.9,
    counterMin: 2.5,
    capacityPersons: 300,
    avgTicketEur: 15.0,
    targetEligible: false,
    sponsorAffinity: 'KFC / Taco Bell',
    promenadePerkRo: 'Meniu rapid −15% (max 10 RON) când coada e sub 8 min',
  },
  {
    idx: 7,
    id: 'water-sud',
    name: 'Apă Gratuită · Sud',
    shortName: 'Apă Gratuită',
    zoneLabel: 'Promenadă · Hidratare Lidl CSR',
    kind: 'water',
    x_m: 244,
    z_m: 208,
    svgX: 202,
    svgY: 222,
    footprint_m: [22, 14],
    serviceRatePerMin: 30.0,
    capacityPersons: 220,
    avgTicketEur: 0,
    targetEligible: false,
    sponsorAffinity: 'Lidl',
  },
  {
    idx: 8,
    id: 'water-center',
    name: 'Apă Gratuită · Plajă',
    shortName: 'Apă Plajă',
    zoneLabel: 'Center Stage · 80 m',
    kind: 'water',
    x_m: 282,
    z_m: 228,
    svgX: 242,
    svgY: 246,
    footprint_m: [18, 12],
    serviceRatePerMin: 24.0,
    capacityPersons: 180,
    avgTicketEur: 0,
    targetEligible: false,
    sponsorAffinity: 'Lidl',
  },
  {
    idx: 9,
    id: 'wc-promenada',
    name: 'Toalete · Promenadă',
    shortName: 'Toalete',
    zoneLabel: 'Promenadă Sud · 220 m',
    kind: 'toilet',
    x_m: 152,
    z_m: 438,
    svgX: 126,
    svgY: 444,
    footprint_m: [30, 16],
    serviceRatePerMin: 20.0,
    capacityPersons: 240,
    avgTicketEur: 0,
    targetEligible: false,
  },
];

/** Time at the counter by kind when a venue does not set its own (minutes) */
const COUNTER_MIN_BY_KIND: Record<VenueNode['kind'], number> = { bar: 2, food: 2.5, water: 0.5, toilet: 1.5, stage: 0 };

export function counterMinOf(node: VenueNode | undefined): number {
  if (!node) return 0;
  return node.counterMin ?? COUNTER_MIN_BY_KIND[node.kind];
}

export const VENUE_BY_ID: Record<string, VenueNode> = Object.fromEntries(
  NIBIRU_VENUES.map((v) => [v.id, v]),
);

export const VENUE_BY_IDX: Record<number, VenueNode> = Object.fromEntries(
  NIBIRU_VENUES.map((v) => [v.idx, v]),
);

export const TARGET_BAR_IDS = ['sunset-bar', 'beer-garden', 'motans-bar'] as const;

export const STAGE_SCHEDULE = [
  {
    stageId: 'nibiru-arena',
    artist: 'Headliner · Nibiru Arena',
    endClock: '23:00',
    endOffsetMin: 5, // relative to 22:55 demo clock
    // ~30% of an 18,000 Arena leaves at set end; Bar Nord (60 m from the exit) takes most of the bar rush
    expectedExitCrowd: 5000,
    spilloverWeights: {
      'bar-nord': 0.64,
      'food-court': 0.07,
      'beer-garden': 0.03,
      'sunset-bar': 0.04,
      'motans-bar': 0.02,
    } as Record<string, number>,
  },
  {
    stageId: 'center-stage',
    artist: 'DJ Set · Center Stage',
    endClock: '23:30',
    endOffsetMin: 35,
    expectedExitCrowd: 2400,
    spilloverWeights: {
      'sunset-bar': 0.42,
      'bar-nord': 0.22,
      'motans-bar': 0.20,
      'beer-garden': 0.16,
    } as Record<string, number>,
  },
];

/** 1.25 m/s = 75 m/min: a festival stroll through a crowd (free walking is ~1.4 m/s) */
export const WALK_SPEED_M_PER_SEC = 1.25;

/** Euclidean + 1.15 pathway factor walking distance in meters */
export function walkMetersBetween(fromId: string, toId: string): number {
  if (fromId === toId) return 0;
  const a = VENUE_BY_ID[fromId];
  const b = VENUE_BY_ID[toId];
  if (!a || !b) return 180;
  // Exact curated distance for signature Bar Nord -> Sunset Bar route
  if (
    (fromId === 'bar-nord' && toId === 'sunset-bar') ||
    (fromId === 'sunset-bar' && toId === 'bar-nord')
  ) {
    return 170;
  }
  const dx = a.x_m - b.x_m;
  const dz = a.z_m - b.z_m;
  return Math.round(Math.hypot(dx, dz) * 1.08);
}

/** Walking time in seconds between two venues (used for routing + impossible-travel guard) */
export function walkSecBetween(fromId: string, toId: string): number {
  return Math.round(walkMetersBetween(fromId, toId) / WALK_SPEED_M_PER_SEC);
}

export function walkMinBetween(fromId: string, toId: string): number {
  return Math.max(1, Math.round(walkSecBetween(fromId, toId) / 60));
}

export interface SponsorSeed {
  sponsorId: string;
  sponsorName: string;
  category: string;
  bidCpaEur: number;
  discountCapEur: number;
  mediaFeeEur: number;
  budgetTotalEur: number;
  relevanceByVenue: Record<string, number>;
  guardrailNote: string;
}

export const SPONSOR_SEEDS: SponsorSeed[] = [
  {
    sponsorId: 'ursus',
    sponsorName: 'Ursus',
    category: 'Bere & Baruri',
    bidCpaEur: 2.0,
    discountCapEur: 1.5,
    mediaFeeEur: 0.5,
    budgetTotalEur: 4450,
    relevanceByVenue: {
      'sunset-bar': 1.24,
      'beer-garden': 1.28,
      'motans-bar': 0.92,
    },
    guardrailNote: '18+ alcool · exclus din alertele de hidratare minori',
  },
  {
    sponsorId: 'redbull',
    sponsorName: 'Red Bull',
    category: 'Nightlife & Mixers',
    bidCpaEur: 2.0,
    discountCapEur: 1.5,
    mediaFeeEur: 0.5,
    budgetTotalEur: 3600,
    relevanceByVenue: {
      'motans-bar': 1.32,
      'sunset-bar': 1.12,
      'beer-garden': 0.85,
    },
    guardrailNote: 'Boost 1.25x după 23:00 pe Promenadă · The Motans Bar',
  },
  {
    sponsorId: 'kfc-tacobell',
    sponsorName: 'KFC / Taco Bell',
    category: 'QSR Hub Nibiru',
    bidCpaEur: 2.5,
    discountCapEur: 2.0,
    mediaFeeEur: 0.5,
    budgetTotalEur: 5200,
    relevanceByVenue: {
      'food-court': 1.3,
    },
    guardrailNote: 'Auto-pauză când coada Food Court trece de 12 min',
  },
  {
    sponsorId: 'lidl',
    sponsorName: 'Lidl CSR',
    category: 'Hidratare & Caniculă',
    bidCpaEur: 0.0,
    discountCapEur: 0.0,
    mediaFeeEur: 0.0,
    budgetTotalEur: 2500,
    relevanceByVenue: {
      'water-sud': 1.5,
      'water-center': 1.5,
    },
    guardrailNote: 'Apă gratuită la >30°C · niciodată condiționată de cumpărare',
  },
  {
    sponsorId: 'btpay',
    sponsorName: 'BT Pay',
    category: 'Top-up Cashless Instant',
    bidCpaEur: 1.0,
    discountCapEur: 0.0,
    mediaFeeEur: 1.0,
    budgetTotalEur: 6000,
    relevanceByVenue: {
      'sunset-bar': 1.1,
      'beer-garden': 1.1,
      'motans-bar': 1.1,
    },
    guardrailNote: 'Strat ortogonal de plată · nudge top-up sub biletul de voucher',
  },
];
