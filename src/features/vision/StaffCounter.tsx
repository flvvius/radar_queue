import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  CircleCheck,
  CircleX,
  Clock,
  RefreshCw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
  WifiOff,
  X,
} from 'lucide-react';
import { manualObservation, VISION_DEFAULTS, type QueueCountObservation } from './count-core';
import { outboxHeld } from '@/lib/scanner-sync';
import './staff-counter.css';
import { countRo } from '@/lib/ro-plural';

const VisionCounter = lazy(() => import('./VisionCounter'));

export interface StaffCounterProps {
  venueId: string;
  venueName: string;
  sourceId: string;
  offline: boolean;
  airplane: boolean;
  onClose?: () => void;
}

type CounterStatus = 'idle' | 'pending' | 'sending' | 'applied' | 'weak' | 'rejected';

interface BatchResultItem {
  status?: string;
  reason?: string;
  seq?: number;
}

interface BatchResponse {
  cursor?: number;
  results?: BatchResultItem[];
  error?: string;
}

interface DeliveryFeedback {
  status: Exclude<CounterStatus, 'idle'>;
  obs: QueueCountObservation;
  message: string;
  atMs: number;
}

const MAX_MANUAL_COUNT = 400; // same cap as server QUEUE_COUNT_MAX

function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_MANUAL_COUNT, Math.round(n)));
}

function formatPersons(n: number): string {
  return countRo(n, 'persoană', 'persoane');
}

function formatClock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((v) => String(v).padStart(2, '0')).join(':');
}

/** Build a strictly anonymous aggregate observation; never carries frames, blobs, or boxes. */
function sanitizeObservation(obs: QueueCountObservation, venueId: string, nowMs: number): QueueCountObservation {
  const staleCamera = obs.kind === 'camera_count' && nowMs - obs.observedAt > VISION_DEFAULTS.maxSampleAgeMs;
  return {
    sourceId: obs.sourceId,
    eventId: obs.eventId,
    venueId,
    kind: obs.kind === 'manual_count' ? 'manual_count' : 'camera_count',
    observedAt: obs.observedAt,
    value: Math.max(0, Math.round(obs.value)),
    quality: obs.quality === 'good' && !staleCamera ? 'good' : 'weak',
  };
}

function statusPillInfo(status: CounterStatus): { cls: string; label: string } {
  switch (status) {
    case 'applied':
      return { cls: 'sc-pill is-applied', label: 'Aplicat' };
    case 'weak':
      return { cls: 'sc-pill is-weak', label: 'Slab' };
    case 'pending':
      return { cls: 'sc-pill is-pending', label: 'În așteptare' };
    case 'sending':
      return { cls: 'sc-pill is-pending', label: 'Se trimite…' };
    case 'rejected':
      return { cls: 'sc-pill is-rejected', label: 'Respins' };
    default:
      return { cls: 'sc-pill is-idle', label: 'Neaplicat' };
  }
}

function StatusIcon({ status }: { status: CounterStatus }) {
  const p = { size: 13, strokeWidth: 2.5, 'aria-hidden': true } as const;
  if (status === 'applied') return <CircleCheck {...p} />;
  if (status === 'weak') return <TriangleAlert {...p} />;
  if (status === 'rejected') return <CircleX {...p} />;
  if (status === 'sending') return <RefreshCw {...p} className="animate-spin" />;
  return <Clock {...p} />;
}

export function StaffCounter({ venueId, venueName, sourceId, offline, airplane, onClose }: StaffCounterProps) {
  const consentId = useId();
  const manualId = useId();

  const [approved, setApproved] = useState(false);
  const [showDetector, setShowDetector] = useState(true);
  const [staged, setStaged] = useState<QueueCountObservation | null>(null);
  const [pendingRetry, setPendingRetry] = useState<QueueCountObservation | null>(null);
  const [feedback, setFeedback] = useState<DeliveryFeedback | null>(null);
  const [sending, setSending] = useState(false);
  const [manualCount, setManualCount] = useState(10);
  // Text being typed; null shows the count. Lets backspace leave the box empty while editing.
  const [manualDraft, setManualDraft] = useState<string | null>(null);
  useEffect(() => {
    setManualDraft((d) => (d !== null && d.trim() !== '' && clampCount(Number(d)) === manualCount ? d : null));
  }, [manualCount]);

  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  // Reset local state and abort in-flight requests if the selected bar changes while mounted.
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setApproved(false);
    setStaged(null);
    setPendingRetry(null);
    setFeedback(null);
    setSending(false);
  }, [venueId]);

  const held = airplane || outboxHeld();
  const isOffline = offline || held;

  const handleVisionObservation = useCallback(
    (obs: QueueCountObservation) => {
      if (obs.venueId !== venueId) return;
      // Never auto-send: keep locally staged until staff approves and explicitly submits.
      setStaged(sanitizeObservation(obs, venueId, Date.now()));
    },
    [venueId],
  );

  const submitObservation = useCallback(
    async (rawObs: QueueCountObservation) => {
      if (sending) return;
      const nowMs = Date.now();
      const payload = sanitizeObservation(rawObs, venueId, nowMs);

      if (!approved) {
        setFeedback({
          status: 'pending',
          obs: payload,
          message: 'Bifează aprobarea pentru cifre anonime înainte de trimitere. Nimic nu a fost trimis.',
          atMs: nowMs,
        });
        return;
      }

      // The server applies every reading live, so a weak camera reading stays on the phone.
      if (payload.kind === 'camera_count' && payload.quality === 'weak') {
        setFeedback({
          status: 'weak',
          obs: payload,
          message: 'Semnal slab: cifra NU a fost trimisă. Calibrează camera sau trimite numărul din modul manual.',
          atMs: nowMs,
        });
        return;
      }

      if (offline || airplane || outboxHeld()) {
        setPendingRetry(payload);
        setFeedback({
          status: 'pending',
          obs: payload,
          message:
            airplane || outboxHeld()
              ? 'Mod avion activ: cifra NU a fost trimisă. Rămâne în așteptare până oprești Mod avion.'
              : 'Fără semnal / server offline: cifra NU a fost trimisă. Rămâne în așteptare până revine conexiunea.',
          atMs: nowMs,
        });
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setSending(true);
      setFeedback({
        status: 'sending',
        obs: payload,
        message: `Se trimite cifra anonimă (${formatPersons(payload.value)}) pentru ${venueName}…`,
        atMs: nowMs,
      });

      let res: Response;
      let data: BatchResponse | null = null;
      try {
        res = await fetch('/api/v1/observations/batch', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ observations: [payload] }),
          signal: controller.signal,
        });
        data = (await res.json().catch(() => null)) as BatchResponse | null;
      } catch {
        if (controller.signal.aborted || !mountedRef.current) return;
        setSending(false);
        setPendingRetry(payload);
        setFeedback({
          status: 'pending',
          obs: payload,
          message: 'Fără răspuns de la server. Cifra NU a fost aplicată și rămâne în așteptare.',
          atMs: Date.now(),
        });
        return;
      }

      if (controller.signal.aborted || !mountedRef.current) return;
      setSending(false);

      if (!res.ok) {
        const err = data?.error ?? `HTTP_${res.status}`;
        if (res.status >= 500 || res.status === 408 || res.status === 429) {
          setPendingRetry(payload);
          setFeedback({
            status: 'pending',
            obs: payload,
            message: `Server indisponibil (${err}). Cifra NU a fost aplicată și rămâne în așteptare.`,
            atMs: Date.now(),
          });
          return;
        }
        setPendingRetry(null);
        const msg =
          res.status === 401
            ? 'Sesiunea de staff a expirat. Autentifică-te din nou — cifra NU a fost aplicată.'
            : res.status === 403
              ? 'Sesiunea curentă nu are permisiune pentru acest loc. Cifra NU a fost aplicată.'
              : res.status === 404 || res.status === 405 || res.status === 501
                ? `Ruta /api/v1/observations/batch nu este conectată încă (HTTP ${res.status}). Cifra NU a fost aplicată.`
                : `Serverul a respins cifra (${err}). Cifra NU a fost aplicată.`;
        setFeedback({ status: 'rejected', obs: payload, message: msg, atMs: Date.now() });
        return;
      }

      const item = Array.isArray(data?.results) ? data.results[0] : undefined;
      if (!item || typeof item.status !== 'string') {
        setPendingRetry(null);
        setFeedback({
          status: 'rejected',
          obs: payload,
          message: 'Răspuns invalid de la server. Cifra NU a fost confirmată ca aplicată.',
          atMs: Date.now(),
        });
        return;
      }

      if (item.status === 'accepted' || item.status === 'duplicate') {
        setPendingRetry(null);
        setStaged((cur) => (cur?.eventId === payload.eventId ? null : cur));
        const cursorText = typeof data?.cursor === 'number' ? ` · cursor #${data.cursor}` : '';
        const dupText = item.status === 'duplicate' ? ' (duplicat confirmat)' : '';
        if (payload.quality === 'weak') {
          setFeedback({
            status: 'weak',
            obs: payload,
            message: `Înregistrat ca semnal slab${dupText}${cursorText}. NU este aplicat ca estimare fiabilă — calibrează camera sau trimite manual.`,
            atMs: Date.now(),
          });
        } else {
          setFeedback({
            status: 'applied',
            obs: payload,
            message: `${item.status === 'duplicate' ? 'Deja aplicat' : 'Aplicat'} la ${venueName}: ${formatPersons(payload.value)}${dupText}${cursorText}.`,
            atMs: Date.now(),
          });
        }
        return;
      }

      setPendingRetry(null);
      const reason = item.reason ? ` (${item.reason})` : '';
      const rejectMsg =
        item.status === 'forbidden'
          ? `Acces refuzat pentru ${venueName}${reason}. Cifra NU a fost aplicată.`
          : item.status === 'conflict'
            ? `Conflict de identificator${reason}. Generează o cifră nouă — nu a fost aplicată.`
            : `Respins de server: ${item.status}${reason}. Cifra NU a fost aplicată.`;
      setFeedback({ status: 'rejected', obs: payload, message: rejectMsg, atMs: Date.now() });
    },
    [sending, venueId, venueName, approved, offline, airplane],
  );

  const handleSubmitManual = () => {
    const obs = manualObservation({ sourceId, venueId }, clampCount(manualCount), Date.now());
    void submitObservation(obs);
  };

  // Re-render when a good camera reading ages past the limit, so it turns «Slab» on screen.
  const [, setAgeTick] = useState(0);
  useEffect(() => {
    if (!staged || staged.kind !== 'camera_count' || staged.quality === 'weak') return;
    const left = staged.observedAt + VISION_DEFAULTS.maxSampleAgeMs - Date.now();
    const t = window.setTimeout(() => setAgeTick((n) => n + 1), Math.max(0, left) + 50);
    return () => window.clearTimeout(t);
  }, [staged]);

  const stagedQualityWeak =
    staged !== null &&
    (staged.quality === 'weak' || (staged.kind === 'camera_count' && Date.now() - staged.observedAt > VISION_DEFAULTS.maxSampleAgeMs));

  const headerStatus: CounterStatus = feedback
    ? feedback.status
    : staged
      ? stagedQualityWeak
        ? 'weak'
        : 'pending'
      : 'idle';
  const headerPill = statusPillInfo(headerStatus);

  return (
    <div className="sc-panel" aria-label={`Numărător coadă pentru ${venueName}`}>
      <div className="sc-top">
        <div className="sc-top-text">
          <h3 className="sc-title">Stație numărare · {venueName}</h3>
          <p className="sc-sub">Opțional · cameră locală pe telefon sau numărare manuală</p>
        </div>
        <span className={headerPill.cls} role="status" aria-live="polite">
          <StatusIcon status={headerStatus} />
          {headerPill.label}
        </span>
      </div>

      {/* 1. Local-only privacy + explicit approval */}
      <div className="sc-box" role="note">
        <div className="sc-box-head">
          <span className="sc-kicker">
            <ShieldCheck size={16} color="var(--clear)" aria-hidden />
            Procesare 100% locală · fără imagini trimise
          </span>
        </div>
        <p className="sc-note">
          Fluxul video, clipurile și chenarele rămân doar pe acest telefon. Spre Ops pot pleca doar cifre anonime de coadă (loc, număr,
          calitate, oră), exclusiv după aprobarea și confirmarea ta.
        </p>
        <label htmlFor={consentId} className="sc-consent">
          <input
            id={consentId}
            type="checkbox"
            checked={approved}
            onChange={(e) => setApproved(e.target.checked)}
          />
          <span className="sc-consent-text">Aprob trimiterea cifrelor anonime de coadă pentru {venueName}</span>
        </label>
      </div>

      {/* Offline / airplane hold notice */}
      {isOffline && (
        <div className="sc-box is-warn" role="status">
          <span className="sc-kicker" style={{ color: 'var(--build)' }}>
            <WifiOff size={15} aria-hidden />
            {held ? 'Mod avion activ · trimitere oprită' : 'Offline · fără conexiune la server'}
          </span>
          <p className="sc-note">
            {held
              ? 'Cifrele aprobate rămân în așteptare pe telefon și nu se trimit cât timp Mod avion este pornit.'
              : 'Nu se pot aplica cifre pe server fără semnal. Cifra rămâne în așteptare până revine conexiunea.'}
          </p>
        </div>
      )}

      {/* 2. Latest delivery status (applied / weak / pending / rejected) */}
      {feedback && (
        <div
          className={`sc-box ${
            feedback.status === 'applied'
              ? 'is-ok'
              : feedback.status === 'rejected'
                ? 'is-err'
                : feedback.status === 'weak'
                  ? 'is-warn'
                  : ''
          }`}
          role={feedback.status === 'rejected' ? 'alert' : 'status'}
          aria-live="polite"
        >
          <div className="sc-box-head">
            <span className={statusPillInfo(feedback.status).cls}>
              <StatusIcon status={feedback.status} />
              {statusPillInfo(feedback.status).label}
            </span>
            <span className="sc-meta">
              {feedback.obs.kind === 'manual_count' ? 'Manual' : 'Cameră'} · {formatClock(feedback.atMs)}
            </span>
          </div>
          <p className="sc-note">{feedback.message}</p>
          {pendingRetry && !isOffline && (
            <div className="sc-actions">
              <button
                type="button"
                className="sc-btn sc-btn-primary sc-btn-sm"
                disabled={sending || !approved}
                onClick={() => void submitObservation(pendingRetry)}
              >
                <RefreshCw size={14} aria-hidden />
                Trimite cifra din așteptare ({formatPersons(pendingRetry.value)})
              </button>
              <button
                type="button"
                className="sc-btn sc-btn-quiet sc-btn-sm"
                onClick={() => setPendingRetry(null)}
              >
                Renunță
              </button>
            </div>
          )}
        </div>
      )}

      {/* 3. Local camera / clip detector (VisionCounter) */}
      <div className="sc-detector-wrap">
        <div className="sc-box-head">
          <span className="sc-kicker">
            <Camera size={15} aria-hidden />
            Detector local (cameră / clip)
          </span>
          <div className="sc-actions">
            <button
              type="button"
              className="sc-btn sc-btn-quiet sc-btn-sm"
              onClick={() => setShowDetector((v) => !v)}
            >
              {showDetector ? <CameraOff size={14} aria-hidden /> : <Camera size={14} aria-hidden />}
              {showDetector ? 'Oprește detectorul' : 'Deschide detectorul'}
            </button>
            {onClose && (
              <button type="button" className="sc-btn sc-btn-quiet sc-btn-sm" onClick={onClose}>
                <X size={14} aria-hidden />
                Închide
              </button>
            )}
          </div>
        </div>

        {showDetector ? (
          <>
            <p className="sc-meta">
              Pornește camera sau un clip de test mai jos. Când camera merge, introdu un număr real la „Calibrează” ca semnalul să treacă
              din Slab în Bun. Nimic nu se trimite fără apăsarea butonului de trimitere.
            </p>
            <Suspense fallback={<div className="sc-loading">Se încarcă detectorul local…</div>}>
              <VisionCounter key={venueId} venueId={venueId} sourceId={sourceId} onObservation={handleVisionObservation} />
            </Suspense>
          </>
        ) : (
          <p className="sc-meta">Detectorul video este oprit și camera este eliberată. Poți folosi numărarea manuală de mai jos.</p>
        )}

        {/* Staged reading from VisionCounter awaiting explicit staff send */}
        {staged && (
          <div className={`sc-box ${stagedQualityWeak ? 'is-warn' : ''}`}>
            <div className="sc-box-head">
              <span className="sc-kicker">Citire pregătită ({staged.kind === 'manual_count' ? 'manual' : 'cameră'})</span>
              <div className="sc-badges">
                {stagedQualityWeak && (
                  <span className="sc-pill is-weak">
                    <TriangleAlert size={12} aria-hidden />
                    Slab
                  </span>
                )}
                <span className="sc-pill is-pending">
                  <Clock size={12} aria-hidden />
                  În așteptare
                </span>
              </div>
            </div>
            <div className="sc-reading">
              <div>
                <span className="sc-reading-val">{staged.value}</span>
                <span className="sc-reading-unit">{staged.value === 1 ? 'persoană' : 'persoane'}</span>
              </div>
              <span className="sc-meta">Măsurat la {formatClock(staged.observedAt)}</span>
            </div>
            {stagedQualityWeak ? (
              <p className="sc-note">
                Calitate slabă (cameră necalibrată, eroare mare sau eșantion vechi). Nu se trimite: calibrează camera sau copiază cifra
                în modul manual de mai jos.
              </p>
            ) : (
              <p className="sc-note">Calitate bună · gata de trimis către Ops după aprobarea ta.</p>
            )}
            <div className="sc-actions">
              <button
                type="button"
                className={`sc-btn ${stagedQualityWeak ? 'sc-btn-warn' : 'sc-btn-primary'}`}
                disabled={sending || !approved || stagedQualityWeak}
                onClick={() => void submitObservation(staged)}
              >
                <Send size={15} aria-hidden />
                {stagedQualityWeak
                  ? `Semnal slab · nu se trimite (${staged.value} pers.)`
                  : `Trimite cifra aprobată (${staged.value} pers.)`}
              </button>
              <button
                type="button"
                className="sc-btn sc-btn-quiet"
                onClick={() => setManualCount(clampCount(staged.value))}
              >
                Copiază în manual
              </button>
            </div>
            {!approved && <p className="sc-meta">Bifează aprobarea de mai sus pentru a activa trimiterea.</p>}
          </div>
        )}
      </div>

      {/* 4. Manual fallback (always available, no camera needed) */}
      <div className="sc-box">
        <div className="sc-box-head">
          <label htmlFor={manualId} className="sc-kicker">
            <SlidersHorizontal size={15} aria-hidden />
            Fallback manual (fără cameră)
          </label>
          <span className="sc-meta">Calitate bună · direct de la fața locului</span>
        </div>
        <p className="sc-meta">Funcționează și dacă camera e oprită, refuzată sau detectorul nu se încarcă.</p>
        <div className="sc-stepper">
          <button
            type="button"
            className="sc-step-btn"
            aria-label="Scade 5 persoane"
            onClick={() => setManualCount((c) => clampCount(c - 5))}
          >
            −5
          </button>
          <button
            type="button"
            className="sc-step-btn"
            aria-label="Scade 1 persoană"
            onClick={() => setManualCount((c) => clampCount(c - 1))}
          >
            −1
          </button>
          <input
            id={manualId}
            className="sc-num-input"
            type="number"
            min={0}
            max={MAX_MANUAL_COUNT}
            inputMode="numeric"
            value={manualDraft ?? manualCount}
            onChange={(e) => {
              const text = e.target.value;
              setManualDraft(text);
              if (text.trim() !== '' && !Number.isNaN(Number(text))) setManualCount(clampCount(Number(text)));
            }}
            onBlur={() => setManualDraft(null)}
            aria-label={`Număr manual de persoane în coadă la ${venueName}`}
          />
          <button
            type="button"
            className="sc-step-btn"
            aria-label="Adaugă 1 persoană"
            onClick={() => setManualCount((c) => clampCount(c + 1))}
          >
            +1
          </button>
          <button
            type="button"
            className="sc-step-btn"
            aria-label="Adaugă 5 persoane"
            onClick={() => setManualCount((c) => clampCount(c + 5))}
          >
            +5
          </button>
        </div>
        <div className="sc-actions">
          <button
            type="button"
            className="sc-btn sc-btn-primary"
            disabled={sending || !approved}
            onClick={handleSubmitManual}
          >
            <Send size={15} aria-hidden />
            {isOffline
              ? `Salvează în așteptare (${manualCount} pers.)`
              : `Trimite număr manual (${manualCount} pers.)`}
          </button>
        </div>
        {!approved && <p className="sc-meta">Bifează aprobarea pentru cifre anonime de mai sus ca să poți trimite.</p>}
      </div>
    </div>
  );
}

export default StaffCounter;
