/**
 * Manual voucher campaigns: drafts, approval, scheduled activation and their routes.
 *
 * Lifecycle: draft -> (approve) -> scheduled -> active -> ended, or active at once when
 * approved with no start time. Draft and scheduled can be edited (back to draft, needs a new
 * approval) or cancelled. Nothing is issued before activation: the store only learns about the
 * campaign then (RadarStore.activateManualCampaign).
 *
 * Funding: a scheduled offer reserves its whole max cost against the funder; a live one
 * reserves what is left of it (RadarStore.addSponsorHolds). Cancelling or failing drops the
 * reservation, because it is computed from the draft's status.
 *
 * Restarts: drafts live in `campaign_drafts`. Activation writes the campaign row, its budget
 * row and the draft's `active` state in one transaction, keyed by `man-<draftId>`, so a retry
 * or a restart activates once.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  DRAFT_ERROR_RO,
  DRAFT_FUNDERS,
  DRAFT_ORIGIN_IDS,
  DRAFT_TARGET_IDS,
  blankDraftInput,
  draftTerms,
  draftWindow,
  fmtFestivalTime,
  validateDraftContext,
  validateDraftShape,
  type BenefitType,
  type CampaignDraft,
  type CampaignDraftInput,
  type DraftIssue,
  type DraftTerms,
} from '../src/engine/campaign-drafts.js';
import { VENUE_BY_ID } from '../src/engine/nibiru-venues.js';
import { isOps, type Grants } from './session.js';
import type { RadarStore } from './store.js';

const DDL = `
CREATE TABLE IF NOT EXISTS campaign_drafts (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  data TEXT NOT NULL
) STRICT;
`;

export interface CampaignDraftView extends CampaignDraft {
  terms: DraftTerms;
  /** Shape problems now (the editor shows them; approval needs none) */
  shapeIssues: DraftIssue[];
  /** Counted Claims / Redemptions while live */
  live?: { claimed: number; redeemed: number; cap: number };
}

type Result = { ok: boolean; error?: string; draft?: CampaignDraftView; issues?: DraftIssue[] };

const label = (d: Pick<CampaignDraft, 'id' | 'targets'>) =>
  `oferta ${d.targets.map((t) => VENUE_BY_ID[t.venueId]?.shortName ?? t.venueId).join(' / ') || d.id}`;

export class CampaignDrafts {
  private drafts = new Map<string, CampaignDraft>();
  private readonly now: () => number;
  private unsubscribe: () => void;

  constructor(
    private readonly store: RadarStore,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    store.db.db.exec(DDL);
    for (const r of store.db.db.prepare('SELECT data FROM campaign_drafts').all() as Array<{ data: string }>) {
      const d = JSON.parse(r.data) as CampaignDraft;
      this.drafts.set(d.id, d);
    }
    store.addSponsorHolds((name) => this.reservedCents(name));
    this.unsubscribe = store.subscribe((msg) => {
      if (msg.type === 'SNAPSHOT') this.tick();
    });
  }

  close(): void {
    this.unsubscribe();
  }

  private save(d: CampaignDraft): void {
    this.store.db.db
      .prepare('INSERT INTO campaign_drafts (id, status, data) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET status = excluded.status, data = excluded.data')
      .run(d.id, d.status, JSON.stringify(d));
  }

  /** Write `next` and only then make it the in-memory state */
  private commit(next: CampaignDraft): boolean {
    try {
      this.save(next);
    } catch {
      return false;
    }
    this.drafts.set(next.id, next);
    return true;
  }

  private campaignIdOf(d: CampaignDraft): string {
    return `man-${d.id}`;
  }

  // ---------------- reads ----------------

  list(): CampaignDraft[] {
    const rank: Record<string, number> = { active: 0, scheduled: 1, draft: 2, failed: 3, ended: 4, cancelled: 5 };
    return [...this.drafts.values()].sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAtMs - a.updatedAtMs);
  }

  get(id: string): CampaignDraft | undefined {
    return this.drafts.get(id);
  }

  view(d: CampaignDraft): CampaignDraftView {
    const econ = this.store.campaignEconomics();
    const v: CampaignDraftView = { ...d, terms: draftTerms(d, econ), shapeIssues: validateDraftShape(d, econ) };
    const c = this.store.liveCampaign();
    if (c && d.status === 'active' && c.campaignId === d.campaignId) {
      v.live = {
        claimed: c.allocations.reduce((s, a) => s + a.claimed, 0),
        redeemed: c.allocations.reduce((s, a) => s + a.redeemed, 0),
        cap: c.totalCap,
      };
    }
    return v;
  }

  /** Observed funder money held for scheduled offers (whole max) and live ones (what is left of it) */
  reservedCents(sponsorName: string, exceptId?: string): number {
    let sum = 0;
    const econ = this.store.campaignEconomics();
    const live = this.store.liveCampaign();
    for (const d of this.drafts.values()) {
      if (d.funder !== sponsorName || d.id === exceptId) continue;
      if (d.status !== 'scheduled' && d.status !== 'active') continue;
      if (d.status === 'scheduled') {
        sum += Math.round(this.maxCostEur(d, econ) * 100);
      } else if (live && live.campaignId === d.campaignId) {
        // a live offer keeps the fee it was approved with: a mode switch must not shrink its hold
        const max = Math.round(this.maxCostEur(d, { ...econ, mediaFeeEur: live.mediaFeePerRedeemEur }) * 100);
        sum += Math.max(0, max - this.store.campaignObservedCents(d.campaignId!));
      }
    }
    return sum;
  }

  private maxCostEur(d: CampaignDraft, econ = this.store.campaignEconomics()): number {
    // a live offer keeps the fee it was approved with
    return draftTerms(d, econ).maxCostEur;
  }

  /** Shape + live checks for `input` as if approved now, ignoring draft `selfId` */
  check(input: CampaignDraftInput, selfId?: string, atActivation = false): { terms: DraftTerms; issues: DraftIssue[] } {
    const nowMs = this.now();
    const econ = this.store.campaignEconomics();
    const live = this.store.liveCampaign();
    const others = [...this.drafts.values()]
      .filter((o) => o.id !== selfId && (o.status === 'scheduled' || (o.status === 'active' && live?.campaignId === o.campaignId)))
      .map((o) => {
        const w = o.status === 'active' ? { startAtMs: o.activatedAtMs ?? nowMs, endAtMs: o.endsAtMs ?? nowMs } : draftWindow(o, nowMs);
        return { id: o.id, ...w, labelRo: label(o), venueIds: o.targets.map((t) => t.venueId) };
      });
    const selfCampaign = selfId ? this.campaignIdOf({ id: selfId } as CampaignDraft) : null;
    const otherDraftCampaign = live && others.some((o) => `man-${o.id}` === live.campaignId);
    const activeCampaign =
      live && live.campaignId !== selfCampaign && !otherDraftCampaign
        ? { campaignId: live.campaignId, expiresAtMs: live.expiresAtMs, labelRo: live.manualDraftId ? 'O ofertă de operator' : 'Campania Plan AI' }
        : null;
    const available = (this.store.sponsorAvailableCents(input.funder) + (selfId ? this.reservedCents(input.funder) - this.reservedCents(input.funder, selfId) : 0)) / 100;
    const issues = [
      ...validateDraftShape(input, econ),
      ...validateDraftContext(input, { nowMs, isTargetOpen: (id) => this.store.isTargetOpen(id), activeCampaign, others, funderAvailableEur: available, atActivation }, econ),
    ];
    return { terms: draftTerms(input, econ), issues };
  }

  // ---------------- writes ----------------

  create(input: CampaignDraftInput): Result {
    const nowMs = this.now();
    const d: CampaignDraft = { ...input, id: randomBytes(5).toString('hex'), status: 'draft', revision: 1, createdAtMs: nowMs, updatedAtMs: nowMs };
    if (!this.commit(d)) return { ok: false, error: 'STORE_UNAVAILABLE' };
    return { ok: true, draft: this.view(d) };
  }

  update(id: string, input: CampaignDraftInput, revision: number): Result {
    const d = this.drafts.get(id);
    if (!d) return { ok: false, error: 'NOT_FOUND' };
    if (d.revision !== revision) return { ok: false, error: 'STALE', draft: this.view(d) };
    if (d.status !== 'draft' && d.status !== 'scheduled' && d.status !== 'failed') return { ok: false, error: 'NOT_EDITABLE', draft: this.view(d) };
    // an edited offer needs a fresh approval: a scheduled one drops back to draft (and its reservation)
    const next: CampaignDraft = { ...d, ...input, status: 'draft', revision: d.revision + 1, updatedAtMs: this.now(), approvedAtMs: undefined, issues: undefined };
    if (!this.commit(next)) return { ok: false, error: 'STORE_UNAVAILABLE' };
    return { ok: true, draft: this.view(next) };
  }

  cancel(id: string, revision?: number): Result {
    const d = this.drafts.get(id);
    if (!d) return { ok: false, error: 'NOT_FOUND' };
    if (revision !== undefined && d.revision !== revision) return { ok: false, error: 'STALE', draft: this.view(d) };
    if (d.status === 'cancelled') return { ok: true, draft: this.view(d) };
    if (d.status !== 'draft' && d.status !== 'scheduled' && d.status !== 'failed') return { ok: false, error: 'NOT_EDITABLE', draft: this.view(d) };
    const next: CampaignDraft = { ...d, status: 'cancelled', revision: d.revision + 1, updatedAtMs: this.now() };
    if (!this.commit(next)) return { ok: false, error: 'STORE_UNAVAILABLE' };
    return { ok: true, draft: this.view(next) };
  }

  /** Explicit approval: launch now (no start, or start reached) or schedule */
  approve(id: string, revision: number): Result {
    const d = this.drafts.get(id);
    if (!d) return { ok: false, error: 'NOT_FOUND' };
    if (d.revision !== revision) return { ok: false, error: 'STALE', draft: this.view(d) };
    if (d.status === 'scheduled' || d.status === 'active') return { ok: true, draft: this.view(d) }; // retried approval
    if (d.status !== 'draft') return { ok: false, error: 'NOT_APPROVABLE', draft: this.view(d) };
    const { issues } = this.check(d, d.id);
    if (issues.length) return { ok: false, error: 'INVALID', issues, draft: this.view(d) };
    const nowMs = this.now();
    const approved: CampaignDraft = { ...d, status: 'scheduled', approvedAtMs: nowMs, updatedAtMs: nowMs, issues: undefined };
    if (d.startAtMs !== null && d.startAtMs > nowMs) {
      if (!this.commit(approved)) return { ok: false, error: 'STORE_UNAVAILABLE' };
      return { ok: true, draft: this.view(approved) };
    }
    return this.activate(approved, true);
  }

  /** Activate due offers, close finished ones. Runs on every store tick and before each route. */
  tick(): void {
    const nowMs = this.now();
    const live = this.store.liveCampaign();
    for (const d of [...this.drafts.values()]) {
      if (d.status === 'scheduled' && d.startAtMs !== null && d.startAtMs <= nowMs) {
        if (draftWindow(d, nowMs).endAtMs <= nowMs) {
          this.fail(d, [{ code: 'MISSED_WINDOW', messageRo: `Serverul era oprit la ${fmtFestivalTime(d.startAtMs)}; fereastra ofertei a trecut.` }]);
        } else this.activate(d, false);
      } else if (d.status === 'active' && live?.campaignId !== d.campaignId) {
        this.commit({ ...d, status: 'ended', updatedAtMs: nowMs });
      }
    }
  }

  private fail(d: CampaignDraft, issues: DraftIssue[]): Result {
    const next: CampaignDraft = { ...d, status: 'failed', issues, revision: d.revision + 1, updatedAtMs: this.now() };
    this.commit(next);
    return { ok: false, error: 'INVALID', issues, draft: this.view(next) };
  }

  /**
   * Re-check everything against the live state, then start the campaign. A conflict fails the
   * offer with its reasons (reservation released). When launched from `approve`, a conflict
   * leaves the draft as it was so the operator can fix it.
   */
  private activate(d: CampaignDraft, fromApprove: boolean): Result {
    const nowMs = this.now();
    const campaignId = this.campaignIdOf(d);
    // a restart after the campaign committed: just record it
    if (this.store.liveCampaign()?.campaignId === campaignId && d.status !== 'active') {
      const c = this.store.liveCampaign()!;
      const next: CampaignDraft = { ...d, status: 'active', campaignId, activatedAtMs: c.createdAtMs, endsAtMs: c.expiresAtMs, updatedAtMs: nowMs };
      this.commit(next);
      return { ok: true, draft: this.view(next) };
    }
    // the planned window, never against its own reservation
    const { issues } = this.check(d, d.id, true);
    if (issues.length) return fromApprove ? { ok: false, error: 'INVALID', issues, draft: this.view(d) } : this.fail(d, issues);
    const econ = this.store.campaignEconomics();
    const terms = draftTerms(d, econ);
    // a late start (restart) keeps the planned end
    const endsAtMs = draftWindow(d, nowMs).endAtMs;
    const next: CampaignDraft = { ...d, status: 'active', campaignId, activatedAtMs: nowMs, endsAtMs, updatedAtMs: nowMs, issues: undefined };
    const r = this.store.activateManualCampaign(
      {
        campaignId,
        draftId: d.id,
        originVenueId: d.originVenueId,
        targets: d.targets.map((t) => ({ venueId: t.venueId, quantity: t.quantity })),
        discountPct: terms.discountPct,
        discountCapEur: terms.discountCapEur,
        sponsorName: d.funder,
        budgetCents: Math.round(d.budgetEur * 100),
        fanCopyRo: d.fanCopyRo.trim(),
        endsAtMs,
      },
      () => this.save(next),
    );
    if (!r.ok) {
      if (r.reason === 'STORE_UNAVAILABLE') return { ok: false, error: 'STORE_UNAVAILABLE', draft: this.view(d) };
      const iss: DraftIssue[] = [{ code: 'ACTIVE_CAMPAIGN', messageRo: 'Altă campanie a pornit între timp. O singură campanie poate rula odată.' }];
      return fromApprove ? { ok: false, error: 'INVALID', issues: iss, draft: this.view(d) } : this.fail(d, iss);
    }
    this.drafts.set(next.id, next);
    return { ok: true, draft: this.view(next) };
  }

  /** Something the demo autopilot must not override: an offer live or starting within `withinMs` */
  plannedSoon(withinMs: number): boolean {
    const nowMs = this.now();
    return [...this.drafts.values()].some(
      (d) => (d.status === 'scheduled' && d.startAtMs !== null && d.startAtMs - nowMs <= withinMs) || (d.status === 'active' && (d.endsAtMs ?? 0) > nowMs),
    );
  }
}

// ---------------- routes ----------------

type Body = Record<string, unknown>;
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : NaN);
const str = (x: unknown): string => (typeof x === 'string' ? x : '');

/** Coerce a request body into a draft input; unknown fields are dropped, bad ones fail validation */
export function parseDraftInput(b: Body): CampaignDraftInput {
  const blank = blankDraftInput();
  const targets = Array.isArray(b.targets)
    ? (b.targets as unknown[]).slice(0, 10).map((t) => {
        const o = (t && typeof t === 'object' ? t : {}) as Body;
        return { venueId: str(o.venueId), quantity: num(o.quantity) };
      })
    : [];
  const start = b.startAtMs === null || b.startAtMs === undefined ? null : num(b.startAtMs);
  return {
    originVenueId: str(b.originVenueId) || blank.originVenueId,
    targets,
    benefitType: (b.benefitType === 'fixed' ? 'fixed' : b.benefitType === 'percent' ? 'percent' : str(b.benefitType)) as BenefitType,
    benefitValue: num(b.benefitValue),
    discountCapEur: b.benefitType === 'fixed' ? num(b.benefitValue) : num(b.discountCapEur),
    funder: str(b.funder),
    budgetEur: num(b.budgetEur),
    fanCopyRo: str(b.fanCopyRo).slice(0, 1000),
    startAtMs: start === null || Number.isNaN(start) ? null : Math.round(start),
    durationMin: num(b.durationMin),
  };
}

export function registerCampaignDraftRoutes(
  app: FastifyInstance,
  deps: { drafts: CampaignDrafts; grantsOf: (req: FastifyRequest) => Grants | null },
): void {
  const { drafts, grantsOf } = deps;
  const body = (req: { body: unknown }): Body => (req.body && typeof req.body === 'object' ? (req.body as Body) : {});
  const guard = (req: FastifyRequest, reply: { code: (n: number) => unknown }): boolean => {
    const g = grantsOf(req);
    if (isOps(g)) return true;
    reply.code(g ? 403 : 401);
    return false;
  };
  const send = (r: Result, reply: { code: (n: number) => unknown }) => {
    if (!r.ok) reply.code(r.error === 'NOT_FOUND' ? 404 : r.error === 'STORE_UNAVAILABLE' ? 503 : r.error === 'INVALID' ? 422 : 409);
    return { ...r, messageRo: r.error ? DRAFT_ERROR_RO[r.error] : undefined };
  };

  app.get('/api/ops/campaign-drafts', async (req, reply) => {
    if (!guard(req, reply)) return { ok: false, error: 'FORBIDDEN' };
    drafts.tick();
    return {
      ok: true,
      serverTimeMs: Date.now(),
      drafts: drafts.list().slice(0, 30).map((d) => drafts.view(d)),
      options: { origins: DRAFT_ORIGIN_IDS, targets: DRAFT_TARGET_IDS, funders: DRAFT_FUNDERS },
    };
  });

  /** Live preview for the editor: exact terms, max cost and every problem approval would hit */
  app.post('/api/ops/campaign-drafts/preview', async (req, reply) => {
    if (!guard(req, reply)) return { ok: false, error: 'FORBIDDEN' };
    const b = body(req);
    const r = drafts.check(parseDraftInput(b), str(b.id) || undefined);
    return { ok: true, ...r };
  });

  app.post('/api/ops/campaign-drafts', async (req, reply) => {
    if (!guard(req, reply)) return { ok: false, error: 'FORBIDDEN' };
    return send(drafts.create(parseDraftInput(body(req))), reply);
  });

  app.put('/api/ops/campaign-drafts/:id', async (req, reply) => {
    if (!guard(req, reply)) return { ok: false, error: 'FORBIDDEN' };
    const b = body(req);
    return send(drafts.update(str((req.params as Body).id), parseDraftInput(b), num(b.revision)), reply);
  });

  app.post('/api/ops/campaign-drafts/:id/approve', async (req, reply) => {
    if (!guard(req, reply)) return { ok: false, error: 'FORBIDDEN' };
    drafts.tick();
    return send(drafts.approve(str((req.params as Body).id), num(body(req).revision)), reply);
  });

  app.post('/api/ops/campaign-drafts/:id/cancel', async (req, reply) => {
    if (!guard(req, reply)) return { ok: false, error: 'FORBIDDEN' };
    const rev = num(body(req).revision);
    return send(drafts.cancel(str((req.params as Body).id), Number.isNaN(rev) ? undefined : rev), reply);
  });
}
