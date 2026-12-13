/**
 * Flash activations: storage, Claim / Redeem, the demo crowd's response and routes.
 *
 * Passes are signed with the same Ed25519 key and token layout as Vouchers
 * (campNum >= 0xF000), bound to the spot venue, so the staff scanner verifies
 * them offline and its outbox syncs them through /api/staff/redeem.
 *
 * Never oversell: one synchronous block + one SQLite transaction per Claim.
 * `flash_activations.committed <= slots` is a CHECK and the increment is a
 * conditional UPDATE; observed money goes through the plan ledger's `budgets`
 * row (`flash-<id>`), whose CHECK keeps held + spent <= cap. While an
 * activation is live its whole budget is reserved against the sponsor, so
 * Campaign Claims cannot spend the same euros (RadarStore.setSponsorHoldsElsewhere).
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { IssuedVoucher, RadarWorldState } from '../src/engine/types.js';
import { VENUE_BY_ID, walkMinBetween, walkSecBetween } from '../src/engine/nibiru-venues.js';
import { redeemAllowance } from '../src/engine/redemption-window.js';
import { normalizeShortCode, verifyVoucherOffline } from '../src/engine/crypto-voucher.js';
import {
  FLASH_CAMP_NUM_BASE,
  FLASH_ERROR_RO,
  FLASH_KINDS,
  isRetiredFlashKind,
  FLASH_MAX_WALK_MIN,
  FLASH_REDEEM_GRACE_MS,
  budgetCapFor,
  claimRefusal,
  committedSlots,
  emptyLedger,
  passExpiresAtSec,
  simulatedClaimsPerMin,
  slotsLeft,
  suggestFlashActivation,
  validateDeploy,
  type FlashActivation,
  type FlashDeployInput,
  type FlashKind,
  type FlashLedger,
  type FlashSource,
  type FlashSuggestion,
} from '../src/engine/flash-activations.js';
import { createVoucherCrypto, type VoucherCrypto } from './crypto-secrets.js';
import { LedgerConflict } from './ledger.js';
import { isOps, type Grants } from './session.js';
import type { RadarStore, RedeemRequest, RedeemResult } from './store.js';

const DDL = `
CREATE TABLE IF NOT EXISTS flash_activations (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  slots INTEGER NOT NULL CHECK (slots > 0),
  committed INTEGER NOT NULL DEFAULT 0 CHECK (committed >= 0),
  status TEXT NOT NULL,
  CHECK (committed <= slots)
) STRICT;
CREATE TABLE IF NOT EXISTS flash_passes (
  voucher_id TEXT PRIMARY KEY,
  activation_id TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL
) STRICT;
`;

/** Share of simulated claimers who also queue at the spot's own counter */
const SIM_JOIN_SHARE = 0.25;
const SIM_REDEEM_SHARE = 0.85;

export interface FlashPublicView {
  id: string;
  kind: FlashKind;
  titleRo: string;
  perkRo: string;
  sponsorName: string;
  spotVenueId: string;
  spotName: string;
  jamVenueId: string;
  jamName: string;
  walkMin: number;
  endsAtMs: number;
  slotsLeft: number;
  /** Venues within a short walk of the jam: fans checked in there see the card */
  nearVenueIds: string[];
}

export interface FlashOpsView extends FlashActivation {
  ledger: FlashLedger;
  slotsLeft: number;
  committed: number;
  jamWaitNowMin: number | null;
  spotWaitNowMin: number | null;
  sponsorLeftEur: number;
}

/** A flash pass is a Voucher-shaped token; a late scan that found no slot or money is kept for review */
export type FlashPass = IssuedVoucher & { redeemReview?: 'OVER_CAP' | 'OVER_BUDGET' };

/** reason ACTIVE_PASS: `activePass` is the fan's live pass from another offer, to go back to */
export type FlashClaimResult = { ok: boolean; reason?: string; messageRo?: string; pass?: FlashPass; activePass?: IssuedVoucher };

type Body = Record<string, unknown>;

export class FlashActivations {
  private readonly crypto: VoucherCrypto;
  private activations = new Map<string, FlashActivation>();
  private passes = new Map<string, FlashPass>();
  private byShortCode = new Map<string, string>();
  private crowdMoved = new Map<string, number>();
  private simCarry = new Map<string, number>();
  private simRedeems: Array<{ voucherId: string; dueSimSec: number; offline: boolean }> = [];
  private lastSimSec: number | null = null;
  private seq = 1;
  private readonly now: () => number;
  private readonly rand: () => number;
  private unsubscribe: () => void;

  constructor(
    private readonly store: RadarStore,
    opts: { now?: () => number; rand?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.rand = opts.rand ?? Math.random;
    this.crypto = createVoucherCrypto(store.db);
    store.db.db.exec(DDL);
    this.load();
    store.setSponsorHoldsElsewhere((name) => this.reservedCents(name));
    store.setExternalShortCodeCheck((code) => this.byShortCode.has(code));
    store.setExternalPasses((deviceId) => this.passesOf(deviceId));
    this.unsubscribe = store.subscribe((msg) => {
      if (msg.type === 'SNAPSHOT') this.onSnapshot(msg.state);
    });
  }

  close(): void {
    this.unsubscribe();
  }

  private budgetId(id: string): string {
    return `flash-${id}`;
  }

  private load(): void {
    const db = this.store.db.db;
    for (const r of db.prepare('SELECT data FROM flash_activations').all() as Array<{ data: string }>) {
      const a = JSON.parse(r.data) as FlashActivation;
      this.activations.set(a.id, a);
      this.seq = Math.max(this.seq, a.campNum - FLASH_CAMP_NUM_BASE + 1);
    }
    for (const r of db.prepare('SELECT data FROM flash_passes').all() as Array<{ data: string }>) {
      const p = JSON.parse(r.data) as FlashPass;
      this.passes.set(p.voucherId, p);
      this.byShortCode.set(p.shortCode, p.voucherId);
    }
  }

  private saveActivation(a: FlashActivation): void {
    this.store.db.db.prepare('UPDATE flash_activations SET data = ?, status = ? WHERE id = ?').run(JSON.stringify(a), a.status, a.id);
  }

  private savePass(p: FlashPass): void {
    this.store.db.db
      .prepare('INSERT INTO flash_passes (voucher_id, activation_id, status, data) VALUES (?, ?, ?, ?) ON CONFLICT (voucher_id) DO UPDATE SET status = excluded.status, data = excluded.data')
      .run(p.voucherId, p.campaignId.replace(/^flash-/, ''), p.status, JSON.stringify(p));
  }

  private run(sql: string, ...args: Array<string | number>): number {
    return Number(this.store.db.db.prepare(sql).run(...args).changes);
  }

  // ---------------- reads ----------------

  list(): FlashActivation[] {
    return [...this.activations.values()].sort((a, b) => b.startedAtMs - a.startedAtMs);
  }

  ledgerOf(id: string): FlashLedger {
    const a = this.activations.get(id);
    const l = emptyLedger();
    if (!a) return l;
    for (const p of this.passes.values()) {
      if (p.campaignId !== this.budgetId(id)) continue;
      const sim = p.source === 'simulation';
      const c = sim ? l.simulated : l.observed;
      if (p.status === 'claimed') {
        c.claimed++;
        if (!sim) l.heldCents += a.costPerSlotCents;
      } else if (p.status === 'redeemed') {
        c.redeemed++;
        if (sim) l.simulatedSpentCents += a.costPerSlotCents;
        else if (!p.redeemReview) l.spentCents += a.costPerSlotCents;
        // the database took no slot for a flagged late scan: don't hold one here either
        if (p.redeemReview) l.reviewRedeemed = (l.reviewRedeemed ?? 0) + 1;
      } else c.expired++;
    }
    l.crowdMovedModelled = this.crowdMoved.get(id) ?? 0;
    return l;
  }

  /** Observed sponsor money this module holds: a live activation reserves its whole budget */
  reservedCents(sponsorName: string): number {
    // one pass over the passes (same sums as ledgerOf): this runs on every real Claim's headroom check
    const mine = new Map<string, FlashActivation>();
    for (const a of this.activations.values()) if (a.sponsorName === sponsorName) mine.set(this.budgetId(a.id), a);
    if (!mine.size) return 0;
    const used = new Map<string, number>();
    for (const p of this.passes.values()) {
      if (p.source === 'simulation') continue;
      const a = mine.get(p.campaignId);
      if (!a || !(p.status === 'claimed' || (p.status === 'redeemed' && !p.redeemReview))) continue;
      used.set(p.campaignId, (used.get(p.campaignId) ?? 0) + a.costPerSlotCents);
    }
    let sum = 0;
    for (const [bid, a] of mine) {
      const u = used.get(bid) ?? 0;
      sum += a.status === 'live' ? Math.max(a.budgetCapCents, u) : u;
    }
    return sum;
  }

  publicView(): FlashPublicView[] {
    const nowMs = this.now();
    return this.list()
      .filter((a) => a.status === 'live' && a.endsAtMs > nowMs && !isRetiredFlashKind(a.kind))
      .map((a) => ({
        id: a.id,
        kind: a.kind,
        titleRo: a.titleRo,
        perkRo: a.perkRo,
        sponsorName: a.sponsorName,
        spotVenueId: a.spotVenueId,
        spotName: VENUE_BY_ID[a.spotVenueId]?.shortName ?? a.spotVenueId,
        jamVenueId: a.jamVenueId,
        jamName: VENUE_BY_ID[a.jamVenueId]?.shortName ?? a.jamVenueId,
        walkMin: a.walkMin,
        endsAtMs: a.endsAtMs,
        slotsLeft: slotsLeft(a, this.ledgerOf(a.id)),
        nearVenueIds: Object.keys(VENUE_BY_ID).filter((id) => VENUE_BY_ID[id].kind !== 'stage' && walkMinBetween(a.jamVenueId, id) <= FLASH_MAX_WALK_MIN),
      }));
  }

  /** Every pass this device holds, any status (unsorted) */
  private passesOf(deviceId: string): FlashPass[] {
    const out: FlashPass[] = [];
    for (const p of this.passes.values()) if (p.claimedByDeviceId === deviceId) out.push(p);
    return out;
  }

  passesFor(deviceId: string): FlashPass[] {
    const nowMs = this.now();
    return [...this.passes.values()]
      .filter((p) => p.claimedByDeviceId === deviceId && (p.status !== 'expired' || nowMs - p.expiresAtSec * 1000 < 10 * 60_000))
      .sort((a, b) => b.issuedAtMs - a.issuedAtMs);
  }

  opsView(state: RadarWorldState = this.store.snapshot()): { activations: FlashOpsView[]; suggestion: FlashSuggestion | null } {
    const activations = this.list()
      .slice(0, 12)
      .map((a) => {
        const ledger = this.ledgerOf(a.id);
        return {
          ...a,
          ledger,
          committed: committedSlots(ledger),
          slotsLeft: slotsLeft(a, ledger),
          jamWaitNowMin: state.venues[a.jamVenueId]?.effectiveWaitMin ?? null,
          spotWaitNowMin: state.venues[a.spotVenueId]?.effectiveWaitMin ?? null,
          sponsorLeftEur: Math.round(this.store.sponsorAvailableCents(a.sponsorName)) / 100,
        };
      });
    return { activations, suggestion: suggestFlashActivation(state, this.list()) };
  }

  // ---------------- writes ----------------

  deploy(input: FlashDeployInput, state: RadarWorldState = this.store.snapshot()): { ok: boolean; error?: string; activation?: FlashActivation } {
    this.tick();
    const err = validateDeploy(input, state.venues, this.list());
    if (err) return { ok: false, error: err };
    const spec = FLASH_KINDS[input.kind];
    const sponsorName = input.sponsorName ?? spec.sponsorName;
    const cap = budgetCapFor(
      input.slots,
      spec.costPerSlotCents,
      this.store.sponsorAvailableCents(sponsorName),
      input.budgetEur !== undefined ? Math.round(input.budgetEur * 100) : undefined,
    );
    if (cap < spec.costPerSlotCents) return { ok: false, error: 'NO_BUDGET' };
    const nowMs = this.now();
    const a: FlashActivation = {
      id: randomBytes(5).toString('hex'),
      campNum: FLASH_CAMP_NUM_BASE + (this.seq++ % 0x0fff),
      kind: input.kind,
      titleRo: `${spec.labelRo} · ${VENUE_BY_ID[input.spotVenueId].shortName}`,
      perkRo: spec.perkRo,
      sponsorName,
      jamVenueId: input.jamVenueId,
      spotVenueId: input.spotVenueId,
      walkMin: walkMinBetween(input.jamVenueId, input.spotVenueId),
      slots: input.slots,
      costPerSlotCents: spec.costPerSlotCents,
      budgetCapCents: cap,
      startedAtMs: nowMs,
      endsAtMs: nowMs + input.durationMin * 60_000,
      status: 'live',
      endedEarly: false,
      fromSuggestion: !!input.fromSuggestion,
      jamWaitAtStartMin: state.venues[input.jamVenueId]?.effectiveWaitMin ?? 0,
    };
    try {
      this.store.db.transaction(() => {
        this.store.db.db
          .prepare('INSERT INTO flash_activations (id, data, slots, committed, status) VALUES (?, ?, ?, 0, ?)')
          .run(a.id, JSON.stringify(a), a.slots, a.status);
        this.store.plan.ensureBudget(this.budgetId(a.id), cap);
      });
    } catch {
      return { ok: false, error: 'STORE_UNAVAILABLE' };
    }
    this.activations.set(a.id, a);
    return { ok: true, activation: a };
  }

  end(id: string): { ok: boolean; error?: string } {
    const a = this.activations.get(id);
    if (!a) return { ok: false, error: 'NOT_FOUND' };
    if (a.status !== 'live') return { ok: true };
    const nowMs = this.now();
    a.status = 'ended';
    a.endedEarly = nowMs < a.endsAtMs;
    a.endsAtMs = Math.min(a.endsAtMs, nowMs);
    try {
      this.saveActivation(a);
    } catch {
      // memory stays authoritative; passes already issued stay valid until they expire
    }
    return { ok: true };
  }

  /** Atomic Claim: one live pass per device per activation; slot and budget checked here and again in SQL */
  claim(deviceId: string, id: string, source: FlashSource = 'observed'): FlashClaimResult {
    this.tick();
    if (!deviceId) return { ok: false, reason: 'NO_SESSION' };
    const a = this.activations.get(id);
    if (!a) return { ok: false, reason: 'NOT_FOUND' };
    const nowMs = this.now();
    const held = [...this.passes.values()].find(
      (p) => p.campaignId === this.budgetId(id) && p.claimedByDeviceId === deviceId && p.status !== 'expired',
    );
    if (held) return { ok: true, reason: 'ALREADY_CLAIMED', pass: held };
    // one active pass per fan across offers (Campaign Vouchers, Squad Rally, other flash passes)
    const other = this.store.activePassFor(deviceId, source);
    if (other) return { ok: false, reason: 'ACTIVE_PASS', activePass: other };
    const refusal = claimRefusal(a, this.ledgerOf(id), source, nowMs);
    if (refusal) return { ok: false, reason: refusal };

    // deadline from the fan's verified place to the spot (simulated fans come from the jam)
    const allowance = redeemAllowance(source === 'simulation' ? a.jamVenueId : this.store.verifiedZoneOf(deviceId, nowMs), a.spotVenueId);
    const expiresAtSec = allowance ? passExpiresAtSec(nowMs, a.endsAtMs, allowance) : null;
    if (expiresAtSec === null) return { ok: false, reason: 'WALK_TOO_LONG' };
    let signed = this.crypto.signVoucher({ venueId: a.spotVenueId, campNum: a.campNum, discountPct: 100, expiresAtSec, isSquadRally: false });
    for (let i = 0; i < 4 && (this.passes.has(signed.voucherId) || this.byShortCode.has(signed.shortCode) || this.store.isVoucherShortCodeTaken(signed.shortCode)); i++) {
      signed = this.crypto.signVoucher({ venueId: a.spotVenueId, campNum: a.campNum, discountPct: 100, expiresAtSec, isSquadRally: false });
    }
    const pass: FlashPass = {
      voucherId: signed.voucherId,
      campaignId: this.budgetId(id),
      campNum: a.campNum,
      venueId: a.spotVenueId,
      venueIdx: signed.venueIdx,
      venueName: a.titleRo,
      sponsorName: a.sponsorName,
      discountPct: 100,
      discountCapEur: a.costPerSlotCents / 100,
      shortCode: signed.shortCode,
      qrPayload: signed.qrPayload,
      issuedAtMs: nowMs,
      expiresAtSec,
      partySize: 1,
      status: 'claimed',
      state: 'active',
      claimedByDeviceId: deviceId,
      source,
    };
    try {
      this.store.db.transaction(() => {
        if (this.run(`UPDATE flash_activations SET committed = committed + 1 WHERE id = ? AND status = 'live' AND committed + 1 <= slots`, id) !== 1) {
          throw new LedgerConflict('capacity');
        }
        if (source === 'observed') this.store.plan.effect(this.budgetId(id), `flash:hold:${pass.voucherId}`, a.costPerSlotCents, 0, nowMs);
        this.savePass(pass);
      });
    } catch (e) {
      if (e instanceof LedgerConflict) return { ok: false, reason: e.reason === 'budget' ? 'BUDGET_EXHAUSTED' : 'SOLD_OUT' };
      return { ok: false, reason: 'STORE_UNAVAILABLE' };
    }
    this.passes.set(pass.voucherId, pass);
    this.byShortCode.set(pass.shortCode, pass.voucherId);
    return { ok: true, pass };
  }

  /** Expire passes (slot and hold go back) and close activations whose time is up */
  tick(): void {
    const nowMs = this.now();
    for (const a of this.activations.values()) {
      if (a.status === 'live' && a.endsAtMs <= nowMs) {
        a.status = 'ended';
        try {
          this.saveActivation(a);
        } catch {
          // retried next tick from memory
        }
      }
    }
    for (const p of this.passes.values()) {
      if (p.status !== 'claimed' || p.expiresAtSec * 1000 + FLASH_REDEEM_GRACE_MS > nowMs) continue;
      const a = this.activations.get(p.campaignId.replace(/^flash-/, ''));
      try {
        this.store.db.transaction(() => {
          this.run('UPDATE flash_activations SET committed = MAX(0, committed - 1) WHERE id = ?', a?.id ?? '');
          if (a && p.source === 'observed') this.store.plan.effect(p.campaignId, `flash:release:${p.voucherId}`, -a.costPerSlotCents, 0, nowMs);
          this.savePass({ ...p, status: 'expired', state: 'expired' });
        });
      } catch {
        continue;
      }
      p.status = 'expired';
      p.state = 'expired';
    }
  }

  /**
   * Staff Redeem of a flash pass. Returns null when the QR / short code is not
   * a flash pass, so the caller falls through to RadarStore.redeem.
   */
  redeem(req: RedeemRequest): RedeemResult | null {
    const nowMs = this.now();
    let voucherId: string | undefined;
    if (req.qrPayload) {
      const ver = verifyVoucherOffline(req.qrPayload, undefined, this.crypto.publicKeyHex, Math.floor(nowMs / 1000) + 86_400);
      voucherId = ver.payload?.voucherId;
    } else if (req.shortCode) {
      const norm = normalizeShortCode(req.shortCode);
      voucherId = norm ? this.byShortCode.get(norm) : undefined;
    } else voucherId = req.voucherId?.toLowerCase();
    const p = voucherId ? this.passes.get(voucherId) : undefined;
    if (!p) return null;
    if (req.qrPayload) {
      const ver = verifyVoucherOffline(req.qrPayload, req.venueId, this.crypto.publicKeyHex, Math.floor(nowMs / 1000) + 86_400);
      // expiry is checked below against the scan time, like Vouchers
      if (!ver.valid && ver.code !== 'EXPIRED') return { ok: false, error: ver.code, outcome: 'rejected' };
    }
    if (p.venueId !== req.venueId) return { ok: false, error: 'WRONG_VENUE', outcome: 'rejected', voucher: p };
    if (p.status === 'redeemed') return { ok: true, duplicate: true, outcome: 'duplicate', voucher: p };
    const scanned = req.redeemedAtMs ?? req.clientTsMs ?? nowMs;
    if (!Number.isFinite(scanned) || scanned < p.issuedAtMs - 30_000 || scanned > nowMs + 120_000) {
      return { ok: false, error: 'BAD_SCAN_TIME', outcome: 'rejected' };
    }
    if (scanned > p.expiresAtSec * 1000 + FLASH_REDEEM_GRACE_MS) return { ok: false, error: 'EXPIRED', outcome: 'rejected', voucher: p };
    // same upload window as Vouchers: a scan synced long after expiry no longer takes a slot or money
    if (nowMs > p.expiresAtSec * 1000 + 45 * 60_000) return { ok: false, error: 'SYNC_WINDOW_CLOSED', outcome: 'rejected', voucher: p };
    const a = this.activations.get(p.campaignId.replace(/^flash-/, ''));
    const cost = a?.costPerSlotCents ?? 0;
    const offline = !!req.offline || (req.redeemedAtMs !== undefined && nowMs - req.redeemedAtMs > 5_000);
    const wasExpired = p.status === 'expired';
    let review: RedeemResult['review'];
    const write = (withSlot: boolean) =>
      this.store.db.transaction(() => {
        if (wasExpired && withSlot && p.source === 'observed' && a && a.status !== 'live' && this.store.sponsorAvailableCents(a.sponsorName) < cost) {
          // an ended activation no longer reserves its budget: the money this pass released may
          // already back other offers, so a late charge must fit what the sponsor has left
          throw new LedgerConflict('budget');
        }
        if (wasExpired && withSlot) {
          // a till that scanned in time synced after the pass expired: take a slot back only if one is free
          if (this.run(`UPDATE flash_activations SET committed = committed + 1 WHERE id = ? AND committed + 1 <= slots`, a?.id ?? '') !== 1) {
            throw new LedgerConflict('capacity');
          }
        }
        if (p.source === 'observed' && withSlot) {
          this.store.plan.effect(p.campaignId, `flash:redeem:${p.voucherId}`, wasExpired ? 0 : -cost, cost, nowMs);
        }
        this.savePass({ ...p, status: 'redeemed', state: offline ? 'redeemed_offline' : 'redeemed_online', redeemedVia: offline ? 'offline' : 'online', redeemedAtMs: scanned, redeemReview: review });
      });
    try {
      write(true);
    } catch (e) {
      if (!(e instanceof LedgerConflict) || !wasExpired) return { ok: false, error: 'STORE_UNAVAILABLE', outcome: 'retry', voucher: p };
      // honoured (the fan was served) but kept out of slots and money for review
      review = e.reason === 'budget' ? 'OVER_BUDGET' : 'OVER_CAP';
      try {
        write(false);
      } catch {
        return { ok: false, error: 'STORE_UNAVAILABLE', outcome: 'retry', voucher: p };
      }
    }
    p.status = 'redeemed';
    p.state = offline ? 'redeemed_offline' : 'redeemed_online';
    p.redeemedVia = offline ? 'offline' : 'online';
    p.redeemedAtMs = scanned;
    if (review) p.redeemReview = review;
    return { ok: true, outcome: review ? 'review' : 'accepted', voucher: p, review };
  }

  // ---------------- demo crowd (Modelled) ----------------

  private onSnapshot(state: RadarWorldState): void {
    const prev = this.lastSimSec;
    const simSec = state.simSec ?? 0;
    this.lastSimSec = simSec;
    if (prev !== null && simSec < prev) {
      // demo reset: the world restarted, so live activations end
      for (const a of this.activations.values()) if (a.status === 'live') this.end(a.id);
      this.simRedeems = [];
      return;
    }
    this.tick();
    const dtMin = prev === null ? 0 : (simSec - prev) / 60;
    const due = this.simRedeems.filter((r) => r.dueSimSec <= simSec);
    if (due.length) {
      this.simRedeems = this.simRedeems.filter((r) => r.dueSimSec > simSec);
      for (const r of due) {
        const p = this.passes.get(r.voucherId);
        if (p?.status === 'claimed') this.redeem({ voucherId: p.voucherId, venueId: p.venueId, offline: r.offline });
      }
    }
    if (dtMin <= 0) return;
    for (const a of this.activations.values()) {
      if (a.status !== 'live') continue;
      const jam = state.venues[a.jamVenueId];
      if (!jam) continue;
      const carry = (this.simCarry.get(a.id) ?? 0) + simulatedClaimsPerMin(jam.queueLengthEst, a.walkMin, FLASH_KINDS[a.kind].appeal) * dtMin;
      let n = Math.floor(carry);
      this.simCarry.set(a.id, carry - n);
      for (; n > 0; n--) {
        const r = this.claim(`sim-flash-${Math.floor(this.rand() * 1e9).toString(36)}`, a.id, 'simulation');
        if (!r.ok || !r.pass) break;
        const moved = this.store.shiftCrowd(a.jamVenueId, a.spotVenueId, 1, SIM_JOIN_SHARE);
        this.crowdMoved.set(a.id, (this.crowdMoved.get(a.id) ?? 0) + moved);
        if (this.rand() >= SIM_REDEEM_SHARE) continue; // some never show up: the pass expires and the slot comes back
        this.simRedeems.push({ voucherId: r.pass.voucherId, dueSimSec: simSec + walkSecBetween(a.jamVenueId, a.spotVenueId) + 60, offline: this.rand() < 0.2 });
      }
    }
  }
}

// ---------------- routes ----------------

const str = (x: unknown): string => (typeof x === 'string' ? x : '');
const int = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : NaN);

export function registerFlashRoutes(
  app: FastifyInstance,
  deps: { flash: FlashActivations; store: RadarStore; grantsOf: (req: FastifyRequest) => Grants | null },
): void {
  const { flash, store, grantsOf } = deps;
  const body = (req: { body: unknown }): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});

  /** Public: live activations; with a session also this fan's own passes */
  app.get('/api/flash', async (req) => {
    flash.tick();
    const g = grantsOf(req);
    return {
      ok: true,
      serverTimeMs: Date.now(),
      activations: flash.publicView(),
      passes: g ? flash.passesFor(g.fanId) : [],
      // the fan's live pass from any offer: the attendee tabs hide other offers while it exists
      activePass: (g && store.activePassFor(g.fanId)) || null,
    };
  });

  app.post('/api/flash/claim', async (req, reply) => {
    const g = grantsOf(req);
    if (!g) {
      reply.code(401);
      return { ok: false, reason: 'NO_SESSION', messageRo: FLASH_ERROR_RO.NO_SESSION };
    }
    const r = flash.claim(g.fanId, str(body(req).activationId));
    if (r.reason === 'STORE_UNAVAILABLE') reply.code(503);
    else if (!r.ok) reply.code(409);
    const msg = r.ok ? undefined : FLASH_ERROR_RO[r.reason as keyof typeof FLASH_ERROR_RO];
    return { ...r, messageRo: msg };
  });

  app.get('/api/ops/flash', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) {
      reply.code(g ? 403 : 401);
      return { ok: false, error: 'FORBIDDEN' };
    }
    flash.tick();
    return { ok: true, serverTimeMs: Date.now(), ...flash.opsView() };
  });

  app.post('/api/ops/flash/deploy', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) {
      reply.code(g ? 403 : 401);
      return { ok: false, error: 'FORBIDDEN' };
    }
    const b = body(req);
    const budgetEur = typeof b.budgetEur === 'number' && Number.isFinite(b.budgetEur) && b.budgetEur > 0 ? b.budgetEur : undefined;
    const r = flash.deploy({
      kind: str(b.kind) as FlashKind,
      jamVenueId: str(b.jamVenueId),
      spotVenueId: str(b.spotVenueId),
      durationMin: int(b.durationMin),
      slots: int(b.slots),
      sponsorName: str(b.sponsorName) || undefined,
      budgetEur,
      fromSuggestion: b.fromSuggestion === true,
    });
    if (!r.ok) reply.code(r.error === 'STORE_UNAVAILABLE' ? 503 : 400);
    return { ...r, messageRo: r.error ? FLASH_ERROR_RO[r.error as keyof typeof FLASH_ERROR_RO] : undefined };
  });

  app.post('/api/ops/flash/:id/end', async (req, reply) => {
    const g = grantsOf(req);
    if (!isOps(g)) {
      reply.code(g ? 403 : 401);
      return { ok: false, error: 'FORBIDDEN' };
    }
    const r = flash.end(str((req.params as Body).id));
    if (!r.ok) reply.code(404);
    return r;
  });
}
