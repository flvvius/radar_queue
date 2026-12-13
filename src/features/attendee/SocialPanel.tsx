import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowUp, Bell, MapPin, Ticket, Users } from 'lucide-react';
import { DemoTape } from '@/components/DemoTape';
import { fmtFestivalTime } from '@/engine/campaign-drafts';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { clearNotificationHistory, useNotificationHistory, type NotificationEntry } from './notification-history';
import './social.css';

export type SocialSection = 'squad' | 'alerts' | 'chat';

/** Segmented switch at the top of Social: Grup · Notificări · Chat. */
export function SocialSwitch({ value, onChange, unread }: { value: SocialSection; onChange: (s: SocialSection) => void; unread?: number }) {
  const t = useFanPrefs();
  const items: Array<{ id: SocialSection; label: string }> = [
    { id: 'squad', label: t.L('Grup', 'Squad') },
    { id: 'alerts', label: t.L('Notificări', 'Notifications') },
    { id: 'chat', label: 'Chat' },
  ];
  return (
    <div className="seg social-seg" role="group" aria-label={t.L('Secțiuni Social', 'Social sections')}>
      {items.map((it) => (
        <button key={it.id} type="button" aria-pressed={value === it.id} onClick={() => onChange(it.id)}>
          {it.label}
          {it.id === 'alerts' && !!unread && value !== 'alerts' && (
            <span className="social-unread num" aria-label={`${unread} ${t.L('noi', 'new')}`}>
              {unread}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** Notificări and Chat sections; Grup stays in SquadTab. Same scroll shell as the other fan tabs. */
export function SocialPanel({ section, top, onOpenVenue }: { section: Exclude<SocialSection, 'squad'>; top: ReactNode; onOpenVenue: (venueId: string) => void }) {
  const t = useFanPrefs();
  return (
    <div className="no-scrollbar qa-scroll social-scroll">
      <div style={{ marginBottom: 12 }}>{top}</div>
      <h1 className="text-title" style={{ margin: '4px 0 0', color: 'var(--ink)' }}>
        {section === 'alerts' ? t.L('Notificări', 'Notifications') : t.L('Chat grup', 'Squad chat')}
      </h1>
      {section === 'alerts' ? <NotificationHistory t={t} onOpenVenue={onOpenVenue} /> : <MockChat t={t} />}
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
  if (items.length === 0) {
    return (
      <p className="social-empty">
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
        {t.L(
          `Ultimele ${items.length} notificări, păstrate doar pe acest telefon.`,
          `Your last ${items.length} notifications, kept on this phone only.`,
        )}
      </p>
      <ul className="social-list" aria-label={t.L('Istoric notificări', 'Notification history')}>
        {items.map((n) => {
          const body = (
            <>
              <span className="social-kind" data-kind={n.kind}>{kindIcon(n.kind)}</span>
              <span className="social-copy">
                <span className="social-title">{n.title}</span>
                <span className="social-body">{n.body}</span>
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
      <button type="button" className="qr-btn qr-btn-quiet social-clear" onClick={clearNotificationHistory}>
        {t.L('Șterge istoricul', 'Clear history')}
      </button>
    </>
  );
}

/* ---------- Mock chat prototype (demo only: nothing is sent) ---------- */

interface ChatMsg {
  id: number;
  from: string | null; // null = the fan
  text: string;
  atMs: number;
}

const FRIENDS = ['Ana', 'Mihai'];
const REPLIES = {
  ro: ['Venim și noi în 5 min 🙌', 'Unde ne vedem? Eu sunt lângă Central Stage.', 'Coada la Sunset Bar e mică acum.', 'Ok, ne vedem acolo!'],
  en: ['We’re coming too, 5 min 🙌', 'Where do we meet? I’m by Central Stage.', 'The Sunset Bar queue is short right now.', 'Ok, see you there!'],
};

/** Kept for the session so the thread survives switching tabs. */
let chatLog: ChatMsg[] | null = null;
let nextId = 1;

function seed(t: FanText): ChatMsg[] {
  const now = Date.now();
  return [
    { id: nextId++, from: 'Ana', text: t.L('Am ajuns la Arena. Voi unde sunteți?', 'Made it to the Arena. Where are you?'), atMs: now - 6 * 60_000 },
    { id: nextId++, from: 'Mihai', text: t.L('La food court, coada e de vreo 10 min.', 'At the food court, about a 10 min queue.'), atMs: now - 4 * 60_000 },
  ];
}

function MockChat({ t }: { t: FanText }) {
  const [msgs, setMsgs] = useState<ChatMsg[]>(() => (chatLog ??= seed(t)));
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
    const pool = REPLIES[t.locale === 'en' ? 'en' : 'ro'];
    const reply = pool[replyIdx.current % pool.length];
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
            <span className="social-msg-text">{m.text}</span>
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
        <button
          type="button"
          className="qr-btn qr-btn-quiet social-share"
          onClick={() => setDraft(t.L('Sunt aici, vino la mine 📍', 'I’m here, come find me 📍'))}
          aria-label={t.L('Scrie că ești aici', 'Say where you are')}
        >
          <MapPin size={16} aria-hidden="true" />
        </button>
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
