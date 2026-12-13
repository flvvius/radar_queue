import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowUp, Bell, MapPin, Ticket, Users } from 'lucide-react';
import { DemoTape } from '@/components/DemoTape';
import { fmtFestivalTime } from '@/engine/campaign-drafts';
import { zoneText } from '@/engine/place-label';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import { zoneOfVenue } from './fan-format';
import { clearNotificationHistory, useNotificationHistory, type NotificationEntry } from './notification-history';
import './social.css';

export type SocialSection = 'squad' | 'alerts' | 'chat';

/* When the fan last pressed a switch segment or «Șterge istoricul»: only then may the freshly
   mounted section take focus (a plain visit to the tab must not draw a focus ring). */
let socialActedAt = 0;
const justActed = () => performance.now() - socialActedAt < 1000;

/** Segmented switch at the top of Social: Grup · Notificări · Chat. */
export function SocialSwitch({ value, onChange, unread }: { value: SocialSection; onChange: (s: SocialSection) => void; unread?: number }) {
  const t = useFanPrefs();
  const items: Array<{ id: SocialSection; label: string }> = [
    { id: 'squad', label: t.L('Grup', 'Squad') },
    { id: 'alerts', label: t.L('Notificări', 'Notifications') },
    { id: 'chat', label: 'Chat' },
  ];
  // Each section mounts its own switch: keep focus on the pressed button across the swap.
  const pressedRef = useRef<HTMLButtonElement>(null);
  useFocusIfLost(pressedRef, [value], justActed);
  return (
    <div className="seg social-seg" role="group" aria-label={t.L('Secțiuni Social', 'Social sections')}>
      {items.map((it) => (
        <button
          key={it.id}
          ref={value === it.id ? pressedRef : undefined}
          type="button"
          aria-pressed={value === it.id}
          onClick={() => {
            socialActedAt = performance.now();
            onChange(it.id);
          }}
        >
          {it.label}
          {it.id === 'alerts' && !!unread && value !== 'alerts' && (
            <span className="social-unread num" aria-label={t.count(unread, ['alertă nouă', 'alerte noi'], ['new alert', 'new alerts'])}>
              {unread}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** Notificări and Chat sections; Grup stays in SquadTab. Same scroll shell as the other fan tabs. */
export function SocialPanel({
  section,
  top,
  onOpenVenue,
  hasSquad,
  userZoneId,
}: {
  section: Exclude<SocialSection, 'squad'>;
  top: ReactNode;
  onOpenVenue: (venueId: string) => void;
  /** In a squad and allowed one (16+). The demo chat is a squad feature. */
  hasSquad: boolean;
  userZoneId: string | null;
}) {
  const t = useFanPrefs();
  return (
    <div className="no-scrollbar qa-scroll social-scroll">
      <div style={{ marginBottom: 12 }}>{top}</div>
      {section === 'alerts' ? (
        <NotificationHistory t={t} onOpenVenue={onOpenVenue} />
      ) : hasSquad ? (
        <MockChat t={t} userZoneId={userZoneId} />
      ) : (
        <p className="social-empty">{t.L('Chatul e pentru membrii unui grup. Intră într-un grup din Grup.', 'Chat is for squad members. Join a squad under Squad.')}</p>
      )}
    </div>
  );
}

function kindIcon(kind: NotificationEntry['kind']) {
  if (kind === 'voucher') return <Ticket size={16} aria-hidden="true" />;
  if (kind === 'squad') return <Users size={16} aria-hidden="true" />;
  return <Bell size={16} aria-hidden="true" />;
}

function NotificationHistory({ t, onOpenVenue }: { t: FanText; onOpenVenue: (venueId: string) => void }) {
  const items = useNotificationHistory();
  // «Șterge istoricul» disappears with the list: land on the empty note instead of <body>.
  const emptyRef = useRef<HTMLParagraphElement>(null);
  useFocusIfLost(emptyRef, [items.length === 0], justActed);
  if (items.length === 0) {
    return (
      <p ref={emptyRef} tabIndex={-1} className="social-empty" style={{ outline: 'none' }}>
        {t.L(
          'Nicio notificare încă. Ce apare sus pe ecran (vouchere, prieteni, avertizări) rămâne aici ca să o poți reciti.',
          'No notifications yet. Anything that pops up (vouchers, friends, alerts) stays here so you can read it again.',
        )}
      </p>
    );
  }
  return (
    <>
      <p className="social-note">
        {items.length === 1
          ? t.L('Ultima notificare, păstrată doar pe acest telefon.', 'Your last notification, kept on this phone only.')
          : t.L(
              `Ultimele ${t.count(items.length, ['notificare', 'notificări'], ['notification', 'notifications'])}, păstrate doar pe acest telefon.`,
              `Your last ${t.count(items.length, ['notificare', 'notificări'], ['notification', 'notifications'])}, kept on this phone only.`,
            )}
      </p>
      <ul className="social-list" aria-label={t.L('Istoric notificări', 'Notification history')}>
        {items.map((n) => {
          const body = (
            <>
              <span className="social-kind" data-kind={n.kind}>{kindIcon(n.kind)}</span>
              <span className="social-copy">
                <span className="social-title">{t.locale === 'en' && n.en ? n.en.title : n.title}</span>
                <span className="social-body">{t.locale === 'en' && n.en ? n.en.body : n.body}</span>
              </span>
              <time className="social-time num" dateTime={new Date(n.atMs).toISOString()}>
                {fmtFestivalTime(n.atMs)}
              </time>
            </>
          );
          return (
            <li key={n.id}>
              {n.venueId ? (
                <button type="button" className="social-row" onClick={() => onOpenVenue(n.venueId!)}>
                  {body}
                </button>
              ) : (
                <div className="social-row">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
      <button type="button" className="qr-btn qr-btn-quiet social-clear" onClick={() => {
          socialActedAt = performance.now();
          clearNotificationHistory();
        }}>
        {t.L('Șterge istoricul', 'Clear history')}
      </button>
    </>
  );
}

/* ---------- Mock chat prototype (demo only: nothing is sent) ---------- */

interface ChatMsg {
  id: number;
  from: string | null; // null = the fan
  /** The fan's own text, or a simulated line in both languages so a RO/EN switch redraws the whole thread. */
  text: string | readonly [ro: string, en: string];
  atMs: number;
}

const FRIENDS = ['Ana', 'Mihai'];
const REPLIES: ReadonlyArray<readonly [string, string]> = [
  ['Venim și noi în 5 min 🙌', 'We’re coming too, 5 min 🙌'],
  ['Unde ne vedem? Eu sunt lângă Central Stage.', 'Where do we meet? I’m by Central Stage.'],
  ['Coada la Ursus Remix e mică acum.', 'The Ursus Remix queue is short right now.'],
  ['Ok, ne vedem acolo!', 'Ok, see you there!'],
];

/** Kept for the session so the thread survives switching tabs. */
let chatLog: ChatMsg[] | null = null;
let nextId = 1;

function seed(): ChatMsg[] {
  const now = Date.now();
  return [
    { id: nextId++, from: 'Ana', text: ['Am ajuns la Arena. Voi unde sunteți?', 'Made it to the Arena. Where are you?'], atMs: now - 6 * 60_000 },
    { id: nextId++, from: 'Mihai', text: ['La KFC / Taco Bell, coada e de vreo 10 min.', 'At KFC / Taco Bell, about a 10 min queue.'], atMs: now - 4 * 60_000 },
  ];
}

function MockChat({ t, userZoneId }: { t: FanText; userZoneId: string | null }) {
  const [msgs, setMsgs] = useState<ChatMsg[]>(() => (chatLog ??= seed()));
  const zone = zoneOfVenue(userZoneId);
  const here = zone ? zoneText(zone.name, t.locale) : null;
  const [draft, setDraft] = useState('');
  const [typing, setTyping] = useState<string | null>(null);
  const replyIdx = useRef(0);
  const endRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(0);

  useEffect(() => {
    chatLog = msgs;
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [msgs, typing]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const send = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    setMsgs((m) => [...m, { id: nextId++, from: null, text, atMs: Date.now() }]);
    const who = FRIENDS[replyIdx.current % FRIENDS.length];
    const reply = REPLIES[replyIdx.current % REPLIES.length];
    replyIdx.current += 1;
    window.clearTimeout(timer.current);
    setTyping(who);
    timer.current = window.setTimeout(() => {
      setTyping(null);
      setMsgs((m) => [...m, { id: nextId++, from: who, text: reply, atMs: Date.now() }]);
    }, 1200);
  };

  return (
    <DemoTape className="social-chat">
      <p className="social-note" style={{ marginTop: 0 }}>
        {t.L(
          'Prototip demo: Ana și Mihai sunt prieteni simulați, mesajele nu pleacă de pe telefon.',
          'Demo prototype: Ana and Mihai are simulated friends, messages never leave this phone.',
        )}
      </p>
      <ol className="social-thread" aria-label={t.L('Mesaje', 'Messages')} aria-live="polite">
        {msgs.map((m) => (
          <li key={m.id} className="social-msg" data-mine={m.from === null ? '1' : '0'}>
            {m.from && <span className="social-msg-from">{m.from}</span>}
            <span className="social-msg-text">{typeof m.text === 'string' ? m.text : t.L(m.text[0], m.text[1])}</span>
            <span className="social-msg-time num">{fmtFestivalTime(m.atMs)}</span>
          </li>
        ))}
        {typing && (
          <li className="social-msg social-typing" data-mine="0">
            <span className="social-msg-from">{typing}</span>
            <span className="social-msg-text">{t.L('scrie…', 'typing…')}</span>
          </li>
        )}
      </ol>
      <div ref={endRef} />
      <form className="social-compose" onSubmit={send}>
        {here && (
          <button
            type="button"
            className="qr-btn qr-btn-quiet social-share"
            onClick={() => setDraft(t.L(`Sunt la ${here}, vino la mine 📍`, `I’m at ${here}, come find me 📍`))}
            aria-label={t.L('Scrie zona în care ești', 'Say which zone you are in')}
          >
            <MapPin size={16} aria-hidden="true" />
          </button>
        )}
        <input
          className="social-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t.L('Scrie un mesaj…', 'Write a message…')}
          aria-label={t.L('Mesaj', 'Message')}
          maxLength={280}
        />
        <button type="submit" className="qr-btn qr-btn-primary social-send" disabled={!draft.trim()} aria-label={t.L('Trimite', 'Send')}>
          <ArrowUp size={18} aria-hidden="true" />
        </button>
      </form>
    </DemoTape>
  );
}
