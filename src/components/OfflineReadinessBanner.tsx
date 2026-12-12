import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  listOutboxActions,
  loadCachedPublicKeyHex,
  loadCachedSnapshot,
  OUTBOX_CHANGED_EVENT,
} from '@/lib/outbox-db';
import './offline-readiness.css';

export type OfflineReadinessStatus = 'ready' | 'partial' | 'offline';

export interface OfflineReadinessBannerProps {
  /** 'fan' | 'staff' | 'ops' */
  surface: 'fan' | 'staff' | 'ops';
  /** True when the browser or app is offline (or airplane mode). */
  offline: boolean;
  /** Epoch ms of last live server state received, or null if none. */
  lastSyncMs: number | null;
  /** Number of saved local passes / items cached for offline use. */
  cachedPassCount?: number;
  /** True if verifier keys / scanner bootstrap are cached (for staff). */
  keysReady?: boolean;
  /** Number of pending queued offline events (scans or check-ins). */
  pendingCount?: number;
  /** True when waits are currently estimated from local schedule rather than live server. */
  estimatedFromSchedule?: boolean;
  /** Compact single-line mode for phone screens (default true). */
  compact?: boolean;
}

type SwState = 'active' | 'installing' | 'none' | 'unsupported';
type CheckTone = 'ok' | 'warn' | 'bad';

const STATUS_GLYPH: Record<OfflineReadinessStatus, string> = {
  ready: '●',
  partial: '▲',
  offline: '◆',
};

const TONE_GLYPH: Record<CheckTone, string> = {
  ok: '●',
  warn: '▲',
  bad: '◆',
};

export function formatDataAgeRo(ageSec: number | null): string {
  if (ageSec === null || !Number.isFinite(ageSec)) return 'fără sincronizare';
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 10) return 'chiar acum';
  if (s < 60) return `acum ${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `acum ${m} min`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `acum ${h} h ${remM} min` : `acum ${h} h`;
}

function getInitialSwState(): SwState {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) {
    return 'unsupported';
  }
  return navigator.serviceWorker.controller ? 'active' : 'none';
}

export function OfflineReadinessBanner({
  surface,
  offline,
  lastSyncMs,
  cachedPassCount,
  keysReady,
  pendingCount,
  estimatedFromSchedule = false,
  compact = true,
}: OfflineReadinessBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [swState, setSwState] = useState<SwState>(getInitialSwState);
  const [idbSnapshotMs, setIdbSnapshotMs] = useState<number | null>(null);
  const [idbKeysReady, setIdbKeysReady] = useState<boolean | null>(null);
  const [idbPendingCount, setIdbPendingCount] = useState<number>(0);

  // Tick every 5 seconds while mounted to keep dataAgeSec accurate.
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  // Detect real Service Worker registration / controller state safely.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) {
      setSwState('unsupported');
      return;
    }
    const sw = navigator.serviceWorker;
    let cancelled = false;

    const inspectSw = async () => {
      try {
        const reg = typeof sw.getRegistration === 'function' ? await sw.getRegistration() : undefined;
        if (cancelled) return;
        if (sw.controller || reg?.active) {
          setSwState('active');
        } else if (reg?.installing || reg?.waiting) {
          setSwState('installing');
        } else {
          setSwState('none');
        }
      } catch {
        if (!cancelled) {
          setSwState(sw.controller ? 'active' : 'none');
        }
      }
    };

    void inspectSw();
    const onControllerChange = () => void inspectSw();
    sw.addEventListener?.('controllerchange', onControllerChange);
    return () => {
      cancelled = true;
      sw.removeEventListener?.('controllerchange', onControllerChange);
    };
  }, []);

  // Probe IndexedDB readiness signals (snapshot cache, verifier key, outbox queue).
  useEffect(() => {
    let cancelled = false;

    const probeCache = async () => {
      try {
        const snap = await loadCachedSnapshot();
        if (!cancelled && snap.savedAtMs) setIdbSnapshotMs(snap.savedAtMs);
      } catch {
        // IndexedDB unavailable in SSR/tests
      }
      if (surface === 'staff' && keysReady === undefined) {
        try {
          const hex = await loadCachedPublicKeyHex();
          if (!cancelled) setIdbKeysReady(Boolean(hex));
        } catch {
          // ignore
        }
      }
    };

    const probeOutbox = async () => {
      if (pendingCount !== undefined) return;
      try {
        const items = await listOutboxActions();
        if (!cancelled) setIdbPendingCount(items.length);
      } catch {
        // ignore
      }
    };

    void probeCache();
    void probeOutbox();

    const onOutboxChanged = () => void probeOutbox();
    window.addEventListener(OUTBOX_CHANGED_EVENT, onOutboxChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(OUTBOX_CHANGED_EVENT, onOutboxChanged);
    };
  }, [surface, keysReady, pendingCount]);

  const effectiveLastSyncMs = lastSyncMs ?? idbSnapshotMs;
  const dataAgeSec =
    lastSyncMs !== null ? Math.max(0, Math.floor((nowMs - lastSyncMs) / 1000)) : null;
  const ageText = formatDataAgeRo(dataAgeSec);

  const swReady = swState === 'active';
  const effectivePending = pendingCount ?? idbPendingCount;
  const staffKeysOk = keysReady !== undefined ? keysReady : (idbKeysReady ?? true);

  const status: OfflineReadinessStatus = offline
    ? 'offline'
    : swReady && lastSyncMs !== null && (surface !== 'staff' || keysReady !== false)
      ? 'ready'
      : 'partial';

  const summaryText =
    status === 'offline'
      ? lastSyncMs !== null
        ? `Offline · date de ${ageText}`
        : 'Offline · fără sincronizare'
      : status === 'ready'
        ? `Pregătit offline · ${ageText}`
        : `Pregătire offline parțială · ${ageText}`;

  const offlineSurfaceNote =
    surface === 'fan'
      ? 'Rezervările noi sunt oprite offline'
      : surface === 'ops'
        ? 'Aprobările sunt oprite offline'
        : staffKeysOk
          ? 'Scanările offline se salvează local pentru sincronizare'
          : 'Cheile de verificare lipsesc — conectează-te o dată online';

  const swRow: { text: string; tone: CheckTone } =
    swState === 'active'
      ? { text: 'Activ', tone: 'ok' }
      : swState === 'installing'
        ? { text: 'În instalare', tone: 'warn' }
        : swState === 'unsupported'
          ? { text: 'Indisponibil', tone: 'warn' }
          : { text: 'Neînregistrat', tone: 'warn' };

  // Fans just see that data is saved; staff also see it comes from the schedule.
  const fromSchedule = estimatedFromSchedule && surface !== 'fan';
  const localDataRow: { text: string; tone: CheckTone } = fromSchedule
    ? { text: 'Estimat din program', tone: 'warn' }
    : effectiveLastSyncMs !== null
      ? { text: 'Salvat local', tone: 'ok' }
      : { text: 'Fără copie locală', tone: 'bad' };

  const passesKeysRow: { text: string; tone: CheckTone } =
    surface === 'staff'
      ? staffKeysOk
        ? {
            text:
              typeof cachedPassCount === 'number'
                ? `Chei active · ${cachedPassCount} scanări locale`
                : 'Chei verificare salvate',
            tone: 'ok',
          }
        : { text: 'Chei verificare lipsă', tone: 'bad' }
      : surface === 'fan'
        ? {
            text:
              typeof cachedPassCount === 'number'
                ? cachedPassCount === 1
                  ? '1 permis salvat'
                  : `${cachedPassCount} permise salvate`
                : effectiveLastSyncMs !== null
                  ? 'Cache pregătit'
                  : '0 permise salvate',
            tone: typeof cachedPassCount === 'number' && cachedPassCount > 0 ? 'ok' : effectiveLastSyncMs !== null ? 'ok' : 'warn',
          }
        : {
            text: effectiveLastSyncMs !== null ? 'Stare operațională salvată' : 'Fără snapshot local',
            tone: effectiveLastSyncMs !== null ? 'ok' : 'warn',
          };

  const ageRow: { text: string; tone: CheckTone } = {
    text: fromSchedule ? `${ageText} · estimat` : ageText,
    tone: dataAgeSec === null ? 'bad' : offline || dataAgeSec > 180 ? 'warn' : 'ok',
  };

  const queueRow: { text: string; tone: CheckTone } =
    effectivePending > 0
      ? {
          text:
            effectivePending === 1
              ? '1 eveniment în așteptare'
              : `${effectivePending} evenimente în așteptare`,
          tone: 'warn',
        }
      : { text: '0 · sincronizat', tone: 'ok' };

  return (
    <div
      className={`orb${compact ? ' orb--compact' : ''}`}
      data-status={status}
      data-surface={surface}
      role="region"
      aria-label="Stare pregătire offline"
    >
      <button
        type="button"
        className="orb-bar"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="orb-main">
          <span className="orb-glyph" aria-hidden="true">
            {STATUS_GLYPH[status]}
          </span>
          <span className="orb-summary num">{summaryText}</span>
        </span>
        <span className="orb-tags">
          {fromSchedule && (
            <span className="orb-tag orb-tag--warn">Estimat din program</span>
          )}
          {effectivePending > 0 && (
            <span className="orb-tag orb-tag--pending num">{effectivePending} în coadă</span>
          )}
          <span className="orb-chevron" data-open={expanded ? 'true' : 'false'} aria-hidden="true">
            <ChevronDown size={15} />
          </span>
        </span>
      </button>

      {offline && (
        <div className="orb-offline-note" role="status">
          <span>{offlineSurfaceNote}</span>
        </div>
      )}

      {expanded && (
        <ul className="orb-checklist" aria-label="Listă verificare offline">
          <li className="orb-check-row">
            <span className="orb-check-label">Service Worker</span>
            <span className="orb-check-value">
              <span className="orb-state-glyph" data-tone={swRow.tone} aria-hidden="true">
                {TONE_GLYPH[swRow.tone]}
              </span>
              <span>{swRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">Hartă &amp; program local</span>
            <span className="orb-check-value">
              <span className="orb-state-glyph" data-tone={localDataRow.tone} aria-hidden="true">
                {TONE_GLYPH[localDataRow.tone]}
              </span>
              <span>{localDataRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">
              {surface === 'staff' ? 'Chei & scanări salvate' : 'Permise / date salvate'}
            </span>
            <span className="orb-check-value">
              <span className="orb-state-glyph" data-tone={passesKeysRow.tone} aria-hidden="true">
                {TONE_GLYPH[passesKeysRow.tone]}
              </span>
              <span>{passesKeysRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">Vârstă date</span>
            <span className="orb-check-value num">
              <span className="orb-state-glyph" data-tone={ageRow.tone} aria-hidden="true">
                {TONE_GLYPH[ageRow.tone]}
              </span>
              <span>{ageRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">Evenimente în coadă</span>
            <span className="orb-check-value num">
              <span className="orb-state-glyph" data-tone={queueRow.tone} aria-hidden="true">
                {TONE_GLYPH[queueRow.tone]}
              </span>
              <span>{queueRow.text}</span>
            </span>
          </li>
        </ul>
      )}
    </div>
  );
}

export default OfflineReadinessBanner;
