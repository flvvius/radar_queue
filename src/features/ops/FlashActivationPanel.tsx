import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import {
  FLASH_KINDS,
  FLASH_KIND_IDS,
  FLASH_MAX_DURATION_MIN,
  FLASH_MAX_SLOTS,
  FLASH_MIN_DURATION_MIN,
  findJam,
  suggestSpots,
  type FlashActivation,
  type FlashKind,
  type FlashLedger,
  type FlashSuggestion,
} from '@/engine/flash-activations';
import { useRadar } from '@/lib/radar-client';
import { EstimatNote, fmtEur } from './ops-format';
import './flash-activation.css';
import { countRo } from '@/lib/ro-plural';

/*
 * Ops: deploy a flash activation near a jam (or approve the copilot's proposal), watch it live,
 * end it early. Live figures are counted Claims and Redemptions; the crowd moved is Modelled.
 */

type OpsActivation = FlashActivation & {
  ledger: FlashLedger;
  slotsLeft: number;
  committed: number;
  jamWaitNowMin: number | null;
  spotWaitNowMin: number | null;
  sponsorLeftEur: number;
};

interface OpsFlashReply {
  ok: boolean;
  serverTimeMs?: number;
  activations?: OpsActivation[];
  suggestion?: FlashSuggestion | null;
  error?: string;
  messageRo?: string;
}

/** Only a real auth refusal says "Doar pentru ops."; otherwise the server's own message */
function errorRo(r: OpsFlashReply, fallback = 'Nu s-a putut salva. Încearcă din nou.'): string {
  if (r.error === 'FORBIDDEN' || r.error === 'NO_SESSION') return 'Doar pentru ops.';
  return r.messageRo ?? fallback;
}

const eur = (cents: number) => fmtEur(cents / 100, 2);
const name = (id: string) => VENUE_BY_ID[id]?.shortName ?? id;

function left(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

async function post(url: string, body: unknown): Promise<OpsFlashReply> {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => null)) as OpsFlashReply | null;
    return data ?? { ok: false, messageRo: `Eroare HTTP ${res.status}` };
  } catch {
    return { ok: false, messageRo: 'Serverul nu răspunde. Verifică conexiunea.' };
  }
}

export function FlashActivationPanel() {
  const { state, isOnline } = useRadar();
  const [data, setData] = useState<OpsFlashReply | null>(null);
  const [skew, setSkew] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const venues = state?.venues ?? {};
  const autoJam = useMemo(() => findJam(venues), [venues]);
  const [kind, setKind] = useState<FlashKind>('sampling');
  const [jam, setJam] = useState<string>('bar-nord');
  /** The operator (or a copilot draft) chose the bar: the auto-pick stops following the worst queue. */
  const jamPicked = useRef(false);
  const [spot, setSpot] = useState<string>('');
  const [duration, setDuration] = useState(15);
  const [slots, setSlots] = useState(30);
  // draft opened from the copilot suggestion (#41): the form keeps the edits; launch sends them as-is
  const [fromSuggestion, setFromSuggestion] = useState<FlashSuggestion | null>(null);
  const openDraft = (x: FlashSuggestion) => {
    setFromSuggestion(x);
    setKind(x.kind);
    jamPicked.current = true;
    setJam(x.jamVenueId);
    setSpot(x.spotVenueId);
    setDuration(x.durationMin);
    setSlots(x.slots);
  };

  // Latest read wins; a poll that started before a deploy/stop landed is dropped.
  const seqRef = useRef(0);
  const ctrlRef = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const n = ++seqRef.current;
    try {
      const res = await fetch('/api/ops/flash', { signal: ctrl.signal });
      const d = (await res.json()) as OpsFlashReply;
      if (ctrl.signal.aborted || n !== seqRef.current) return;
      // A failing poll keeps the last good view (live activations and their stop buttons);
      // only a real auth refusal replaces it.
      if (!res.ok && res.status !== 401 && res.status !== 403) return;
      setData(d);
      if (d.serverTimeMs) setSkew(d.serverTimeMs - Date.now());
    } catch {
      // keep the last view; the banner above shows offline
    }
  }, []);

  useEffect(() => {
    void refresh();
    // A hidden tab neither polls nor ticks; it refreshes once when shown again.
    const t = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 3000);
    const c = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1000);
    const onVis = () => {
      if (document.hidden) return;
      setNow(Date.now());
      void refresh();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      clearInterval(c);
      document.removeEventListener('visibilitychange', onVis);
      ctrlRef.current?.abort();
    };
  }, [refresh]);

  useEffect(() => {
    if (autoJam && !jamPicked.current) setJam((j) => (venues[j]?.severity === 'jam' ? j : autoJam));
  }, [autoJam]); // only when a new jam appears

  // only spots where this stock can be handed out (e.g. no sampling at a toilet block)
  const spots = useMemo(
    () => suggestSpots(venues, jam).filter((x) => {
        const k = VENUE_BY_ID[x.venueId]?.kind;
        return !!k && FLASH_KINDS[kind].spotKinds.includes(k);
      }),
    [venues, jam, kind],
  );
  const spotId = spot && spots.some((s) => s.venueId === spot) ? spot : (spots[0]?.venueId ?? '');

  // One mutation at a time: a double click never launches or stops twice.
  const busyRef = useRef(false);
  const mutate = async (url: string, body: Record<string, unknown>) => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    ctrlRef.current?.abort();
    seqRef.current++;
    try {
      return await post(url, body);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const deploy = async (body: Record<string, unknown>) => {
    setMsg(null);
    const r = await mutate('/api/ops/flash/deploy', body);
    if (!r) return false;
    setMsg(r.ok ? 'Activare lansată. Fanii din apropiere o văd acum.' : errorRo(r, 'Nu s-a putut lansa. Încearcă din nou.'));
    void refresh();
    return r.ok;
  };

  const end = async (id: string) => {
    const r = await mutate(`/api/ops/flash/${id}/end`, {});
    if (!r) return;
    setMsg(r.ok ? 'Activare oprită. Pasele deja luate rămân valabile până expiră.' : errorRo(r, 'Nu s-a putut opri. Încearcă din nou.'));
    void refresh();
  };

  const s = data?.suggestion;
  const list = data?.activations ?? [];
  const serverNow = now + skew;
  const live = list.filter((a) => a.status === 'live');
  const past = list.filter((a) => a.status !== 'live').slice(0, 4);
  const spec = FLASH_KINDS[kind];

  return (
    <div className="ops-panel-scroll fa">
      <h2 className="sr-only">Activări flash</h2>
      <p className="ops-lede">O activare scurtă, plătită de sponsor, într-un loc liniștit lângă coadă. Stocul e limitat fizic (doze, tricouri, printuri, sticle); fanii din apropiere rezervă câte una cu QR semnat.</p>

      {data && !data.ok && (
        <p className="ops-note" role="alert">
          {errorRo(data, 'Activările nu s-au putut încărca. Încearcă din nou.')}
        </p>
      )}

      {s && (
        <section className="fa-card fa-suggest" aria-label="Propunere copilot">
          <div className="kicker">Propunere copilot</div>
          <div className="fa-title">
            {FLASH_KINDS[s.kind].labelRo} la {name(s.spotVenueId)}
          </div>
          <p className="fa-meta">{s.reasonRo}</p>
          <p className="fa-meta num">
            {countRo(s.slots, FLASH_KINDS[s.kind].unitOneRo, FLASH_KINDS[s.kind].unitManyRo)} · {s.durationMin} min · {s.sponsorName} · max {fmtEur(s.costEur, 2)}
          </p>
          <button
            type="button"
            className="qr-btn qr-btn-primary"
            disabled={busy || !isOnline}
            onClick={() =>
              void deploy({
                kind: s.kind,
                jamVenueId: s.jamVenueId,
                spotVenueId: s.spotVenueId,
                durationMin: s.durationMin,
                slots: s.slots,
                sponsorName: s.sponsorName,
                fromSuggestion: true,
              })
            }
          >
            Aprobă și lansează
          </button>
          <button type="button" className="qr-btn qr-btn-quiet" disabled={busy} onClick={() => openDraft(s)}>
            Editează înainte
          </button>
        </section>
      )}

      {live.length > 0 && <div className="kicker fa-head">Live</div>}
      {live.map((a) => (
        <ActivationRow key={a.id} a={a} serverNow={serverNow} onEnd={() => void end(a.id)} busy={busy || !isOnline} />
      ))}

      <div className="kicker fa-head">{fromSuggestion ? 'Ciornă din propunerea copilot' : 'Lansează manual'}</div>
      <section className="fa-card fa-form">
        {fromSuggestion && (() => {
          const f = fromSuggestion;
          const diff = [
            f.kind !== kind && `tip ${FLASH_KINDS[f.kind].labelRo} → ${FLASH_KINDS[kind].labelRo}`,
            f.jamVenueId !== jam && `coadă ${name(f.jamVenueId)} → ${name(jam)}`,
            f.spotVenueId !== spotId && `loc ${name(f.spotVenueId)} → ${name(spotId)}`,
            f.durationMin !== duration && `${f.durationMin} → ${duration} min`,
            f.slots !== slots && `${f.slots} → ${countRo(slots, spec.unitOneRo, spec.unitManyRo)}`,
          ].filter(Boolean);
          return (
            <>
              <p className="fa-meta" role="status">
                {diff.length ? `Schimbat față de propunere: ${diff.join(' · ')}.` : 'Nicio schimbare față de propunere.'}
              </p>
              <div className="fa-actions">
                <button type="button" className="qr-btn qr-btn-quiet" disabled={busy || !diff.length} onClick={() => openDraft(f)}>
                  Resetează
                </button>
                <button type="button" className="qr-btn qr-btn-quiet" disabled={busy} onClick={() => setFromSuggestion(null)}>
                  Anulează ciorna
                </button>
              </div>
            </>
          );
        })()}
        <label className="fa-field">
          <span>Tip</span>
          <select className="field" value={kind} onChange={(e) => setKind(e.target.value as FlashKind)}>
            {FLASH_KIND_IDS.map((k) => (
              <option key={k} value={k}>
                {FLASH_KINDS[k].labelRo} · {FLASH_KINDS[k].sponsorName}
              </option>
            ))}
          </select>
        </label>
        <label className="fa-field">
          <span>Coada blocată</span>
          <select className="field" value={jam} onChange={(e) => {
            jamPicked.current = true;
            setJam(e.target.value);
          }}>
            {NIBIRU_VENUES.filter((v) => v.kind === 'bar' || v.kind === 'food').map((v) => (
              <option key={v.id} value={v.id}>
                {v.shortName} · {Math.round(venues[v.id]?.effectiveWaitMin ?? 0)} min
              </option>
            ))}
          </select>
        </label>
        <label className="fa-field">
          <span>Loc</span>
          <select className="field" value={spotId} onChange={(e) => setSpot(e.target.value)} disabled={!spots.length}>
            {spots.length === 0 && <option value="">Niciun loc potrivit liniștit la 4 min de mers</option>}
            {spots.map((x) => (
              <option key={x.venueId} value={x.venueId}>
                {name(x.venueId)} · {x.walkMin} min de mers · {Math.round(x.waitMin)} min coadă
              </option>
            ))}
          </select>
        </label>
        <div className="fa-row">
          <label className="fa-field">
            <span>Minute</span>
            <input
              className="field num"
              type="number"
              min={FLASH_MIN_DURATION_MIN}
              max={FLASH_MAX_DURATION_MIN}
              value={duration}
              onChange={(e) => setDuration(Number(e.target.value))}
            />
          </label>
          <label className="fa-field">
            <span>Stoc ({spec.unitManyRo})</span>
            <input className="field num" type="number" min={1} max={FLASH_MAX_SLOTS} value={slots} onChange={(e) => setSlots(Number(e.target.value))} />
          </label>
        </div>
        <p className="fa-meta num">
          {spec.perkRo} · {eur(spec.costPerSlotCents)} / {spec.unitOneRo} · max {eur(spec.costPerSlotCents * (Number.isFinite(slots) ? slots : 0))}
        </p>
        <button
          type="button"
          className="qr-btn qr-btn-primary"
          disabled={busy || !isOnline || !spotId}
          onClick={() => {
            void deploy({
              kind,
              jamVenueId: jam,
              spotVenueId: spotId,
              durationMin: Math.round(duration),
              slots: Math.round(slots),
              ...(fromSuggestion ? { fromSuggestion: true } : {}),
            }).then((ok) => ok && setFromSuggestion(null));
          }}
        >
          {fromSuggestion ? 'Aprobă versiunea editată' : 'Lansează'}
        </button>
      </section>

      {/* Always mounted: a live region that appears together with its text is often not read. */}
      <p className={msg ? 'ops-note' : undefined} role="status">
        {msg}
      </p>

      {past.length > 0 && <div className="kicker fa-head">Încheiate</div>}
      {past.map((a) => (
        <ActivationRow key={a.id} a={a} serverNow={serverNow} />
      ))}

      <EstimatNote>„Oameni mutați” și rezervările „simulat” vin din simulator. Costul simulat nu se facturează.</EstimatNote>
    </div>
  );
}

function ActivationRow({ a, serverNow, onEnd, busy }: { a: OpsActivation; serverNow: number; onEnd?: () => void; busy?: boolean }) {
  // ending is final (no restart): the first press arms it for 4 s, the second one ends it
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(t);
  }, [armed]);
  const l = a.ledger;
  const pct = Math.min(100, Math.round((a.committed / a.slots) * 100));
  const unit = FLASH_KINDS[a.kind] ?? FLASH_KINDS.sampling;
  return (
    <section className="fa-card" aria-label={a.titleRo}>
      <div className="fa-top">
        <div className="fa-title">{a.titleRo}</div>
        <span className="fa-time num">{a.status === 'live' ? left(a.endsAtMs - serverNow) : a.endedEarly ? 'oprită' : 'încheiată'}</span>
      </div>
      <p className="fa-meta">
        Trage din {name(a.jamVenueId)} · {a.walkMin} min de mers · {a.sponsorName}
        {a.fromSuggestion ? ' · din propunerea copilot' : ''}
      </p>
      <div className="fa-meter" role="img" aria-label={`${a.committed} din ${countRo(a.slots, unit.unitOneRo, unit.unitManyRo)} rezervate`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <dl className="fa-stats num">
        <div>
          <dt>Stoc ({unit.unitManyRo})</dt>
          <dd>
            {a.committed}/{a.slots}
          </dd>
        </div>
        <div>
          <dt>Folosite</dt>
          <dd>
            {l.observed.redeemed} <small>+{l.simulated.redeemed} {l.simulated.redeemed === 1 ? 'simulat' : 'simulate'}</small>
          </dd>
        </div>
        <div>
          <dt>Oameni mutați</dt>
          <dd>{l.crowdMovedModelled}</dd>
        </div>
        <div>
          <dt>Coadă</dt>
          <dd>
            {Math.round(a.jamWaitAtStartMin)} → {a.jamWaitNowMin === null ? '–' : Math.round(a.jamWaitNowMin)} min
          </dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd>
            {eur(l.spentCents)} <small>+{eur(l.heldCents)} rezervat</small>
          </dd>
        </div>
        <div>
          <dt>Buget</dt>
          <dd>
            {eur(a.budgetCapCents)} <small>sponsor: {fmtEur(a.sponsorLeftEur)}</small>
          </dd>
        </div>
      </dl>
      {onEnd && (
        <button
          type="button"
          className="qr-btn qr-btn-quiet ops-btn-sm"
          disabled={busy}
          style={armed ? { color: 'var(--jam)' } : undefined}
          onClick={() => {
            if (!armed) return setArmed(true);
            setArmed(false);
            onEnd();
          }}
        >
          {armed ? 'Confirmă oprirea (definitiv)' : 'Oprește acum'}
        </button>
      )}
    </section>
  );
}
