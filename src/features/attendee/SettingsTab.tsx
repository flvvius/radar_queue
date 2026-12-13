import { useRef, useState, type ReactNode } from 'react';
import { DemoTape } from '@/components/DemoTape';
import { setDistanceUnit, setFanLocale, useFanPrefs, type DistanceUnit, type FanLocale } from '@/lib/fan-prefs';
import { setSimBadSignal, useSimBadSignal } from './sim-signal';
import { clearPack, downloadPack, PACK_BUDGET_BYTES, setLandmarkLight, useLandmarkLight, useLandmarkPack, verifyPack } from './junction-pack';
import type { ConditionChoice } from './junction-landmarks';
import './settings-tab.css';

/**
 * Setări (#25): the fan's personal preferences in one place. Theme reuses the
 * radar client's toggle; language and distance use the shared fan-prefs store (#24).
 * Every choice applies at once and is restored after a reload (localStorage).
 */
export function SettingsTab({
  theme,
  onToggleTheme,
  offlineStatus,
}: {
  theme: 'night' | 'paper';
  onToggleTheme: () => void;
  /** The offline-readiness panel (#60): lives here, not on the main tabs. */
  offlineStatus?: ReactNode;
}) {
  const t = useFanPrefs();
  const simBad = useSimBadSignal();
  const pack = useLandmarkPack();
  const light = useLandmarkLight();
  // Download / Verify / Clear disable themselves while busy, so focus would drop to
  // the page; after the action, put it back on Download and read the result out.
  const dlRef = useRef<HTMLButtonElement>(null);
  const [packActed, setPackActed] = useState(false);
  const runPack = (action: () => Promise<unknown>) => {
    setPackActed(true);
    // rAF: let the new status render first, so Download is enabled again.
    void action().finally(() =>
      requestAnimationFrame(() => {
        const el = document.activeElement;
        if (!el || el === document.body || (el instanceof HTMLButtonElement && el.disabled)) dlRef.current?.focus();
      }),
    );
  };
  // 2 MB, not «2048 KB»; Romanian takes a decimal comma.
  const kb = (b: number) => {
    if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    const mb = Math.round((b / (1024 * 1024)) * 10) / 10;
    return `${t.locale === 'ro' ? String(mb).replace('.', ',') : mb} MB`;
  };
  const packLabel =
    pack.status === 'ready'
      ? t.L(`Gata offline · ${kb(pack.bytes)}`, `Ready offline · ${kb(pack.bytes)}`)
      : pack.status === 'downloading'
        ? t.L(`Se descarcă ${pack.done}/${pack.total || '…'}`, `Downloading ${pack.done}/${pack.total || '…'}`)
        : pack.status === 'checking'
          ? t.L('Se verifică…', 'Checking…')
          : pack.status === 'unsupported'
            ? t.L('Indisponibil pe acest telefon', 'Not available on this phone')
            : pack.status === 'error'
              ? t.L('Descărcare eșuată', 'Download failed')
              : t.L('Nedescărcate', 'Not downloaded');

  return (
    <div className="no-scrollbar qa-scroll st-root">
      <h1 className="text-title" style={{ margin: '0 0 4px', color: 'var(--ink)' }}>
        {t.L('Setări', 'Settings')}
      </h1>
      <p className="st-lede">{t.L('Se aplică imediat și rămân salvate pe acest telefon.', 'Applied right away and kept on this phone.')}</p>

      <Row id="st-theme" title={t.L('Temă', 'Theme')}>
        <Seg<'paper' | 'night'>
          labelledBy="st-theme"
          value={theme}
          onChange={(v) => v !== theme && onToggleTheme()}
          options={[
            ['paper', t.L('Zi', 'Day')],
            ['night', t.L('Noapte', 'Night')],
          ]}
        />
      </Row>

      <Row id="st-lang" title={t.L('Limbă', 'Language')}>
        <Seg<FanLocale>
          labelledBy="st-lang"
          value={t.locale}
          onChange={setFanLocale}
          options={[
            ['ro', 'Română'],
            ['en', 'English'],
          ]}
        />
      </Row>

      <Row id="st-units" title={t.L('Distanțe', 'Distances')}>
        <Seg<DistanceUnit>
          labelledBy="st-units"
          value={t.units}
          onChange={setDistanceUnit}
          options={[
            ['metric', t.L('Metri (m, km)', 'Metres (m, km)')],
            ['imperial', t.L('Mile (ft, mi)', 'Miles (ft, mi)')],
          ]}
        />
        <p className="st-note">
          {t.L('Exemplu', 'Example')}: {t.dist(250)} · {t.dist(1609.344)}
        </p>
      </Row>

      <Row id="st-landmarks" title={t.L('Repere offline', 'Offline landmarks')} value={packLabel}>
        <div className="st-actions">
          <button
            type="button"
            className="qr-btn qr-btn-quiet"
            ref={dlRef}
            disabled={pack.status === 'downloading' || pack.status === 'unsupported'}
            onClick={() => runPack(() => downloadPack())}
          >
            {pack.status === 'ready' ? t.L('Descarcă din nou', 'Download again') : t.L('Descarcă', 'Download')}
          </button>
          <button type="button" className="qr-btn qr-btn-quiet" disabled={pack.status === 'downloading' || pack.status === 'unsupported'} onClick={() => runPack(verifyPack)}>
            {t.L('Verifică', 'Verify')}
          </button>
          <button type="button" className="qr-btn qr-btn-quiet" disabled={pack.status !== 'ready' && pack.status !== 'error'} onClick={() => runPack(clearPack)}>
            {t.L('Șterge', 'Clear')}
          </button>
        </div>
        <p className="sr-only" role="status">
          {packActed && pack.status !== 'downloading' && pack.status !== 'checking' ? packLabel : ''}
        </p>
        <p className="st-note">
          {t.L(
            `Pozele reperelor de la răscruci (sub ${kb(PACK_BUDGET_BYTES)}), ca să le vezi la „Start drum” și fără semnal. Descarcă-le cât ai internet.`,
            `Pictures of the junction landmarks (under ${kb(PACK_BUDGET_BYTES)}) so “Start walk” shows them with no signal. Download while you have internet.`,
          )}
        </p>
        <p id="st-light" className="st-note">{t.L('Lumina pozelor (Auto urmează ora telefonului)', "Picture lighting (Auto follows the phone's clock)")}</p>
        <Seg<ConditionChoice>
          labelledBy="st-light"
          value={light}
          onChange={setLandmarkLight}
          options={[
            ['auto', t.L('Auto', 'Auto')],
            ['day', t.L('Zi', 'Day')],
            ['dusk', t.L('Apus', 'Dusk')],
            ['night', t.L('Noapte', 'Night')],
          ]}
        />
      </Row>

      {offlineStatus && (
        <section className="st-row">
          {/* no landmark name here: the readiness bar inside is already the «Offline readiness» region */}
          <div className="st-head">
            <h2 id="st-offline" className="st-title">
              {t.L('Pregătire offline', 'Offline readiness')}
            </h2>
          </div>
          {offlineStatus}
          <p className="st-note">
            {t.L(
              '„Pregătit offline” = aplicația, harta și voucherele tale sunt pe telefon. Atinge bara să vezi ce lipsește.',
              '“Ready offline” = the app, map and your vouchers are on this phone. Tap the bar to see what is missing.',
            )}
          </p>
        </section>
      )}

      <DemoTape kind="debug">
      <Row id="st-sim-signal" title={t.L('Simulare semnal slab', 'Weak signal simulation')}>
        <Seg<'off' | 'on'>
          labelledBy="st-sim-signal"
          value={simBad ? 'on' : 'off'}
          onChange={(v) => setSimBadSignal(v === 'on')}
          options={[
            ['off', t.L('Oprită', 'Off')],
            ['on', t.L('Pornită', 'On')],
          ]}
        />
        <p className="st-note">
          {t.L(
            'Doar pe acest telefon, pentru test: aplicația merge ca fără internet (cozi estimate din ultima vedere) și GPS-ul pierde o parte din poziții, iar restul au o precizie de 25–160 m.',
            'This phone only, for testing: the app runs as if offline (waits estimated from the last view) and GPS drops some fixes, the rest with 25–160 m accuracy.',
          )}
        </p>
      </Row>
      </DemoTape>
    </div>
  );
}

function Row({ id, title, value, children }: { id: string; title: string; value?: string; children: ReactNode }) {
  return (
    <section className="st-row" aria-labelledby={id}>
      <div className="st-head">
        <h2 id={id} className="st-title">
          {title}
        </h2>
        {value && <span className="st-value">{value}</span>}
      </div>
      {children}
    </section>
  );
}

function Seg<V extends string>({
  labelledBy,
  value,
  onChange,
  options,
}: {
  labelledBy: string;
  value: V;
  onChange: (v: V) => void;
  options: Array<[V, string]>;
}) {
  return (
    <div className="seg st-seg" role="group" aria-labelledby={labelledBy}>
      {options.map(([v, label]) => (
        <button key={v} type="button" aria-pressed={value === v} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}
