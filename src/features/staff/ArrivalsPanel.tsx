/**
 * Estimated arrivals for one bar (issue #43). Self-contained so it can mount on
 * the staff activity page (#42). Online: the aggregate plus an expandable,
 * anonymous list from /api/staff/arrivals. Offline: the last aggregate only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, Timer, Users } from 'lucide-react';
import type { ArrivalBucket, ArrivalList, ArrivalRow } from '@/engine/arrival-estimates';
import { nounRo } from '@/lib/ro-plural';
import './arrivals-panel.css';

export interface ArrivalsAggregate {
  total: number;
  soon: number;
  groups: number;
}

interface Props {
  venueId: string;
  offline: boolean;
  /** Last aggregate from world state; null before the first state arrives */
  aggregate: ArrivalsAggregate | null;
  /** When that aggregate was last received from the server */
  lastUpdatedMs: number | null;
}

const POLL_MS = 15_000;
const STALE_MS = 60_000;

const clock = (ms: number) => new Date(ms).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Bucharest' });
const mins = (ms: number) => Math.max(0, Math.round(ms / 60_000));
const ago = (ms: number) => {
  const m = mins(ms);
  return m < 1 ? 'acum' : `acum ${m} min`;
};

const SECTIONS: Array<{ bucket: ArrivalBucket; title: string }> = [
  { bucket: 'overdue', title: 'Estimare depășită · neconfirmat' },
  { bucket: 'soon', title: 'Următoarele 3 min' },
  { bucket: 'later', title: 'Mai târziu' },
  { bucket: 'unknown', title: 'Timp necunoscut' },
];

export function ArrivalsPanel({ venueId, offline, aggregate, lastUpdatedMs }: Props) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ArrivalList | null>(null);
  const [error, setError] = useState<'auth' | 'net' | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Server clock minus this phone's, taken from each list (computed just before it was sent): the
  // ETAs and the list age are server times, so a phone a minute fast doesn't call every list «veche».
  const [skewMs, setSkewMs] = useState(0);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(t);
  }, []);

  // A list from another bar never shows here.
  useEffect(() => {
    setList(null);
    setError(null);
  }, [venueId]);

  const venueRef = useRef(venueId);
  venueRef.current = venueId;
  // One request at a time, each capped at one poll interval, so a stalled network never piles them up (#82).
  const inFlightRef = useRef<string | null>(null);
  const load = useCallback(async () => {
    if (inFlightRef.current === venueId) return;
    inFlightRef.current = venueId;
    try {
      const res = await fetch(`/api/staff/arrivals?venueId=${encodeURIComponent(venueId)}`, {
        credentials: 'same-origin',
        signal: AbortSignal.timeout(POLL_MS),
      });
      if (venueRef.current !== venueId) return;
      if (res.status === 401 || res.status === 403) {
        setList(null);
        setError('auth');
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const j = (await res.json()) as ArrivalList & { ok?: boolean };
      if (j.venueId !== venueId) return;
      setList(j);
      setError(null);
      const t = Date.now();
      if (Number.isFinite(j.computedAtMs)) setSkewMs(j.computedAtMs - t);
      setNow(t);
    } catch {
      // a failure for the bar the staffer just left must not flag the new one
      if (venueRef.current === venueId) setError('net');
    } finally {
      if (inFlightRef.current === venueId) inFlightRef.current = null;
    }
  }, [venueId]);

  useEffect(() => {
    if (!open || offline) return;
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [open, offline, load]);

  // Prefer the list's own summary when it is fresh, so the numbers match the rows.
  const srvNow = now + skewMs;
  const listFresh = !!list && !offline && srvNow - list.computedAtMs < STALE_MS;
  const sum = listFresh && list ? list.summary : aggregate ? { ...aggregate, overdue: null, unknown: null } : null;

  return (
    <div className="card ap">
      {!sum ? (
        <p className="sp-quiet">{offline ? 'Indisponibil offline: încă nu am date de la server.' : 'Încă nu am date de la server.'}</p>
      ) : (
        <>
          {sum.total === 0 ? (
            <p className="sp-quiet">Niciun voucher activ pentru acest loc.</p>
          ) : (
            <div className="sp-stats">
              <Num value={sum.total} label={nounRo(sum.total, 'sosire estimată', 'sosiri estimate')} big />
              <Num value={sum.soon} label="sub 3 min" icon={<Timer size={14} aria-hidden />} />
              <Num value={sum.groups} label={nounRo(sum.groups, 'grup', 'grupuri')} icon={<Users size={14} aria-hidden />} />
            </div>
          )}
          <p className="ap-note">
            Din voucherele active, neconfirmate.
            {sum.overdue ? ` ${sum.overdue} cu estimarea depășită, nu intră la „sub 3 min”.` : ''}
            {sum.unknown ? ` ${sum.unknown} fără timp estimat.` : ''}
          </p>
          {offline && (
            <p className="ap-note ap-warn" role="status">
              Offline: total de la ultima actualizare
              {lastUpdatedMs ? (
                <>
                  {' ('}
                  <span aria-hidden="true">{ago(now - lastUpdatedMs)}, </span>
                  {clock(lastUpdatedMs)})
                </>
              ) : (
                ''
              )}
              . Timpii individuali nu
              sunt live.
            </p>
          )}
        </>
      )}

      {!offline && sum && sum.total > 0 && (
        <button type="button" className="ap-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <span>{open ? 'Ascunde lista' : 'Vezi lista sosirilor'}</span>
          <ChevronDown size={16} aria-hidden data-open={open ? '1' : '0'} />
        </button>
      )}

      {open && !offline && (
        // Not one live region: the rows and their «în 3 min» re-render on every poll and tick.
        <div className="ap-list">
          {error === 'auth' ? (
            <p className="sp-quiet" role="status">Lista e doar pentru personalul acestui loc. Intră cu codul locului.</p>
          ) : !list ? (
            <p className="sp-quiet" role="status">{error === 'net' ? 'Lista nu s-a putut încărca. Reîncerc.' : 'Se încarcă…'}</p>
          ) : (
            <>
              <p className="ap-fresh" data-stale={listFresh ? '0' : '1'}>
                Listă actualizată {ago(srvNow - list.computedAtMs)}
                {listFresh ? '' : ' · veche, se reîncarcă'}
              </p>
              {SECTIONS.map(({ bucket, title }) => {
                const rows = list.arrivals.filter((r) => r.bucket === bucket);
                if (!rows.length) return null;
                return (
                  <section key={bucket} className="ap-sec" data-bucket={bucket}>
                    <h3 className="ap-sec-h">
                      {title} <span className="num">{rows.length}</span>
                    </h3>
                    <ul className="ap-rows">
                      {rows.map((r) => (
                        <Row key={r.key} r={r} now={srvNow} />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Row({ r, now }: { r: ArrivalRow; now: number }) {
  const when =
    r.etaStartMs === null || r.etaEndMs === null
      ? '—'
      : r.etaStartMs === r.etaEndMs
        ? `~${clock(r.etaStartMs)}`
        : `${clock(r.etaStartMs)}–${clock(r.etaEndMs)}`;
  const left =
    r.bucket === 'unknown'
      ? 'timp necunoscut'
      : r.bucket === 'overdue'
        ? `depășit cu ${mins(now - (r.etaEndMs ?? now))} min`
        : r.etaStartMs !== null && r.etaStartMs <= now
          ? 'acum'
          : `în ${mins((r.etaStartMs ?? now) - now)} min`;
  return (
    <li className="ap-row" data-bucket={r.bucket}>
      <span className="ap-when num">{when}</span>
      <span className="ap-left">{left}</span>
      <span className="ap-meta">
        {r.basis === 'rally' ? 'fereastră grup' : r.basis === 'trip' ? 'traseu estimat' : 'fără traseu'} · voucher {ago(now - r.claimedAtMs)}
      </span>
      <span className="ap-tags">
        {r.group && <span className="ap-tag">Grup {r.group.label} · {r.group.size}</span>}
        {r.simulated && <span className="ap-tag ap-tag-demo">demo</span>}
      </span>
    </li>
  );
}

function Num({ value, label, icon, big }: { value: number; label: string; icon?: ReactNode; big?: boolean }) {
  return (
    <div>
      <div className="text-display num" style={{ fontSize: big ? 56 : 36 }}>
        {value}
      </div>
      <div className="ap-num-label">
        {icon}
        <span>{label}</span>
      </div>
    </div>
  );
}
