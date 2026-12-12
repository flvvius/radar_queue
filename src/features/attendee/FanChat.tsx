import { useEffect, useRef, useState } from 'react';
import { ArrowUp, MapPin, X } from 'lucide-react';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import './fan-chat.css';

interface Msg {
  role: 'user' | 'assistant';
  content: string;
  venueIds?: string[];
}

const SUGGESTIONS = [
  'Unde e cel mai liber bar?',
  'Cea mai apropiată toaletă',
  'Unde găsesc apă?',
  'Cum ajung la Central Stage?',
];

const GREETING: Msg = {
  role: 'assistant',
  content: 'Salut! Întreabă-mă unde e coadă mică sau cum ajungi undeva. Văd cozile live.',
};

export function FanChat({
  userZoneId,
  isOnline,
  onClose,
  onShowVenue,
}: {
  userZoneId: string | null;
  isOnline: boolean;
  onClose: () => void;
  onShowVenue: (venueId: string) => void;
}) {
  const [msgs, setMsgs] = useState<Msg[]>([GREETING]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [msgs, busy]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const send = async (text: string) => {
    const q = text.trim();
    if (!q || busy) return;
    const next = [...msgs, { role: 'user' as const, content: q }];
    setMsgs(next);
    setDraft('');
    setBusy(true);
    try {
      const res = await fetch('/api/fan/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: next.filter((m) => m !== GREETING).map(({ role, content }) => ({ role, content })),
          fromVenueId: userZoneId ?? undefined,
          locale: 'ro',
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; reply?: string; venueIds?: string[]; error?: string } | null;
      if (!res.ok || !data?.ok || !data.reply) {
        const why = data?.error === 'RATE_LIMITED' ? 'Prea multe întrebări într-un minut. Mai încearcă puțin mai târziu.' : 'Nu am putut răspunde acum. Încearcă din nou.';
        setMsgs((m) => [...m, { role: 'assistant', content: why }]);
      } else {
        setMsgs((m) => [...m, { role: 'assistant', content: data.reply!, venueIds: data.venueIds ?? [] }]);
      }
    } catch {
      setMsgs((m) => [...m, { role: 'assistant', content: 'Fără conexiune. Harta și cozile salvate merg în continuare.' }]);
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  const fromName = userZoneId ? VENUE_BY_ID[userZoneId]?.shortName : null;

  return (
    <div className="fc-backdrop" onClick={onClose}>
      <section
        className="fc-panel animate-fade-up"
        role="dialog"
        aria-modal="true"
        aria-label="Întreabă Queue Radar"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="fc-head">
          <div>
            <div className="fc-title">Întreabă</div>
            <div className="fc-sub num">{fromName ? `Ești lângă ${fromName}` : 'Cozi live · direcții pe jos'}</div>
          </div>
          <button type="button" className="qr-btn fc-close" onClick={onClose} aria-label="Închide chatul">
            <X size={18} />
          </button>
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
              <div className="fc-bubble fc-typing" aria-label="Se scrie răspunsul">
                <span />
                <span />
                <span />
              </div>
            </div>
          )}
        </div>

        {msgs.length === 1 && (
          <div className="fc-suggest no-scrollbar">
            {SUGGESTIONS.map((s) => (
              <button key={s} type="button" className="fc-chip" onClick={() => void send(s)} disabled={!isOnline}>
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
            placeholder={isOnline ? 'Ex: unde e coadă mică la mâncare?' : 'Offline · chatul are nevoie de internet'}
            maxLength={500}
            disabled={!isOnline}
            aria-label="Întrebarea ta"
          />
          <button type="submit" className="qr-btn qr-btn-accent fc-send" disabled={!draft.trim() || busy || !isOnline} aria-label="Trimite">
            <ArrowUp size={18} strokeWidth={2.4} />
          </button>
        </form>
      </section>
    </div>
  );
}
