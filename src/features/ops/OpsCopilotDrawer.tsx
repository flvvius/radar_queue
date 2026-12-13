import { useCallback, useEffect, useRef, useState } from 'react';
import type { CopilotResponse, CopilotToolArtifact } from '@/engine/types';
import { LoaderCircle, Mic } from 'lucide-react';
import { useRadar } from '@/lib/radar-client';
import { VENUE_BY_ID } from '@/engine/nibiru-venues';
import { OfferReviewEditor } from './OfferReviewEditor';

/*
 * Ops copilot: RO/EN questions, optional push-to-talk (Web Speech), answers as
 * headline + up to 3 bullets + tool chips + latency, and one suggested action
 * that only runs when a human presses "Aprob".
 */

type Locale = 'ro' | 'en';

/** First quick question: asks why the bar that is busy now fills up, never about a calm one. */
function firstQuestion(locale: Locale, venues: Record<string, { effectiveWaitMin: number; opStatus?: string }> | undefined): string {
  let best: { name: string; wait: number } | null = null;
  for (const [id, v] of Object.entries(venues ?? {})) {
    const node = VENUE_BY_ID[id];
    if (!node || node.kind !== 'bar' || v.opStatus === 'closed') continue;
    if (!best || v.effectiveWaitMin > best.wait) best = { name: node.shortName, wait: v.effectiveWaitMin };
  }
  if (best && best.wait >= 8) return locale === 'en' ? `Why is ${best.name} filling up now?` : `De ce se umple ${best.name} acum?`;
  return locale === 'en' ? 'Where is the longest queue right now?' : 'Unde e cea mai lungă coadă acum?';
}

const QUICK: Record<Locale, string[]> = {
  ro: [
    'De ce se umple BAR 13 acum?',
    'Ce se întâmplă dacă setul întârzie 10 minute?',
    'Cât a adus Ursus în ultima oră?',
    'Ce fac dacă pică POS-ul la Ursus Remix?',
  ],
  en: [
    'Why is BAR 13 filling up now?',
    'What if the set runs 10 minutes late?',
    'What did Ursus get for its money in the last hour?',
    'What do we do if Ursus Remix POS goes down?',
  ],
};

const TOOL_LABEL: Record<Locale, Record<CopilotToolArtifact['tool'], string>> = {
  ro: {
    get_live_venue_telemetry: 'telemetrie live',
    inspect_anomalies: 'anomalii',
    run_digital_twin_what_if: 'what-if twin',
    compute_rebalance_plan: 'plan de împărțire',
    get_sponsor_roi_report: 'ROI sponsori',
    draft_attendee_copy: 'text pentru fani',
  },
  en: {
    get_live_venue_telemetry: 'live telemetry',
    inspect_anomalies: 'anomalies',
    run_digital_twin_what_if: 'twin what-if',
    compute_rebalance_plan: 'rebalance plan',
    get_sponsor_roi_report: 'sponsor ROI',
    draft_attendee_copy: 'fan copy',
  },
};

/** Drawer chrome per locale; the answer text itself comes from the server in the asked locale. */
const UI = {
  ro: {
    placeholder: 'Întreabă despre cozi, sponsori, what-if…',
    inputLabel: 'Întrebare pentru copilot',
    langLabel: 'Limba',
    ask: 'Întreabă',
    cancel: 'Anulează',
    talk: 'Ține și vorbește',
    talkTitle: 'Ține apăsat și vorbește',
    listening: '● Ascult…',
    running: 'Copilotul rulează uneltele…',
    llm: 'LLM + unelte',
    rules: 'reguli deterministe',
    proposed: 'Acțiune propusă · cere aprobare umană',
    approve: 'Aprob',
    approved: '✓ Aprobat',
    edit: 'Editează',
    noAnswer: 'Copilotul nu a răspuns. Încearcă din nou.',
    offerChanged: 'Oferta s-a schimbat. Verifică noua propunere înainte de aprobare.',
    notApplied: 'Acțiunea nu a fost aplicată.',
  },
  en: {
    placeholder: 'Ask about queues, sponsors, what-if…',
    inputLabel: 'Question for the copilot',
    langLabel: 'Language',
    ask: 'Ask',
    cancel: 'Cancel',
    talk: 'Hold to talk',
    talkTitle: 'Hold and speak',
    listening: '● Listening…',
    running: 'The copilot is running its tools…',
    llm: 'LLM + tools',
    rules: 'deterministic rules',
    proposed: 'Suggested action · needs human approval',
    approve: 'Approve',
    approved: '✓ Approved',
    edit: 'Edit',
    noAnswer: 'The copilot did not answer. Try again.',
    offerChanged: 'The offer changed. Check the new proposal before approving.',
    notApplied: 'The action was not applied.',
  },
} satisfies Record<Locale, Record<string, string>>;

/* Minimal Web Speech typings (not in lib.dom). */
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
}
type SpeechCtor = new () => SpeechRecognitionLike;

function speechCtor(): SpeechCtor | null {
  const w = window as unknown as { SpeechRecognition?: SpeechCtor; webkitSpeechRecognition?: SpeechCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function OpsCopilotDrawer() {
  const { askCopilot, approveCampaign, runConductor, setStaffVenueStatus, state, isOnline, connected } = useRadar();
  const proposal = state?.proposedCampaign;
  const proposalKey = proposal ? `${proposal.campaignId}:${proposal.totalCap}` : null;
  const reviewedProposal = useRef<string | null>(null);
  const [locale, setLocale] = useState<Locale>('ro');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<CopilotResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [actionState, setActionState] = useState<'idle' | 'running' | 'done' | 'failed'>('idle');
  const [reviewing, setReviewing] = useState(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const canSpeak = typeof window !== 'undefined' && speechCtor() !== null;
  const t = UI[locale];

  // Each question gets a token; cancel, a newer question or unmount bumps it, so a late
  // reply (or its background refine) never lands on screen. askCopilot takes no signal.
  const askSeq = useRef(0);
  useEffect(
    () => () => {
      askSeq.current++;
      recRef.current?.abort();
    },
    [],
  );
  const cancelAsk = () => {
    askSeq.current++;
    setBusy(false);
  };

  const ask = useCallback(
    async (q: string) => {
      const text = q.trim();
      if (!text || busy) return;
      const n = ++askSeq.current;
      const current = () => n === askSeq.current;
      setQuery(text);
      setBusy(true);
      setError(null);
      setActionState('idle');
      // An offer editor left open belongs to the old answer: approving it would mark the new answer's action done.
      setReviewing(false);
      // The offer as it stood when asked; it counts as reviewed only once an answer shows.
      const askedAbout = proposalKey;
      const t0 = performance.now();
      try {
        const res = await askCopilot(text, locale, 'fast');
        if (!current()) return;
        if (!res || typeof res.headline !== 'string') throw new Error('bad response');
        setAnswer({ ...res, latencyMs: res.latencyMs || Math.round(performance.now() - t0) });
        reviewedProposal.current = askedAbout;
        // Haiku rewrite in the background; swap it in only if this question is still on screen.
        void askCopilot(text, locale, 'refine')
          .then((refined) => {
            if (!current() || refined?.engineMode !== 'llm_tools' || typeof refined.headline !== 'string') return;
            setAnswer((cur) => (cur && cur.id === res.id ? { ...refined, id: res.id } : cur));
          })
          .catch(() => undefined);
      } catch {
        if (!current()) return;
        // Don't leave an older answer (and its action button) under a question it didn't answer.
        setAnswer(null);
        setError(UI[locale].noAnswer);
      } finally {
        if (current()) setBusy(false);
      }
    },
    [askCopilot, busy, locale, proposalKey],
  );

  const startTalk = () => {
    const Ctor = speechCtor();
    if (!Ctor || listening) return;
    try {
      const rec = new Ctor();
      rec.lang = locale === 'ro' ? 'ro-RO' : 'en-US';
      rec.interimResults = true;
      rec.continuous = false;
      let finalText = '';
      rec.onresult = (e) => {
        finalText = Array.from(e.results)
          .map((r) => r[0]?.transcript ?? '')
          .join(' ');
        setQuery(finalText);
      };
      rec.onerror = () => setListening(false);
      rec.onend = () => {
        setListening(false);
        if (finalText.trim()) void ask(finalText);
      };
      recRef.current = rec;
      rec.start();
      setListening(true);
    } catch {
      setListening(false);
    }
  };
  const stopTalk = () => {
    try {
      recRef.current?.stop();
    } catch {
      // already stopped
    }
  };

  const runSuggested = async () => {
    const a = answer?.suggestedAction;
    // No second mutation from a double tap while the first is in flight.
    if (!a || actionState === 'running') return;
    setError(null);
    setActionState('running');
    try {
      if (a.type === 'APPROVE_CAMPAIGN') {
        if (!proposalKey || proposalKey !== reviewedProposal.current) {
          throw new Error(t.offerChanged);
        }
        await approveCampaign();
      }
      // a toggle: if someone switched the heatwave on meanwhile, "Aprob" must not turn it off
      else if (a.type === 'TRIGGER_HEATWAVE') {
        if (!state?.heatwaveActive) await runConductor('toggle_heatwave');
      }
      else if (a.type === 'PAUSE_BROKEN_BAR') await setStaffVenueStatus(a.venueId ?? 'sunset-bar', 'paused_pos');
      else if (a.type === 'SWITCH_PROMENADE') await runConductor('set_mode', { mode: 'promenade' });
      setActionState('done');
    } catch (e) {
      // Server messages are Romanian; in EN show our own line instead.
      setError(e instanceof Error && (locale === 'ro' || e.message === t.offerChanged) ? e.message : t.notApplied);
      setActionState('failed');
    }
  };

  return (
    <div className="ops-panel-scroll ops-copilot">
      <div className="ops-sec-head">
        {/* the tab already says «Copilot»: keep the heading for screen readers only */}
        <h2 className="sr-only">Copilot Ops</h2>
        <div className="seg" role="group" aria-label={t.langLabel} style={{ marginLeft: 'auto' }}>
          {(['ro', 'en'] as const).map((l) => (
            <button key={l} type="button" aria-pressed={locale === l} onClick={() => setLocale(l)}>
              {l.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      <form
        className="ops-ask"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(query);
        }}
      >
        <input
          className="ops-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.placeholder}
          aria-label={t.inputLabel}
        />
        {canSpeak && (
          <button
            type="button"
            className={`qr-btn qr-btn-quiet ops-btn-sm ${listening ? 'is-live' : ''}`}
            onPointerDown={startTalk}
            onPointerUp={stopTalk}
            onPointerLeave={() => listening && stopTalk()}
            onPointerCancel={stopTalk}
            onKeyDown={(e) => {
              if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
                e.preventDefault();
                startTalk();
              }
            }}
            onKeyUp={(e) => {
              if (e.key === ' ' || e.key === 'Enter') stopTalk();
            }}
            onBlur={() => listening && stopTalk()}
            aria-pressed={listening}
            // a question said while another runs would be dropped by ask()
            disabled={busy && !listening}
            title={t.talkTitle}
          >
            {!listening && <Mic size="1.05em" strokeWidth={2.3} aria-hidden="true" />}
            {listening ? t.listening : t.talk}
          </button>
        )}
        {busy ? (
          // distinct keys: a double-click on «Întreabă» must not land on «Anulează» in the same node
          <button key="cancel" type="button" className="qr-btn qr-btn-quiet ops-btn-sm" onClick={cancelAsk}>
            {t.cancel}
          </button>
        ) : (
          <button key="ask" type="submit" className="qr-btn qr-btn-accent ops-btn-sm" disabled={!query.trim()}>
            {t.ask}
          </button>
        )}
      </form>

      <div className="ops-quick">
        {[firstQuestion(locale, state?.venues), ...QUICK[locale].slice(1)].map((q) => (
          <button key={q} type="button" className="ops-chip-btn" onClick={() => void ask(q)} aria-disabled={busy} style={busy ? { opacity: 0.5, cursor: "default" } : undefined}>
            {q}
          </button>
        ))}
      </div>

      {error && <p className="ops-note" role="alert" style={{ color: 'var(--build)' }}>▲ {error}</p>}
      {busy && !answer && (
        <p className="ops-note ops-answer-q">
          <LoaderCircle size="1.05em" strokeWidth={2.2} aria-hidden="true" className="animate-spin" />
          {t.running}
        </p>
      )}

      {answer && (
        <section className="ops-answer" aria-live="polite" style={{ opacity: busy ? 0.5 : 1 }}>
          <div className="ops-answer-q">
            <span>{answer.query}</span>
          </div>
          <h3 className="ops-answer-h text-display">{answer.headline}</h3>
          <ul className="ops-bullets">
            {answer.bullets.slice(0, 3).map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
          <div className="ops-chips">
            {answer.artifacts.map((a, i) => (
              <span key={`${a.tool}-${i}`} className="ops-chip" title={a.summary}>
                {TOOL_LABEL[locale][a.tool] ?? a.tool}
              </span>
            ))}
            <span className="ops-chip ops-chip-quiet">{answer.latencyMs < 1 ? '<1' : Math.round(answer.latencyMs)} ms</span>
            <span className="ops-chip ops-chip-quiet">
              {answer.engineMode === 'llm_tools' ? t.llm : t.rules}
            </span>
          </div>

          {answer.suggestedAction && (
            <div className="ops-suggest">
              <div>
                <div className="ops-kicker kicker">{t.proposed}</div>
                <div className="ops-suggest-label">{answer.suggestedAction.label}</div>
              </div>
              <button
                type="button"
                className="qr-btn qr-btn-accent ops-btn-sm"
                onClick={() => void runSuggested()}
                disabled={
                  !isOnline ||
                  !connected ||
                  busy ||
                  actionState === 'running' ||
                  actionState === 'done' ||
                  // an offer that changed or went away since the answer can only fail
                  (answer?.suggestedAction?.type === 'APPROVE_CAMPAIGN' && (!proposalKey || proposalKey !== reviewedProposal.current))
                }
              >
                {actionState === 'done' ? t.approved : actionState === 'running' ? '…' : t.approve}
              </button>
              {answer.suggestedAction.type === 'APPROVE_CAMPAIGN' && proposal && actionState !== 'done' && (
                <button type="button" className="qr-btn qr-btn-quiet ops-btn-sm" onClick={() => setReviewing(true)}>
                  {t.edit}
                </button>
              )}
            </div>
          )}
          {reviewing && (
            <OfferReviewEditor
              sourceLabel="Copilot"
              onClose={() => setReviewing(false)}
              onApproved={() => setActionState('done')}
            />
          )}
        </section>
      )}
    </div>
  );
}

export default OpsCopilotDrawer;
