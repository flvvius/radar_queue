import type { ReactNode } from 'react';
import { setDistanceUnit, setFanLocale, useFanPrefs, type DistanceUnit, type FanLocale } from '@/lib/fan-prefs';
import { setSimBadSignal, useSimBadSignal } from './sim-signal';
import './settings-tab.css';

/**
 * Setări (#25): the fan's personal preferences in one place. Theme reuses the
 * radar client's toggle; language and distance use the shared fan-prefs store (#24).
 * Every choice applies at once and is restored after a reload (localStorage).
 */
export function SettingsTab({ theme, onToggleTheme }: { theme: 'night' | 'paper'; onToggleTheme: () => void }) {
  const t = useFanPrefs();
  const simBad = useSimBadSignal();
  const themeLabel = theme === 'night' ? t.L('Noapte', 'Night') : t.L('Zi', 'Day');
  const langLabel = t.locale === 'en' ? 'English' : 'Română';
  const unitLabel = t.units === 'imperial' ? t.L('Mile (ft, mi)', 'Miles (ft, mi)') : t.L('Metri (m, km)', 'Metres (m, km)');

  return (
    <div className="no-scrollbar qa-scroll st-root">
      <h1 className="text-title" style={{ margin: '0 0 4px', color: 'var(--ink)' }}>
        {t.L('Setări', 'Settings')}
      </h1>
      <p className="st-lede">{t.L('Se aplică imediat și rămân salvate pe acest telefon.', 'Applied right away and kept on this phone.')}</p>

      <Row id="st-theme" title={t.L('Temă', 'Theme')} value={themeLabel}>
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

      <Row id="st-lang" title={t.L('Limbă', 'Language')} value={langLabel}>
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

      <Row id="st-units" title={t.L('Distanțe', 'Distances')} value={unitLabel}>
        <Seg<DistanceUnit>
          labelledBy="st-units"
          value={t.units}
          onChange={setDistanceUnit}
          options={[
            ['metric', t.L('Metri', 'Metres')],
            ['imperial', t.L('Mile', 'Miles')],
          ]}
        />
        <p className="st-note">
          {t.L('Exemplu', 'Example')}: {t.dist(250)} · {t.dist(1609.344)}
        </p>
      </Row>

      <Row id="st-sim-signal" title={t.L('Simulare semnal slab', 'Weak signal simulation')} value={simBad ? t.L('Pornită', 'On') : t.L('Oprită', 'Off')}>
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
    </div>
  );
}

function Row({ id, title, value, children }: { id: string; title: string; value: string; children: ReactNode }) {
  return (
    <section className="st-row" aria-labelledby={id}>
      <div className="st-head">
        <h2 id={id} className="st-title">
          {title}
        </h2>
        <span className="st-value">{value}</span>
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
