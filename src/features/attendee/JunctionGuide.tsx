import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUp, Download, Eye, Flag, MapPin } from 'lucide-react';
import { useFanPrefs } from '@/lib/fan-prefs';
import {
  conditionAt,
  junctionsAlongRoute,
  nearbyJunctions,
  resolveVariant,
  type Junction,
  type RouteJunction,
  type VisualCondition,
} from './junction-landmarks';
import { downloadPack, useCachedImage, useLandmarkLight, useLandmarkPack, type PackState } from './junction-pack';
import { venuePt, type WalkNav } from './walk-nav';
import './junction-guide.css';

type T = ReturnType<typeof useFanPrefs>;

/**
 * Visual junction guide inside the active walk (#53): the decision points still ahead, each with a
 * still of its tall landmark and "Confirm — I'm here", plus "What do you see?" when GPS is weak.
 * A confirmation is one on-phone fix (walk-nav `landmark`); nothing is sent anywhere.
 */
export function JunctionGuide({
  nav,
  weak,
  isOnline,
  onConfirm,
}: {
  nav: WalkNav;
  weak: boolean;
  isOnline: boolean;
  onConfirm: (junctionId: string) => void;
}) {
  const t = useFanPrefs();
  const pack = useLandmarkPack();
  const light = useLandmarkLight();
  const condition = conditionAt(new Date(), light);
  const [open, setOpen] = useState<'route' | 'see' | null>(null);

  const total = nav.cumM[nav.cumM.length - 1] ?? 0;
  const doneM = Math.max(0, total - nav.remainingM);
  const ahead = useMemo(() => junctionsAlongRoute(nav.route, nav.cumM, nav.destId, doneM), [nav.route, nav.cumM, nav.destId, doneM]);
  const near = useMemo(
    () => nearbyJunctions(nav.pos ?? (nav.originAssumed ? null : venuePt(nav.originZoneId))),
    [nav.pos, nav.originAssumed, nav.originZoneId],
  );

  const confirm = (id: string) => {
    onConfirm(id);
    setOpen(null);
  };

  return (
    <div className="jg">
      <div className="jg-actions">
        {ahead.length > 0 && (
          <button
            type="button"
            className="qr-btn qr-btn-quiet jg-toggle"
            aria-expanded={open === 'route'}
            onClick={() => setOpen(open === 'route' ? null : 'route')}
          >
            <MapPin size={14} strokeWidth={2.3} aria-hidden="true" />
            {t.L(`Repere pe drum (${ahead.length})`, `Landmarks ahead (${ahead.length})`)}
          </button>
        )}
        {weak && (
          <button
            type="button"
            className="qr-btn qr-btn-quiet jg-toggle"
            aria-expanded={open === 'see'}
            onClick={() => setOpen(open === 'see' ? null : 'see')}
          >
            <Eye size={14} strokeWidth={2.3} aria-hidden="true" />
            {t.L('Ce vezi?', 'What do you see?')}
          </button>
        )}
      </div>

      {open === 'route' && (
        <ol className="jg-strip" aria-label={t.L('Repere pe drum', 'Landmarks ahead')}>
          {ahead.map((r) => (
            <li key={r.junction.id} className="jg-card">
              <Still junction={r.junction} pack={pack} condition={condition} t={t} />
              <div className="jg-body">
                <div className="jg-title">
                  {r.isDestination && <Flag size={12} strokeWidth={2.5} aria-hidden="true" />}
                  {t.L(r.junction.title.ro, r.junction.title.en)}
                </div>
                <p className="jg-cue">{cueLine(r, t)}</p>
                <p className="jg-turn num">
                  <TurnIcon turn={r.turn} />
                  {r.isDestination ? t.L('Destinația', 'Destination') : turnText(r.turn, t)} · {t.L('în', 'in')} {t.dist(Math.round(r.aheadM))}
                </p>
                <button type="button" className="qr-btn qr-btn-primary jg-confirm" onClick={() => confirm(r.junction.id)}>
                  {t.L('Confirmă — sunt aici', "Confirm — I'm here")}
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}

      {open === 'see' && (
        <section className="jg-see" aria-label={t.L('Atinge un reper pe care îl vezi', 'Tap a landmark you can see')}>
          <p className="jg-see-lede">{t.L('Atinge un reper pe care îl vezi acum:', 'Tap a landmark you can see right now:')}</p>
          <div className="jg-grid">
            {near.map((q) => (
              <button key={q.id} type="button" className="jg-thumb" onClick={() => confirm(q.id)}>
                <Still junction={q} pack={pack} condition={condition} t={t} small />
                <span className="jg-thumb-title">{t.L(q.title.ro, q.title.en)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {open && <PackLine pack={pack} isOnline={isOnline} t={t} />}
    </div>
  );
}

function cueLine(r: RouteJunction, t: T): string {
  const cue = t.L(r.junction.cue.ro, r.junction.cue.en);
  if (!r.side) return cue;
  return `${cue} · ${r.side === 'left' ? t.L('pe stânga', 'on your left') : t.L('pe dreapta', 'on your right')}`;
}

function turnText(turn: RouteJunction['turn'], t: T): string {
  if (turn === 'left') return t.L('Virează la stânga', 'Turn left');
  if (turn === 'right') return t.L('Virează la dreapta', 'Turn right');
  return t.L('Mergi înainte', 'Keep straight');
}

function TurnIcon({ turn }: { turn: RouteJunction['turn'] }) {
  const I = turn === 'left' ? ArrowLeft : turn === 'right' ? ArrowRight : ArrowUp;
  return <I size={13} strokeWidth={2.6} aria-hidden="true" />;
}

/** The landmark still from the offline pack; plain text when the pack isn't there (never a broken image). */
function Still({
  junction,
  pack,
  condition,
  t,
  small,
}: {
  junction: Junction;
  pack: PackState;
  condition: VisualCondition;
  t: T;
  small?: boolean;
}) {
  const v = resolveVariant(pack.manifest, junction.id, condition);
  const src = useCachedImage(pack.status === 'ready' ? v?.url ?? null : null);
  if (!src) {
    return (
      <div className="jg-still jg-still-text" data-small={small ? '1' : undefined} aria-hidden="true">
        {t.L(junction.cue.ro, junction.cue.en)}
      </div>
    );
  }
  return <img className="jg-still" data-small={small ? '1' : undefined} src={src} alt={t.L(junction.cue.ro, junction.cue.en)} />;
}

function PackLine({ pack, isOnline, t }: { pack: PackState; isOnline: boolean; t: T }) {
  if (pack.status === 'ready' || pack.status === 'checking') return null;
  if (pack.status === 'downloading') {
    return (
      <p className="jg-pack" role="status">
        {t.L('Se descarcă reperele', 'Downloading landmarks')} {pack.done}/{pack.total || '…'}
      </p>
    );
  }
  if (pack.status === 'unsupported') return <p className="jg-pack">{t.L('Pozele reperelor nu pot fi salvate pe acest telefon: doar indicii text.', "This phone can't save landmark pictures: text cues only.")}</p>;
  if (!isOnline) return <p className="jg-pack">{t.L('Pozele reperelor nu sunt descărcate: doar indicii text.', 'Landmark pictures not downloaded: text cues only.')}</p>;
  return (
    <p className="jg-pack">
      <button type="button" className="qr-btn qr-btn-quiet jg-pack-btn" onClick={() => void downloadPack()}>
        <Download size={13} strokeWidth={2.4} aria-hidden="true" />
        {pack.status === 'error'
          ? t.L('Reîncearcă descărcarea reperelor', 'Retry landmark download')
          : t.L('Descarcă pozele reperelor pentru offline', 'Download landmark pictures for offline')}
      </button>
    </p>
  );
}
