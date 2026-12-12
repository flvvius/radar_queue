/**
 * Per-venue queue estimator: a 2-mode Interacting Multiple Model (IMM) filter
 * over a constant-velocity Kalman state [W, dW/dt] (minutes, minutes/minute).
 *
 * Modes
 *   NOMINAL     POS taps track service: taps ≈ μ·η when a queue exists, ≈ arrivals when empty.
 *   POS_OUTAGE  taps collapse (≈ 6% of μ) regardless of demand: tills down / card reader dead.
 *
 * Inputs fused each step
 *   1. POS tap velocity (taps/min)                      -> mode likelihood + service rate
 *   2. Stage-outflow prior (shifted-Gamma pulse)       -> arrival rate (demand)
 *   3. FLIK claim->redeem wait samples (minutes)       -> direct wait measurement, Huber-weighted
 *   4. Staff band Verde / Galben / Roșu                -> coarse wait measurement, high variance
 *
 * Empty bar vs broken bar
 *   Empty: low taps AND low demand -> both modes explain the taps, the sticky prior keeps NOMINAL.
 *   Broken: taps collapse while demand (stage prior + queue) stays high -> NOMINAL predicts μ taps,
 *   sees ~0, likelihood ratio flips the posterior to POS_OUTAGE within ~2 steps.
 *
 * All figures produced here are Modelled figures (GLOSSARY).
 */

import type { StaffOverrideBand } from './types.js';
import { barclaycardWalkAwayProb } from './economics.js';

export type EstimatorMode = 'NOMINAL' | 'POS_OUTAGE';

export interface EstimatorState {
  /** Queue mass balance, persons */
  queueLen: number;
  /** Kalman state */
  W: number;
  dW: number;
  /** 2x2 covariance, row-major [P00, P01, P10, P11] */
  P: [number, number, number, number];
  /** P(mode = POS_OUTAGE) */
  outageProb: number;
  /** Smoothed service efficiency (η), served / nominal μ */
  eta: number;
  /** Last FLIK-sample count fused */
  flikSamples: number;
  /** Tap velocity smoothed over ~30 s (POS batches are bursty) */
  tapsEma?: number;
}

export interface EstimatorInput {
  dtMin: number;
  posTapsPerMin: number;
  /** Expected arrivals per minute (baseline + stage-outflow prior) */
  demandPerMin: number;
  /** Nominal service rate μ (orders/min) */
  serviceRatePerMin: number;
  /** Claim->redeem wait samples (minutes) observed in this step */
  flikWaitSamples?: number[];
  staffBand?: StaffOverrideBand;
}

export interface EstimatorOutput {
  waitMin: number;
  waitVelocityPerMin: number;
  effectiveWaitMin: number;
  outageProb: number;
  queueLengthEst: number;
  serviceEfficiencyEta: number;
  mode: EstimatorMode;
}

/** Look-ahead used for the velocity-weighted display wait */
export const EFFECTIVE_WAIT_DELTA_MIN = 3;

const P_N_TO_O_PER_MIN = 0.02;
const P_O_TO_N_PER_MIN = 0.12;
const OUTAGE_TAP_FRACTION = 0.06;
const Q_W = 0.25; // process noise on W (min^2 / min)
const Q_DW = 0.08; // process noise on dW
const R_FLOW = 1.2; // mass-balance pseudo-measurement variance
const R_FLIK = 2.0; // single FLIK sample variance
const R_STAFF = 9.0; // staff band variance
const HUBER_K = 1.5;
const VELOCITY_TAU_MIN = 1.5;
const TAP_TAU_MIN = 0.5;

const STAFF_BAND_WAIT: Record<Exclude<StaffOverrideBand, 'none'>, number> = {
  green: 2,
  amber: 7,
  red: 18, // "15+ min": inside the label, not on the amber edge
};

export function clip(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** W_eff = max(0, W + delta * clip(dW/dt, -1.5, 2.5)) */
export function effectiveWait(W: number, dW: number, delta = EFFECTIVE_WAIT_DELTA_MIN): number {
  return Math.max(0, W + delta * clip(dW, -1.5, 2.5));
}

export function createEstimatorState(initialWaitMin = 2, serviceRatePerMin = 10): EstimatorState {
  return {
    queueLen: initialWaitMin * serviceRatePerMin,
    W: initialWaitMin,
    dW: 0,
    P: [2, 0, 0, 0.5],
    outageProb: 0.02,
    eta: 1,
    flikSamples: 0,
  };
}

function gaussLik(z: number, mean: number, sigma: number): number {
  const r = (z - mean) / sigma;
  return Math.exp(-0.5 * r * r) / sigma;
}

/** Scalar Kalman update with H = [1, 0] */
function kalmanUpdateW(st: EstimatorState, z: number, R: number): void {
  const [p00, p01, p10, p11] = st.P;
  const S = p00 + R;
  const k0 = p00 / S;
  const k1 = p10 / S;
  const y = z - st.W;
  st.W += k0 * y;
  st.dW += 0.25 * k1 * y;
  st.P = [(1 - k0) * p00, (1 - k0) * p01, p10 - k1 * p00, p11 - k1 * p01];
}

/**
 * One filter step. Mutates and returns `st` (cheap: called ~10×/s across all venues).
 */
export function stepEstimator(st: EstimatorState, input: EstimatorInput): EstimatorOutput {
  const dt = Math.max(0.01, input.dtMin);
  const mu = Math.max(0.1, input.serviceRatePerMin);
  // fans who see a long line walk away (Barclaycard curve), so only joiners add to the queue
  const demand = Math.max(0, input.demandPerMin) * (1 - barclaycardWalkAwayProb(st.W));
  const rawTaps = Math.max(0, input.posTapsPerMin);
  const tapAlpha = 1 - Math.exp(-dt / TAP_TAU_MIN);
  st.tapsEma = st.tapsEma === undefined ? rawTaps : st.tapsEma + tapAlpha * (rawTaps - st.tapsEma);
  const taps = st.tapsEma;

  // --- 1. IMM mode probability (Markov mix, then tap likelihood) ---
  const pNO = 1 - Math.exp(-P_N_TO_O_PER_MIN * dt);
  const pON = 1 - Math.exp(-P_O_TO_N_PER_MIN * dt);
  let pO = st.outageProb * (1 - pON) + (1 - st.outageProb) * pNO;

  // NOMINAL is a mixture: the bar is either idle (taps ≈ arrivals) or busy (taps ≈ μ).
  // POS_OUTAGE: taps ≈ 6% of μ whatever the demand. An empty bar (taps ≈ arrivals ≈ low)
  // stays NOMINAL; a broken bar (taps ≈ 0, arrivals high) matches neither NOMINAL branch.
  const idleTaps = Math.min(mu, demand);
  const expectedOutage = mu * OUTAGE_TAP_FRACTION;
  const sigIdle = Math.sqrt(idleTaps) + 0.15 * idleTaps + 1;
  const sigBusy = Math.sqrt(mu) + 0.15 * mu + 1;
  const sigO = Math.sqrt(expectedOutage) + 1;
  const lN = Math.max(gaussLik(taps, idleTaps, sigIdle), gaussLik(taps, mu, sigBusy));
  const lO = gaussLik(taps, expectedOutage, sigO);
  const denom = lN * (1 - pO) + lO * pO;
  if (denom > 1e-12) pO = (lO * pO) / denom;
  pO = clip(pO, 0.001, 0.999);
  st.outageProb = pO;

  // --- 2. Mass balance (queue) ---
  // NOMINAL: taps are the service. A nominal bar tapping well below μ has no real queue,
  // so its queue belief drains fast. OUTAGE: service ≈ taps + a little cash/manual.
  const queueDrain = st.queueLen / dt;
  const servedNominal = Math.min(taps, demand + queueDrain);
  const servedOutage = Math.min(taps + expectedOutage * 0.5, demand + queueDrain);
  const served = (1 - pO) * servedNominal + pO * servedOutage;
  st.queueLen = Math.max(0, st.queueLen + (demand - served) * dt);
  if (taps < 0.7 * mu * clip(st.eta, 0.6, 1.25)) {
    const idleDrain = Math.exp(-dt / 1.0);
    st.queueLen *= (1 - pO) * idleDrain + pO;
  }
  const etaObs = clip(served / mu, 0.05, 1.25);
  st.eta = st.eta + 0.3 * (etaObs - st.eta);

  // Wait implied by mass balance: Q / effective service rate
  const effMu = Math.max(0.3, (1 - pO) * mu * clip(st.eta, 0.6, 1.25) + pO * Math.max(taps, expectedOutage));
  const zFlow = clip(st.queueLen / effMu, 0, 60);

  // --- 3. Kalman predict (constant velocity) ---
  const [p00, p01, p10, p11] = st.P;
  st.W += st.dW * dt;
  st.P = [
    p00 + dt * (p10 + p01) + dt * dt * p11 + Q_W * dt,
    p01 + dt * p11,
    p10 + dt * p11,
    p11 + Q_DW * dt,
  ];

  const Wprior = st.W;

  // --- 4. Measurements ---
  kalmanUpdateW(st, zFlow, R_FLOW / Math.max(0.2, dt));

  const samples = input.flikWaitSamples ?? [];
  for (const s of samples) {
    if (!Number.isFinite(s)) continue;
    const sigma = Math.sqrt(st.P[0] + R_FLIK);
    const r = Math.abs(s - st.W);
    const w = r <= HUBER_K * sigma ? 1 : (HUBER_K * sigma) / r;
    kalmanUpdateW(st, s, R_FLIK / w);
  }
  st.flikSamples = samples.length;

  const band = input.staffBand ?? 'none';
  if (band !== 'none') {
    kalmanUpdateW(st, STAFF_BAND_WAIT[band], R_STAFF);
  }

  // Keep physical bounds; velocity derived from the posterior move if Kalman lagged
  st.W = clip(st.W, 0, 60);
  // Velocity: Kalman gain on dW is noisy at sub-minute steps, so blend toward the
  // posterior slope with a 1.5-min time constant.
  const impliedVel = clip((st.W - (Wprior - st.dW * dt)) / dt, -4, 4);
  const alpha = 1 - Math.exp(-dt / VELOCITY_TAU_MIN);
  st.dW = clip(st.dW + alpha * (impliedVel - st.dW), -4, 4);

  return {
    waitMin: round1(st.W),
    waitVelocityPerMin: round2(st.dW),
    effectiveWaitMin: round1(effectiveWait(st.W, st.dW)),
    outageProb: round2(st.outageProb),
    queueLengthEst: Math.round(st.queueLen),
    serviceEfficiencyEta: round2(st.eta),
    mode: st.outageProb >= 0.5 ? 'POS_OUTAGE' : 'NOMINAL',
  };
}

// ------------------------------------------------------------------
// Stage-outflow prior: shifted-Gamma pulse spread over walk times
// ------------------------------------------------------------------

const GAMMA_K = 2;
const GAMMA_THETA_MIN = 3;

function gammaPdfK2(t: number, theta: number): number {
  if (t <= 0) return 0;
  // k = 2 -> Γ(2) = 1
  return (t / (theta * theta)) * Math.exp(-t / theta);
}

/**
 * Arrivals/min at a bar from one stage exit, `minutesSinceSetEnd` after the set ends.
 * The crowd leaves the stage as a Gamma(k=2, θ=3) pulse, then walks; walk time is
 * spread over ±40% around `walkMin` (5-point quadrature) so the pulse smears realistically.
 */
export function stageOutflowPrior(
  minutesSinceSetEnd: number,
  exitCrowd: number,
  spilloverWeight: number,
  walkMin: number,
  barShare = 0.22,
): number {
  if (minutesSinceSetEnd < 0 || spilloverWeight <= 0) return 0;
  const offsets = [-0.4, -0.2, 0, 0.2, 0.4];
  const weights = [0.1, 0.2, 0.4, 0.2, 0.1];
  let rate = 0;
  for (let i = 0; i < offsets.length; i++) {
    const shift = Math.max(0.5, walkMin * (1 + offsets[i]));
    rate += weights[i] * gammaPdfK2(minutesSinceSetEnd - shift, GAMMA_THETA_MIN);
  }
  return exitCrowd * barShare * spilloverWeight * rate;
}

export const STAGE_PULSE_SHAPE = { k: GAMMA_K, thetaMin: GAMMA_THETA_MIN } as const;

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}
function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
