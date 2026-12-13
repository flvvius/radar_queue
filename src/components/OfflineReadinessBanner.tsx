import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { listOutboxActions, loadCachedPublicKeyHex, OUTBOX_CHANGED_EVENT } from '@/lib/outbox-db';
import { currentSessionOwner, loadScopedSnapshot } from '@/lib/pass-cache';
import { useFanPrefs } from '@/lib/fan-prefs';
import { countRo } from '@/lib/ro-plural';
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

function formatDataAgeEn(ageSec: number | null): string {
  if (ageSec === null || !Number.isFinite(ageSec)) return 'never synced';
  const s = Math.max(0, Math.floor(ageSec));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h} h ${remM} min ago` : `${h} h ago`;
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
  // Fans pick their language; staff and ops screens stay Romanian.
  const prefs = useFanPrefs();
  const en = surface === 'fan' && prefs.locale === 'en';
  const L = (ro: string, enText: string) => (en ? enText : ro);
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

  const hasLastSync = lastSyncMs != null;
  // Probe IndexedDB readiness signals (snapshot cache, verifier key, outbox queue).
  useEffect(() => {
    let cancelled = false;

    const probeCache = async () => {
      try {
        // the copy radar-client keeps for this session (pass-cache); 'last_snapshot' is legacy and deleted on sync.
        // The caller's lastSyncMs already says it: don't deserialize the whole cached view for nothing (#79).
        if (!hasLastSync) {
          const snap = await loadScopedSnapshot(currentSessionOwner('').ownerKey);
          if (!cancelled && snap.savedAtMs) setIdbSnapshotMs(snap.savedAtMs);
        }
      } catch {
        // IndexedDB unavailable in SSR/tests
      }
      if (surface === 'staff' && keysReady === undefined) {
        try {
          const hex = await loadCachedPublicKeyHex();
          if (!cancelled) setIdbKeysReady(Boolean(hex));
        } catch {
          if (!cancelled) setIdbKeysReady(false);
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
  }, [surface, keysReady, pendingCount, hasLastSync]);

  const effectiveLastSyncMs = lastSyncMs ?? idbSnapshotMs;
  const dataAgeSec =
    effectiveLastSyncMs !== null ? Math.max(0, Math.floor((nowMs - effectiveLastSyncMs) / 1000)) : null;
  const ageText = en ? formatDataAgeEn(dataAgeSec) : formatDataAgeRo(dataAgeSec);

  const swReady = swState === 'active';
  const effectivePending = pendingCount ?? idbPendingCount;
  // null = still reading the phone's key copy: claim neither saved nor missing yet
  const staffKeysOk: boolean | null = keysReady !== undefined ? keysReady : idbKeysReady;

  const status: OfflineReadinessStatus = offline
    ? 'offline'
    : swReady && effectiveLastSyncMs !== null && (surface !== 'staff' || staffKeysOk === true)
      ? 'ready'
      : 'partial';

  const summaryText =
    status === 'offline'
      ? effectiveLastSyncMs !== null
        ? L(`Offline · date salvate ${ageText}`, `Offline · data saved ${ageText}`)
        : L('Offline · fără sincronizare', 'Offline · never synced')
      : status === 'ready'
        ? L(`Pregătit offline · ${ageText}`, `Ready offline · ${ageText}`)
        : L(`Pregătire offline parțială · ${ageText}`, `Partly ready offline · ${ageText}`);

  const offlineSurfaceNote =
    surface === 'fan'
      ? L('Rezervările noi sunt oprite offline', 'New claims are off while offline')
      : surface === 'ops'
        ? 'Aprobările sunt oprite offline'
        : staffKeysOk === null
          ? 'Se verifică cheile salvate…'
          : staffKeysOk
            ? 'Scanările offline se salvează local pentru sincronizare'
            : 'Cheile de verificare lipsesc — conectează-te o dată online';

  const swRow: { text: string; tone: CheckTone } =
    swState === 'active'
      ? { text: L('Activ', 'Active'), tone: 'ok' }
      : swState === 'installing'
        ? { text: L('În instalare', 'Installing'), tone: 'warn' }
        : swState === 'unsupported'
          ? { text: L('Indisponibil', 'Unavailable'), tone: 'warn' }
          : { text: L('Neinstalat', 'Not installed'), tone: 'warn' };

  // Fans just see that data is saved; staff also see it comes from the schedule.
  const fromSchedule = estimatedFromSchedule && surface !== 'fan';
  const localDataRow: { text: string; tone: CheckTone } = fromSchedule
    ? { text: 'Estimat din program', tone: 'warn' }
    : effectiveLastSyncMs !== null
      ? { text: L('Salvat local', 'Saved on phone'), tone: 'ok' }
      : { text: L('Fără copie locală', 'No local copy'), tone: 'bad' };

  const passesKeysRow: { text: string; tone: CheckTone } =
    surface === 'staff'
      ? staffKeysOk === null
        ? { text: 'Se verifică…', tone: 'warn' }
        : staffKeysOk
        ? {
            text:
              typeof cachedPassCount === 'number'
                ? `Chei active · ${countRo(cachedPassCount, 'scanare locală', 'scanări locale')}`
                : 'Chei verificare salvate',
            tone: 'ok',
          }
        : { text: 'Chei verificare lipsă', tone: 'bad' }
      : surface === 'fan'
        ? {
            text:
              typeof cachedPassCount === 'number'
                ? cachedPassCount === 1
                  ? L('1 voucher salvat', '1 voucher saved')
                  : L(countRo(cachedPassCount, 'voucher salvat', 'vouchere salvate'), `${cachedPassCount} vouchers saved`)
                : effectiveLastSyncMs !== null
                  ? L('Cache pregătit', 'Cache ready')
                  : L('0 vouchere salvate', '0 vouchers saved'),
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
              ? L('1 eveniment în așteptare', '1 event waiting')
              : L(countRo(effectivePending, 'eveniment în așteptare', 'evenimente în așteptare'), `${effectivePending} events waiting`),
          tone: 'warn',
        }
      : { text: L('0 · sincronizat', '0 · synced'), tone: 'ok' };

  return (
    <div
      className={`orb${compact ? ' orb--compact' : ''}`}
      data-status={status}
      data-surface={surface}
      role="region"
      aria-label={L('Stare pregătire offline', 'Offline readiness')}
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
            <span className="orb-tag orb-tag--pending num">{surface === 'fan' ? L(`${effectivePending} de trimis`, `${effectivePending} to send`) : `${effectivePending} în coadă`}</span>
          )}
          <span className="orb-chevron" data-open={expanded ? 'true' : 'false'} aria-hidden="true">
            <ChevronDown size={15} />
          </span>
        </span>
      </button>

      {/* Always mounted (empty online): a live region added together with its text is often not read. */}
      <div className={offline ? 'orb-offline-note' : undefined} role="status">
        {offline && <span>{offlineSurfaceNote}</span>}
      </div>

      {expanded && (
        <ul className="orb-checklist" aria-label={L('Listă verificare offline', 'Offline checklist')}>
          <li className="orb-check-row">
            <span className="orb-check-label">{L('Mod offline', 'Offline mode')}</span>
            <span className="orb-check-value">
              <span className="orb-state-glyph" data-tone={swRow.tone} aria-hidden="true">
                {TONE_GLYPH[swRow.tone]}
              </span>
              <span>{swRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">{L('Hartă & program local', 'Map & schedule on phone')}</span>
            <span className="orb-check-value">
              <span className="orb-state-glyph" data-tone={localDataRow.tone} aria-hidden="true">
                {TONE_GLYPH[localDataRow.tone]}
              </span>
              <span>{localDataRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">
              {surface === 'staff' ? 'Chei & scanări salvate' : L('Vouchere / date salvate', 'Vouchers / saved data')}
            </span>
            <span className="orb-check-value">
              <span className="orb-state-glyph" data-tone={passesKeysRow.tone} aria-hidden="true">
                {TONE_GLYPH[passesKeysRow.tone]}
              </span>
              <span>{passesKeysRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">{L('Vârstă date', 'Data age')}</span>
            <span className="orb-check-value num">
              <span className="orb-state-glyph" data-tone={ageRow.tone} aria-hidden="true">
                {TONE_GLYPH[ageRow.tone]}
              </span>
              <span>{ageRow.text}</span>
            </span>
          </li>
          <li className="orb-check-row">
            <span className="orb-check-label">{surface === 'fan' ? L('De trimis', 'Waiting to send') : 'Evenimente în coadă'}</span>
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
