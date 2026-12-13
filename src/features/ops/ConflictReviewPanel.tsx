import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, RefreshCw, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { fmtInt } from './ops-format';
import { timeoutSignal } from '@/lib/timeout-signal';
import './conflict-review.css';

export interface ConflictReviewPanelProps {
  refreshTick?: number;
}

interface ScanConflictItem {
  id: string;
  voucherId: string;
  shortCode: string;
  venueId: string;
  originalScannerId: string;
  originalScannedAtMs: number;
  conflictingScannerId: string;
  conflictingScannedAtMs: number;
  eventId: string;
  status: 'pending_review' | 'resolved';
  resolution?: 'keep_original' | 'void_duplicate' | null;
  resolvedAtMs?: number | null;
}

type ConflictResolution = 'keep_original' | 'void_duplicate';

function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('ro-RO', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Europe/Bucharest',
  });
}

function unwrapConflicts(payload: unknown): ScanConflictItem[] | null {
  if (Array.isArray(payload)) return payload as ScanConflictItem[];
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if (Array.isArray(obj.conflicts)) return obj.conflicts as ScanConflictItem[];
  if (Array.isArray(obj.items)) return obj.items as ScanConflictItem[];
  return null;
}

function resolutionLabel(res: ScanConflictItem['resolution']): string {
  if (res === 'keep_original') return 'Prima scanare confirmată';
  if (res === 'void_duplicate') return 'Dublură anulată';
  return 'Rezolvat';
}

export function ConflictReviewPanel({ refreshTick }: ConflictReviewPanelProps) {
  const [conflicts, setConflicts] = useState<ScanConflictItem[] | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  // voiding a scan cannot be undone: the first press arms it for 4 s
  const [armedVoid, setArmedVoid] = useState<string | null>(null);
  useEffect(() => {
    if (!armedVoid) return;
    const t = window.setTimeout(() => setArmedVoid(null), 4000);
    return () => window.clearTimeout(t);
  }, [armedVoid]);
  const [error, setError] = useState<string | null>(null);
  /** A failed resolve; kept apart so the list reload that follows doesn't wipe it. */
  const [resolveError, setResolveError] = useState<string | null>(null);

  const loadSeq = useRef(0);
  const loadCtrl = useRef<AbortController | null>(null);
  const loadConflicts = useCallback(async () => {
    const my = ++loadSeq.current; // an older load landing after a resolve must not bring the row back
    loadCtrl.current?.abort(); // and it stops downloading
    const ctrl = new AbortController();
    loadCtrl.current = ctrl;
    setLoading(true);
    try {
      const res = await fetch('/api/ops/scan-conflicts', {
        credentials: 'include',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      const data = (await res.json().catch(() => null)) as
        | (Record<string, unknown> & { ok?: boolean; error?: string })
        | ScanConflictItem[]
        | null;
      if (!res.ok || (data && !Array.isArray(data) && data.ok === false)) {
        throw new Error(
          res.status === 401 || res.status === 403
            ? 'Sesiunea de ops a expirat. Intră din nou.'
            : 'Nu am putut încărca conflictele de scanare.',
        );
      }
      const list = unwrapConflicts(data);
      if (!list) {
        throw new Error('Răspuns invalid pentru conflictele de scanare.');
      }
      if (my !== loadSeq.current) return;
      setConflicts(list);
      setError(null);
    } catch (err) {
      if (my !== loadSeq.current) return;
      setError(
        err instanceof Error ? err.message : 'Nu am putut încărca conflictele de scanare.',
      );
    } finally {
      if (my === loadSeq.current) setLoading(false);
    }
  }, []);

  // A hidden tab skips the parent's refresh ticks and reads once when it is shown again.
  const missedTick = useRef(false);
  useEffect(() => {
    if (document.hidden && conflicts) {
      missedTick.current = true;
      return;
    }
    void loadConflicts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadConflicts, refreshTick]);
  useEffect(() => {
    const onVis = () => {
      if (document.hidden || !missedTick.current) return;
      missedTick.current = false;
      void loadConflicts();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      loadSeq.current++;
      loadCtrl.current?.abort();
    };
  }, [loadConflicts]);

  // Synchronous lock: two fast taps can both see resolvingId === null before React re-renders.
  const resolvingRef = useRef(false);
  const handleResolve = async (item: ScanConflictItem, resolution: ConflictResolution) => {
    if (resolvingId || resolvingRef.current) return;
    resolvingRef.current = true;
    // A poll already in flight was read before this decision.
    loadSeq.current++;
    loadCtrl.current?.abort();
    setResolvingId(item.id);
    setResolveError(null);
    try {
      const res = await fetch(
        `/api/ops/scan-conflicts/${encodeURIComponent(item.id)}/resolve`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution }),
          signal: timeoutSignal(15_000),
        },
      );
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok || data?.ok === false) {
        throw new Error(
          res.status === 404
            ? 'Conflictul a fost deja rezolvat (poate din alt tab). Lista s-a actualizat.'
            : res.status === 401 || res.status === 403
              ? 'Sesiunea de ops a expirat. Intră din nou.'
              : 'Nu am putut salva decizia. Încearcă din nou.',
        );
      }
      await loadConflicts();
    } catch (err) {
      // Our own messages are plain Errors; a dropped or timed-out request is not, and its text is the browser's English.
      setResolveError(
        err instanceof Error && err.name === 'Error' && !(err instanceof TypeError)
          ? err.message
          : 'Serverul nu a răspuns. Lista s-a reîncărcat: verifică dacă decizia a ajuns.',
      );
      void loadConflicts();
    } finally {
      resolvingRef.current = false;
      setResolvingId(null);
    }
  };

  const pendingCount = conflicts
    ? conflicts.filter((c) => c.status === 'pending_review').length
    : 0;

  return (
    <section className="crv" aria-label="Revizuire conflicte de scanare">
      <div className="crv-head">
        <div className="crv-head-left">
          <h3 className="ops-h3 text-display">Conflicte de scanare</h3>
          {conflicts !== null && (
            <span className={`crv-count ${pendingCount === 0 ? 'is-clear' : ''}`}>
              {pendingCount === 0
                ? '● 0 de revizuit'
                : `▲ ${fmtInt(pendingCount)} de revizuit`}
            </span>
          )}
        </div>

        <button
          type="button"
          className="qr-btn qr-btn-quiet crv-btn"
          disabled={loading || resolvingId !== null}
          onClick={() => void loadConflicts()}
          aria-label="Reîncarcă lista de conflicte"
        >
          <RefreshCw
            size="1em"
            strokeWidth={2.2}
            className={loading ? 'crv-spin' : undefined}
            aria-hidden="true"
          />
          Reîncarcă
        </button>
      </div>

      {(resolveError ?? error) && (
        <div className="crv-error" role="alert">
          <TriangleAlert size={16} strokeWidth={2.2} aria-hidden="true" />
          <span>{resolveError ?? error}</span>
        </div>
      )}

      {conflicts === null && loading ? (
        <div className="crv-empty-row">Se verifică conflictele de scanare…</div>
      ) : conflicts === null ? (
        // Never loaded: don't claim "no conflicts" when we simply don't know.
        <div className="crv-empty-row">Lista de conflicte nu s-a putut încărca încă.</div>
      ) : conflicts.length === 0 ? (
        <div className="crv-empty-row" role="status">
          <ShieldCheck size={18} strokeWidth={2.2} className="crv-empty-icon" aria-hidden="true" />
          <span>
            Niciun conflict de scanare în așteptare — bugetul sponsorului este protejat.
          </span>
        </div>
      ) : (
        <div className="crv-list">
          {conflicts.map((item) => {
            const isPending = item.status === 'pending_review';
            const isBusy = resolvingId === item.id;
            const venueName = VENUE_BY_ID[item.venueId]?.shortName;

            return (
              <article
                key={item.id}
                className={`crv-card ${isPending ? 'is-pending' : ''}`}
              >
                <div className="crv-card-top">
                  <div className="crv-ident">
                    <span className="crv-shortcode">{item.shortCode}</span>
                    <span className="crv-venue">{venueName ?? 'Bar necunoscut'}</span>
                  </div>

                  <span className={`crv-pill ${isPending ? 'is-pending' : 'is-resolved'}`}>
                    {isPending ? '▲ De revizuit' : '● Rezolvat'}
                  </span>
                </div>

                <div className="crv-scanners">
                  <div className="crv-scan-box">
                    <div className="crv-scan-role">Scanare originală</div>
                    <div className="crv-scan-id" title={item.originalScannerId}>
                      {item.originalScannerId}
                    </div>
                    <div className="crv-scan-time">
                      {formatTimestamp(item.originalScannedAtMs)}
                    </div>
                  </div>

                  <div className="crv-scan-box is-conflict">
                    <div className="crv-scan-role">Scanare în conflict</div>
                    <div className="crv-scan-id" title={item.conflictingScannerId}>
                      {item.conflictingScannerId}
                    </div>
                    <div className="crv-scan-time">
                      {formatTimestamp(item.conflictingScannedAtMs)}
                    </div>
                  </div>
                </div>

                {isPending ? (
                  <div className="crv-actions">
                    <button
                      type="button"
                      className="qr-btn qr-btn-primary crv-btn"
                      disabled={resolvingId !== null}
                      onClick={() => void handleResolve(item, 'keep_original')}
                    >
                      <Check size="1em" strokeWidth={2.4} aria-hidden="true" />
                      {isBusy ? 'Se salvează…' : 'Confirmă prima scanare'}
                    </button>
                    <button
                      type="button"
                      className="qr-btn crv-btn crv-btn-void"
                      disabled={resolvingId !== null}
                      onClick={() => {
                        if (armedVoid !== item.id) return setArmedVoid(item.id);
                        setArmedVoid(null);
                        void handleResolve(item, 'void_duplicate');
                      }}
                    >
                      <X size="1em" strokeWidth={2.4} aria-hidden="true" />
                      {armedVoid === item.id ? 'Confirmă anularea' : 'Anulează dublura'}
                    </button>
                  </div>
                ) : (
                  <div className="crv-resolution">
                    Decizie: <b>{resolutionLabel(item.resolution)}</b>
                    {item.resolvedAtMs ? ` · ${formatTimestamp(item.resolvedAtMs)}` : ''}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export default ConflictReviewPanel;
