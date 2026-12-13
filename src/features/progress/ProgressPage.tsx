import { useEffect, useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { AREAS, FEATURES, LOG, type Feature, type FeatureStatus } from './progress-data';

/*
 * /progress — internal feature tracker for the team. Not linked from any fan,
 * staff or ops screen. Data lives in progress-data.ts; agents keep it current.
 */

type Filter = 'all' | FeatureStatus;

const STATUS: Record<FeatureStatus, { label: string; glyph: string; color: string; bg: string }> = {
  done: { label: 'Done', glyph: '●', color: 'var(--clear)', bg: 'var(--clear-bg)' },
  partial: { label: 'In progress', glyph: '▲', color: 'var(--build)', bg: 'var(--build-bg)' },
  todo: { label: 'To do', glyph: '○', color: 'var(--muted)', bg: 'var(--fill-2)' },
};

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'done', label: 'Done' },
  { id: 'partial', label: 'In progress' },
  { id: 'todo', label: 'To do' },
];

const FEATURE_BY_ID = new Map(FEATURES.map((f) => [f.id, f]));

function fmtDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function progressScore(features: Feature[]) {
  const counted = features.filter((f) => f.priority !== 'low');
  const counts = { done: 0, partial: 0, todo: 0 } as Record<FeatureStatus, number>;
  for (const f of counted) counts[f.status] += 1;
  const total = counted.length;
  const pct = total === 0 ? 0 : Math.round(((counts.done + counts.partial * 0.5) / total) * 100);
  return { counts, total, pct };
}

function useInternalPageMeta() {
  useEffect(() => {
    const prevTitle = document.title;
    document.title = 'Progress · Queue Radar (internal)';
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => {
      document.title = prevTitle;
      meta.remove();
    };
  }, []);
}

type Theme = 'night' | 'paper';
type Brand = 'base' | 'beach-please';

function readStored<T extends string>(key: string, alt: T, fallback: T): T {
  try {
    return localStorage.getItem(key) === alt ? alt : fallback;
  } catch {
    return fallback;
  }
}

/*
 * /progress sits outside RadarProvider (no live connection), so it keeps its own copy of the
 * theme + brand sync: same storage keys, a theme button and Shift+B, like the rest of the app.
 */
function useThemeBrand() {
  const [theme, setTheme] = useState<Theme>(() => readStored<Theme>('qr_theme', 'paper', 'night'));
  const [brand, setBrand] = useState<Brand>(() =>
    document.documentElement.getAttribute('data-brand') === 'beach-please' ? 'beach-please' : 'base',
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    const color = theme === 'paper' ? '#FFFFFF' : brand === 'beach-please' ? '#050505' : '#0B0B0C';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
    try {
      localStorage.setItem('qr_theme', theme);
    } catch {
      // ignore
    }
  }, [theme, brand]);

  useEffect(() => {
    document.documentElement.setAttribute('data-brand', brand);
    try {
      localStorage.setItem('qr_brand', brand);
    } catch {
      // ignore
    }
  }, [brand]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.key.toLowerCase() !== 'b') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      setBrand((b) => (b === 'base' ? 'beach-please' : 'base'));
    };
    // Another tab of the app changed the look: follow it.
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'qr_theme') setTheme(e.newValue === 'paper' ? 'paper' : 'night');
      if (e.key === 'qr_brand') setBrand(e.newValue === 'beach-please' ? 'beach-please' : 'base');
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  return { theme, toggleTheme: () => setTheme((t) => (t === 'night' ? 'paper' : 'night')) };
}

export default function ProgressPage() {
  useInternalPageMeta();
  const { theme, toggleTheme } = useThemeBrand();
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<Set<string>>(() => new Set());

  const { counts, total, pct } = useMemo(() => progressScore(FEATURES), []);
  const lastUpdated = useMemo(
    () => [...FEATURES.map((f) => f.updated), ...LOG.map((l) => l.date)].sort().at(-1) ?? '',
    [],
  );
  const visible = filter === 'all' ? FEATURES : FEATURES.filter((f) => f.status === filter);

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="pg-root" lang="en">
      <style>{CSS}</style>
      <div className="pg-wrap">
        <header className="pg-head">
          <div className="pg-head-row">
            <p className="kicker" style={{ margin: 0 }}>
              Internal · team only
            </p>
            <button type="button" className="qr-btn pg-theme" onClick={toggleTheme} aria-pressed={theme === 'paper'}>
              {theme === 'paper' ? 'Night' : 'Daylight'}
            </button>
          </div>
          <h1 className="text-title" style={{ margin: '4px 0 6px' }}>
            Progress
          </h1>
          <p className="pg-sub">
            Queue Radar features from the implementation plan. Updated {fmtDate(lastUpdated)}.
          </p>
        </header>

        <section className="card pg-summary" aria-label="Summary">
          <div className="pg-score">
            <span className="text-display num" style={{ fontSize: 56 }}>
              {pct}%
            </span>
            <span className="pg-score-label">
              built
              <br />
              <span style={{ color: 'var(--muted)' }}>in progress counts half</span>
            </span>
          </div>
          <div
            className="pg-bar"
            role="img"
            aria-label={`${counts.done} done, ${counts.partial} in progress, ${counts.todo} to do, of ${total}`}
          >
            {(['done', 'partial', 'todo'] as const).map((s) =>
              counts[s] > 0 ? (
                <span key={s} style={{ flexGrow: counts[s], background: s === 'todo' ? 'var(--fill)' : STATUS[s].color }} />
              ) : null,
            )}
          </div>
          <div className="pg-legend">
            {(['done', 'partial', 'todo'] as const).map((s) => (
              <span key={s}>
                <span aria-hidden="true" style={{ color: STATUS[s].color }}>
                  {STATUS[s].glyph}
                </span>{' '}
                <span className="num" style={{ color: 'var(--ink)', fontWeight: 600 }}>
                  {counts[s]}
                </span>{' '}
                {STATUS[s].label.toLowerCase()}
              </span>
            ))}
          </div>
          <div className="pg-areas">
            {AREAS.map((area) => {
              const inArea = FEATURES.filter((f) => f.area === area);
              const s = progressScore(inArea);
              return (
                <a key={area} href={`#area-${slug(area)}`} className="pg-area">
                  <span>{area}</span>
                  <span className="num" style={{ color: 'var(--muted)' }}>
                    {s.counts.done}/{s.total}
                  </span>
                </a>
              );
            })}
          </div>
        </section>

        <div className="seg pg-filter" role="group" aria-label="Filter by status">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>

        {AREAS.map((area) => {
          const items = visible.filter((f) => f.area === area);
          if (items.length === 0) return null;
          return (
            <section key={area} id={`area-${slug(area)}`} className="pg-section">
              <h2 className="kicker pg-section-title">{area}</h2>
              <ul className="group pg-list">
                {items.map((f) => (
                  <FeatureRow key={f.id} f={f} expanded={open.has(f.id)} onToggle={() => toggle(f.id)} />
                ))}
              </ul>
            </section>
          );
        })}
        {visible.length === 0 && <p className="pg-empty">Nothing here yet.</p>}

        <section className="pg-section" aria-label="Recent updates">
          <h2 className="kicker pg-section-title">Recent updates</h2>
          <ul className="group pg-list">
            {LOG.slice(0, 15).map((l, i) => (
              <li key={`${l.date}-${i}`} className="pg-log">
                <span className="num pg-log-date">{fmtDate(l.date)}</span>
                <span>
                  {l.text}
                  {l.features.length > 0 && (
                    <span className="pg-log-tags">
                      {l.features.map((id) => (
                        <span key={id} className="pg-tag">
                          {FEATURE_BY_ID.get(id)?.title ?? id}
                        </span>
                      ))}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>

        <p className="pg-foot">
          Agents update <span className="font-code">src/features/progress/progress-data.ts</span> in the same commit as the
          feature. Rules in <span className="font-code">AGENTS.md</span>.
        </p>
      </div>
    </div>
  );
}

function FeatureRow({ f, expanded, onToggle }: { f: Feature; expanded: boolean; onToggle: () => void }) {
  const st = STATUS[f.status];
  const panelId = `pg-panel-${f.id}`;
  return (
    <li>
      <button type="button" className="pg-row" aria-expanded={expanded} aria-controls={panelId} onClick={onToggle}>
        <span className="pg-glyph" aria-hidden="true" style={{ color: st.color }}>
          {st.glyph}
        </span>
        <span className="pg-row-main">
          <span className="pg-row-title">
            {f.title}
            {f.priority === 'low' && <span className="pg-tag">low priority</span>}
          </span>
          <span className="pg-row-what">{f.what}</span>
        </span>
        <span className="pg-pill" style={{ color: st.color, background: st.bg }}>
          {st.label}
        </span>
        <ChevronRight size={16} strokeWidth={2.4} className="pg-chev" aria-hidden="true" />
      </button>
      {expanded && (
        <div id={panelId} className="pg-detail">
          {f.have.length > 0 && (
            <div>
              <p className="pg-detail-h">Works now</p>
              <ul>
                {f.have.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            </div>
          )}
          {f.missing.length > 0 && (
            <div>
              <p className="pg-detail-h">Left to do</p>
              <ul>
                {f.missing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="pg-meta">
            Updated {fmtDate(f.updated)}
            {f.where && f.where.length > 0 && (
              <>
                {' · '}
                {f.where.map((w, i) => (
                  <span key={w}>
                    {i > 0 && ', '}
                    <span className="font-code">{w}</span>
                  </span>
                ))}
              </>
            )}
          </p>
        </div>
      )}
    </li>
  );
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

const CSS = `
.pg-root{height:100dvh;overflow-y:auto;background:var(--bg);color:var(--ink);-webkit-overflow-scrolling:touch}
.pg-wrap{max-width:760px;margin:0 auto;padding:max(24px,env(safe-area-inset-top)) 16px max(40px,env(safe-area-inset-bottom))}
.pg-head{padding:8px 4px 16px}
.pg-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.pg-theme{min-height:44px;padding:0 14px;font-size:13px;border-radius:var(--r-sm)}
.pg-sub{margin:0;color:var(--body);font-size:15px;line-height:1.4}
.pg-summary{padding:20px;display:grid;gap:14px}
.pg-score{display:flex;align-items:flex-end;gap:12px}
.pg-score-label{font-size:13px;font-weight:600;line-height:1.3;padding-bottom:6px}
.pg-bar{display:flex;gap:3px;height:10px;border-radius:var(--r-pill);overflow:hidden}
.pg-bar>span{display:block;min-width:6px;border-radius:var(--r-pill)}
.pg-legend{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:13px;color:var(--body)}
.pg-areas{display:flex;flex-wrap:wrap;gap:6px}
.pg-area{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 12px;border-radius:var(--r-sm);background:var(--fill-2);color:var(--ink);font-size:13px;font-weight:600;text-decoration:none;transition:transform 160ms var(--ease-spring)}
.pg-area:active{transform:scale(0.96)}
.pg-filter{margin:20px 0 4px;max-width:100%;overflow-x:auto}
.pg-section{margin-top:20px;scroll-margin-top:16px}
.pg-section-title{margin:0 0 8px 16px}
.pg-list{list-style:none;margin:0;padding:0}
.pg-row{display:grid;grid-template-columns:18px 1fr auto 16px;align-items:center;gap:12px;width:100%;padding:12px 14px 12px 16px;border:0;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer}
.pg-row:active{background:var(--fill-2)}
.pg-glyph{font-size:13px;text-align:center}
.pg-row-main{display:grid;gap:2px;min-width:0}
.pg-row-title{font-size:16px;font-weight:600;letter-spacing:-0.012em;display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.pg-row-what{font-size:13px;line-height:1.35;color:var(--muted)}
.pg-pill{font-size:12px;font-weight:600;height:24px;padding:0 10px;border-radius:var(--r-xs);display:inline-flex;align-items:center;white-space:nowrap}
.pg-chev{color:var(--muted);transition:transform 200ms var(--ease-out)}
.pg-row[aria-expanded="true"] .pg-chev{transform:rotate(90deg)}
.pg-detail{padding:0 16px 14px 46px;display:grid;gap:10px;font-size:14px;color:var(--body)}
.pg-detail ul{margin:0;padding-left:18px;display:grid;gap:3px;line-height:1.4}
.pg-detail-h{margin:0 0 4px;font-size:12px;font-weight:600;color:var(--muted)}
.pg-meta{margin:0;font-size:12px;color:var(--muted);line-height:1.5;overflow-wrap:anywhere}
.pg-tag{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:var(--r-xs);background:var(--fill-2);color:var(--body);font-size:12px;font-weight:600;white-space:nowrap}
.pg-log{display:grid;grid-template-columns:96px 1fr;gap:12px;padding:12px 16px;font-size:14px;line-height:1.4;color:var(--body)}
.pg-log-date{color:var(--muted);font-size:13px}
.pg-log-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
.pg-empty{color:var(--muted);text-align:center;padding:32px 0}
.pg-foot{margin:24px 4px 0;font-size:12px;color:var(--muted);line-height:1.5}
@media (max-width:520px){
  .pg-row{grid-template-columns:18px 1fr 16px}
  .pg-pill{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  .pg-detail{padding-left:46px}
  .pg-log{grid-template-columns:1fr;gap:2px}
}
`;
