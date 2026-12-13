/**
 * One shared GET /api/flash poller for every screen that shows flash activations (#79).
 * Subscribers ask for an interval; the feed polls at the shortest one, shares in-flight requests
 * and fresh replies, and pauses while the page is hidden unless a subscriber needs background
 * polls (the flash alert, which asks the festival app for a push while the WebView is hidden).
 */
import { timeoutSignal } from '@/lib/timeout-signal';

export interface FlashReply {
  ok: boolean;
  serverTimeMs?: number;
  activations?: unknown[];
  activePass?: unknown;
  passes?: unknown[];
}

interface Sub {
  everyMs: number;
  background: boolean;
  cb: (d: FlashReply) => void;
}

const subs = new Set<Sub>();
let last: { at: number; data: FlashReply } | null = null;
let inflight: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Fetch now (or join the request already in flight) and hand the reply to every subscriber. */
export function refreshFlash(): Promise<void> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      // A hung request would hold `inflight` forever and stop every later refresh.
      const res = await fetch('/api/flash', { signal: timeoutSignal(10_000) });
      const data = (await res.json()) as FlashReply;
      last = { at: Date.now(), data };
      for (const s of [...subs]) s.cb(data);
    } catch {
      // offline or server busy: subscribers keep what they have
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const active = [...subs].filter((s) => s.background || !hidden());
  if (!active.length) return;
  const every = Math.min(...active.map((s) => s.everyMs));
  const wait = last ? Math.max(0, every - (Date.now() - last.at)) : 0;
  timer = setTimeout(() => {
    void refreshFlash().then(schedule);
  }, wait);
}

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', schedule);

export function subscribeFlash(everyMs: number, cb: (d: FlashReply) => void, opts: { background?: boolean } = {}): () => void {
  const sub: Sub = { everyMs, background: !!opts.background, cb };
  subs.add(sub);
  // a reply younger than this subscriber's interval is shared at once instead of refetched
  if (last && Date.now() - last.at < everyMs) cb(last.data);
  schedule();
  return () => {
    subs.delete(sub);
    schedule();
  };
}
