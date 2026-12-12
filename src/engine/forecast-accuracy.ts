/** Bounded tracker of forecast vs observed waits (MAE and bias in minutes). */

export type AccuracySample = {
  venueId: string;
  predictedWaitMin: number;
  observedWaitMin: number;
  observedAtMs: number;
  source: 'camera' | 'manual' | 'scan' | 'pos';
};

export type VenueAccuracySummary = { venueId: string; sampleCount: number; maeMin: number; biasMin: number };

export type ForecastAccuracyReport = {
  sampleCount: number;
  maeMin: number | null;
  biasMin: number | null;
  status: 'ready' | 'insufficient_data';
  minSamples: number;
  perVenue: VenueAccuracySummary[];
  lastSampleAtMs: number | null;
};

const round1 = (x: number): number => Math.round(x * 10) / 10;

export class ForecastAccuracyTracker {
  private samples: AccuracySample[] = [];

  constructor(
    readonly maxSamples = 200,
    readonly minSamples = 3,
  ) {}

  record(sample: AccuracySample): void {
    if (
      !Number.isFinite(sample.predictedWaitMin) ||
      !Number.isFinite(sample.observedWaitMin) ||
      !Number.isFinite(sample.observedAtMs)
    ) return;
    this.samples.push({ ...sample });
    if (this.samples.length > this.maxSamples) this.samples.splice(0, this.samples.length - this.maxSamples);
  }

  report(): ForecastAccuracyReport {
    const n = this.samples.length;
    const byVenue = new Map<string, { n: number; abs: number; err: number }>();
    let abs = 0;
    let err = 0;
    let last: number | null = null;
    for (const s of this.samples) {
      const e = s.predictedWaitMin - s.observedWaitMin;
      abs += Math.abs(e);
      err += e;
      last = last === null ? s.observedAtMs : Math.max(last, s.observedAtMs);
      const agg = byVenue.get(s.venueId) ?? { n: 0, abs: 0, err: 0 };
      agg.n += 1;
      agg.abs += Math.abs(e);
      agg.err += e;
      byVenue.set(s.venueId, agg);
    }
    const ready = n >= this.minSamples;
    return {
      sampleCount: n,
      maeMin: ready ? round1(abs / n) : null,
      biasMin: ready ? round1(err / n) : null,
      status: ready ? 'ready' : 'insufficient_data',
      minSamples: this.minSamples,
      perVenue: [...byVenue.entries()]
        .map(([venueId, a]) => ({ venueId, sampleCount: a.n, maeMin: round1(a.abs / a.n), biasMin: round1(a.err / a.n) }))
        .sort((a, b) => a.venueId.localeCompare(b.venueId)),
      lastSampleAtMs: last,
    };
  }

  clear(): void {
    this.samples = [];
  }
}
