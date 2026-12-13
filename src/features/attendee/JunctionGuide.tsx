import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, ArrowUp, Check, Download, Eye, Flag, ImageOff, MapPin, RotateCcw, X } from 'lucide-react';
import { useFanPrefs } from '@/lib/fan-prefs';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { placeLabel } from '@/engine/place-label';
import { walkPath } from '@/lib/site-model';
import { useSiteModel } from '@/lib/use-site-model';
import {
  conditionAt,
  JUNCTION_BY_ID,
  junctionsAlongRoute,
  nearbyJunctions,
  resolveVariant,
  type Junction,
  type LandmarkManifest,
  type RouteJunction,
  type VisualCondition,
} from './junction-landmarks';
import { facingGuide, type FacingDir, type FacingGuide } from './junction-facing';
import { downloadPack, useCachedImage, useLandmarkLight, useLandmarkPack, useNetManifest, type PackState } from './junction-pack';
import { venuePt, type PathFor, type WalkNav } from './walk-nav';
import './junction-guide.css';

type T = ReturnType<typeof useFanPrefs>;

/**
 * Visual junction guide inside the active walk (#53): the decision points still ahead, each with a
 * still of its tall landmark and "Confirm — I'm here", plus "What do you see?" when GPS is weak.
 * A confirmation is one on-phone fix (walk-nav `landmark`); nothing is sent anywhere.
 * Tapping a still opens it large with Confirm and which way to go facing the landmark (#57).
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
  const netManifest = useNetManifest();
  const manifest = pack.manifest ?? netManifest;
  const light = useLandmarkLight();
  const condition = conditionAt(new Date(), light);
  const [open, setOpen] = useState<'route' | 'see' | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const site = useSiteModel();
  const pathFor = useMemo<PathFor>(() => (a, b) => (site ? walkPath(site, a, b) : null), [site]);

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
              <button
                type="button"
                className="jg-still-btn"
                onClick={() => setViewing(r.junction.id)}
                aria-label={t.L(`Mărește poza: ${r.junction.title.ro}`, `Enlarge photo: ${r.junction.title.en}`)}
              >
                <Still junction={r.junction} manifest={manifest} condition={condition} t={t} />
              </button>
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
                  {t.L('Sunt aici', "I'm here")}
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
              <button key={q.id} type="button" className="jg-thumb" onClick={() => setViewing(q.id)}>
                <Still junction={q} manifest={manifest} condition={condition} t={t} small />
                <span className="jg-thumb-title">{t.L(q.title.ro, q.title.en)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {open && <PackLine pack={pack} reachable={isOnline || netManifest !== null} t={t} />}

      {viewing && (
        <LandmarkViewer
          junctionId={viewing}
          nav={nav}
          pathFor={pathFor}
          manifest={manifest}
          condition={condition}
          onConfirm={onConfirm}
          onClose={() => setViewing(null)}
          t={t}
        />
      )}
    </div>
  );
}

/**
 * The landmark large (night, crowd), with Confirm and which way to go facing it. Confirming applies
 * the same on-phone `landmark` fix and keeps the view open so the direction stays readable.
 */
function LandmarkViewer({
  junctionId,
  nav,
  pathFor,
  manifest,
  condition,
  onConfirm,
  onClose,
  t,
}: {
  junctionId: string;
  nav: WalkNav;
  pathFor: PathFor;
  manifest: LandmarkManifest | null;
  condition: VisualCondition;
  onConfirm: (junctionId: string) => void;
  onClose: () => void;
  t: T;
}) {
  const q = JUNCTION_BY_ID[junctionId];
  const [confirmed, setConfirmed] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const guide = useMemo(() => (q ? facingGuide(nav, q.id, pathFor) : null), [nav, q, pathFor]);

  // Latest onClose without re-running the effect: the parent re-renders every second, and re-running
  // would pull focus back to Close (away from Confirm) on each tick.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      back?.focus?.();
    };
  }, []);

  if (!q) return null;
  const title = t.L(q.title.ro, q.title.en);
  const destName = placeLabel(VENUE_BY_ID[nav.destId]?.name ?? t.L('destinație', 'destination'), t.locale);
  return createPortal(
    <div className="jg-viewer-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section className="jg-viewer" role="dialog" aria-modal="true" aria-label={title}>
        <div className="jg-viewer-head">
          <h2 className="jg-viewer-title">{title}</h2>
          <button ref={closeRef} type="button" className="qr-btn qr-btn-quiet jg-viewer-close" onClick={onClose} aria-label={t.L('Închide', 'Close')}>
            <X size={18} strokeWidth={2.4} aria-hidden="true" />
          </button>
        </div>
        <Still junction={q} manifest={manifest} condition={condition} t={t} large />
        <p className="jg-cue">{t.L(q.cue.ro, q.cue.en)}</p>
        {guide && <FacingLines guide={guide} destName={destName} t={t} />}
        {confirmed ? (
          <p className="jg-viewer-done" role="status">
            <Check size={15} strokeWidth={2.6} aria-hidden="true" />
            {t.L('Confirmat. Poziția rămâne doar pe telefon.', 'Confirmed. Your position stays on the phone.')}
          </p>
        ) : (
          <button
            type="button"
            className="qr-btn qr-btn-primary jg-confirm"
            onClick={() => {
              onConfirm(q.id);
              setConfirmed(true);
            }}
          >
            {t.L('Sunt aici', "I'm here")}
          </button>
        )}
      </section>
    </div>,
    document.body,
  );
}

function FacingLines({ guide, destName, t }: { guide: FacingGuide; destName: string; t: T }) {
  if (guide.arrived) {
    return (
      <p className="jg-facing" role="status">
        <Flag size={15} strokeWidth={2.5} aria-hidden="true" />
        {t.L(`Ăsta e reperul destinației: ai ajuns la ${destName}.`, `This is your destination's landmark: you're at ${destName}.`)}
      </p>
    );
  }
  const toward = guide.next ? t.L(guide.next.junction.title.ro, guide.next.junction.title.en) : destName;
  return (
    <>
      <p className="jg-facing">
        <FacingIcon dir={guide.dir} />
        <span>
          {facingText(guide.dir, t)} {t.L('spre', 'toward')} {toward}
          {guide.next && <span className="num"> · {t.dist(Math.round(guide.next.aheadM))}</span>}
        </span>
      </p>
      <p className="jg-turn num">
        {t.L('Până la', 'To')} {destName}: {t.dist(Math.round(guide.remainingM))}
      </p>
    </>
  );
}

function facingText(dir: FacingDir | null, t: T): string {
  if (dir === 'right') return t.L('Cu reperul în față: mergi la dreapta', 'Facing this landmark: head right');
  if (dir === 'left') return t.L('Cu reperul în față: mergi la stânga', 'Facing this landmark: head left');
  if (dir === 'ahead') return t.L('Cu reperul în față: mergi înainte, pe lângă el', 'Facing this landmark: head straight on, past it');
  if (dir === 'behind') return t.L('Cu reperul în față: întoarce-te', 'Facing this landmark: turn around');
  return t.L('De aici mergi', 'From here walk');
}

function FacingIcon({ dir }: { dir: FacingDir | null }) {
  const I = dir === 'left' ? ArrowLeft : dir === 'right' ? ArrowRight : dir === 'behind' ? RotateCcw : ArrowUp;
  return <I size={15} strokeWidth={2.6} aria-hidden="true" />;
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

/**
 * The landmark still: from the offline pack when it has it (no network), else from the site (#57);
 * a plain placeholder when neither answers (never a broken image).
 */
function Still({
  junction,
  manifest,
  condition,
  t,
  small,
  large,
}: {
  junction: Junction;
  manifest: LandmarkManifest | null;
  condition: VisualCondition;
  t: T;
  small?: boolean;
  large?: boolean;
}) {
  const v = resolveVariant(manifest, junction.id, condition);
  const cached = useCachedImage(v?.url ?? null);
  const [failed, setFailed] = useState<string | null>(null);
  const src = cached === undefined ? undefined : cached ?? v?.url ?? null;
  const size = small ? 'small' : large ? 'large' : undefined;
  if (src === undefined) return <div className="jg-still" data-size={size} aria-hidden="true" />;
  if (!src || failed === src) {
    return (
      <div className="jg-still jg-still-text" data-size={size} aria-hidden="true">
        {small ? (
          t.L(junction.cue.ro, junction.cue.en)
        ) : (
          <>
            <ImageOff size={16} strokeWidth={2.2} />
            {t.L('Poza nu e disponibilă acum', 'Photo not available right now')}
          </>
        )}
      </div>
    );
  }
  return (
    <img
      className="jg-still"
      data-size={size}
      src={src}
      alt={t.L(junction.cue.ro, junction.cue.en)}
      onError={() => setFailed(src)}
    />
  );
}

/** Download / retry whenever the site's static files answer, not only while the live API is up (#57). */
function PackLine({ pack, reachable, t }: { pack: PackState; reachable: boolean; t: T }) {
  if (pack.status === 'ready' || pack.status === 'checking') return null;
  if (pack.status === 'downloading') {
    return (
      <p className="jg-pack" role="status">
        {t.L('Se descarcă reperele', 'Downloading landmarks')}{' '}
        {/* the count moves once per file: read only the start, not «1/40, 2/40…» */}
        <span aria-hidden="true">
          {pack.done}/{pack.total || '…'}
        </span>
      </p>
    );
  }
  if (pack.status === 'unsupported') return <p className="jg-pack">{t.L('Pozele reperelor nu pot fi salvate pe acest telefon: doar indicii text.', "This phone can't save landmark pictures: text cues only.")}</p>;
  if (!reachable) return <p className="jg-pack">{t.L('Pozele reperelor nu sunt descărcate și site-ul nu răspunde: doar indicii text.', "Landmark pictures not downloaded and the site isn't answering: text cues only.")}</p>;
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
