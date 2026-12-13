/**
 * Small navigation rules shared by the attendee shell: where a poster check-in returns to,
 * when the festival app owns the bottom bar, and which planner actions preview a route.
 */

export type AttendeeSection = 'map' | 'queues' | 'vouchers' | 'squad' | 'settings';

const SECTIONS: ReadonlySet<string> = new Set<AttendeeSection>(['map', 'queues', 'vouchers', 'squad', 'settings']);

/** Explicit links take priority. A reload restores only this history entry's section. */
export function initialSection(search: string, historyState: unknown): AttendeeSection {
  const params = new URLSearchParams(search);
  if (params.get('join')) return 'squad';
  const tab = params.get('tab');
  if (tab === 'trip') return 'queues';
  const saved = (historyState as { qrSection?: unknown } | null)?.qrSection;
  const section = tab ?? saved ?? checkinOriginOf(historyState);
  return typeof section === 'string' && SECTIONS.has(section) ? (section as AttendeeSection) : 'map';
}

/** history.state key set when the app itself opened a signed poster link from a section. */
export const CHECKIN_FROM_KEY = 'qrCheckinFrom';

/** The section a poster check-in was opened from, or null for a link opened from outside the app. */
export function checkinOriginOf(historyState: unknown): AttendeeSection | null {
  if (!historyState || typeof historyState !== 'object') return null;
  const from = (historyState as Record<string, unknown>)[CHECKIN_FROM_KEY];
  return typeof from === 'string' && SECTIONS.has(from) ? (from as AttendeeSection) : null;
}

export function checkinHistoryState(from: AttendeeSection): Record<string, string> {
  return { [CHECKIN_FROM_KEY]: from };
}

/** Inside the festival app (WebView or the /bridge simulator) the host draws the only bottom bar. */
export function isEmbeddedHost(mode: 'rn-webview' | 'iframe-simulator' | 'standalone-pwa'): boolean {
  return mode !== 'standalone-pwa';
}

/** Home URL after leaving a poster page: keeps the simulator flag so a reload stays embedded. */
export function homePath(embeddedSimulator: boolean): string {
  return embeddedSimulator ? '/?hostSim=1' : '/';
}

/**
 * Inside the /bridge simulator, a poster link opened by the app carries `hostSim=1` so a reload of the
 * poster page stays embedded. Appended as text: the signed `p` / `s` values are never re-encoded.
 * Standalone and the real WebView pass false and get the link unchanged.
 */
export function withSimulatorFlag(path: string, simulator: boolean): string {
  if (!simulator) return path;
  const [base, hash = ''] = path.split('#', 2);
  const query = base.includes('?') ? base.slice(base.indexOf('?') + 1) : '';
  if (query.split('&').includes('hostSim=1')) return path;
  return `${base}${base.includes('?') ? '&' : '?'}hostSim=1${hash ? `#${hash}` : ''}`;
}

/**
 * A planner button sends the fan somewhere (route preview) when it says leave now, or when it
 * points at a different place than the one being judged (a feasible alternative, or the stage).
 * "Vezi …" / "Deschide …" for the judged place only open it.
 */
export function isDepartureAction(ctaVenueId: string, judgedVenueId: string, recommendation: string): boolean {
  return recommendation === 'leave_now' || ctaVenueId !== judgedVenueId;
}
