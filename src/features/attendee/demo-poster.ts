/**
 * Demo poster links come from the server, which holds the poster secret.
 * The route name may still change; try the known candidates and give up quietly.
 */
const CANDIDATES = (zoneId: string) => [
  `/api/demo/poster-link?zoneId=${encodeURIComponent(zoneId)}`,
  `/api/posters/demo-link?zoneId=${encodeURIComponent(zoneId)}`,
  `/api/checkins/demo-poster?zoneId=${encodeURIComponent(zoneId)}`,
];

let unavailable = false;

export function demoPosterAvailable(): boolean {
  return !unavailable;
}

/** Returns a same-origin `/z/...` path, or null when the server offers no demo poster. */
export async function fetchDemoPosterPath(zoneId: string): Promise<string | null> {
  if (unavailable) return null;
  // Only a real "no such route" answer from the server hides the demo for good; a network error
  // (offline, server restarting) must not, or the button never comes back once the fan reconnects.
  let networkError = false;
  for (const url of CANDIDATES(zoneId)) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        if (res.status >= 500) networkError = true;
        continue;
      }
      const j = (await res.json()) as Record<string, unknown>;
      const raw = (j.path ?? j.url ?? j.href) as string | undefined;
      if (typeof raw === 'string' && raw.includes('/z/')) {
        const u = new URL(raw, window.location.origin);
        return `${u.pathname}${u.search}`;
      }
      const posterId = j.posterId ?? j.p;
      const sig = j.sig ?? j.s;
      const zid = (j.zoneId as string) ?? zoneId;
      if (typeof posterId === 'string' && typeof sig === 'string') {
        return `/z/${encodeURIComponent(zid)}?p=${encodeURIComponent(posterId)}&s=${encodeURIComponent(sig)}`;
      }
    } catch {
      networkError = true;
    }
  }
  if (!networkError) unavailable = true;
  return null;
}
