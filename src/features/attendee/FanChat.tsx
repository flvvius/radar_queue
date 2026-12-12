import { useEffect, useRef, useState } from 'react';
import { ArrowUp, MapPin, X } from 'lucide-react';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { DEFAULT_FROM, rulesAnswer, venueTable, type ChatLocale } from '@/engine/fan-chat-rules';
import type { VenueLiveState } from '@/engine/types';
import './fan-chat.css';

interface Msg {
  role: 'user' | 'assistant';
  content: string;
  venueIds?: string[];
  greeting?: boolean;
}

const LOCALE_KEY = 'qr_chat_locale';

const T = {
  ro: {
    suggestions: ['Unde e cel mai liber bar?', 'Cea mai apropiată toaletă', 'Unde găsesc apă?', 'Cum ajung la Central Stage?'],
    greeting: 'Salut! Întreabă-mă unde e coadă mică sau cum ajungi undeva. Văd cozile live.',
    title: 'Întreabă',
    near: (n: string) => `Ești lângă ${n}`,
    sub: 'Cozi live · direcții pe jos',
    subOffline: 'Fără semnal · cozi salvate pe telefon',
    dialog: 'Întreabă Queue Radar',
    close: 'Închide chatul',
    typing: 'Se scrie răspunsul',
    placeholder: 'Ex: unde e coadă mică la mâncare?',
    placeholderOffline: 'Fără semnal · răspund din cozile salvate',
    input: 'Întrebarea ta',
    send: 'Trimite',
    rateLimited: 'Prea multe întrebări într-un minut. Mai încearcă puțin mai târziu.',
    offlineHead: 'Fără semnal · după ultimele cozi salvate:',
    fallbackHead: 'Asistentul nu răspunde acum · după cozile de pe telefon:',
    switchTo: 'English',
  },
  en: {
    suggestions: ['Where is the shortest bar queue?', 'Nearest toilet', 'Where can I get water?', 'How do I get to Central Stage?'],
    greeting: 'Hi! Ask me where the queues are short or how to get somewhere. I see the live queues.',
    title: 'Ask',
    near: (n: string) => `You are near ${n}`,
    sub: 'Live queues · walking directions',
    subOffline: 'Offline · queues saved on this phone',
    dialog: 'Ask Queue Radar',
    close: 'Close chat',
    typing: 'Writing the answer',
    placeholder: 'E.g. where is a short food queue?',
    placeholderOffline: 'Offline · answering from saved queues',
    input: 'Your question',
    send: 'Send',
    rateLimited: 'Too many questions in a minute. Try again shortly.',
    offlineHead: 'Offline · from the last saved queues:',
    fallbackHead: 'The assistant is not answering · from the queues on this phone:',
    switchTo: 'Română',
  },
} as const;

function initialLocale(): ChatLocale {
  try {
    const saved = localStorage.getItem(LOCALE_KEY);
    if (saved === 'ro' || saved === 'en') return saved;
  } catch {
    // private mode: fall through to the browser language
  }
  const lang = typeof navigator !== 'undefined' ? navigator.language : 'ro';
  return /^ro\b/i.test(lang) || !lang ? 'ro' : 'en';
}

export function FanChat({
  userZoneId,
  isOnline,
  live,
  onClose,
  onShowVenue,
}: {
  userZoneId: string | null;
  isOnline: boolean;
  /** Last venue state the phone holds: the offline answer comes from it */
  live: Record<string, VenueLiveState>;
  onClose: () => void;
  onShowVenue: (venueId: string) => void;
}) {
  const [locale, setLocale] = useState<ChatLocale>(initialLocale);
  const t = T[locale];
  const [msgs, setMsgs] = useState<Msg[]>(() => [{ role: 'assistant', content: T[initialLocale()].greeting, greeting: true }]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [msgs, busy]);

  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  // Modal: focus moves in (to Close, so no keyboard pops up on phones), Tab stays inside, and focus goes back on close.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => before?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const els = [...panelRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')];
      if (!els.length) return;
      const first = els[0];
      const last = els[els.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const switchLocale = () => {
    const next: ChatLocale = locale === 'ro' ? 'en' : 'ro';
    setLocale(next);
    try {
      localStorage.setItem(LOCALE_KEY, next);
    } catch {
      // keeps working for this session
    }
    // the untouched greeting follows the language
    setMsgs((m) => m.map((x) => (x.greeting ? { ...x, content: T[next].greeting } : x)));
  };

  /** Same rules the server falls back to, over the waits cached on the phone. */
  const localAnswer = (q: string, serverFailed = false): Msg => {
    const from = userZoneId && VENUE_BY_ID[userZoneId] ? userZoneId : DEFAULT_FROM;
    const r = rulesAnswer(venueTable({ venues: live }, from), q, from, locale);
    // Online but the server failed: don't call it "Offline".
    const head = serverFailed ? t.fallbackHead : t.offlineHead;
    return { role: 'assistant', content: `${head}\n${r.reply}`, venueIds: r.venueIds };
  };

  const send = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    const next = [...msgs, { role: 'user' as const, content: q }];
    setMsgs(next);
    setDraft('');
    if (!isOnline) {
      setMsgs((m) => [...m, localAnswer(q)]);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch('/api/fan/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: next.filter((m) => !m.greeting).map(({ role, content }) => ({ role, content })),
          fromVenueId: userZoneId ?? undefined,
          locale,
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; reply?: string; venueIds?: string[]; error?: string } | null;
      if (data?.error === 'RATE_LIMITED') {
        setMsgs((m) => [...m, { role: 'assistant', content: t.rateLimited }]);
      } else if (!res.ok || !data?.ok || !data.reply) {
        setMsgs((m) => [...m, localAnswer(q, true)]);
      } else {
        setMsgs((m) => [...m, { role: 'assistant', content: data.reply!, venueIds: data.venueIds ?? [] }]);
      }
    } catch {
      // network dropped mid-question: answer from the saved waits
      setMsgs((m) => [...m, localAnswer(q)]);
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  const fromName = userZoneId ? VENUE_BY_ID[userZoneId]?.shortName : null;

  return (
    <div className="fc-backdrop" onClick={onClose}>
      <section
        ref={panelRef}
        className="fc-panel animate-fade-up"
        role="dialog"
        aria-modal="true"
        aria-label={t.dialog}
        lang={locale}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="fc-head">
          <div>
            <div className="fc-title">{t.title}</div>
            <div className="fc-sub num">{!isOnline ? t.subOffline : fromName ? t.near(fromName) : t.sub}</div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button type="button" className="fc-chip" onClick={switchLocale} lang={locale === 'ro' ? 'en' : 'ro'}>
              {t.switchTo}
            </button>
            <button ref={closeRef} type="button" className="qr-btn fc-close" onClick={onClose} aria-label={t.close}>
              <X size={18} />
            </button>
          </div>
        </header>

        <div className="fc-list no-scrollbar" ref={listRef} aria-live="polite">
          {msgs.map((m, i) => (
            <div key={i} className={`fc-msg fc-${m.role}`}>
              <div className="fc-bubble">{m.content}</div>
              {!!m.venueIds?.length && (
                <div className="fc-venues">
                  {m.venueIds.map((id) => (
                    <button key={id} type="button" className="fc-venue" onClick={() => onShowVenue(id)}>
                      <MapPin size={14} aria-hidden="true" />
                      <span>{VENUE_BY_ID[id]?.shortName ?? id}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
          {busy && (
            <div className="fc-msg fc-assistant">
              <div className="fc-bubble fc-typing" aria-label={t.typing}>
                <span />
                <span />
                <span />
              </div>
            </div>
          )}
        </div>

        {msgs.length === 1 && (
          <div className="fc-suggest no-scrollbar">
            {t.suggestions.map((s) => (
              <button key={s} type="button" className="fc-chip" onClick={() => void send(s)}>
                {s}
              </button>
            ))}
          </div>
        )}

        <form
          className="fc-form"
          onSubmit={(e) => {
            e.preventDefault();
            void send(draft);
          }}
        >
          <input
            ref={inputRef}
            className="fc-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={isOnline ? t.placeholder : t.placeholderOffline}
            maxLength={500}
            aria-label={t.input}
          />
          <button type="submit" className="qr-btn qr-btn-accent fc-send" disabled={!draft.trim() || busy} aria-label={t.send}>
            <ArrowUp size={18} strokeWidth={2.4} />
          </button>
        </form>
      </section>
    </div>
  );
}
