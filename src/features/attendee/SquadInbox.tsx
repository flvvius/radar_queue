import { useCallback, useEffect, useRef, useState } from 'react';
import { FAN_ZONES } from './fan-format';
import './squad-inbox.css';

/**
 * Voluntary zone sharing + in-app check-in inbox (server/social.ts).
 * Self-contained: talks to /api/v1/social/*, keeps a local queue for offline check-ins,
 * shows each friend check-in once as an age-stamped toast unless muted, and applies the
 * 30-minute expiry locally even while offline.
 */

const MAX_AGE_MS = 30 * 60_000;
const POLL_MS = 5000;
const TOAST_MS = 6000;
const LS = {
  cursor: 'qr_social_cursor',
  seen: 'qr_social_seen',
  pending: 'qr_social_pending',
  view: 'qr_social_view',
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
  toast: boolean;
}
interface Toast {
  id: string;
  text: string;
  observedAtMs: number;
}

export interface SquadInboxProps {
  apiBase?: string;
  authHeader: () => Record<string, string>;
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

const zoneLabel = (id: string | null) => FAN_ZONES.find((z) => z.id === id)?.name ?? 'zonă necunoscută';

function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return 'acum';
  const m = Math.floor(s / 60);
  return m < 60 ? `acum ${m} min` : `acum ${Math.floor(m / 60)} h`;
}

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export function SquadInbox({ apiBase = '/api/v1/social', authHeader }: SquadInboxProps) {
  const [view, setView] = useState<SquadView | null>(() => load<SquadView | null>(LS.view, null));
  const [pending, setPending] = useState<Pending[]>(() => load<Pending[]>(LS.pending, []));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [online, setOnline] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [form, setForm] = useState({ pseudonym: '', code: '' });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const authRef = useRef(authHeader);
  authRef.current = authHeader;

  const api = useCallback(
    async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${apiBase}${path}`, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...authRef.current() },
        body: body ? JSON.stringify(body) : undefined,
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

  const forgetSquad = useCallback(() => {
    setViewPersist(null);
    setPendingPersist([]);
    setInviteCode(null);
    save(LS.cursor, null);
    save(LS.seen, null);
  }, [setPendingPersist, setViewPersist]);

  const sync = useCallback(async () => {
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
      const v = await api('GET', `/squads/${squadId}`);
      if (v.status === 200) setViewPersist(v.json.squad as SquadView);

      // 3) Inbox: show each event once, never for muted recipients.
      const cursor = load<number>(LS.cursor, 0);
      const inbox = await api('GET', `/inbox?after=${cursor}`);
      if (inbox.status === 200) {
        const seen = new Set(load<string[]>(LS.seen, []));
        const fresh: Toast[] = [];
        for (const e of (inbox.json.entries ?? []) as InboxEntry[]) {
          if (seen.has(e.eventId)) continue;
          seen.add(e.eventId);
          if (e.kind === 'checkin' && e.toast) {
            fresh.push({ id: e.eventId, text: `${e.pseudonym} · ${zoneLabel(e.zoneId)}`, observedAtMs: e.observedAtMs });
          }
        }
        save(LS.seen, [...seen].slice(-300));
        save(LS.cursor, inbox.json.cursor ?? cursor);
        if (fresh.length) setToasts((t) => [...t, ...fresh].slice(-3));
      }
      setOnline(true);
    } catch {
      setOnline(false);
    }
  }, [api, forgetSquad, setPendingPersist, setViewPersist]);

  useEffect(() => {
    void sync();
    const poll = window.setInterval(() => void sync(), POLL_MS);
    const tick = window.setInterval(() => setNowMs(Date.now()), 15_000);
    const onOnline = () => void sync();
    window.addEventListener('online', onOnline);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      window.removeEventListener('online', onOnline);
    };
  }, [sync]);

  useEffect(() => {
    if (!toasts.length) return;
    const id = window.setTimeout(() => setToasts((t) => t.slice(1)), TOAST_MS);
    return () => window.clearTimeout(id);
  }, [toasts]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch {
      setError('Fără conexiune. Încearcă din nou.');
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      const r = await api('POST', '/squads', { pseudonym: form.pseudonym });
      if (r.status !== 200) throw new Error();
      forgetSquad();
      setInviteCode(r.json.inviteCode);
      setViewPersist(r.json.squad);
    });

  const join = () =>
    run(async () => {
      const r = await api('POST', '/squads/join', { inviteCode: form.code, pseudonym: form.pseudonym });
      if (r.status !== 200) {
        setError(r.json.error === 'SQUAD_FULL' ? 'Grupul e complet (max 8).' : 'Cod invalid sau expirat.');
        return;
      }
      forgetSquad();
      setViewPersist(r.json.squad);
    });

  const patchMe = (patch: { sharing?: boolean; muted?: boolean }) =>
    run(async () => {
      if (!view) return;
      const r = await api('PATCH', `/squads/${view.squadId}/me`, patch);
      if (r.status !== 200) throw new Error();
      setViewPersist(r.json.squad);
      // A sharing change starts a new epoch; queued check-ins from the old one are void.
      if (patch.sharing !== undefined) setPendingPersist([]);
    });

  const leave = () =>
    run(async () => {
      if (!view) return;
      await api('DELETE', `/squads/${view.squadId}/me`);
      forgetSquad();
    });

  const rotateInvite = () =>
    run(async () => {
      if (!view) return;
      const r = await api('POST', `/squads/${view.squadId}/invite`);
      if (r.status === 200) setInviteCode(r.json.inviteCode);
    });

  const checkIn = (zoneId: string) => {
    if (!view?.me.sharing) return;
    const item: Pending = { eventId: newId(), squadId: view.squadId, zoneId, observedAtMs: Date.now(), epoch: view.me.epoch };
    // Newest wins: an older queued check-in would be superseded anyway.
    setPendingPersist([item]);
    void sync();
  };

  const toastLayer = (
    <div className="sqi-toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="sqi-toast" role="status">
          <span className="sqi-toast-text">{t.text}</span>
          <span className="sqi-age num">{ago(nowMs - t.observedAtMs)}</span>
        </div>
      ))}
    </div>
  );

  if (!view) {
    return (
      <section className="sqi" aria-label="Zone prieteni">
        {toastLayer}
        <h2 className="sqi-title">Zone prieteni</h2>
        <p className="sqi-note">Partajarea e oprită implicit. Prietenii văd doar zona în care faci check-in, maxim 30 min.</p>
        <input
          className="sqi-input"
          placeholder="Pseudonim"
          maxLength={16}
          value={form.pseudonym}
          onChange={(e) => setForm({ ...form, pseudonym: e.target.value })}
        />
        <div className="sqi-row">
          <button type="button" className="sqi-btn sqi-btn-primary" disabled={busy} onClick={() => void create()}>
            Grup nou
          </button>
        </div>
        <div className="sqi-row">
          <input
            className="sqi-input sqi-code"
            placeholder="Cod invitație"
            maxLength={8}
            value={form.code}
            onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
          />
          <button type="button" className="sqi-btn" disabled={busy || form.code.length < 6} onClick={() => void join()}>
            Intră
          </button>
        </div>
        {error && <p className="sqi-error" role="alert">{error}</p>}
      </section>
    );
  }

  const others = view.members.filter((m) => !m.isMe);
  const myPending = pending.filter((p) => p.squadId === view.squadId && nowMs - p.observedAtMs <= MAX_AGE_MS);

  return (
    <section className="sqi" aria-label="Zone prieteni">
      {toastLayer}
      <div className="sqi-head">
        <h2 className="sqi-title">Zone prieteni</h2>
        {!online && <span className="sqi-pill">offline</span>}
      </div>

      <div className="sqi-card">
        <label className="sqi-toggle">
          <span>
            Partajează zona
            <span className="sqi-sub num">
              {view.me.sharing ? `Vizibil pentru ${view.audienceCount} ${view.audienceCount === 1 ? 'persoană' : 'persoane'}` : 'Oprit'}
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
            Fără notificări
            <span className="sqi-sub">Primești zonele, fără toast-uri</span>
          </span>
          <input type="checkbox" checked={view.me.muted} disabled={busy} onChange={(e) => void patchMe({ muted: e.target.checked })} />
        </label>
        {view.me.sharing && (
          <button type="button" className="sqi-btn sqi-btn-danger" disabled={busy} onClick={() => void patchMe({ sharing: false })}>
            Oprește partajarea
          </button>
        )}
      </div>

      {view.me.sharing && (
        <div className="sqi-card">
          <div className="sqi-label">Sunt în</div>
          <div className="sqi-zones">
            {FAN_ZONES.map((z) => (
              <button key={z.id} type="button" className="sqi-btn" onClick={() => checkIn(z.id)}>
                {z.name}
              </button>
            ))}
          </div>
          {myPending.map((p) => (
            <p key={p.eventId} className="sqi-note num">
              În așteptare · {zoneLabel(p.zoneId)} · {ago(nowMs - p.observedAtMs)}
            </p>
          ))}
        </div>
      )}

      <ul className="sqi-list">
        {others.length === 0 && <li className="sqi-note">Niciun prieten încă. Trimite codul de invitație.</li>}
        {others.map((m) => {
          const fresh = m.zoneId && m.observedAtMs !== null && nowMs - m.observedAtMs <= MAX_AGE_MS;
          return (
            <li key={m.memberKey} className="sqi-member">
              <span className="sqi-name">{m.pseudonym}</span>
              <span className="sqi-sub num">{fresh ? `${zoneLabel(m.zoneId)} · ${ago(nowMs - m.observedAtMs!)}` : 'Zonă necunoscută'}</span>
            </li>
          );
        })}
      </ul>

      <div className="sqi-row">
        <button type="button" className="sqi-btn" disabled={busy} onClick={() => void rotateInvite()}>
          {inviteCode ? 'Cod nou' : 'Arată cod invitație'}
        </button>
        {inviteCode && <span className="sqi-codeout num">{inviteCode}</span>}
      </div>
      <p className="sqi-note">Un cod nou îl anulează pe cel vechi. Codul expiră în 2 h.</p>

      <button type="button" className="sqi-btn sqi-btn-danger" disabled={busy} onClick={() => void leave()}>
        Ieși din grup
      </button>
      {error && <p className="sqi-error" role="alert">{error}</p>}
    </section>
  );
}

export default SquadInbox;
