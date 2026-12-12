import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, ChevronRight, Eye, EyeOff, Search, X } from 'lucide-react';
import type { VenueKind, VenueLiveState } from '@/engine/types';
import { QUEUE_VENUES, type QueueVisibility } from './queue-visibility';
import { estimatePlaceWait, hasQueue, type MapPlace, type PlaceKind } from './place-queues';
import './map-queue-picker.css';

/**
 * "Cozi pe hartă": every queue on the site, measured venues and every vendor, grouped by kind.
 * The fan picks which ones show their wait on the map. The button always says how many are
 * shown, so a hidden queue is never silently missing.
 */

interface Group {
  key: string;
  label: string;
  venueKinds: VenueKind[];
  placeKinds: PlaceKind[];
}

const GROUPS: Group[] = [
  { key: 'bar', label: 'Baruri', venueKinds: ['bar'], placeKinds: ['bar'] },
  { key: 'food', label: 'Mâncare', venueKinds: ['food'], placeKinds: ['food'] },
  { key: 'coffee', label: 'Cafea', venueKinds: [], placeKinds: ['coffee'] },
  { key: 'water', label: 'Apă', venueKinds: ['water'], placeKinds: [] },
  { key: 'toilet', label: 'Toalete', venueKinds: ['toilet'], placeKinds: ['wc'] },
  { key: 'ride', label: 'Distracție', venueKinds: [], placeKinds: ['ride'] },
  { key: 'activity', label: 'Activități', venueKinds: [], placeKinds: ['activity'] },
  { key: 'shop', label: 'Magazine', venueKinds: [], placeKinds: ['shop'] },
  { key: 'beauty', label: 'Beauty', venueKinds: [], placeKinds: ['beauty'] },
  { key: 'topup', label: 'Top-up', venueKinds: [], placeKinds: ['topup'] },
  { key: 'gate', label: 'Intrări', venueKinds: [], placeKinds: ['gate'] },
];

interface Row {
  id: string;
  name: string;
  meta: string;
  wait: string;
  measured: boolean;
}

function liveWait(st: VenueLiveState | undefined): string {
  if (!st) return '–';
  if (st.severity === 'paused') return 'Pauză';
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
          meta: `${v.zoneLabel} · măsurat`,
          wait: liveWait(live[v.id]),
          measured: true,
        })),
        ...vendors
          .filter((p) => g.placeKinds.includes(p.kind))
          .map((p) => {
            const est = estimatePlaceWait(p, live);
            return { id: p.id, name: p.name, meta: 'estimare', wait: est ? `~${est.waitMin} min` : '–', measured: false };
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
  }, [open, vendors, live]);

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
        aria-label={`Cozi pe hartă: ${shown} din ${total} afișate`}
        onClick={() => setOpen((o) => !o)}
        style={some ? { background: 'var(--ink)', color: 'var(--bg)' } : undefined}
      >
        {some ? <EyeOff size={14} strokeWidth={2.4} /> : <Eye size={14} strokeWidth={2.4} />}
        <span>Cozi</span>
        <span className="num">
          {shown}/{total}
        </span>
      </button>

      {open && (
        <div id="mqp-panel" className="mqp-panel" role="dialog" aria-label="Alege cozile afișate pe hartă">
          <div className="mqp-head">
            <div>
              <div className="mqp-title">Cozi pe hartă</div>
              <div className="mqp-sub num">
                {shown} din {total} afișate · {isOnline ? 'live' : 'estimare din orar'}
              </div>
            </div>
            <button type="button" className="mqp-close" aria-label="Închide" onClick={() => setOpen(false)}>
              <X size={16} strokeWidth={2.4} />
            </button>
          </div>

          <label className="mqp-search">
            <Search size={15} strokeWidth={2.4} aria-hidden="true" />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Caută un loc" aria-label="Caută un loc" />
          </label>

          <p className="mqp-note">
            „Măsurat”: senzori și staff. Restul: estimare după cozile din jur. Ascunse rămân pe hartă fără timp.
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
                <section key={g.key} className="mqp-group" aria-label={g.label}>
                  <div className="mqp-group-head">
                    <button type="button" className="mqp-group-toggle" aria-expanded={isOpen} onClick={() => toggleGroup(g.key)}>
                      {isOpen ? <ChevronDown size={15} strokeWidth={2.4} /> : <ChevronRight size={15} strokeWidth={2.4} />}
                      <span>{g.label}</span>
                      <span className="num mqp-count">
                        {on}/{ids.length}
                      </span>
                    </button>
                    <button type="button" className="mqp-link" onClick={() => visibility.setMany(ids, !allOn)}>
                      {allOn ? 'Ascunde tot' : 'Arată tot'}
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
                              {shownRow ? r.wait : 'ascunsă'} · {r.meta}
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
              Arată toate
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
