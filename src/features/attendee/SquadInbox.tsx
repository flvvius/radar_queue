import { useCallback, useEffect, useRef, useState } from 'react';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { FAN_ZONES } from './fan-format';
import { timeoutSignal } from '@/lib/timeout-signal';
import './squad-inbox.css';
import { zoneText } from '@/engine/place-label';

/**
 * Voluntary zone sharing + in-app check-in inbox (server/social.ts).
 * Self-contained: talks to /api/v1/social/*, keeps a local queue for offline check-ins,
 * shows each friend check-in once as an age-stamped toast unless muted, and applies the
 * 30-minute expiry locally even while offline.
 */

const MAX_AGE_MS = 30 * 60_000;
const POLL_MS = 5000;
const TICK_MS = 5000;
const TOAST_MS = 6000;
const MAX_PENDING = 50;
const MAX_HISTORY = 100;
const MAX_SEEN = 500;
const INBOX_PAGE_SIZE = 200;
const MAX_INBOX_PAGES = 10;
const LS = {
  cursor: 'qr_social_cursor',
  seen: 'qr_social_seen',
  pending: 'qr_social_pending',
  view: 'qr_social_view',
  history: 'qr_social_history',
  /** The server keeps only a hash, so the phone keeps the code it last saw. */
  invite: 'qr_social_invite',
};

interface Member {
  memberKey: string;
  pseudonym: string;
  isMe: boolean;
  zoneId: string | null;
  observedAtMs: number | null;
}
interface SquadView {
  squadId: string;
  expiresAtMs: number;
  inviteExpiresAtMs: number;
  me: { memberKey: string; pseudonym: string; sharing: boolean; muted: boolean; epoch: number };
  audienceCount: number;
  members: Member[];
}
interface Pending {
  eventId: string;
  squadId: string;
  zoneId: string;
  observedAtMs: number;
  epoch: number;
}
interface InboxEntry {
  seq: number;
  eventId: string;
  kind: 'checkin' | 'removal';
  squadId: string;
  memberKey: string;
  pseudonym: string;
  zoneId: string | null;
  observedAtMs: number;
  ageMs?: number;
  toast: boolean;
}
interface CheckinAlert {
  id: string;
  seq: number;
  squadId: string;
  memberKey: string;
  pseudonym: string;
  zoneId: string;
  text: string;
  /** Client-anchored observation time for local age display and 30-min expiry. */
  observedAtMs: number;
  /** Raw server observation time for comparing against server removal events. */
  serverObservedAtMs: number;
}

export interface SquadInboxProps {
  apiBase?: string;
  authHeader: () => Record<string, string>;
  onInviteRotated?: (squadId: string, inviteCode: string, inviteExpiresAtMs: number) => void;
}

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable: keep working in memory
  }
}

const zoneLabel = (id: string | null, t?: FanText) =>
  zoneText(FAN_ZONES.find((z) => z.id === id)?.name ?? '', t?.locale ?? 'ro') || (t ? t.L('zonă necunoscută', 'unknown zone') : 'zonă necunoscută');

function ago(ms: number, t: FanText): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 5) return t.L('acum', 'now');
  if (s < 60) return t.L(`acum ${s} s`, `${s} s ago`);
  const m = Math.floor(s / 60);
  return m < 60 ? t.L(`acum ${m} min`, `${m} min ago`) : t.L(`acum ${Math.floor(m / 60)} h`, `${Math.floor(m / 60)} h ago`);
}

function formatClockTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Bucharest' });
  } catch {
    return '';
  }
}

function formatInviteExpiry(expiresAtMs: number, nowMs: number, t: FanText): string {
  const clock = formatClockTime(expiresAtMs);
  if (expiresAtMs <= nowMs) return clock ? t.L(`expirat (${clock})`, `expired (${clock})`) : t.L('expirat', 'expired');
  const remMin = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 60_000));
  return clock
    ? t.L(`expiră la ${clock} (în ${remMin} min)`, `expires at ${clock} (in ${remMin} min)`)
    : t.L(`expiră în ${remMin} min`, `expires in ${remMin} min`);
}

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function SquadInbox({ apiBase = '/api/v1/social', authHeader, onInviteRotated }: SquadInboxProps) {
  const t = useFanPrefs();
  /** Built at render so a saved alert follows the current language. */
  const alertText = (a: CheckinAlert) => `${a.pseudonym} · ${zoneLabel(a.zoneId, t)}`;
  const [view, setView] = useState<SquadView | null>(() => load<SquadView | null>(LS.view, null));
  const [pending, setPending] = useState<Pending[]>(() => load<Pending[]>(LS.pending, []));
  const [toasts, setToasts] = useState<CheckinAlert[]>([]);
  const [history, setHistory] = useState<CheckinAlert[]>(() => load<CheckinAlert[]>(LS.history, []));
  const [online, setOnline] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inviteCode, setInviteCodeState] = useState<string | null>(() => load<string | null>(LS.invite, null));
  const setInviteCode = useCallback((code: string | null) => {
    setInviteCodeState(code);
    save(LS.invite, code);
  }, []);
  const [inviteRotatedAtMs, setInviteRotatedAtMs] = useState<number | null>(null);
  const [form, setForm] = useState({ pseudonym: '', code: '' });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const authRef = useRef(authHeader);
  authRef.current = authHeader;
  const onInviteRotatedRef = useRef(onInviteRotated);
  onInviteRotatedRef.current = onInviteRotated;

  const api = useCallback(
    async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${apiBase}${path}`, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...authRef.current() },
        body: body ? JSON.stringify(body) : undefined,
        // A stalled request must not freeze the buttons (busy) or the poll.
        signal: timeoutSignal(12_000),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json: json as Record<string, any> };
    },
    [apiBase],
  );

  const setViewPersist = useCallback((v: SquadView | null) => {
    setView(v);
    save(LS.view, v);
  }, []);

  const setPendingPersist = useCallback((p: Pending[]) => {
    setPending(p);
    save(LS.pending, p);
  }, []);

  const setHistoryPersist = useCallback((updater: CheckinAlert[] | ((prev: CheckinAlert[]) => CheckinAlert[])) => {
    setHistory((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      save(LS.history, next);
      return next;
    });
  }, []);

  const forgetSquad = useCallback(() => {
    setViewPersist(null);
    setPendingPersist([]);
    setHistoryPersist([]);
    setToasts([]);
    setInviteCode(null);
    setInviteRotatedAtMs(null);
    save(LS.cursor, null);
    save(LS.seen, null);
    save(LS.history, null);
  }, [setHistoryPersist, setPendingPersist, setViewPersist, setInviteCode]);

  const syncingRef = useRef(false);
  const sync = useCallback(async () => {
    // One sync at a time: a slow network must not stack polls on top of each other.
    if (syncingRef.current) return;
    syncingRef.current = true;
    try {
      // 1) Flush queued check-ins; every server status is final, so drop them all.
      const queue = load<Pending[]>(LS.pending, []).filter((p) => Date.now() - p.observedAtMs <= MAX_AGE_MS);
      if (queue.length) {
        const r = await api('POST', '/checkins/batch', { items: queue });
        if (r.status === 200) {
          const sent = new Set(queue.map((q) => q.eventId));
          setPendingPersist(load<Pending[]>(LS.pending, []).filter((p) => !sent.has(p.eventId)));
        }
      } else if (load<Pending[]>(LS.pending, []).length) {
        setPendingPersist([]); // all expired locally
      }

      // 2) Squad view.
      const ids = await api('GET', '/squads');
      const squadId: string | undefined = ids.json.squadIds?.[0];
      if (!squadId) {
        if (ids.status === 200) forgetSquad();
        setOnline(true);
        return;
      }
      let latestView = load<SquadView | null>(LS.view, null);
      const v = await api('GET', `/squads/${encodeURIComponent(squadId)}`);
      if (v.status === 200) {
        latestView = v.json.squad as SquadView;
        setViewPersist(latestView);
      }

      // 3) Inbox: replay every distinct eventId in chronological order without collapsing
      //    multiple check-ins from the same friend, while respecting mute suppression.
      let cursor = load<number>(LS.cursor, 0);
      const collected: InboxEntry[] = [];
      for (let page = 0; page < MAX_INBOX_PAGES; page++) {
        const inbox = await api('GET', `/inbox?after=${cursor}`);
        if (inbox.status !== 200) break;
        const pageEntries = (inbox.json.entries ?? []) as InboxEntry[];
        collected.push(...pageEntries);
        const nextCursor = typeof inbox.json.cursor === 'number' ? inbox.json.cursor : cursor;
        cursor = nextCursor;
        if (pageEntries.length < INBOX_PAGE_SIZE || pageEntries.length === 0) break;
      }

      const receivedAtMs = Date.now();
      const seen = new Set(load<string[]>(LS.seen, []));
      const freshToasts: CheckinAlert[] = [];
      const freshHistory: CheckinAlert[] = [];
      const removedBefore = new Map<string, number>();
      const isMuted = Boolean(latestView?.me.muted);

      const ordered = [...collected].sort((a, b) => a.seq - b.seq || a.observedAtMs - b.observedAtMs);
      for (const e of ordered) {
        if (!e.eventId || seen.has(e.eventId)) continue;
        seen.add(e.eventId);

        if (e.kind === 'removal') {
          const prev = removedBefore.get(e.memberKey) ?? -Infinity;
          removedBefore.set(e.memberKey, Math.max(prev, e.observedAtMs));
          continue;
        }

        if (e.kind === 'checkin' && e.zoneId) {
          const displayObservedAtMs =
            typeof e.ageMs === 'number' && Number.isFinite(e.ageMs)
              ? receivedAtMs - Math.max(0, e.ageMs)
              : e.observedAtMs;
          if (receivedAtMs - displayObservedAtMs > MAX_AGE_MS) continue;

          const alert: CheckinAlert = {
            id: e.eventId,
            seq: e.seq,
            squadId: e.squadId,
            memberKey: e.memberKey,
            pseudonym: e.pseudonym,
            zoneId: e.zoneId,
            text: `${e.pseudonym} · ${zoneLabel(e.zoneId)}`,
            observedAtMs: displayObservedAtMs,
            serverObservedAtMs: e.observedAtMs,
          };
          freshHistory.push(alert);
          if (e.toast && !isMuted) {
            freshToasts.push(alert);
          }
        }
      }

      save(LS.seen, [...seen].slice(-MAX_SEEN));
      save(LS.cursor, cursor);

      const isKept = (item: CheckinAlert) => {
        if (item.squadId !== squadId) return false;
        if (receivedAtMs - item.observedAtMs > MAX_AGE_MS) return false;
        const cut = removedBefore.get(item.memberKey);
        if (cut !== undefined && item.serverObservedAtMs <= cut) return false;
        return true;
      };

      const mergeByEventId = (prev: CheckinAlert[], incoming: CheckinAlert[], limit?: number): CheckinAlert[] => {
        const map = new Map<string, CheckinAlert>();
        for (const item of prev) {
          if (isKept(item)) map.set(item.id, item);
        }
        for (const item of incoming) {
          if (isKept(item) && !map.has(item.id)) map.set(item.id, item);
        }
        const sorted = [...map.values()].sort(
          (a, b) => a.seq - b.seq || a.observedAtMs - b.observedAtMs,
        );
        return limit ? sorted.slice(-limit) : sorted;
      };

      if (freshHistory.length > 0 || removedBefore.size > 0) {
        setHistoryPersist((prev) => mergeByEventId(prev, freshHistory, MAX_HISTORY));
      }

      if (isMuted) {
        setToasts([]);
      } else if (freshToasts.length > 0 || removedBefore.size > 0) {
        // Keep every replayed event in chronological order (no truncation or per-friend collapsing).
        setToasts((prev) => mergeByEventId(prev, freshToasts));
      }

      setNowMs(receivedAtMs);
      setOnline(true);
    } catch {
      setOnline(false);
    } finally {
      syncingRef.current = false;
    }
  }, [api, forgetSquad, setHistoryPersist, setPendingPersist, setViewPersist]);

  useEffect(() => {
    // Poll only while the page is visible; catch up as soon as it is shown again.
    const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';
    void sync();
    const poll = window.setInterval(() => visible() && void sync(), POLL_MS);
    const tick = window.setInterval(() => visible() && setNowMs(Date.now()), TICK_MS);
    const onOnline = () => void sync();
    const onVis = () => visible() && void sync();
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [sync]);

  const headToastId = toasts[0]?.id ?? null;
  useEffect(() => {
    if (!headToastId) return;
    const id = window.setTimeout(() => setToasts((t) => t.slice(1)), TOAST_MS);
    return () => window.clearTimeout(id);
  }, [headToastId]);

  const runningRef = useRef(false);
  const run = async (fn: () => Promise<void>) => {
    // A second tap while the first request runs does nothing (no duplicate create / join / leave).
    if (runningRef.current) return;
    runningRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch {
      setError(t.L('Fără conexiune. Încearcă din nou.', 'No connection. Try again.'));
    } finally {
      runningRef.current = false;
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      const r = await api('POST', '/squads', { pseudonym: form.pseudonym });
      if (r.status !== 200) throw new Error();
      forgetSquad();
      setInviteCode(r.json.inviteCode);
      setInviteRotatedAtMs(null);
      setViewPersist(r.json.squad);
    });

  const join = () =>
    run(async () => {
      const r = await api('POST', '/squads/join', { inviteCode: form.code, pseudonym: form.pseudonym });
      if (r.status !== 200) {
        setError(
          r.json.error === 'SQUAD_FULL'
            ? t.L('Grupul e complet (max 8).', 'The squad is full (max 8).')
            : t.L('Cod invalid sau expirat.', 'Invalid or expired code.'),
        );
        return;
      }
      forgetSquad();
      setInviteCode(form.code.trim().toUpperCase());
      setViewPersist(r.json.squad);
    });

  const patchMe = (patch: { sharing?: boolean; muted?: boolean }) =>
    run(async () => {
      if (!view) return;
      const r = await api('PATCH', `/squads/${encodeURIComponent(view.squadId)}/me`, patch);
      if (r.status !== 200) throw new Error();
      setViewPersist(r.json.squad);
      if (patch.muted === true) setToasts([]);
      // A sharing change starts a new epoch; queued check-ins from the old one are void.
      if (patch.sharing !== undefined) setPendingPersist([]);
    });

  const leave = () =>
    run(async () => {
      if (!view) return;
      await api('DELETE', `/squads/${encodeURIComponent(view.squadId)}/me`);
      forgetSquad();
    });

  const rotateInvite = () =>
    run(async () => {
      if (!view) return;
      const r = await api('POST', `/squads/${encodeURIComponent(view.squadId)}/invite`);
      if (r.status !== 200 || typeof r.json.inviteCode !== 'string') {
        setError(t.L('Nu am putut revoca codul de invitație. Încearcă din nou.', 'Could not revoke the invite code. Try again.'));
        return;
      }
      const nextCode = r.json.inviteCode as string;
      const nextExpiresAtMs =
        typeof r.json.inviteExpiresAtMs === 'number' ? r.json.inviteExpiresAtMs : view.inviteExpiresAtMs;
      setInviteCode(nextCode);
      setInviteRotatedAtMs(Date.now());
      setViewPersist({ ...view, inviteExpiresAtMs: nextExpiresAtMs });
      onInviteRotatedRef.current?.(view.squadId, nextCode, nextExpiresAtMs);
    });

  const checkIn = (zoneId: string) => {
    if (!view?.me.sharing) return;
    const now = Date.now();
    const item: Pending = {
      eventId: newId(),
      squadId: view.squadId,
      zoneId,
      observedAtMs: now,
      epoch: view.me.epoch,
    };
    // Preserve every distinct offline check-in in chronological order for /checkins/batch replay.
    const existing = load<Pending[]>(LS.pending, []).filter(
      (p) => p.squadId === view.squadId && p.epoch === view.me.epoch && now - p.observedAtMs <= MAX_AGE_MS,
    );
    setPendingPersist([...existing, item].slice(-MAX_PENDING));
    void sync();
  };

  const visibleToasts = view?.me.muted
    ? []
    : toasts.filter((a) => nowMs - a.observedAtMs <= MAX_AGE_MS);

  const toastLayer = (
    <div className="sqi-toasts" aria-live="polite">
      {visibleToasts.map((a) => (
        <div key={a.id} className="sqi-toast" role="status" data-event-id={a.id}>
          <span className="sqi-toast-text">{alertText(a)}</span>
          {/* the age ticks; inside a live toast it would re-read the alert each minute */}
          <span className="sqi-age num" aria-hidden="true">{ago(nowMs - a.observedAtMs, t)}</span>
        </div>
      ))}
    </div>
  );

  if (!view) {
    return (
      <section className="sqi" aria-label={t.L('Zone prieteni', 'Friend zones')}>
        {toastLayer}
        <h2 className="sqi-title">{t.L('Zone prieteni', 'Friend zones')}</h2>
        <p className="sqi-note">
          {t.L(
            'Partajarea e oprită implicit. Prietenii văd doar zona în care faci check-in, maxim 30 min.',
            'Sharing is off by default. Friends only see the zone you check in to, for 30 min at most.',
          )}
        </p>
        <input
          className="sqi-input"
          placeholder={t.L('Pseudonim', 'Nickname')}
          maxLength={16}
          value={form.pseudonym}
          onChange={(e) => setForm({ ...form, pseudonym: e.target.value })}
        />
        <div className="sqi-row">
          <button type="button" className="sqi-btn sqi-btn-primary" disabled={busy} onClick={() => void create()}>
            {t.L('Grup nou', 'New squad')}
          </button>
        </div>
        <div className="sqi-row">
          <input
            className="sqi-input sqi-code"
            placeholder={t.L('Cod invitație', 'Invite code')}
            maxLength={8}
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
          />
          <button type="button" className="sqi-btn" disabled={busy || form.code.length < 6} onClick={() => void join()}>
            {t.L('Intră', 'Join')}
          </button>
        </div>
        {error && <p className="sqi-error" role="alert">{error}</p>}
      </section>
    );
  }

  const others = view.members.filter((m) => !m.isMe);
  const myPending = pending.filter((p) => p.squadId === view.squadId && nowMs - p.observedAtMs <= MAX_AGE_MS);
  const recentCheckins = history.filter(
    (h) => h.squadId === view.squadId && nowMs - h.observedAtMs <= MAX_AGE_MS,
  );

  return (
    <section className="sqi" aria-label={t.L('Zone prieteni', 'Friend zones')}>
      {toastLayer}
      <div className="sqi-head">
        <h2 className="sqi-title">{t.L('Zone prieteni', 'Friend zones')}</h2>
        {!online && <span className="sqi-pill">{t.L('fără conexiune', 'offline')}</span>}
      </div>

      <div className="sqi-card">
        <label className="sqi-toggle">
          <span>
            {t.L('Partajează zona', 'Share my zone')}
            <span className="sqi-sub num">
              {view.me.sharing
                ? t.L(
                    `Vizibil pentru ${view.audienceCount} ${view.audienceCount === 1 ? 'persoană' : 'persoane'}`,
                    `Visible to ${view.audienceCount} ${view.audienceCount === 1 ? 'person' : 'people'}`,
                  )
                : t.L('Oprit', 'Off')}
            </span>
          </span>
          <input
            type="checkbox"
            checked={view.me.sharing}
            disabled={busy}
            onChange={(e) => void patchMe({ sharing: e.target.checked })}
          />
        </label>
        <label className="sqi-toggle">
          <span>
            {t.L('Fără notificări', 'No alerts')}
            <span className="sqi-sub">{t.L('Primești zonele, fără toast-uri', 'You still get zones, without pop-ups')}</span>
          </span>
          <input type="checkbox" checked={view.me.muted} disabled={busy} onChange={(e) => void patchMe({ muted: e.target.checked })} />
        </label>
      </div>

      {view.me.sharing && (
        <div className="sqi-card">
          <div className="sqi-label">{t.L('Sunt în', 'I’m at')}</div>
          <div className="sqi-zones">
            {FAN_ZONES.map((z) => (
              <button key={z.id} type="button" className="sqi-btn" onClick={() => checkIn(z.id)}>
                {zoneText(z.name, t.locale)}
              </button>
            ))}
          </div>
          {myPending.map((p) => (
            <p key={p.eventId} className="sqi-note num">
              {t.L('În așteptare', 'Waiting')} · {zoneLabel(p.zoneId, t)} · {ago(nowMs - p.observedAtMs, t)}
            </p>
          ))}
        </div>
      )}

      <ul className="sqi-list">
        {others.length === 0 && <li className="sqi-note">{t.L('Niciun prieten încă. Trimite codul de invitație.', 'No friends yet. Send the invite code.')}</li>}
        {others.map((m) => {
          const fresh = m.zoneId && m.observedAtMs !== null && nowMs - m.observedAtMs <= MAX_AGE_MS;
          return (
            <li key={m.memberKey} className="sqi-member">
              <span className="sqi-name">{m.pseudonym}</span>
              <span className="sqi-sub num">{fresh ? `${zoneLabel(m.zoneId, t)} · ${ago(nowMs - m.observedAtMs!, t)}` : t.L('Zonă necunoscută', 'Unknown zone')}</span>
            </li>
          );
        })}
      </ul>

      {recentCheckins.length > 0 && (
        <div className="sqi-card" aria-label={t.L('Istoric check-in-uri primite', 'Check-ins received')}>
          <div className="sqi-label">{t.L('Activitate check-in', 'Check-in activity')}</div>
          <ul className="sqi-list">
            {recentCheckins.map((item) => (
              <li key={item.id} className="sqi-row" style={{ justifyContent: 'space-between' }} data-event-id={item.id}>
                <span className="sqi-toast-text">{alertText(item)}</span>
                <span className="sqi-age num">{ago(nowMs - item.observedAtMs, t)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="sqi-card" aria-label={t.L('Invitație grup', 'Squad invite')}>
        <div className="sqi-label">{t.L('Cod invitație', 'Invite code')}</div>
        <div className="sqi-row">
          <button
            type="button"
            className="sqi-btn"
            disabled={busy}
            aria-label={t.L('Revocă codul de invitație', 'Revoke invite code')}
            onClick={() => void rotateInvite()}
          >
            {t.L('Revocă codul de invitație', 'Revoke invite code')}
          </button>
        </div>
        {inviteCode && (
          <p className="sqi-note num">
            {t.L('Cod activ:', 'Active code:')} <strong>{inviteCode}</strong> · {formatInviteExpiry(view.inviteExpiresAtMs, nowMs, t)}
          </p>
        )}
        {inviteRotatedAtMs !== null ? (
          <p className="sqi-note" role="status">
            {t.L('Codul vechi nu mai funcționează. Grupul a rămas neschimbat.', 'The old code no longer works. Your squad stays the same.')}
          </p>
        ) : (
          <p className="sqi-note">
            {t.L(
              'Revocarea face un cod nou (valabil 2 h) și anulează imediat codul vechi, fără a schimba grupul.',
              'Revoking makes a new code (valid 2 h) and cancels the old one right away. Your squad stays the same.',
            )}
          </p>
        )}
      </div>

      <button type="button" className="sqi-btn sqi-btn-danger" disabled={busy} onClick={() => void leave()}>
        {t.L('Ieși din grup', 'Leave squad')}
      </button>
      {error && <p className="sqi-error" role="alert">{error}</p>}
    </section>
  );
}

export default SquadInbox;
