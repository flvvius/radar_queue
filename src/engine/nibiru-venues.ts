import type { VenueNode } from './types.js';
import { SITE_VENUE_GEO, SITE_WALK_M } from './site-geo.generated.js';
import { siteToSvgPoint } from './site-frame.js';

/*
 * The ten queue venues, each pinned to a real feature on the official Nibiru map
 * (nibiru.net/harta). Positions, footprints and walking distances come from the
 * generated site model (scripts/build-site.ts); only the queue economics live here.
 */

type VenueSeed = Omit<VenueNode, 'name' | 'shortName' | 'zoneLabel' | 'x_m' | 'z_m' | 'svgX' | 'svgY' | 'footprint_m' | 'mapFeatureIds' | 'lat' | 'lng'>;

/** Where each venue sits on the real site, in words fans recognise. */
const ZONE_RO: Record<string, string> = {
  'nibiru-arena': 'Scena Arena · Sud',
  'center-stage': 'Lângă plajă · Est',
  'bar-nord': 'Ieșirea din Arena',
  'sunset-bar': 'Est · lângă Central Stage',
  'beer-garden': 'Berăria · Nord-Vest',
  'motans-bar': 'Centru · Red Bull',
  'food-court': 'Food Corner · Centru',
  'water-sud': 'Poarta Acces 2 · Hidratare Lidl',
  'water-center': 'LIDL · Est · Hidratare',
  'wc-promenada': 'Est · spre Central Stage',
};

const VENUE_SEEDS: VenueSeed[] = [
  {
    idx: 0,
    id: 'nibiru-arena',
    kind: 'stage',
    serviceRatePerMin: 0,
    capacityPersons: 18000,
    avgTicketEur: 0,
    targetEligible: false,
  },
  {
    idx: 1,
    id: 'center-stage',
    kind: 'stage',
    serviceRatePerMin: 0,
    capacityPersons: 7000,
    avgTicketEur: 0,
    targetEligible: false,
  },
  {
    idx: 2,
    id: 'bar-nord',
    kind: 'bar',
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
    kind: 'bar',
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
    kind: 'bar',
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
    kind: 'bar',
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
    kind: 'food',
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
    kind: 'water',
    serviceRatePerMin: 30.0,
    capacityPersons: 220,
    avgTicketEur: 0,
    targetEligible: false,
    sponsorAffinity: 'Lidl',
  },
  {
    idx: 8,
    id: 'water-center',
    kind: 'water',
    serviceRatePerMin: 24.0,
    capacityPersons: 180,
    avgTicketEur: 0,
    targetEligible: false,
    sponsorAffinity: 'Lidl',
  },
  {
    idx: 9,
    id: 'wc-promenada',
    kind: 'toilet',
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
export const NIBIRU_VENUES: VenueNode[] = VENUE_SEEDS.map((seed) => {
  const g = SITE_VENUE_GEO[seed.id];
  if (!g) throw new Error(`venue ${seed.id} has no anchor in the site model`);
  const svg = siteToSvgPoint(g.x, g.z);
  const fromArenaBar = seed.id === 'bar-nord' ? SITE_WALK_M['bar-nord']?.['nibiru-arena'] : SITE_WALK_M['bar-nord']?.[seed.id];
  const zone = ZONE_RO[seed.id] ?? '';
  return {
    ...seed,
    name: g.name,
    shortName: g.shortName,
    zoneLabel: seed.kind === 'stage' || !fromArenaBar ? zone : `${zone} · ${fromArenaBar} m`,
    x_m: g.x,
    z_m: g.z,
    svgX: Math.round(svg.x * 10) / 10,
    svgY: Math.round(svg.y * 10) / 10,
    footprint_m: [g.w, g.d],
    mapFeatureIds: g.featureIds,
    lat: g.lat,
    lng: g.lng,
  };
});

// null prototype: VENUE_BY_ID['constructor'] must be undefined, request ids are looked up here
export const VENUE_BY_ID: Record<string, VenueNode> = Object.assign(
  Object.create(null) as Record<string, VenueNode>,
  Object.fromEntries(NIBIRU_VENUES.map((v) => [v.id, v])),
);

export const VENUE_BY_IDX: Record<number, VenueNode> = Object.fromEntries(
  NIBIRU_VENUES.map((v) => [v.idx, v]),
);

export const TARGET_BAR_IDS = ['sunset-bar', 'beer-garden', 'motans-bar'] as const;

/**
 * A venue's category is its `kind` (bar = drinks, food = food, water, toilet).
 * Redirection only moves fans between venues of the same category: someone
 * queuing for fries is never sent to a beer bar.
 */
export function sameCategory(aId: string, bId: string): boolean {
  const a = VENUE_BY_ID[aId];
  const b = VENUE_BY_ID[bId];
  return !!a && !!b && a.kind !== 'stage' && a.kind === b.kind;
}

/** Venues a Campaign from `originId` may target: Target-eligible and the origin's category. */
export function redirectTargetIds(originId: string): string[] {
  return NIBIRU_VENUES.filter((v) => v.targetEligible && v.id !== originId && sameCategory(originId, v.id)).map((v) => v.id);
}

export const STAGE_SCHEDULE = [
  {
    stageId: 'nibiru-arena',
    artist: 'Headliner · Nibiru Arena',
    endClock: '23:00',
    endOffsetMin: 5, // relative to 22:55 demo clock
    // ~30% of an 18,000 Arena leaves at set end; BAR 13 (about 40 m from the exit) takes most of the bar rush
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
    artist: 'DJ Set · Central Stage',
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

/** Walking metres between two venues along the real paths (precomputed on the official map). */
export function walkMetersBetween(fromId: string, toId: string): number {
  if (fromId === toId) return 0;
  const real = SITE_WALK_M[fromId]?.[toId];
  if (real !== undefined) return real;
  const a = VENUE_BY_ID[fromId];
  const b = VENUE_BY_ID[toId];
  if (!a || !b) return 180;
  return Math.round(Math.hypot(a.x_m - b.x_m, a.z_m - b.z_m) * 1.25);
}

/** Walking time in seconds between two venues (used for routing + impossible-travel guard) */
export function walkSecBetween(fromId: string, toId: string): number {
  return Math.round(walkMetersBetween(fromId, toId) / WALK_SPEED_M_PER_SEC);
}

export function walkMinBetween(fromId: string, toId: string): number {
  return Math.max(1, Math.round(walkSecBetween(fromId, toId) / 60));
}

/**
 * Who pays for a voucher (see docs: sponsor funding model):
 *  - category: the brand that owns the venue category (Ursus at the beer bars)
 *  - brand: a sponsor outside the category (BT Pay) buying the shorter queue
 *  - organizer: the festival itself, last in line when no sponsor bids
 */
export type FunderKind = 'category' | 'brand' | 'organizer';

/** The organizer as a funder: pays when no sponsor bids */
export const ORGANIZER_FUNDER = 'Festival';

export interface SponsorSeed {
  sponsorId: string;
  sponsorName: string;
  funderKind: FunderKind;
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
    funderKind: 'category',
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
    funderKind: 'category',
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
    guardrailNote: 'Boost 1.25x după 23:00 pe Promenadă · Red Bull Bar',
  },
  {
    sponsorId: 'kfc-tacobell',
    sponsorName: 'KFC / Taco Bell',
    funderKind: 'category',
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
    funderKind: 'category',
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
    funderKind: 'brand',
    category: 'Top-up Cashless Instant',
    bidCpaEur: 1.0,
    discountCapEur: 1.0,
    mediaFeeEur: 1.0,
    budgetTotalEur: 6000,
    relevanceByVenue: {
      'sunset-bar': 1.1,
      'beer-garden': 1.1,
      'motans-bar': 1.1,
    },
    guardrailNote: 'Brand din afara categoriei · finanțează când berea și-a epuizat bugetul',
  },
  {
    // Free-cola flash passes only: no bar discount, so it never bids in the voucher auction.
    sponsorId: 'coca-cola',
    sponsorName: 'Coca-Cola',
    funderKind: 'brand',
    category: 'Răcoritoare',
    bidCpaEur: 0.0,
    discountCapEur: 0.0,
    mediaFeeEur: 0.0,
    budgetTotalEur: 3000,
    relevanceByVenue: {},
    guardrailNote: 'Doar pase flash: o cola gratuită, fără alcool, merge și sub 18 ani',
  },
  {
    sponsorId: 'festival',
    sponsorName: ORGANIZER_FUNDER,
    funderKind: 'organizer',
    category: 'Organizator',
    bidCpaEur: 0.5,
    discountCapEur: 1.0,
    mediaFeeEur: 0.0,
    budgetTotalEur: 2000,
    relevanceByVenue: {
      'sunset-bar': 1,
      'beer-garden': 1,
      'motans-bar': 1,
    },
    guardrailNote: 'Plasă de siguranță · plătește festivalul când niciun sponsor nu licitează',
  },
];

const FUNDER_BY_NAME = new Map(SPONSOR_SEEDS.map((s) => [s.sponsorName, s.funderKind]));

export function funderKindOf(sponsorName: string | undefined): FunderKind {
  return (sponsorName && FUNDER_BY_NAME.get(sponsorName)) || (sponsorName === ORGANIZER_FUNDER ? 'organizer' : 'category');
}

/** Fan-facing line naming who pays for the shorter queue */
export function funderLineRo(sponsorName: string | undefined, locale: 'ro' | 'en' = 'ro'): string {
  const org = funderKindOf(sponsorName) === 'organizer';
  if (locale === 'en') return org ? 'Festival offer' : `Shorter queue by ${sponsorName}`;
  return org ? 'Ofertă de la festival' : `Coadă scurtată de ${sponsorName}`;
}

/** Alcohol is served at every bar: vouchers there need an 18+ fan */
export function servesAlcohol(venueId: string | undefined): boolean {
  return !!venueId && VENUE_BY_ID[venueId]?.kind === 'bar';
}

/** Age bands the host app (or a self-declaration) can give us; 16-17 may squad but not claim bar vouchers */
export function isMinorForAlcohol(ageBand: string | undefined): boolean {
  return ageBand === 'under16' || ageBand === '16-17';
}
