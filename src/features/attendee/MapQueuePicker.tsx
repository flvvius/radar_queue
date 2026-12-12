import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, Eye, EyeOff, Search, X } from 'lucide-react';
import type { VenueKind, VenueLiveState } from '@/engine/types';
import { QUEUE_VENUES, type QueueVisibility } from './queue-visibility';
import { PLACE_KIND_LABEL, PLACE_KIND_LABEL_EN, estimatePlaceWait, hasQueue, type MapPlace, type PlaceKind } from './place-queues';
import { useFanPrefs } from '@/lib/fan-prefs';
import './map-queue-picker.css';

/**
 * "Cozi pe hartă": every queue on the site, measured venues and every vendor, grouped by kind.
 * The fan picks which ones show their wait on the map. The button always says how many are
 * shown, so a hidden queue is never silently missing.
 */

interface Group {
  key: string;
  label: string;
  en: string;
  venueKinds: VenueKind[];
  placeKinds: PlaceKind[];
}

const GROUPS: Group[] = [
  { key: 'bar', label: 'Baruri', en: 'Bars', venueKinds: ['bar'], placeKinds: ['bar'] },
  { key: 'food', label: 'Mâncare', en: 'Food', venueKinds: ['food'], placeKinds: ['food'] },
  { key: 'coffee', label: 'Cafea', en: 'Coffee', venueKinds: [], placeKinds: ['coffee'] },
  { key: 'water', label: 'Apă', en: 'Water', venueKinds: ['water'], placeKinds: [] },
  { key: 'toilet', label: 'Toalete', en: 'Toilets', venueKinds: ['toilet'], placeKinds: ['wc'] },
  { key: 'ride', label: 'Distracție', en: 'Rides', venueKinds: [], placeKinds: ['ride'] },
  { key: 'activity', label: 'Activități', en: 'Activities', venueKinds: [], placeKinds: ['activity'] },
  { key: 'shop', label: 'Magazine', en: 'Shops', venueKinds: [], placeKinds: ['shop'] },
  { key: 'beauty', label: 'Beauty', en: 'Beauty', venueKinds: [], placeKinds: ['beauty'] },
  { key: 'topup', label: 'Top-up', en: 'Top-up', venueKinds: [], placeKinds: ['topup'] },
  { key: 'gate', label: 'Intrări', en: 'Entrances', venueKinds: [], placeKinds: ['gate'] },
];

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
  const vendors = useMemo(() => places.filter((p) => hasQueue(p.kind)), [places]);
  const allIds = useMemo(() => [...QUEUE_VENUES.map((v) => v.id), ...vendors.map((p) => p.id)], [vendors]);
  const total = allIds.length;
  const shown = allIds.filter((id) => visibility.isShown(id)).length;
  const some = shown < total;

  const groups = useMemo(() => {
    if (!open) return [];
    return GROUPS.map((g) => {
      const rows: Row[] = [
        ...QUEUE_VENUES.filter((v) => g.venueKinds.includes(v.kind)).map((v) => ({
          id: v.id,
          name: v.name,
          meta: v.zoneLabel,
          wait: liveWait(live[v.id], en),
          measured: true,
        })),
        ...vendors
          .filter((p) => g.placeKinds.includes(p.kind))
          .map((p) => {
            const est = estimatePlaceWait(p, live);
            return { id: p.id, name: p.name, meta: (en ? PLACE_KIND_LABEL_EN : PLACE_KIND_LABEL)[p.kind], wait: est ? `${est.waitMin} min` : '–', measured: false };
          })
          .sort((a, b) => a.name.localeCompare(b.name, 'ro')),
      ];
      // Chains with two stalls: "American Ice Cream 1", "American Ice Cream 2".
      const seen = new Map<string, number>();
      for (const r of rows) seen.set(r.name, (seen.get(r.name) ?? 0) + 1);
      const nth = new Map<string, number>();
      for (const r of rows) {
        if (r.measured || (seen.get(r.name) ?? 0) < 2) continue;
        const n = (nth.get(r.name) ?? 0) + 1;
        nth.set(r.name, n);
        r.name = `${r.name} ${n}`;
      }
      return { ...g, rows };
    }).filter((g) => g.rows.length);
  }, [open, vendors, live, en]);

  const q = fold(query.trim());
  const searching = q.length > 0;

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
        <div id="mqp-panel" className="mqp-panel" role="dialog" aria-label={t.L('Alege cozile afișate pe hartă', 'Choose which queues show on the map')}>
          <div className="mqp-head">
            <div>
              <div className="mqp-title">{t.L('Cozi pe hartă', 'Queues on the map')}</div>
              <div className="mqp-sub num">
                {t.L(`${shown} din ${total} afișate`, `${shown} of ${total} shown`)} · {isOnline ? 'live' : t.L('fără semnal', 'offline')}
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
            {groups.map((g) => {
              const rows = searching ? g.rows.filter((r) => fold(r.name).includes(q)) : g.rows;
              if (!rows.length) return null;
              const ids = g.rows.map((r) => r.id);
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
                    <button type="button" className="mqp-link" onClick={() => visibility.setMany(ids, !allOn)}>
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
                              {shownRow ? r.wait : t.L('ascunsă', 'hidden')} · {r.meta}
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
            <button type="button" className="qr-btn qr-btn-quiet" disabled={!some} onClick={() => visibility.setMany(allIds, true)}>
              {t.L('Arată toate', 'Show all')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
