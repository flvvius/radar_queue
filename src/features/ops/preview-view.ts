import type { QueueSeverity, RadarWorldState } from '@/engine/types';
import type { ForecastPreviewEvent } from './ForecastWhatIfPanel';

/*
 * Private what-if preview -> a separate, derived world state for the crowd twin only.
 * The live state object is never mutated, and live KPIs keep reading the live state.
 * Every value written here is Modelled (digital twin), not observed.
 */

export type ActivePreview = NonNullable<ForecastPreviewEvent>;

/** Same bands as the server's live severity (store.ts): >=9 jam, >=5 build. Stopped bars stay stopped. */
function previewSeverity(waitMin: number, live: QueueSeverity): QueueSeverity {
  if (live === 'paused' || live === 'outage') return live;
  return waitMin >= 9 ? 'jam' : waitMin >= 5 ? 'build' : 'clear';
}

const at = (s: number[] | undefined, i: number): number | undefined =>
  s && s.length ? s[Math.max(0, Math.min(i, s.length - 1))] : undefined;

export function derivePreviewState(live: RadarWorldState | null, ev: ActivePreview): RadarWorldState | null {
  if (!live) return null;
  const branch = ev.branches[ev.policy];
  if (!branch) return live;
  const venues = { ...live.venues };
  for (const [id, series] of Object.entries(branch.waitSeries)) {
    const vs = live.venues[id];
    const w = at(series, ev.minute);
    if (!vs || w === undefined || !Number.isFinite(w)) continue;
    const prev = at(series, ev.minute - 1) ?? w;
    const q = at(branch.queueSeries?.[id], ev.minute);
    venues[id] = {
      ...vs,
      waitMin: w,
      effectiveWaitMin: w,
      waitVelocityPerMin: w - prev,
      queueLengthEst: q ?? vs.queueLengthEst,
      severity: ev.brokenVenueId === id ? 'outage' : previewSeverity(w, vs.severity),
    };
  }
  return {
    ...live,
    venues,
    // Target arcs only make sense when the previewed policy actually issues vouchers.
    activeCampaign: ev.policy === 'CAPPED_VOUCHERS' ? live.activeCampaign : null,
  };
}

export const PREVIEW_POLICY_LABEL: Record<ActivePreview['policy'], string> = {
  NO_ACTION: 'Fără acțiune',
  MAP_ONLY: 'Doar hartă',
  CAPPED_VOUCHERS: 'Vouchere plafonate',
};
