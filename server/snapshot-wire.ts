/**
 * SNAPSHOT frames for the 1 s WS/SSE broadcast (#83). filterState decides what each caller may
 * see; this module only makes the wire form cheap. The parts every client shares (venues, KPIs,
 * forecast, the crowd grid) are serialized once per broadcast, each voucher once per redaction
 * form, and per client only the small private parts (own passes, squads, pings, alerts) are
 * serialized and spliced in. The parsed frame equals { type: 'SNAPSHOT', state: viewOf(...) }.
 */
import type { CrowdFeed, IssuedVoucher, RadarWorldState } from '../src/engine/types.js';
import { filterState, hasStaff, isOps, opsVoucher, staffVoucher, type Grants } from './session.js';

type PeerId = (squadId: string, memberId: string) => string;

/**
 * Crowd grid for fan and staff phones: the fan map draws only the fused density and dot
 * positions, so the phone/camera layers, camera cones and walkway ids stay with ops.
 */
export function slimCrowd(c: CrowdFeed): CrowdFeed {
  return {
    ...c,
    phone: [],
    camera: [],
    cameras: [],
    pings: c.pings.map((p) => ({ x_m: p.x_m, z_m: p.z_m })),
    routes: undefined,
  };
}

/** What a caller may see of the crowd feed: ops and demo runs get it whole, everyone else the slim form. */
export function crowdFor(state: RadarWorldState, g: Grants | null): CrowdFeed | undefined {
  if (!state.crowd) return undefined;
  return isOps(g) ? state.crowd : slimCrowd(state.crowd);
}

const PRIVATE_KEYS = new Set(['vouchers', 'squads', 'pings', 'affectedPassAlerts', 'crowd']);

export function createSnapshotWire(peerId: PeerId) {
  let src: RadarWorldState | null = null;
  let head = '';
  let crowdFull: string | null = null;
  let crowdSlim: string | null = null;
  const forms = { full: new Map<IssuedVoucher, string>(), staff: new Map<IssuedVoucher, string>(), ops: new Map<IssuedVoucher, string>() };

  const prime = (state: RadarWorldState) => {
    if (state === src) return;
    src = state;
    const shared: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(state)) if (!PRIVATE_KEYS.has(k)) shared[k] = v;
    const json = JSON.stringify(shared);
    head = json.length > 2 ? json.slice(0, -1) + ',' : '{';
    crowdFull = state.crowd ? JSON.stringify(state.crowd) : null;
    crowdSlim = null;
    forms.full.clear();
    forms.staff.clear();
    forms.ops.clear();
  };

  const json = (form: keyof typeof forms, v: IssuedVoucher): string => {
    let s = forms[form].get(v);
    if (s === undefined) {
      s = JSON.stringify(form === 'staff' ? staffVoucher(v) : form === 'ops' ? opsVoucher(v) : v);
      forms[form].set(v, s);
    }
    return s;
  };

  /** Same voucher list filterState builds, as JSON parts. */
  const voucherParts = (state: RadarWorldState, g: Grants | null, own: IssuedVoucher[]): string[] => {
    const out = own.map((v) => JSON.stringify(v));
    const fanId = g?.fanId ?? '';
    if (g?.demo) {
      for (const v of state.vouchers) if (v.claimedByDeviceId !== g.fanId) out.push(json('full', v));
      return out;
    }
    const ops = isOps(g);
    const staff = hasStaff(g);
    if (!staff && !ops) return out;
    for (const v of state.vouchers) {
      if (v.claimedByDeviceId === fanId) continue;
      if (staff && g && (g.venues.includes('*') || g.venues.includes(v.venueId))) out.push(json('staff', v));
      else if (ops) out.push(json('ops', v));
    }
    return out;
  };

  /** One SNAPSHOT frame as the caller may see it. */
  return function encode(state: RadarWorldState, g: Grants | null, ownPasses: IssuedVoucher[]): string {
    prime(state);
    const priv = filterState({ ...state, vouchers: [] }, g, [], peerId);
    let crowd = '';
    if (state.crowd) {
      if (isOps(g)) crowd = `,"crowd":${crowdFull}`;
      else crowd = `,"crowd":${(crowdSlim ??= JSON.stringify(slimCrowd(state.crowd)))}`;
    }
    return (
      `{"type":"SNAPSHOT","state":${head}"vouchers":[${voucherParts(state, g, ownPasses).join(',')}]` +
      `,"squads":${JSON.stringify(priv.squads)},"pings":${JSON.stringify(priv.pings)}` +
      `,"affectedPassAlerts":${JSON.stringify(priv.affectedPassAlerts)}${crowd}}}`
    );
  };
}
