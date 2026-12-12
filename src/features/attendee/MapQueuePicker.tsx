import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import type { VenueKind, VenueLiveState } from '@/engine/types';
import { KIND_LABEL_RO, QUEUE_VENUES, type QueueVisibility } from './queue-visibility';
import './map-queue-picker.css';

/**
 * "Cozi pe hartă": the fan sees every queue venue and picks, one by one, which ones show
 * their estimated wait on the map. The button always says how many are shown, so a hidden
 * queue is never silently missing.
 */

const KIND_ORDER: Exclude<VenueKind, 'stage'>[] = ['bar', 'food', 'water', 'toilet'];

function waitText(st: VenueLiveState | undefined): string {
  if (!st) return '–';
  if (st.severity === 'paused') return 'Pauză';
  if (st.severity === 'outage') return 'POS';
  return `~${Math.round(st.effectiveWaitMin)} min`;
}

export interface MapQueuePickerProps {
  visibility: QueueVisibility;
  live: Record<string, VenueLiveState>;
  isOnline: boolean;
  style?: CSSProperties;
}

export function MapQueuePicker({ visibility, live, isOnline, style }: MapQueuePickerProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const total = QUEUE_VENUES.length;
  const shown = QUEUE_VENUES.filter((v) => visibility.isShown(v.id)).length;
  const some = shown < total;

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
                {shown} din {total} afișate · {isOnline ? 'estimare live' : 'estimare din orar'}
              </div>
            </div>
            <button type="button" className="mqp-close" aria-label="Închide" onClick={() => setOpen(false)}>
              <X size={16} strokeWidth={2.4} />
            </button>
          </div>

          <p className="mqp-note">
            O coadă ascunsă rămâne pe hartă ca punct gri, fără timp. Alegerea rămâne doar pe acest telefon.
          </p>

          <div className="mqp-list">
            {KIND_ORDER.map((kind) => {
              const venues = QUEUE_VENUES.filter((v) => v.kind === kind);
              if (!venues.length) return null;
              const ids = venues.map((v) => v.id);
              const allOn = ids.every((id) => visibility.isShown(id));
              return (
                <section key={kind} className="mqp-group" aria-label={KIND_LABEL_RO[kind]}>
                  <div className="mqp-group-head">
                    <span>{KIND_LABEL_RO[kind]}</span>
                    <button type="button" className="mqp-link" onClick={() => visibility.setMany(ids, !allOn)}>
                      {allOn ? 'Ascunde tot' : 'Arată tot'}
                    </button>
                  </div>
                  {venues.map((v) => {
                    const on = visibility.isShown(v.id);
                    return (
                      <label key={v.id} className="mqp-row">
                        <span className="mqp-name">
                          {v.name}
                          <span className="mqp-meta num">
                            {v.zoneLabel} · {on ? waitText(live[v.id]) : 'ascunsă'}
                          </span>
                        </span>
                        <input type="checkbox" checked={on} onChange={() => visibility.toggle(v.id)} />
                      </label>
                    );
                  })}
                </section>
              );
            })}
          </div>

          <div className="mqp-foot">
            <button
              type="button"
              className="qr-btn qr-btn-quiet"
              disabled={!some}
              onClick={() => visibility.setMany(QUEUE_VENUES.map((v) => v.id), true)}
            >
              Arată toate
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
