import type { IssuedVoucher } from '@/engine/types';
import {
  classifyRedeemResponse,
  markOutboxAttempt,
  markOutboxResult,
  removeOutboxAction,
  type OutboxAction,
} from '@/lib/outbox-db';
import { timeoutSignal } from './timeout-signal';

// Outbox delivery for one item, classifying the server's answer. A staff redemption is
// only "synced" when the server says ok; an HTTP 200 with ok:false is a business
// rejection, not a delivery.

/** Named holds (e.g. StaffPad's airplane-mode demo) that keep the outbox on the phone. */
const holds = new Set<string>();
export function setOutboxHold(name: string, on: boolean): void {
  if (on) holds.add(name);
  else holds.delete(name);
}
export function outboxHeld(): boolean {
  return holds.size > 0;
}

/**
 * An identical retry comes back as duplicate with our own observed time, but moved onto the
 * server clock with each request's `sentAtMs`: phone clock offset plus upload delay. Same slack
 * as server/scan-receipts.ts, so a retry after a lost reply isn't shown as «used elsewhere».
 */
const SAME_REDEMPTION_TOLERANCE_MS = 2 * 60_000;

export type DeliveryOutcome =
  /** removed from the outbox: accepted, identical retry, or final rejection */
  | { kind: 'settled'; accepted: boolean }
  /** server/network temporarily unavailable: stop this flush, keep the item */
  | { kind: 'stop' }
  /** this item alone was refused (401/403, e.g. a bar this session can't scan for): keep it, flush the rest */
  | { kind: 'skip' };

function endpointFor(kind: OutboxAction['kind']): string {
  return kind === 'checkin' ? '/api/checkins' : kind === 'friction' ? '/api/friction' : '/api/staff/redeem';
}

export async function deliverOutboxItem(item: OutboxAction): Promise<DeliveryOutcome> {
  let res: Response;
  try {
    res = await fetch(endpointFor(item.kind), {
      method: 'POST',
      credentials: 'same-origin',
      // a hung POST would hold the shared flush forever (staff sync stuck until reload)
      signal: timeoutSignal(12_000),
      headers: { 'content-type': 'application/json' },
      // sentAtMs: the server moves this phone's timestamps onto its own clock (redeem, friction)
      body: JSON.stringify({ ...item.payload, clientTsMs: item.clientTsMs, sentAtMs: Date.now() }),
    });
  } catch {
    await markOutboxAttempt(item.id, 'NETWORK').catch(() => {});
    return { kind: 'stop' };
  }

  type RedeemBody = {
    ok?: boolean;
    error?: string;
    reason?: string;
    duplicate?: boolean;
    voucher?: IssuedVoucher;
    /** server/store.ts RedeemOutcome */
    outcome?: 'accepted' | 'duplicate' | 'review' | 'rejected' | 'retry';
    /** Authoritative scan-receipt verdict; absent when the server has no exact evidence */
    status?: 'duplicate' | 'conflict';
    review?: string;
  };
  const body: RedeemBody | null = await res.json().then(
    (j: unknown) => (j && typeof j === 'object' ? (j as RedeemBody) : null),
    () => null,
  );

  // One classifier for every kind: network/401/403/408/429/5xx/unparsable/retryable codes stay queued.
  let verdict = classifyRedeemResponse(res.status, body);
  if (verdict === 'retry') {
    await markOutboxAttempt(item.id, body?.error ?? `HTTP_${res.status}`).catch(() => {});
    // Only a venue refusal is about this item: newer items for other bars go on. A lost session or
    // expired shift refuses every item, so stop instead of re-sending the whole queue each flush.
    return res.status === 403 && body?.error === 'VENUE_FORBIDDEN' ? { kind: 'skip' } : { kind: 'stop' };
  }

  if (item.kind !== 'staff_redeem') {
    // Check-ins and friction pulses carry no liability: a final answer (ok or 4xx) clears them.
    await removeOutboxAction(item.id);
    return { kind: 'settled', accepted: verdict !== 'rejected' && verdict !== 'conflict' };
  }

  let reason = body?.reason ?? body?.review ?? body?.error ?? (verdict === 'rejected' ? `HTTP_${res.status}` : undefined);
  if (body?.status === 'conflict') {
    // Authoritative (server/scan-receipts.ts): another device or scan event redeemed it first.
    verdict = 'conflict';
    reason = 'ALREADY_REDEEMED';
  } else if (body?.status === 'duplicate') {
    // Authoritative: the server matched our own scan event exactly. Identical retry.
    verdict = body.review || body.outcome === 'review' ? 'review' : 'duplicate';
    reason = verdict === 'review' ? body.review || 'REVIEW' : undefined;
  } else if (body?.duplicate || body?.outcome === 'duplicate') {
    // Legacy server answer without exact evidence: an identical retry echoes our observed
    // time; any other time means it was used elsewhere.
    const ours = Number(item.payload.redeemedAtMs ?? item.clientTsMs);
    const theirs = body.voucher?.redeemedAtMs;
    const same = typeof theirs === 'number' && Math.abs(theirs - ours) <= SAME_REDEMPTION_TOLERANCE_MS;
    if (!same) {
      verdict = 'conflict';
      reason = 'ALREADY_REDEEMED';
    } else if (body.review || body.outcome === 'review') {
      verdict = 'review';
      reason = body.review || 'REVIEW';
    }
  } else if (verdict === 'review') {
    reason = reason || 'REVIEW';
  }
  // Removes the item and records the verdict on the ledger row in one transaction.
  await markOutboxResult(item.id, verdict, verdict === 'accepted' || verdict === 'duplicate' ? undefined : reason);
  return { kind: 'settled', accepted: verdict === 'accepted' || verdict === 'duplicate' };
}
