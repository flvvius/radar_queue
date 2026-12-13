import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, Eye, EyeOff, Search, X } from 'lucide-react';
import type { VenueLiveState } from '@/engine/types';
import type { QueueVisibility } from './queue-visibility';
import { estimatePlaceWait, type MapPlace } from './place-queues';
import { buildQueueCatalog } from './queue-catalog';
import { useFanPrefs } from '@/lib/fan-prefs';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import './map-queue-picker.css';
import { placeLabel } from '@/engine/place-label';

/**
 * "Cozi pe hartă": every queue on the site, measured venues and every vendor, grouped by kind.
 * The fan picks which ones show their wait on the map. The button always says how many are
 * shown, so a hidden queue is never silently missing.
 */

interface Row {
  id: string;
  name: string;
  meta: string;
  wait: string;
  measured: boolean;
}

function liveWait(st: VenueLiveState | undefined, en: boolean): string {
  if (!st) return '–';
  if (st.severity === 'paused') return en ? 'Paused' : 'Pauză';
  if (st.severity === 'outage') return 'POS';
  return `${Math.round(st.effectiveWaitMin)} min`;
}

/** zoneLabel carries a walk from BAR 13, not from the fan: drop it. */
const dropDistance = (label: string) => label.split(' · ').filter((p) => !/^\d+ m$/.test(p)).join(' · ');

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export interface MapQueuePickerProps {
  visibility: QueueVisibility;
  /** Every place on the site map; the ones where fans queue are listed. */
  places: MapPlace[];
  live: Record<string, VenueLiveState>;
  isOnline: boolean;
  style?: CSSProperties;
}

export function MapQueuePicker({ visibility, places, live, isOnline, style }: MapQueuePickerProps) {
  const t = useFanPrefs();
  const en = t.locale === 'en';
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  // Focus goes into the panel when it opens and back to «Cozi» when it closes (X, Escape).
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open]);
  // only after it was open: on mount (closed) focus must stay where the page put it
  const wasOpenRef = useRef(false);
  if (open) wasOpenRef.current = true;
  useFocusIfLost(triggerRef, [open], () => !open && wasOpenRef.current);
  // Same catalog as the Cozi tab: one list of queues, one set of categories.
  const catalog = useMemo(() => buildQueueCatalog(places), [places]);
  const allIds = useMemo(() => catalog.flatMap((g) => g.entries.map((e) => e.id)), [catalog]);
  const total = allIds.length;
  const shown = allIds.filter((id) => visibility.isShown(id)).length;
  const some = shown < total;

  const groups = useMemo(() => {
    if (!open) return [];
    return catalog
      .map((g) => {
        const rows: Row[] = g.entries.map((e) => {
          // A vendor's meta is its kind, already the group header: leave it out.
          const meta = e.source === 'venue' ? dropDistance(en ? e.metaEn : e.meta) : '';
          if (e.source === 'venue') return { id: e.id, name: placeLabel(e.name, en ? 'en' : 'ro'), meta, wait: liveWait(live[e.id], en), measured: true };
          const est = estimatePlaceWait(e.place, live);
          return { id: e.id, name: placeLabel(e.name, en ? 'en' : 'ro'), meta, wait: est ? `~${est.waitMin} min` : '–', measured: false };
        });
        return { ...g, rows };
      })
      .filter((g) => g.rows.length);
  }, [open, catalog, live, en]);

  const q = fold(query.trim());
  const searching = q.length > 0;
  const noMatch = searching && !groups.some((g) => g.rows.some((r) => fold(r.name).includes(q)));

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const toggleGroup = (key: string) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div ref={rootRef} className="mqp" style={style} onPointerDown={(e) => e.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        className="qr-btn qr-btn-float mqp-trigger"
        aria-expanded={open}
        aria-controls="mqp-panel"
        aria-label={t.L(`Cozi pe hartă: ${shown} din ${total} afișate`, `Queues on the map: ${shown} of ${total} shown`)}
        onClick={() => setOpen((o) => !o)}
        style={some ? { background: 'var(--ink)', color: 'var(--bg)' } : undefined}
      >
        {some ? <EyeOff size={14} strokeWidth={2.4} /> : <Eye size={14} strokeWidth={2.4} />}
        <span>{t.L('Cozi', 'Queues')}</span>
        <span className="num">
          {shown}/{total}
        </span>
      </button>

      {open && (
        <div ref={panelRef} tabIndex={-1} id="mqp-panel" className="mqp-panel" style={{ outline: 'none' }} role="dialog" aria-label={t.L('Alege cozile afișate pe hartă', 'Choose which queues show on the map')}>
          <div className="mqp-head">
            <div>
              <div className="mqp-title">{t.L('Cozi pe hartă', 'Queues on the map')}</div>
              <div className="mqp-sub num">
                {t.L(`${shown} din ${total} afișate`, `${shown} of ${total} shown`)} · {isOnline ? 'live' : t.L('fără conexiune', 'offline')}
              </div>
            </div>
            <button type="button" className="mqp-close" aria-label={t.L('Închide', 'Close')} onClick={() => setOpen(false)}>
              <X size={16} strokeWidth={2.4} />
            </button>
          </div>

          <label className="mqp-search">
            <Search size={15} strokeWidth={2.4} aria-hidden="true" />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t.L('Caută un loc', 'Search a place')} aria-label={t.L('Caută un loc', 'Search a place')} />
          </label>

          <p className="mqp-note">
            {t.L('Ascunse rămân pe hartă fără timp.', 'Hidden ones stay on the map without a time.')}
          </p>

          <div className="mqp-list">
            {noMatch && <p className="mqp-empty">{t.L('Niciun loc găsit.', 'No place found.')}</p>}
            {groups.map((g) => {
              const rows = searching ? g.rows.filter((r) => fold(r.name).includes(q)) : g.rows;
              if (!rows.length) return null;
              // while searching, «Hide all» and the count cover the matches only
              const ids = rows.map((r) => r.id);
              const on = ids.filter((id) => visibility.isShown(id)).length;
              const allOn = on === ids.length;
              const isOpen = searching || expanded.has(g.key);
              return (
                <section key={g.key} className="mqp-group" aria-label={t.L(g.label, g.en)}>
                  <div className="mqp-group-head">
                    <button type="button" className="mqp-group-toggle" aria-expanded={isOpen} onClick={() => toggleGroup(g.key)}>
                      {isOpen ? <ChevronDown size={15} strokeWidth={2.4} /> : <ChevronRight size={15} strokeWidth={2.4} />}
                      <span>{t.L(g.label, g.en)}</span>
                      <span className="num mqp-count">
                        {on}/{ids.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="mqp-link"
                      aria-label={`${allOn ? t.L('Ascunde tot', 'Hide all') : t.L('Arată tot', 'Show all')}: ${t.L(g.label, g.en)}`}
                      onClick={() => visibility.setMany(ids, !allOn)}
                    >
                      {allOn ? t.L('Ascunde tot', 'Hide all') : t.L('Arată tot', 'Show all')}
                    </button>
                  </div>
                  {isOpen &&
                    rows.map((r) => {
                      const shownRow = visibility.isShown(r.id);
                      return (
                        <label key={r.id} className="mqp-row">
                          <span className="mqp-name">
                            {r.name}
                            <span className="mqp-meta num">
                              {shownRow ? r.wait : t.L('ascunsă', 'hidden')}
                              {r.meta ? ` · ${r.meta}` : ''}
                            </span>
                          </span>
                          <input type="checkbox" checked={shownRow} onChange={() => visibility.toggle(r.id)} />
                        </label>
                      );
                    })}
                </section>
              );
            })}
          </div>

          <div className="mqp-foot">
            {/* aria-disabled, not disabled: a button that disables itself on click drops focus to the page */}
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              aria-disabled={!some}
              style={some ? undefined : { opacity: 0.5, cursor: 'default' }}
              onClick={() => some && visibility.setMany(allIds, true)}
            >
              {t.L('Arată toate', 'Show all')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
