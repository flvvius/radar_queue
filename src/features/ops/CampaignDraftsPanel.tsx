import { useCallback, useEffect, useRef, useState } from 'react';
import { blankDraftInput, fmtFestivalTime, type CampaignDraft, type CampaignDraftInput, type DraftIssue, type DraftTerms } from '@/engine/campaign-drafts';
import { useRadar } from '@/lib/radar-client';
import { CampaignDraftEditor, useDraftPreview, type DraftOptions } from './CampaignDraftEditor';
import { fmtEur } from './ops-format';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import './campaign-drafts.css';

/*
 * Ops: draft a voucher offer before a predicted rush, then launch it now or schedule it.
 * Drafts issue nothing; the server re-checks everything when approving and again at start.
 */

type DraftView = CampaignDraft & { terms: DraftTerms; shapeIssues: DraftIssue[]; live?: { claimed: number; redeemed: number; cap: number } };

interface Reply {
  ok: boolean;
  error?: string;
  messageRo?: string;
  draft?: DraftView;
  issues?: DraftIssue[];
  drafts?: DraftView[];
  options?: DraftOptions;
  serverTimeMs?: number;
}

const STATUS_RO: Record<CampaignDraft['status'], string> = {
  draft: 'Ciornă',
  scheduled: 'Programată',
  active: 'Live',
  ended: 'Încheiată',
  cancelled: 'Anulată',
  failed: 'Nu a pornit',
};

async function call(url: string, method: string, body?: unknown): Promise<Reply> {
  try {
    const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const d = (await res.json().catch(() => null)) as Reply | null;
    return d ?? { ok: false, messageRo: `Eroare HTTP ${res.status}` };
  } catch {
    return { ok: false, messageRo: 'Serverul nu răspunde. Verifică conexiunea.' };
  }
}

/** Only a real auth refusal says "Doar pentru ops."; otherwise the server's own message */
function errorRo(r: Reply, fallback = 'Nu s-a putut salva. Încearcă din nou.'): string {
  if (r.error === 'FORBIDDEN' || r.error === 'NO_SESSION') return 'Doar pentru ops.';
  return r.messageRo ?? fallback;
}

const BLANK = blankDraftInput();

function inputOf(d: CampaignDraft): CampaignDraftInput {
  const { originVenueId, targets, benefitType, benefitValue, discountCapEur, funder, budgetEur, fanCopyRo, startAtMs, durationMin } = d;
  return { originVenueId, targets, benefitType, benefitValue, discountCapEur, funder, budgetEur, fanCopyRo, startAtMs, durationMin };
}

export function CampaignDraftsPanel({
  onEditingChange,
  seed,
  onSeedUsed,
}: {
  onEditingChange?: (editing: boolean) => void;
  /** A draft prefilled elsewhere (surge suggestion); opens the editor once the options load. */
  seed?: CampaignDraftInput | null;
  onSeedUsed?: () => void;
} = {}) {
  const { isOnline } = useRadar();
  const [data, setData] = useState<Reply | null>(null);
  const [skew, setSkew] = useState(0);
  const [editing, setEditing] = useState<{ id?: string; revision?: number; value: CampaignDraftInput } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; issues?: DraftIssue[] } | null>(null);
  /** The list could not be read (network or server); null once a reply arrived. */
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const preview = useDraftPreview(editing?.value ?? BLANK, editing?.id, editing !== null);
  // The dashboard opens the panel full screen while a voucher is edited.
  const isEditing = editing !== null;
  useEffect(() => {
    if (!isEditing) return;
    onEditingChange?.(true);
    return () => onEditingChange?.(false);
  }, [isEditing, onEditingChange]);

  const hasOptions = !!data?.options;
  useEffect(() => {
    if (!seed || !hasOptions) return;
    setEditing({ value: seed });
    onSeedUsed?.();
  }, [seed, hasOptions, onSeedUsed]);

  // Latest read wins: each read and each finished mutation bumps the sequence, so a poll
  // that started before an approve/cancel landed can never overwrite its result.
  const seqRef = useRef(0);
  const ctrlRef = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const n = ++seqRef.current;
    const stale = () => ctrl.signal.aborted || n !== seqRef.current;
    try {
      const res = await fetch('/api/ops/campaign-drafts', { signal: ctrl.signal });
      const d = (await res.json().catch(() => null)) as Reply | null;
      if (stale()) return;
      if (!d || (!res.ok && res.status !== 401 && res.status !== 403)) {
        setLoadErr('Ofertele nu s-au putut încărca. Reîncerc automat.');
        return;
      }
      setData(d);
      setLoadErr(null);
      if (d.serverTimeMs) setSkew(d.serverTimeMs - Date.now());
    } catch {
      // keep the last view
      if (!stale()) setLoadErr('Serverul nu răspunde. Reîncerc automat.');
    }
  }, []);

  useEffect(() => {
    void refresh();
    // No polling in a hidden tab; one fresh read when it is shown again.
    const t = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 4000);
    const onVis = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      ctrlRef.current?.abort();
    };
  }, [refresh]);

  // Approve / cancel / edit / save / «Renunță» remove the pressed button: land on the result, else on «Vouchere noi».
  const msgRef = useRef<HTMLDivElement>(null);
  const newRef = useRef<HTMLButtonElement>(null);
  useFocusIfLost(msgRef, [msg]);
  const hadEditorRef = useRef(false);
  if (editing) hadEditorRef.current = true;
  useFocusIfLost(newRef, [editing === null], () => hadEditorRef.current);

  const serverNow = Date.now() + skew;
  const options = data?.options;
  const list = data?.drafts ?? [];
  const open = list.filter((d) => d.status === 'draft' || d.status === 'scheduled' || d.status === 'active' || d.status === 'failed');
  const past = list.filter((d) => d.status === 'ended' || d.status === 'cancelled').slice(0, 4);

  // One mutation at a time: a double click never sends a second approve/cancel/save.
  const busyRef = useRef(false);
  const run = async (start: () => Promise<Reply>, okText: string): Promise<Reply> => {
    if (busyRef.current) return { ok: false };
    busyRef.current = true;
    setBusy(true);
    setMsg(null);
    // Drop any poll already in flight: it was read before this change.
    ctrlRef.current?.abort();
    seqRef.current++;
    const r = await start();
    busyRef.current = false;
    setBusy(false);
    setMsg(r.ok ? { text: okText } : { text: errorRo(r), issues: r.issues });
    // Show the row as the server now has it (new revision) at once: an «Aprobă» before the
    // refresh lands would otherwise send the old revision and fail as «modificată între timp».
    const fresh = r.draft;
    if (fresh) {
      setData((prev) => {
        if (!prev?.drafts) return prev;
        const has = prev.drafts.some((x) => x.id === fresh.id);
        return { ...prev, drafts: has ? prev.drafts.map((x) => (x.id === fresh.id ? fresh : x)) : [fresh, ...prev.drafts] };
      });
    }
    void refresh();
    return r;
  };

  const save = async () => {
    if (!editing) return;
    const r = editing.id
      ? await run(() => call(`/api/ops/campaign-drafts/${editing.id}`, 'PUT', { ...editing.value, revision: editing.revision }), 'Ciornă salvată. Aprob-o ca să pornească.')
      : await run(() => call('/api/ops/campaign-drafts', 'POST', editing.value), 'Ciornă salvată. Aprob-o ca să pornească.');
    if (r.ok) setEditing(null);
  };

  const approve = (d: DraftView) =>
    run(
      () => call(`/api/ops/campaign-drafts/${d.id}/approve`, 'POST', { revision: d.revision }),
      d.startAtMs && d.startAtMs > serverNow ? `Programată pentru ${fmtFestivalTime(d.startAtMs)}. Bugetul e rezervat.` : 'Oferta a pornit. Fanii o văd acum.',
    );
  const cancel = (d: DraftView) => run(() => call(`/api/ops/campaign-drafts/${d.id}/cancel`, 'POST', { revision: d.revision }), 'Oferta a fost anulată. Bugetul rezervat e eliberat.');

  if (data && !data.ok) return <p className="ops-note" role="alert">{errorRo(data, 'Ofertele nu s-au putut încărca. Încearcă din nou.')}</p>;

  return (
    <div className="ops-panel-scroll cd">
      <h2 className="sr-only">Vouchere</h2>
      <p className="ops-lede">Pregătește vouchere înainte de valul de după set. Lansează-le acum sau la o oră. Nu se emite niciun pas până pornește.</p>
      {/* a failing poll after a good load must say so too: the list below may be out of date */}
      {(!data || loadErr) && (
        <p className="ops-note" role={loadErr ? 'alert' : 'status'}>
          {loadErr ?? 'Se încarcă ofertele…'}
        </p>
      )}

      {editing && options ? (
        <section className="cd-card cd-editor">
          <div className="kicker">{editing.id ? 'Modifică voucherele' : 'Vouchere noi'}</div>
          <CampaignDraftEditor key={editing.id ?? 'new'} value={editing.value} onChange={(value) => setEditing({ ...editing, value })} options={options} preview={preview} serverNowMs={serverNow} disabled={busy} />
          <div className="cd-actions">
            <button type="button" className="qr-btn qr-btn-primary" disabled={busy || !isOnline} onClick={() => void save()}>
              Salvează ciorna
            </button>
            <button type="button" className="qr-btn qr-btn-quiet" disabled={busy} onClick={() => setEditing(null)}>
              Renunță
            </button>
          </div>
        </section>
      ) : (
        <button ref={newRef} type="button" className="qr-btn qr-btn-primary" disabled={!options || !isOnline} onClick={() => setEditing({ value: blankDraftInput() })}>
          Vouchere noi
        </button>
      )}

      {msg && (
        <div className="cd-msg" role="status" ref={msgRef} tabIndex={-1} style={{ outline: 'none' }}>
          <p>{msg.text}</p>
          {msg.issues && (
            <ul className="cd-issues">
              {msg.issues.map((i) => (
                <li key={i.code + i.messageRo}>{i.messageRo}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {data?.ok && !editing && open.length === 0 && past.length === 0 && (
        <p className="ops-note">Niciun voucher pregătit. Apasă „Vouchere noi” ca să programezi pentru valul de după set.</p>
      )}
      {open.length > 0 && <div className="kicker cd-head">Ciorne și programate</div>}
      {open.map((d) => (
        <DraftRow
          key={d.id}
          d={d}
          busy={busy || !isOnline}
          onEdit={() => setEditing({ id: d.id, revision: d.revision, value: inputOf(d) })}
          onApprove={() => void approve(d)}
          onCancel={() => void cancel(d)}
        />
      ))}
      {past.length > 0 && <div className="kicker cd-head">Recente</div>}
      {past.map((d) => (
        <DraftRow key={d.id} d={d} busy />
      ))}
    </div>
  );
}

function DraftRow(props: { d: DraftView; busy: boolean; onEdit?: () => void; onApprove?: () => void; onCancel?: () => void }) {
  const { d, busy, onEdit, onApprove, onCancel } = props;
  const editable = d.status === 'draft' || d.status === 'scheduled' || d.status === 'failed';
  const when =
    d.status === 'active'
      ? `până la ${fmtFestivalTime(d.endsAtMs ?? 0)}`
      : d.startAtMs
        ? `${fmtFestivalTime(d.startAtMs)}–${fmtFestivalTime(d.startAtMs + d.durationMin * 60_000)}`
        : `la aprobare · ${d.durationMin} min`;
  return (
    <section className={`cd-card cd-${d.status}`}>
      <div className="cd-top">
        <span className="cd-status">{STATUS_RO[d.status]}</span>
        <span className="cd-when num">{when}</span>
      </div>
      <div className="cd-title">
        {d.terms.targets.map((t) => `${t.quantity} ${t.venueName}`).join(' / ') || 'Fără baruri țintă'}
      </div>
      <p className="cd-sub num">
        {d.terms.benefitRo} · {d.funder} · max {fmtEur(d.terms.maxCostEur, 2)} din {fmtEur(d.budgetEur, 2)}
        {d.live && ` · ${d.live.claimed + d.live.redeemed}/${d.live.cap} luate, ${d.live.redeemed} folosite`}
      </p>
      {d.fanCopyRo && <blockquote className="ops-quote">„{d.fanCopyRo}”</blockquote>}
      {(d.issues ?? (d.status === 'draft' ? d.shapeIssues : [])).length > 0 && (
        <ul className="cd-issues">
          {(d.issues ?? d.shapeIssues).map((i) => (
            <li key={i.code + i.messageRo}>{i.messageRo}</li>
          ))}
        </ul>
      )}
      {editable && onEdit && (
        <div className="cd-actions">
          {d.status === 'draft' && (
            <button type="button" className="qr-btn qr-btn-primary" disabled={busy} onClick={onApprove}>
              {d.startAtMs ? 'Aprobă și programează' : 'Aprobă și lansează'}
            </button>
          )}
          <button type="button" className="qr-btn qr-btn-quiet" disabled={busy} onClick={onEdit}>
            Modifică
          </button>
          <button type="button" className="qr-btn qr-btn-quiet" disabled={busy} onClick={onCancel}>
            Anulează
          </button>
        </div>
      )}
    </section>
  );
}
