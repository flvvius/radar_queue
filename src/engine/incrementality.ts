/**
 * Incrementality ("Proof of extra sales") — pure maths, no DOM/DB/clock.
 *
 * Whole parties are split deterministically into `control` (directions only) and `treatment`
 * (identical directions + offer). Population and conversions are both counted in parties.
 * Cost per additional arrival is reported only for a positive, adequately supported lift.
 */

export type ExperimentArm = 'control' | 'treatment';

export interface ArmStats {
  arm: ExperimentArm;
  population: number;
  conversions: number;
  conversionRate: number;
}

export interface IncrementalityReport {
  campaignId: string;
  control: ArmStats;
  treatment: ArmStats;
  lift: number;
  incrementalArrivals: number;
  sufficientEvidence: boolean;
  status: 'sufficient' | 'insufficient_evidence';
  reason: string;
  costPerAdditionalArrivalCents: number | null;
  settledOfferCostCents: number;
  modeledMinutesSaved: number;
  shiftedPurchases: number;
  measuredFestivalWideSales: number | null;
  minSamplePerArm: number;
  isDemoSimulated?: boolean;
}

export interface IncrementalityInput {
  campaignId: string;
  controlPopulation: number;
  controlConversions: number;
  treatmentPopulation: number;
  treatmentConversions: number;
  settledOfferCostCents: number;
  modeledMinutesSaved: number;
  shiftedPurchases: number;
  measuredFestivalWideSales?: number | null;
  minSamplePerArm?: number;
  isDemoSimulated?: boolean;
}

export const DEFAULT_MIN_SAMPLE_PER_ARM = 5;

/** FNV-1a 32-bit followed by a murmur3 fmix32 finalizer for well-mixed high bits. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic 50/50 split; the whole squad/party shares one id and therefore one arm. */
export function assignExperimentArm(runId: string, campaignId: string, squadOrSubjectId: string): ExperimentArm {
  return hash32(`${runId}\u0000${campaignId}\u0000${squadOrSubjectId}`) >= 0x80000000 ? 'treatment' : 'control';
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const rate = (conv: number, pop: number) => (pop > 0 ? conv / pop : 0);

export function computeIncrementality(input: IncrementalityInput): IncrementalityReport {
  const min = input.minSamplePerArm ?? DEFAULT_MIN_SAMPLE_PER_ARM;
  const cPop = Math.max(0, input.controlPopulation);
  const tPop = Math.max(0, input.treatmentPopulation);
  const cConv = Math.max(0, Math.min(input.controlConversions, cPop));
  const tConv = Math.max(0, Math.min(input.treatmentConversions, tPop));
  const controlRate = rate(cConv, cPop);
  const treatmentRate = rate(tConv, tPop);
  const lift = treatmentRate - controlRate;
  const incrementalArrivals = round2(lift * tPop);
  const sufficientEvidence = cPop >= min && tPop >= min && cConv + tConv >= 2;

  let status: IncrementalityReport['status'] = 'insufficient_evidence';
  let cost: number | null = null;
  let reason: string;
  if (!sufficientEvidence) {
    reason =
      cPop >= min && tPop >= min
        ? `Dovezi insuficiente: prea puține sosiri observate (${cConv + tConv}; minim 2). / Insufficient evidence: too few observed arrivals.`
        : `Dovezi insuficiente: sunt necesare cel puțin ${min} grupuri pe braț (control=${cPop}, ofertă=${tPop}). / Insufficient evidence: at least ${min} parties per arm are needed.`;
  } else if (lift <= 0) {
    reason = `Dovezi insuficiente: nu s-a observat un efect incremental pozitiv (control ${pctRo(controlRate)}, ofertă ${pctRo(treatmentRate)}). / No positive incremental lift observed.`;
  } else if (incrementalArrivals < 0.5) {
    reason = `Dovezi insuficiente: efect incremental prea mic (${numRo(incrementalArrivals)} sosiri suplimentare). / Incremental effect too small to price.`;
  } else {
    status = 'sufficient';
    cost = Math.round(input.settledOfferCostCents / incrementalArrivals);
    reason = `Efect incremental: +${numRo(incrementalArrivals)} sosiri suplimentare (control ${pctRo(controlRate)} vs. ofertă ${pctRo(treatmentRate)}). / Incremental lift: +${incrementalArrivals} additional arrivals.`;
  }

  const report: IncrementalityReport = {
    campaignId: input.campaignId,
    control: { arm: 'control', population: cPop, conversions: cConv, conversionRate: controlRate },
    treatment: { arm: 'treatment', population: tPop, conversions: tConv, conversionRate: treatmentRate },
    lift,
    incrementalArrivals,
    sufficientEvidence,
    status,
    reason,
    costPerAdditionalArrivalCents: cost,
    settledOfferCostCents: input.settledOfferCostCents,
    modeledMinutesSaved: input.modeledMinutesSaved,
    shiftedPurchases: input.shiftedPurchases,
    measuredFestivalWideSales: input.measuredFestivalWideSales ?? null,
    minSamplePerArm: min,
  };
  if (input.isDemoSimulated) report.isDemoSimulated = true;
  return report;
}

/** Romanian decimals in the Romanian half of `reason` (the ops UI shows that half). */
function numRo(n: number): string {
  return String(n).replace('.', ',');
}
function pctRo(rate: number): string {
  return `${(rate * 100).toFixed(1).replace('.', ',')}%`;
}
