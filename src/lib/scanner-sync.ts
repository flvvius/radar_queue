import type { IssuedVoucher } from '@/engine/types';
import {
  markOutboxAttempt,
  removeOutboxAction,
  settleStaffRedemption,
  type OutboxAction,
} from '@/lib/outbox-db';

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

/** Server errors that may succeed on a later attempt; everything else is final. */
const RETRYABLE_ERRORS = new Set(['RATE_LIMITED', 'INTERNAL', 'UNAVAILABLE', 'BUSY', 'STORE_UNAVAILABLE']);
/** An identical retry comes back as duplicate with our own observed time (server clamps to its clock). */
const SAME_REDEMPTION_TOLERANCE_MS = 2_000;

export type DeliveryOutcome =
  /** removed from the outbox: accepted, identical retry, or final rejection */
  | { kind: 'settled'; accepted: boolean }
  /** server/network temporarily unavailable: stop this flush, keep the item */
  | { kind: 'stop' };

function endpointFor(kind: OutboxAction['kind']): string {
  return kind === 'checkin' ? '/api/checkins' : kind === 'friction' ? '/api/friction' : '/api/staff/redeem';
}

export async function deliverOutboxItem(item: OutboxAction): Promise<DeliveryOutcome> {
  let res: Response;
  try {
    res = await fetch(endpointFor(item.kind), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...item.payload, clientTsMs: item.clientTsMs }),
    });
  } catch {
    await markOutboxAttempt(item.id, 'NETWORK').catch(() => {});
    return { kind: 'stop' };
  }

  type RedeemBody = {
    ok?: boolean;
    error?: string;
    duplicate?: boolean;
    voucher?: IssuedVoucher;
    /** server/store.ts RedeemOutcome */
    outcome?: 'accepted' | 'duplicate' | 'review' | 'rejected' | 'retry';
    review?: string;
  };
  const body: RedeemBody | null = await res.json().then(
    (j: unknown) => (j && typeof j === 'object' ? (j as RedeemBody) : null),
    () => null,
  );

  const retryable =
    res.status === 429 ||
    res.status === 408 ||
    // signed out / re-login in progress: the redemption is still owed, keep it on the phone
    res.status === 401 ||
    res.status === 403 ||
    body?.outcome === 'retry' ||
    res.status >= 500 ||
    (res.ok && !body) ||
    (body?.ok === false && RETRYABLE_ERRORS.has(String(body.error)));
  if (retryable) {
    await markOutboxAttempt(item.id, body?.error ?? `HTTP_${res.status}`).catch(() => {});
    return { kind: 'stop' };
  }

  if (item.kind !== 'staff_redeem') {
    // Check-ins and friction pulses carry no liability: a final answer (ok or 4xx) clears them.
    await removeOutboxAction(item.id);
    return { kind: 'settled', accepted: res.ok && body?.ok !== false };
  }

  const voucherId = typeof item.payload.voucherId === 'string' ? item.payload.voucherId : undefined;
  if (res.ok && body?.ok === true) {
    // Honoured but flagged (OVER_CAP / OVER_BUDGET / other): never shown as a clean sync.
    const review = body.review || (body.outcome === 'review' ? 'REVIEW' : undefined);
    if (body.duplicate || body.outcome === 'duplicate') {
      const ours = Number(item.payload.redeemedAtMs ?? item.clientTsMs);
      const theirs = body.voucher?.redeemedAtMs;
      const same = typeof theirs === 'number' && Math.abs(theirs - ours) <= SAME_REDEMPTION_TOLERANCE_MS;
      if (!same) {
        await settleStaffRedemption(item.id, voucherId, 'conflict', 'ALREADY_REDEEMED');
        return { kind: 'settled', accepted: false };
      }
      await settleStaffRedemption(item.id, voucherId, review ? 'review' : 'duplicate', review);
      return { kind: 'settled', accepted: !review };
    }
    if (review) {
      await settleStaffRedemption(item.id, voucherId, 'review', review);
      return { kind: 'settled', accepted: false };
    }
    await settleStaffRedemption(item.id, voucherId, 'synced');
    return { kind: 'settled', accepted: true };
  }
  await settleStaffRedemption(item.id, voucherId, 'rejected', body?.error ?? `HTTP_${res.status}`);
  return { kind: 'settled', accepted: false };
}
