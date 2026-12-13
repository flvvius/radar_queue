/**
 * Venue health: pure state transitions for a bar's operational status.
 *
 * Invariant: a staff pause/close is sticky. Sensor packets (old or new) never
 * reopen a venue; only applyStaffStatus(..., 'open') clears it.
 *
 * Note: this module's VenueOperationalStatus is a health-level status and is
 * distinct from types.ts `VenueOperationalStatus` (open | paused_ice | ...).
 */

export type VenueOperationalStatus = 'open' | 'unknown' | 'suspected_fault' | 'paused' | 'closed';

export interface VenueHealthRecord {
  venueId: string;
  status: VenueOperationalStatus;
  manualStatus: 'paused' | 'closed' | null;
  manualUpdatedAtMs: number;
  manualReason?: string;
  lastTelemetryAtMs: number | null;
  lastPosAtMs: number | null;
  posFaultSuspected: boolean;
}

/** 3 minutes without telemetry marks an open venue as 'unknown' */
export const TELEMETRY_STALE_MS = 180_000;

export function acceptsNewRoutes(status: VenueOperationalStatus): boolean {
  return status === 'open';
}

export function createVenueHealth(venueId: string, nowMs: number): VenueHealthRecord {
  return {
    venueId,
    status: 'open',
    manualStatus: null,
    manualUpdatedAtMs: nowMs,
    lastTelemetryAtMs: nowMs,
    lastPosAtMs: null,
    posFaultSuspected: false,
  };
}

export function evaluateVenueHealth(
  rec: VenueHealthRecord,
  nowMs: number,
  staleMs: number = TELEMETRY_STALE_MS,
): VenueOperationalStatus {
  if (rec.manualStatus === 'closed') return 'closed';
  if (rec.manualStatus === 'paused') return 'paused';
  if (rec.posFaultSuspected) return 'suspected_fault';
  if (rec.lastTelemetryAtMs === null || nowMs - rec.lastTelemetryAtMs > staleMs) return 'unknown';
  return 'open';
}

export function applyStaffStatus(
  rec: VenueHealthRecord,
  next: 'open' | 'paused' | 'closed',
  atMs: number,
  reason?: string,
): VenueHealthRecord {
  const out: VenueHealthRecord = {
    ...rec,
    manualStatus: next === 'open' ? null : next,
    manualUpdatedAtMs: atMs,
    manualReason: reason,
  };
  if (next === 'open') {
    out.posFaultSuspected = false;
    // Staff confirmed the bar is serving: treat the confirmation as fresh telemetry.
    out.lastTelemetryAtMs = Math.max(rec.lastTelemetryAtMs ?? atMs, atMs);
  }
  out.status = evaluateVenueHealth(out, atMs);
  return out;
}

export function applySensorPacket(
  rec: VenueHealthRecord,
  packet: { observedAtMs: number; posOk?: boolean; suspectedFault?: boolean; hasTelemetry?: boolean },
  nowMs: number,
): VenueHealthRecord {
  if (!Number.isFinite(packet.observedAtMs)) return { ...rec, status: evaluateVenueHealth(rec, nowMs) };
  const out: VenueHealthRecord = { ...rec };
  const isStale = rec.lastTelemetryAtMs !== null && packet.observedAtMs < rec.lastTelemetryAtMs;

  if (!isStale) {
    if (packet.hasTelemetry !== false) out.lastTelemetryAtMs = packet.observedAtMs;
    if (packet.posOk === true) out.lastPosAtMs = packet.observedAtMs;
    if (packet.suspectedFault === true) out.posFaultSuspected = true;
    else if (packet.suspectedFault === false || packet.posOk === true) out.posFaultSuspected = false;
  }

  // manualStatus is never touched here: only applyStaffStatus can clear a pause/close.
  out.status = evaluateVenueHealth(out, nowMs);
  return out;
}

export interface AffectedPassAlert {
  voucherId: string;
  shortCode: string;
  venueId: string;
  venueStatus: Exclude<VenueOperationalStatus, 'open'>;
  holderDeviceId: string;
  expiresAt: number;
  message: string;
}

const ALERT_REASON_RO: Record<Exclude<VenueOperationalStatus, 'open'>, string> = {
  paused: 'este în pauză',
  closed: 'este închis',
  suspected_fault: 'are o defecțiune suspectată la casă',
  unknown: 'nu mai trimite date despre coadă',
};

const ALERT_REASON_EN: Record<Exclude<VenueOperationalStatus, 'open'>, string> = {
  paused: 'is paused',
  closed: 'is closed',
  suspected_fault: 'may have a till fault',
  unknown: 'stopped sending queue data',
};

/** The fan-facing alert in the fan's language (the stored `message` is Romanian). */
export function affectedPassText(shortCode: string, status: Exclude<VenueOperationalStatus, 'open'>, locale: 'ro' | 'en'): string {
  return locale === 'en'
    ? `The bar for pass ${shortCode} ${ALERT_REASON_EN[status] ?? 'is unavailable'} and can't serve it right now. ` +
        `The pass stays valid on your phone until it expires; we'll tell you when the bar reopens.`
    : `Barul pentru pass-ul ${shortCode} ${ALERT_REASON_RO[status] ?? 'nu e disponibil'} și nu îl poate servi acum. ` +
        `Pass-ul rămâne valabil în telefonul tău până la expirare; te anunțăm când barul se redeschide.`;
}

/** Statuses treated as "held, not yet redeemed" (store uses 'claimed'; 'active' kept for callers). */
const ACTIVE_VOUCHER_STATUSES = new Set(['active', 'claimed']);

/**
 * One alert per held, unexpired voucher whose target bar is not 'open'.
 * `expiresAt` is in ms (convert IssuedVoucher.expiresAtSec * 1000 at the call site).
 */
export function findAffectedActivePasses(
  vouchers: Array<{ id: string; shortCode: string; targetVenueId: string; status: string; deviceId: string; expiresAt: number }>,
  statuses: Record<string, VenueOperationalStatus>,
  nowMs: number,
): AffectedPassAlert[] {
  const alerts: AffectedPassAlert[] = [];
  for (const v of vouchers) {
    if (!ACTIVE_VOUCHER_STATUSES.has(v.status) || !(v.expiresAt > nowMs)) continue;
    const st = statuses[v.targetVenueId];
    if (st === undefined || st === 'open') continue;
    alerts.push({
      voucherId: v.id,
      shortCode: v.shortCode,
      venueId: v.targetVenueId,
      venueStatus: st,
      holderDeviceId: v.deviceId,
      expiresAt: v.expiresAt,
      message:
        `Barul pentru pass-ul ${v.shortCode} ${ALERT_REASON_RO[st]} și nu îl poate servi acum. ` +
        `Pass-ul rămâne valabil în telefonul tău până la expirare; te anunțăm când barul se redeschide.`,
    });
  }
  return alerts;
}
