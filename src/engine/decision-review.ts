/**
 * Ops decision review (pure): what did we change, and what happened afterward?
 * Inputs are frozen decision records, venue wait samples and per-Campaign outcomes;
 * output keeps the modelled forecast and the observed change apart, and refuses to
 * attribute a change when evidence is thin (overlap, missing baseline, few samples,
 * scans that may still sync).
 */
import { countRo } from '../lib/ro-plural.js';
import { festivalDayOf, festivalDayState, festivalDayWindow, type FestivalDayConfig, type FestivalDayState } from './festival-day.js';

export type DecisionStatus = 'approved' | 'preview' | 'abandoned';

export interface DecisionTarget {
  venueId: string;
  venueName: string;
  cap: number;
  /** Modelled wait at the Target before / after its share (water-fill) */
  expectedWaitBeforeMin: number;
  expectedWaitAfterMin: number;
}

/** Frozen at approval (or at suggestion for a preview). Never recomputed. */
export interface DecisionBaseline {
  originWaitMin: number;
  /** T+horizon forecast at the Origin, no action / with the capped Vouchers (Modelled) */
  forecastNoActionMin: number;
  forecastCappedMin: number;
}

export interface DecisionRecord {
  id: string;
  campaignId: string;
  status: DecisionStatus;
  proposedAtMs: number;
  /** Approval time for an approved action, else when it was suggested */
  atMs: number;
  /** When a suggestion was dropped or replaced */
  closedAtMs: number | null;
  mode: string;
  originVenueId: string;
  originName: string;
  targets: DecisionTarget[];
  terms: { totalCap: number; discountPct: number; discountCapEur: number; budgetCeilingEur: number; expiresAtMs: number };
  rationale: string | null;
  baseline: DecisionBaseline | null;
  /** Real ms covered by the forecast horizon (15 sim-min / sim speed) */
  horizonMs: number;
  horizonLabel: string;
}

export interface VenueSample {
  atMs: number;
  venueId: string;
  waitMin: number;
  queueLen: number;
}

export interface CampaignOutcome {
  claims: number;
  redeemed: number;
  /** Scans synced after the Campaign expired (offline tills catching up) */
  lateScans: number;
  observedSpendCents: number;
  simulatedSpendCents: number;
  /** Last moment an offline scan can still sync (expiry + window) */
  syncClosesAtMs: number;
}

export interface VenueComparison {
  venueId: string;
  venueName: string;
  role: 'origin' | 'target';
  beforeWaitMin: number | null;
  afterWaitMin: number | null;
  beforeQueue: number | null;
  afterQueue: number | null;
  samplesBefore: number;
  samplesAfter: number;
  /** Modelled after-wait for a Target (water-fill), for comparison only */
  modelledAfterMin: number | null;
}

export type FlagCode = 'displaced-queue' | 'poor-uptake' | 'forecast-miss';

export interface ReviewFlag {
  code: FlagCode;
  /** The numbers behind the flag */
  text: string;
  /** Suggested adjustment for the next similar period. Never applied automatically. */
  suggestion: string;
}

export type ReviewState = 'complete' | 'unresolved' | 'not-applied';

export interface DecisionReview {
  record: DecisionRecord;
  /** Effective status: a preview past its expiry reads as abandoned */
  status: DecisionStatus;
  state: ReviewState;
  windows: { before: { startMs: number; endMs: number }; after: { startMs: number; endMs: number } } | null;
  venues: VenueComparison[];
  /** Observed: average Origin wait after minus before. Not attributed when evidence is insufficient. */
  observedOriginChangeMin: number | null;
  /** Modelled at approval: forecast relief = no action - capped */
  modelled: { forecastNoActionMin: number; forecastCappedMin: number; reliefMin: number } | null;
  /** Observed Origin wait around T+horizon vs the frozen capped forecast */
  forecastError: { observedMin: number; forecastMin: number; errorMin: number } | null;
  uptake: { claims: number; cap: number; pct: number; redeemed: number; lateScans: number } | null;
  spend: { observedCents: number; simulatedCents: number; budgetCeilingCents: number } | null;
  evidence: { attributable: boolean; notes: string[] };
  overlapsWith: string[];
  flags: ReviewFlag[];
}

export interface DayReview {
  day: string;
  startMs: number;
  endMs: number;
  state: FestivalDayState;
  config: FestivalDayConfig;
  counts: { approved: number; preview: number; abandoned: number };
  decisions: DecisionReview[];
}

export const MIN_SAMPLES = 2;
export const POOR_UPTAKE_PCT = 30;
export const DISPLACED_RISE_MIN = 3;
export const DISPLACED_FLOOR_MIN = 8;
export const MISS_MIN = 4;
export const MISS_SHARE = 0.3;

const r1 = (x: number) => Math.round(x * 10) / 10;
const n1 = (x: number) => r1(x).toFixed(1).replace('.', ',');
const signed = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : '±'}${n1(Math.abs(x))}`;

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

/** Before = [T − H, T); after = [T + H/2, T + 3H/2), centred on the forecast point T + H */
export function comparisonWindows(atMs: number, horizonMs: number) {
  return {
    before: { startMs: atMs - horizonMs, endMs: atMs },
    after: { startMs: atMs + horizonMs / 2, endMs: atMs + (3 * horizonMs) / 2 },
  };
}

function effectiveStatus(r: DecisionRecord, nowMs: number): DecisionStatus {
  return r.status === 'preview' && r.terms.expiresAtMs <= nowMs ? 'abandoned' : r.status;
}

export function reviewDecision(
  r: DecisionRecord,
  samples: VenueSample[],
  outcome: CampaignOutcome | null,
  others: DecisionRecord[],
  nowMs: number,
): DecisionReview {
  const status = effectiveStatus(r, nowMs);
  const base: DecisionReview = {
    record: r,
    status,
    state: 'not-applied',
    windows: null,
    venues: [],
    observedOriginChangeMin: null,
    modelled: null,
    forecastError: null,
    uptake: null,
    spend: null,
    evidence: { attributable: false, notes: [] },
    overlapsWith: [],
    flags: [],
  };
  if (status !== 'approved') {
    base.evidence.notes.push(
      status === 'preview'
        ? 'Doar previzualizare: nu a fost aplicată, nu are efect de atribuit.'
        : 'Sugestie abandonată: nu a fost aplicată, nu are efect de atribuit.',
    );
    return base;
  }

  const H = r.horizonMs;
  const w = comparisonWindows(r.atMs, H);
  const notes: string[] = [];
  const unresolved = nowMs < w.after.endMs || (outcome != null && nowMs < outcome.syncClosesAtMs);

  const roles: Array<{ venueId: string; venueName: string; role: 'origin' | 'target'; modelledAfterMin: number | null }> = [
    { venueId: r.originVenueId, venueName: r.originName, role: 'origin', modelledAfterMin: r.baseline?.forecastCappedMin ?? null },
    ...r.targets.map((t) => ({ venueId: t.venueId, venueName: t.venueName, role: 'target' as const, modelledAfterMin: t.expectedWaitAfterMin })),
  ];
  const venues: VenueComparison[] = roles.map((v) => {
    const b = samples.filter((s) => s.venueId === v.venueId && s.atMs >= w.before.startMs && s.atMs < w.before.endMs);
    const a = samples.filter((s) => s.venueId === v.venueId && s.atMs >= w.after.startMs && s.atMs < w.after.endMs);
    const bw = mean(b.map((s) => s.waitMin));
    const aw = mean(a.map((s) => s.waitMin));
    const bq = mean(b.map((s) => s.queueLen));
    const aq = mean(a.map((s) => s.queueLen));
    return {
      ...v,
      beforeWaitMin: bw == null ? null : r1(bw),
      afterWaitMin: aw == null ? null : r1(aw),
      beforeQueue: bq == null ? null : Math.round(bq),
      afterQueue: aq == null ? null : Math.round(aq),
      samplesBefore: b.length,
      samplesAfter: a.length,
    };
  });
  const origin = venues[0];

  // overlapping approved interventions: their windows touch ours, so waits can't be split between them
  const overlapsWith = others
    .filter((o) => o.id !== r.id && effectiveStatus(o, nowMs) === 'approved')
    .filter((o) => {
      const ow = comparisonWindows(o.atMs, o.horizonMs);
      return ow.before.startMs < w.after.endMs && w.before.startMs < ow.after.endMs;
    })
    .map((o) => o.campaignId);

  if (overlapsWith.length) notes.push(`Se suprapune cu ${overlapsWith.join(', ')}: schimbarea cozilor nu poate fi atribuită unei singure decizii.`);
  if (!r.baseline) notes.push('Lipsește prognoza înghețată: comparăm doar înainte/după observat, fără eroare de prognoză.');
  if (origin.samplesBefore < MIN_SAMPLES || origin.samplesAfter < MIN_SAMPLES) {
    notes.push(
      unresolved && origin.samplesAfter < MIN_SAMPLES
        ? 'Fereastra „după” nu s-a încheiat încă.'
        : `Prea puține măsurători la ${r.originName} (înainte ${origin.samplesBefore}, după ${origin.samplesAfter}).`,
    );
  }
  if (outcome && outcome.lateScans > 0) notes.push(
      `${outcome.lateScans === 1 ? '1 scanare sincronizată' : `${outcome.lateScans}${outcome.lateScans % 100 >= 20 || outcome.lateScans % 100 === 0 ? ' de' : ''} scanări sincronizate`} după expirare (case offline): incluse.`,
    );
  if (outcome && nowMs < outcome.syncClosesAtMs) notes.push('Scanările offline se mai pot sincroniza: revendicările și cheltuiala nu sunt finale.');
  if (!outcome) notes.push('Lipsesc datele campaniei (resetată sau ștearsă): fără revendicări și cheltuială.');

  const enoughWaits = origin.samplesBefore >= MIN_SAMPLES && origin.samplesAfter >= MIN_SAMPLES;
  const attributable = enoughWaits && overlapsWith.length === 0 && !(nowMs < w.after.endMs);

  const observedOriginChangeMin =
    attributable && origin.beforeWaitMin != null && origin.afterWaitMin != null ? r1(origin.afterWaitMin - origin.beforeWaitMin) : null;
  const modelled = r.baseline
    ? {
        forecastNoActionMin: r1(r.baseline.forecastNoActionMin),
        forecastCappedMin: r1(r.baseline.forecastCappedMin),
        reliefMin: r1(r.baseline.forecastNoActionMin - r.baseline.forecastCappedMin),
      }
    : null;
  const forecastError =
    r.baseline && attributable && origin.afterWaitMin != null
      ? {
          observedMin: origin.afterWaitMin,
          forecastMin: r1(r.baseline.forecastCappedMin),
          errorMin: r1(origin.afterWaitMin - r.baseline.forecastCappedMin),
        }
      : null;
  const cap = r.terms.totalCap;
  const uptake = outcome
    ? {
        claims: outcome.claims,
        cap,
        pct: cap > 0 ? Math.round((outcome.claims / cap) * 100) : 0,
        redeemed: outcome.redeemed,
        lateScans: outcome.lateScans,
      }
    : null;
  const spend = outcome
    ? {
        observedCents: outcome.observedSpendCents,
        simulatedCents: outcome.simulatedSpendCents,
        budgetCeilingCents: Math.round(r.terms.budgetCeilingEur * 100),
      }
    : null;

  const flags: ReviewFlag[] = [];
  if (!unresolved) {
    if (attributable) {
      for (const v of venues) {
        if (v.role !== 'target' || v.beforeWaitMin == null || v.afterWaitMin == null) continue;
        if (v.samplesBefore < MIN_SAMPLES || v.samplesAfter < MIN_SAMPLES) continue;
        const rise = v.afterWaitMin - v.beforeWaitMin;
        if (rise >= DISPLACED_RISE_MIN && v.afterWaitMin >= DISPLACED_FLOOR_MIN) {
          const t = r.targets.find((x) => x.venueId === v.venueId);
          const tcap = t?.cap ?? 0;
          flags.push({
            code: 'displaced-queue',
            text: `Coada s-a mutat la ${v.venueName}: ${n1(v.beforeWaitMin)} → ${n1(v.afterWaitMin)} min (${signed(rise)}), modelul promitea ${n1(t?.expectedWaitAfterMin ?? 0)} min, cu ${countRo(tcap, 'loc alocat', 'locuri alocate')}.`,
            suggestion: `La un val similar: plafon ${v.venueName} ≤ ${countRo(Math.max(1, Math.round(tcap * 0.6)), 'loc', 'locuri')} și restul pe o altă țintă.`,
          });
        }
      }
      if (forecastError && Math.abs(forecastError.errorMin) >= MISS_MIN && Math.abs(forecastError.errorMin) >= MISS_SHARE * Math.max(1, forecastError.forecastMin)) {
        const worse = forecastError.errorMin > 0;
        flags.push({
          code: 'forecast-miss',
          text: `Prognoza cu vouchere la ${r.originName}: ${n1(forecastError.forecastMin)} min la ${r.horizonLabel}; observat ${n1(forecastError.observedMin)} min (eroare ${signed(forecastError.errorMin)} min).`,
          suggestion: worse
            ? `Prognoza a fost optimistă: la un val similar planifică pentru ~${n1(forecastError.observedMin)} min și propune un plafon de ~${countRo(Math.round(cap * 1.25), 'loc', 'locuri')}.`
            : `Prognoza a fost pesimistă: la un val similar un plafon de ~${countRo(Math.max(1, Math.round(cap * 0.75)), 'loc', 'locuri')} ar fi ajuns.`,
        });
      }
    }
    if (uptake && cap > 0 && uptake.pct < POOR_UPTAKE_PCT) {
      flags.push({
        code: 'poor-uptake',
        text: `Doar ${uptake.claims} din ${countRo(cap, 'loc revendicat', 'locuri revendicate')} (${uptake.pct}%), ${uptake.redeemed} scanate.`,
        suggestion: `Data viitoare: plafon ~${countRo(Math.max(10, Math.round(uptake.claims * 1.25)), 'loc', 'locuri')} sau reducere −${r.terms.discountPct + 5}% în loc de −${r.terms.discountPct}%.`,
      });
    }
  }

  return {
    ...base,
    state: unresolved ? 'unresolved' : 'complete',
    windows: w,
    venues,
    observedOriginChangeMin,
    modelled,
    forecastError,
    uptake,
    spend,
    evidence: { attributable, notes },
    overlapsWith,
    flags,
  };
}

/** Every decision whose time falls in operating day `day`, oldest first */
export function buildDayReview(
  day: string,
  config: FestivalDayConfig,
  records: DecisionRecord[],
  samples: VenueSample[],
  outcomes: Map<string, CampaignOutcome>,
  nowMs: number,
): DayReview {
  const win = festivalDayWindow(day, config);
  const mine = records.filter((r) => festivalDayOf(r.atMs, config) === win.day).sort((a, b) => a.atMs - b.atMs);
  const decisions = mine.map((r) => reviewDecision(r, samples, outcomes.get(r.campaignId) ?? null, records, nowMs));
  const counts = { approved: 0, preview: 0, abandoned: 0 };
  for (const d of decisions) counts[d.status]++;
  return { day: win.day, startMs: win.startMs, endMs: win.endMs, state: festivalDayState(win, nowMs), config, counts, decisions };
}
