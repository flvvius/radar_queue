/**
 * Ops copilot: typed tools + deterministic RO/EN intent parser (< 50 ms),
 * with an optional live LLM phrasing pass.
 *
 * Rule: every number a user sees comes from a tool result. The LLM may only
 * reword; its output is rejected if it contains any number not present in the
 * tool artifacts, and we fall back to the deterministic answer.
 */

import type {
  CopilotResponse,
  CopilotToolArtifact,
  RadarWorldState,
  VenueLiveState,
  WhatIfBranchSummary,
  WhatIfParams,
} from './types.js';
import { VENUE_BY_ID, TARGET_BAR_IDS, ORGANIZER_FUNDER } from './nibiru-venues.js';

type Policy = WhatIfParams['policy'];
type ToolName = CopilotToolArtifact['tool'];
type Locale = 'ro' | 'en';

export interface CopilotPlanPreview {
  originVenueId: string;
  totalCap: number;
  waterLevelMin: number;
  allocations: Array<{
    venueId: string;
    venueName: string;
    cap: number;
    expectedWaitBeforeMin: number;
    expectedWaitAfterMin: number;
  }>;
}

export interface CopilotContext {
  state: RadarWorldState;
  runWhatIf: (p: Omit<WhatIfParams, 'policy'>) => Record<Policy, WhatIfBranchSummary>;
  previewPlan: () => CopilotPlanPreview | null;
}

// ------------------------------------------------------------------
// Tools
// ------------------------------------------------------------------

function bars(state: RadarWorldState): VenueLiveState[] {
  return Object.values(state.venues).filter((v) => VENUE_BY_ID[v.id]?.kind === 'bar');
}

function name(id: string): string {
  return VENUE_BY_ID[id]?.shortName ?? id;
}

const OP_STATUS_RO: Record<string, string> = {
  open: 'deschis',
  paused_ice: 'oprit (gheață)',
  paused_pos: 'POS oprit',
  paused_manual: 'pauză staff',
  closed: 'închis',
};
const CAMPAIGN_STATUS_RO: Record<string, string> = { proposed: 'propusă', active: 'activă', exhausted: 'epuizată', expired: 'expirată' };
const pctRo = (p: number) => `${Math.round(p * 100)}%`;

export function toolTelemetry(ctx: CopilotContext, locale: Locale = 'en'): CopilotToolArtifact {
  const list = bars(ctx.state).sort((a, b) => b.effectiveWaitMin - a.effectiveWaitMin);
  const worst = list[0];
  const best = [...list].filter((v) => v.opStatus === 'open').sort((a, b) => a.effectiveWaitMin - b.effectiveWaitMin)[0];
  const metrics: Record<string, string | number> = {};
  for (const v of list) metrics[`${name(v.id)} (min)`] = v.effectiveWaitMin;
  metrics['worst wait (min)'] = worst?.effectiveWaitMin ?? 0;
  metrics['at-risk GMV €/h (modelled)'] = ctx.state.kpis.atRiskGmvEurPerHr;
  return {
    tool: 'get_live_venue_telemetry',
    summary: worst
      ? `${name(worst.id)} ${worst.effectiveWaitMin} min · ${best ? `${name(best.id)} ${best.effectiveWaitMin} min` : ''}`
      : locale === 'ro'
        ? 'niciun bar'
        : 'no bars',
    metrics,
  };
}

export function toolAnomalies(ctx: CopilotContext, locale: Locale = 'en'): CopilotToolArtifact {
  const ro = locale === 'ro';
  const metrics: Record<string, string | number> = {};
  const found: string[] = [];
  for (const v of Object.values(ctx.state.venues)) {
    if (v.outageProb >= 0.5) {
      found.push(ro ? `${name(v.id)}: POS posibil căzut, probabilitate ${pctRo(v.outageProb)}` : `${name(v.id)}: POS outage p=${v.outageProb}`);
      metrics[`${name(v.id)} outage p`] = v.outageProb;
    }
    if (v.opStatus !== 'open') {
      found.push(`${name(v.id)}: ${ro ? (OP_STATUS_RO[v.opStatus] ?? v.opStatus) : v.opStatus}`);
      metrics[`${name(v.id)} status`] = v.opStatus;
    }
    if (v.severity === 'jam') {
      found.push(ro ? `${name(v.id)}: blocaj ${v.effectiveWaitMin} min` : `${name(v.id)}: jam ${v.effectiveWaitMin} min`);
      metrics[`${name(v.id)} jam (min)`] = v.effectiveWaitMin;
    }
    const fr = v.frictionCounts;
    const frTotal = fr ? fr.queue_surge + fr.stock_out + fr.heat_water + fr.pos_offline : 0;
    if (frTotal >= 3) {
      found.push(ro ? `${name(v.id)}: ${frTotal} semnale de fricțiune` : `${name(v.id)}: ${frTotal} friction pulses`);
      metrics[`${name(v.id)} friction`] = frTotal;
    }
  }
  if (ctx.state.heatwaveActive) {
    found.push(ro ? `caniculă ${ctx.state.ambientTempC}°C` : `heatwave ${ctx.state.ambientTempC}°C`);
    metrics['ambient °C'] = ctx.state.ambientTempC;
  }
  metrics['anomalies'] = found.length;
  return {
    tool: 'inspect_anomalies',
    summary: found.length ? found.join(' · ') : ro ? 'niciuna' : 'none',
    metrics,
  };
}

export function toolWhatIf(ctx: CopilotContext, p: Omit<WhatIfParams, 'policy'>, locale: Locale = 'en'): CopilotToolArtifact {
  const r = ctx.runWhatIf(p);
  const metrics: Record<string, string | number> = {
    'NO_ACTION origin peak (min, modelled)': r.NO_ACTION.originPeakWaitMin,
    'MAP_ONLY target max (min, modelled)': r.MAP_ONLY.targetMaxWaitMin,
    'CAPPED target max (min, modelled)': r.CAPPED_VOUCHERS.targetMaxWaitMin,
    'CAPPED origin peak (min, modelled)': r.CAPPED_VOUCHERS.originPeakWaitMin,
    'CAPPED redemptions (modelled)': r.CAPPED_VOUCHERS.redemptions,
    'lost GMV saved € (modelled)': Math.round(r.NO_ACTION.lostGmvEur - r.CAPPED_VOUCHERS.lostGmvEur),
  };
  return {
    tool: 'run_digital_twin_what_if',
    summary:
      locale === 'ro'
        ? `întârziere ${p.setDelayMin} min · ${p.ambientTempC}°C · bar defect ${p.brokenVenueId ? name(p.brokenVenueId) : '—'} · doar hartă: ${r.MAP_ONLY.herdingOccurred ? 'fanii se îngrămădesc la același bar' : 'fără îngrămădire'}`
        : `delay ${p.setDelayMin} min · ${p.ambientTempC}°C · broken ${p.brokenVenueId ?? '—'} · herding MAP_ONLY=${r.MAP_ONLY.herdingOccurred}`,
    metrics,
  };
}

export function toolRebalancePlan(ctx: CopilotContext, locale: Locale = 'en'): CopilotToolArtifact {
  const ro = locale === 'ro';
  const camp = ctx.state.activeCampaign ?? ctx.state.proposedCampaign;
  const metrics: Record<string, string | number> = {};
  if (camp) {
    for (const a of camp.allocations) {
      metrics[`${name(a.venueId)} cap`] = a.cap;
      metrics[`${name(a.venueId)} wait after (min, modelled)`] = a.expectedWaitAfterMin;
    }
    metrics['total cap'] = camp.totalCap;
    metrics['claimed'] = camp.allocations.reduce((s, a) => s + a.claimed, 0);
    return {
      tool: 'compute_rebalance_plan',
      summary: `${ro ? (CAMPAIGN_STATUS_RO[camp.status] ?? camp.status) : camp.status} · ${camp.allocations.map((a) => `${a.cap} ${name(a.venueId)}`).join(' / ')} = ${camp.totalCap}`,
      metrics,
    };
  }
  const plan = ctx.previewPlan();
  if (!plan || plan.totalCap === 0) {
    return { tool: 'compute_rebalance_plan', summary: ro ? 'nu e nevoie de plan' : 'no plan needed', metrics: { 'total cap': 0 } };
  }
  for (const a of plan.allocations) {
    metrics[`${name(a.venueId)} cap`] = a.cap;
    metrics[`${name(a.venueId)} wait after (min, modelled)`] = a.expectedWaitAfterMin;
  }
  metrics['total cap'] = plan.totalCap;
  return {
    tool: 'compute_rebalance_plan',
    summary: `${ro ? 'previzualizare' : 'preview'} · ${plan.allocations.map((a) => `${a.cap} ${name(a.venueId)}`).join(' / ')} = ${plan.totalCap}`,
    metrics,
  };
}

export function toolSponsorRoi(ctx: CopilotContext, locale: Locale = 'en'): CopilotToolArtifact {
  const k = ctx.state.kpis;
  return {
    tool: 'get_sponsor_roi_report',
    summary:
      locale === 'ro'
        ? `${k.verifiedRedemptions} pase folosite (live) · ROAS direct ${k.directRoasAllIn === null ? 'indisponibil (nicio cheltuială decontată)' : `${k.directRoasAllIn}x`} (modelat)`
        : `${k.verifiedRedemptions} redeemed (live) · direct ROAS ${k.directRoasAllIn === null ? 'n/a (no settled spend)' : `${k.directRoasAllIn}x`} (modelled)`,
    metrics: {
      'verified redemptions (live)': k.verifiedRedemptions,
      'offline redemptions (live)': k.offlineVerifiedRedemptions,
      'direct GMV € (live)': k.directVerifiedGmvEur,
      'sponsor spend €': k.totalSponsorSpendEur,
      'direct ROAS (modelled)': k.directRoasAllIn ?? 'n/a',
      'net ROAS (modelled)': k.netRoasAllIn ?? 'n/a',
      'all-in CPA €': k.allInCpaEur ?? 'n/a',
    },
  };
}

export function toolDraftCopy(ctx: CopilotContext, locale: Locale): CopilotToolArtifact {
  const camp = ctx.state.activeCampaign ?? ctx.state.proposedCampaign;
  const targetId =
    camp?.allocations[0]?.venueId ??
    [...TARGET_BAR_IDS].sort(
      (a, b) => (ctx.state.venues[a]?.effectiveWaitMin ?? 99) - (ctx.state.venues[b]?.effectiveWaitMin ?? 99),
    )[0];
  const alloc = camp?.allocations.find((a) => a.venueId === targetId);
  const wait = ctx.state.venues[targetId]?.effectiveWaitMin ?? 0;
  const pct = alloc?.discountPct ?? 15;
  const sponsor = alloc?.sponsorName ?? VENUE_BY_ID[targetId]?.sponsorAffinity ?? ORGANIZER_FUNDER;
  const text =
    locale === 'ro'
      ? `Coadă scurtă la ${name(targetId)}: ~${wait} min. −${pct}% oferit de ${sponsor}, valabil cât drumul + 10 min la bar.`
      : `Short line at ${name(targetId)}: ~${wait} min. −${pct}% from ${sponsor}, valid 15 min.`;
  return {
    tool: 'draft_attendee_copy',
    summary: text,
    metrics: { 'target wait (min, modelled)': wait, 'discount %': pct, chars: text.length },
  };
}

// ------------------------------------------------------------------
// Intent parser
// ------------------------------------------------------------------

const INTENTS: Array<{ tool: ToolName; re: RegExp }> = [
  { tool: 'run_digital_twin_what_if', re: /what[\s-]?if|ce[\s-]?ar fi|dac[aă]|simul|[iî]nt[aâ]rzi|delay|canicul|heat|scenari/i },
  { tool: 'inspect_anomalies', re: /anomal|broken|stricat|defect|pos|outage|problem|alert|ce s-a [iî]nt[aâ]mplat|why|de ce/i },
  { tool: 'compute_rebalance_plan', re: /rebalan|redistrib|plan|campani|campaign|voucher|split|mut[aă]|move|aloc|cap\b/i },
  { tool: 'get_sponsor_roi_report', re: /roi|roas|sponsor|buget|budget|bani|revenue|venit|gmv|cpa/i },
  { tool: 'draft_attendee_copy', re: /mesaj|copy|text|notific|push|scrie|write|draft|anun[tț]/i },
  { tool: 'get_live_venue_telemetry', re: /coad|cozi|wait|queue|status|c[aâ]t|how long|unde|where|bar|acum|now/i },
];

export function parseIntent(query: string): ToolName[] {
  const tools = INTENTS.filter((i) => i.re.test(query)).map((i) => i.tool);
  if (tools.length === 0) return ['get_live_venue_telemetry', 'inspect_anomalies', 'compute_rebalance_plan'];
  return tools;
}

export function parseWhatIfParams(query: string, state: RadarWorldState): Omit<WhatIfParams, 'policy'> {
  const delay = /(\d{1,2})\s*(min|minute)/i.exec(query);
  const temp = /(\d{2})\s*(°|grade|deg|c\b)/i.exec(query);
  let broken: string | null = null;
  if (/sunset|ursus remix|remix/i.test(query)) broken = 'sunset-bar';
  else if (/beer|garden/i.test(query)) broken = 'beer-garden';
  else if (/motans|karaoke|red ?bull/i.test(query)) broken = 'motans-bar';
  if (broken && !/broken|stricat|defect|pos|outage|pic[aă]|down/i.test(query)) broken = null;
  return {
    setDelayMin: delay ? Math.min(30, Number(delay[1])) : 0,
    ambientTempC: temp ? Math.min(38, Math.max(24, Number(temp[1]))) : /canicul|heat/i.test(query) ? 34 : state.ambientTempC,
    brokenVenueId: broken,
  };
}

function detectLocale(query: string, hint: Locale): Locale {
  if (/[ăâîșțşţ]|\b(coad|cozi|cât|ce|dacă|bani|mesaj|acum|unde)\b/i.test(query)) return 'ro';
  if (/\b(what|how|why|where|queue|wait|now|the)\b/i.test(query)) return 'en';
  return hint;
}

// ------------------------------------------------------------------
// Deterministic composer
// ------------------------------------------------------------------

function compose(
  ctx: CopilotContext,
  locale: Locale,
  artifacts: CopilotToolArtifact[],
): Pick<CopilotResponse, 'headline' | 'bullets' | 'suggestedAction'> {
  const ro = locale === 'ro';
  const s = ctx.state;
  const list = bars(s).sort((a, b) => b.effectiveWaitMin - a.effectiveWaitMin);
  const worst = list[0];
  const broken = Object.values(s.venues).find((v) => v.outageProb >= 0.5 && v.opStatus === 'open');
  const bullets: string[] = [];
  for (const a of artifacts) bullets.push(`${toolLabel(a.tool, locale)}: ${a.summary}`);

  let headline: string;
  let suggestedAction: CopilotResponse['suggestedAction'];
  if (broken) {
    headline = ro
      ? `${name(broken.id)} pare blocat (POS, probabilitate ${pctRo(broken.outageProb)}). Pune-l pe pauză și redistribuie.`
      : `${name(broken.id)} looks broken (POS, p=${broken.outageProb}). Pause it and rebalance.`;
    suggestedAction = { type: 'PAUSE_BROKEN_BAR', label: ro ? `Pauză ${name(broken.id)}` : `Pause ${name(broken.id)}`, venueId: broken.id };
  } else if (s.proposedCampaign && !s.activeCampaign) {
    const c = s.proposedCampaign;
    const split = c.allocations.map((a) => `${a.cap} ${name(a.venueId)}`).join(' / ');
    headline = ro
      ? `${name(c.originVenueId)} e aglomerat. Propun ${split} = ${c.totalCap} vouchere.`
      : `${name(c.originVenueId)} is jammed. Proposed ${split} = ${c.totalCap} vouchers.`;
    suggestedAction = { type: 'APPROVE_CAMPAIGN', label: ro ? `Aprobă ${c.totalCap}` : `Approve ${c.totalCap}` };
  } else if (s.activeCampaign) {
    const c = s.activeCampaign;
    const claimed = c.allocations.reduce((n, a) => n + a.claimed, 0);
    headline = ro
      ? `Campania e activă: ${claimed}/${c.totalCap} revendicate, ${s.kpis.verifiedRedemptions} validate.`
      : `Campaign live: ${claimed}/${c.totalCap} claimed, ${s.kpis.verifiedRedemptions} redeemed.`;
  } else if (s.ambientTempC >= 30 && !s.heatwaveActive) {
    headline = ro ? `${s.ambientTempC}°C: activează regula de caniculă.` : `${s.ambientTempC}°C: turn on the heatwave rule.`;
    suggestedAction = { type: 'TRIGGER_HEATWAVE', label: ro ? 'Caniculă ON' : 'Heatwave ON' };
  } else if (worst && worst.effectiveWaitMin >= 9) {
    headline = ro
      ? `${name(worst.id)} are ${worst.effectiveWaitMin} min (estimat). Pregătește o campanie.`
      : `${name(worst.id)} at ${worst.effectiveWaitMin} min (estimated). Prepare a Campaign.`;
  } else {
    headline = ro
      ? `Totul e calm. Cea mai lungă coadă: ${worst ? `${name(worst.id)} ${worst.effectiveWaitMin} min` : '—'}.`
      : `All calm. Longest line: ${worst ? `${name(worst.id)} ${worst.effectiveWaitMin} min` : '—'}.`;
    if (s.mode === 'surge' && worst && worst.effectiveWaitMin < 4) {
      suggestedAction = { type: 'SWITCH_PROMENADE', label: ro ? 'Mod Promenadă' : 'Promenade mode' };
    }
  }
  return { headline, bullets, suggestedAction };
}

function toolLabel(t: ToolName, locale: Locale): string {
  const ro: Record<ToolName, string> = {
    get_live_venue_telemetry: 'Cozi live',
    inspect_anomalies: 'Anomalii',
    run_digital_twin_what_if: 'Simulare (estimat)',
    compute_rebalance_plan: 'Plan',
    get_sponsor_roi_report: 'Sponsor ROI',
    draft_attendee_copy: 'Mesaj fani',
  };
  const en: Record<ToolName, string> = {
    get_live_venue_telemetry: 'Live queues',
    inspect_anomalies: 'Anomalies',
    run_digital_twin_what_if: 'What-if (modelled)',
    compute_rebalance_plan: 'Plan',
    get_sponsor_roi_report: 'Sponsor ROI',
    draft_attendee_copy: 'Fan copy',
  };
  return (locale === 'ro' ? ro : en)[t];
}

// ------------------------------------------------------------------
// Entry point
// ------------------------------------------------------------------

let seq = 0;

export function runCopilotDeterministic(ctx: CopilotContext, query: string, localeHint: Locale): CopilotResponse {
  const t0 = performance.now();
  const locale = detectLocale(query, localeHint);
  const tools = parseIntent(query);
  const artifacts: CopilotToolArtifact[] = [];
  for (const t of tools) {
    switch (t) {
      case 'get_live_venue_telemetry':
        artifacts.push(toolTelemetry(ctx, locale));
        break;
      case 'inspect_anomalies':
        artifacts.push(toolAnomalies(ctx, locale));
        break;
      case 'run_digital_twin_what_if':
        artifacts.push(toolWhatIf(ctx, parseWhatIfParams(query, ctx.state), locale));
        break;
      case 'compute_rebalance_plan':
        artifacts.push(toolRebalancePlan(ctx, locale));
        break;
      case 'get_sponsor_roi_report':
        artifacts.push(toolSponsorRoi(ctx, locale));
        break;
      case 'draft_attendee_copy':
        artifacts.push(toolDraftCopy(ctx, locale));
        break;
    }
  }
  const c = compose(ctx, locale, artifacts);
  return {
    id: `cp-${Date.now().toString(36)}-${(seq++).toString(36)}`,
    query,
    locale,
    engineMode: 'deterministic_fallback',
    latencyMs: Math.round((performance.now() - t0) * 10) / 10,
    ...c,
    artifacts,
  };
}

export const LLM_TIMEOUT_MS = 1750;
/** Background refine pass: the drawer shows the fixed answer first, then swaps in the Haiku rewrite. */
export const LLM_REFINE_TIMEOUT_MS = 6000;
export const LLM_MODEL = 'claude-haiku-5-5';

/** Every number the LLM writes must already appear in the tool output. */
export function numbersAllowed(text: string, allowedSource: string): boolean {
  const allowed = new Set((allowedSource.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.')));
  for (const n of text.match(/\d+(?:[.,]\d+)?/g) ?? []) {
    if (!allowed.has(n.replace(',', '.'))) return false;
  }
  return true;
}

export interface RephraseInput {
  query: string;
  locale: Locale;
  /** JSON of the deterministic headline, bullets and tool artifacts: the only allowed numbers */
  toolDump: string;
  timeoutMs: number;
}

/** Rewrites the deterministic answer; returns null on any failure. Server-side only (see server/copilot-llm.ts). */
export type CopilotRephraser = (input: RephraseInput) => Promise<{ headline: string; bullets: string[] } | null>;

/**
 * Deterministic answer first; if a rephraser is given, it may reword headline +
 * bullets within 1,750 ms. Any failure, a timeout, or a number that is not in
 * the tool output -> the deterministic answer is returned unchanged.
 */
export async function runCopilot(
  ctx: CopilotContext,
  query: string,
  localeHint: Locale,
  rephrase?: CopilotRephraser,
  timeoutMs: number = LLM_TIMEOUT_MS,
): Promise<CopilotResponse> {
  const t0 = performance.now();
  const base = runCopilotDeterministic(ctx, query, localeHint);
  if (!rephrase) return base;
  const toolDump = JSON.stringify({ headline: base.headline, bullets: base.bullets, artifacts: base.artifacts });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const out = await Promise.race([
      rephrase({ query, locale: base.locale, toolDump, timeoutMs }).catch(() => null),
      timeout,
    ]);
    if (!out || typeof out.headline !== 'string' || !Array.isArray(out.bullets)) return base;
    const bullets = out.bullets.filter((b): b is string => typeof b === 'string' && b.length > 0).slice(0, 4);
    if (!out.headline.trim() || !numbersAllowed([out.headline, ...bullets].join('\n'), toolDump)) return base;
    return {
      ...base,
      engineMode: 'llm_tools',
      headline: out.headline,
      bullets,
      latencyMs: Math.round(performance.now() - t0),
    };
  } catch {
    return base;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
