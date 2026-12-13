import { useCallback, useEffect, useRef, useState } from 'react';
import { Footprints } from 'lucide-react';
import { useRadar } from '@/lib/radar-client';
import type { IssuedVoucher } from '@/engine/types';
import { FLASH_KINDS, passExpiresAtSec, type FlashKind } from '@/engine/flash-activations';
import { activePassOf } from '@/engine/active-pass';
import { redeemAllowance } from '@/engine/redemption-window';
import { QrSvg } from '@/components/QrSvg';
import './flash-activation-card.css';
import { useFanPrefs } from '@/lib/fan-prefs';
import { timeoutSignal } from '@/lib/timeout-signal';
import { FLASH_KIND_EN, flashClaimError, flashPerk, flashTitle } from './flash-text';
import { placeName } from './place-queues';
import { refreshFlash, subscribeFlash } from './flash-feed';

/*
 * Fan card for a live flash activation near the fan's zone. Before the claim: offer clock, slots left, walk time and
 * a Claim. After it: only the signed pass (venue, QR, code, one deadline), kept on the phone for offline scans.
 */

interface FlashPublic {
  id: string;
  kind: FlashKind;
  titleRo: string;
  perkRo: string;
  sponsorName: string;
  spotVenueId: string;
  spotName: string;
  jamVenueId: string;
  jamName: string;
  walkMin: number;
  endsAtMs: number;
  slotsLeft: number;
  nearVenueIds: string[];
}

const PASSES_KEY = 'qr_flash_passes';

function readPasses(): IssuedVoucher[] {
  try {
    const raw = localStorage.getItem(PASSES_KEY);
    const list = raw ? (JSON.parse(raw) as IssuedVoucher[]) : [];
    return Array.isArray(list) ? list.filter((p) => p.expiresAtSec * 1000 > Date.now() - 10 * 60_000) : [];
  } catch {
    return [];
  }
}

function writePasses(list: IssuedVoucher[]): void {
  try {
    localStorage.setItem(PASSES_KEY, JSON.stringify(list.slice(0, 10)));
  } catch {
    // private mode: the pass still shows until reload
  }
}

const KIND_EN = FLASH_KIND_EN;

function mmss(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function FlashActivationCard({
  userZoneId,
  isOnline,
  heldPass = null,
}: {
  userZoneId: string | null;
  isOnline: boolean;
  /** The fan's active pass from any offer: no new claim until it is used or expires */
  heldPass?: IssuedVoucher | null;
}) {
  const t = useFanPrefs();
  const [items, setItems] = useState<FlashPublic[]>([]);
  const [storedPasses, setPasses] = useState<IssuedVoucher[]>(readPasses);
  // the store is per phone: another identity's pass (logout, new session) is not this fan's
  const { deviceId } = useRadar();
  const passes = storedPasses.filter((p) => !p.claimedByDeviceId || p.claimedByDeviceId === deviceId);
  const [skew, setSkew] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');
  const [error, setError] = useState<string | null>(null);

  const storedRef = useRef(storedPasses);
  storedRef.current = storedPasses;
  // storage is written here, never inside a React state updater (updaters may run twice)
  const merge = useCallback((incoming: IssuedVoucher[]) => {
    if (!incoming.length) return;
    const byId = new Map(storedRef.current.map((p) => [p.voucherId, p]));
    for (const p of incoming) byId.set(p.voucherId, p);
    const next = [...byId.values()].sort((a, b) => b.issuedAtMs - a.issuedAtMs);
    storedRef.current = next;
    writePasses(next);
    setPasses(next);
  }, []);

  const onReply = useCallback(
    (reply: unknown) => {
      const d = reply as { ok: boolean; serverTimeMs?: number; activations?: FlashPublic[]; passes?: IssuedVoucher[] };
      if (!d.ok) return;
      setItems(d.activations ?? []);
      if (d.serverTimeMs) setSkew(d.serverTimeMs - Date.now());
      merge(d.passes ?? []);
    },
    [merge],
  );
  const refresh = useCallback(() => refreshFlash(), []);

  // Screen-only data: the shared /api/flash feed skips polls while the phone is locked or the
  // app is in the background, and catches up the moment it is visible again.
  useEffect(() => {
    if (!isOnline) return;
    return subscribeFlash(5000, onReply);
  }, [isOnline, onReply]);

  // The 1 s offer/pass clock runs only while something is on screen to count down.
  const hasClock = items.length > 0 || storedPasses.some((p) => p.status === 'claimed');
  useEffect(() => {
    if (!hasClock) return;
    let c: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (c || document.visibilityState === 'hidden') return;
      setNow(Date.now());
      c = setInterval(() => setNow(Date.now()), 1000);
    };
    const stop = () => {
      if (c) clearInterval(c);
      c = null;
    };
    const onVis = () => (document.visibilityState === 'hidden' ? stop() : start());
    start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [hasClock]);

  // Reserve is replaced by the pass: move focus onto that pass (before the tab's heading takes it).
  // Module-level: the first pass can switch the tab's layout and remount this card.
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusClaim || Date.now() - focusClaim.at > 3000) return;
    const el = wrapRef.current?.querySelector<HTMLElement>(`[data-flash-id="${CSS.escape(focusClaim.id)}"]`);
    if (!el) return;
    focusClaim = null;
    const a = document.activeElement;
    if (!a || a === document.body || (a instanceof HTMLButtonElement && a.disabled)) el.focus({ preventScroll: true });
  });

  const claim = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      const res = await fetch('/api/flash/claim', {
        method: 'POST',
        signal: timeoutSignal(12_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activationId: id }),
      });
      const d = (await res.json().catch(() => null)) as { ok: boolean; pass?: IssuedVoucher; reason?: string; messageRo?: string } | null;
      if (!d) setError(t.L('Serverul nu răspunde acum. Încearcă din nou.', 'The server is not responding. Try again.'));
      else if (d.ok && d.pass) {
        merge([d.pass]);
        focusClaim = { id, at: Date.now() };
        // the button that was pressed is replaced by the pass: say what happened
        setAnnounce(t.L(`Oferta e rezervată: ${d.pass.venueName}. Cod ${d.pass.shortCode}.`, `Offer reserved: ${flashTitle(d.pass.venueName, t)}. Code ${d.pass.shortCode}.`));
      }
      else setError(flashClaimError(d, t) ?? t.L('Nu s-a putut rezerva oferta.', 'Could not reserve the offer.'));
    } catch {
      setError(t.L('Fără conexiune. Încearcă din nou când revine rețeaua.', 'No connection. Try again when you are back online.'));
    }
    setBusy(null);
    void refresh();
  };

  const serverNow = now + skew;
  const passFor = (id: string) => passes.find((p) => p.campaignId === `flash-${id}` && p.status !== 'expired');
  const visible = items.filter((a) => a.endsAtMs > serverNow && (!userZoneId || a.nearVenueIds.includes(userZoneId) || passFor(a.id)));
  // a pass outlives its activation for a few minutes: keep showing it until it expires
  const orphanPasses = passes.filter(
    (p) => p.status === 'claimed' && p.expiresAtSec * 1000 > serverNow && !visible.some((a) => p.campaignId === `flash-${a.id}`),
  );
  if (!visible.length && !orphanPasses.length) return null;
  const held = heldPass ?? activePassOf(passes, serverNow) ?? null;

  return (
    <div className="fac-wrap" ref={wrapRef}>
      <p className="sr-only" role="status">
        {announce}
      </p>
      {visible.map((a) => {
        const pass = passFor(a.id);
        // same policy as the server: walk from the fan's verified zone + buffer, never past the end
        const allowance = redeemAllowance(userZoneId, a.spotVenueId);
        const reachable = !!allowance && passExpiresAtSec(serverNow, a.endsAtMs, allowance) !== null;
        // the walk shown comes from the same start as `reachable`, so the two never disagree:
        // the fan's zone when known (already there: no walk); unknown start: the jam's walk, hidden when it can't be reached
        const walkMin =
          allowance?.basis === 'routed'
            ? Math.max(1, Math.ceil(allowance.walkSec / 60))
            : allowance?.basis === 'at_venue' || !reachable
              ? null
              : a.walkMin;
        const spec = FLASH_KINDS[a.kind];
        const unitOne = spec?.unitOneRo ?? 'bucată';
        const unitMany = spec?.unitManyRo ?? 'bucăți';
        const en = KIND_EN[a.kind];
        return (
          <section key={a.id} className="fac" data-flash-id={a.id} tabIndex={-1} aria-label={`${t.L('Activare flash', 'Flash activation')}: ${flashTitle(a.titleRo, t)}`}>
            {pass ? (
              /* After the claim only the pass matters: venue, code and its own deadline. No offer clock. */
              <div className="kicker">{t.L('Rezervarea ta', 'Your reservation')} · {a.sponsorName}</div>
            ) : (
              <div className="fac-top">
                <div>
                  <div className="kicker">{t.L('Activare flash', 'Flash activation')} · {a.sponsorName}</div>
                  <div className="fac-perk">{flashPerk(a.perkRo, t)}</div>
                  {/* The perk already says what and that it is free: here only where and how far. */}
                  <div className="fac-where num">
                    {placeName(a.spotName, t)}
                    {walkMin !== null && (
                      <>
                        {' '}·{' '}
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                          <Footprints size={13} strokeWidth={2.2} aria-hidden="true" />
                          {walkMin} min<span className="sr-only">{t.L(' pe jos', ' walk')}</span>
                        </span>
                      </>
                    )}
                  </div>
                </div>
                <div className="fac-clock">
                  {/* mm:ss alone reads like a time of day: say it's the offer that ends. */}
                  <div className="fac-figure num" aria-label={t.L(`Oferta se încheie în ${mmss(a.endsAtMs - serverNow)}`, `Offer ends in ${mmss(a.endsAtMs - serverNow)}`)}>
                    {mmss(a.endsAtMs - serverNow)}
                  </div>
                  <div className="fac-sub">{t.L('până se încheie', 'until it ends')}</div>
                  <div className="fac-sub">
                    {t.count(a.slotsLeft, [unitOne, unitMany], en?.unit ?? ['item', 'items'])} {t.L('în stoc', 'left')}
                  </div>
                </div>
              </div>
            )}
            {pass ? (
              <PassView pass={pass} serverNow={serverNow} isOnline={isOnline} perkRo={flashPerk(a.perkRo, t)} />
            ) : held ? (
              <p className="fac-note">
                {t.L(`Ai deja un voucher activ: ${held.venueName} (cod `, `You already have an active voucher: ${flashTitle(held.venueName, t)} (code `)}
                <span className="font-code">{held.shortCode}</span>
                {t.L(
                  '). Folosește-l sau lasă-l să expire, apoi poți rezerva această ofertă.',
                  '). Use it or let it expire, then you can reserve this offer.',
                )}
              </p>
            ) : a.slotsLeft <= 0 || !reachable ? (
              /* Nothing to tap: one line instead of a big disabled button on top of the Queues tab. */
              <p className="fac-note">
                {a.slotsLeft <= 0
                  ? t.L('Stocul s-a epuizat.', 'Out of stock.')
                  : t.L(
                      'Se încheie înainte să ajungi acolo, așa că nu-ți rezervăm ceva ce nu poți ridica.',
                      'It ends before you can get there, so we won’t reserve something you can’t pick up.',
                    )}
              </p>
            ) : (
              <>
                <button
                  type="button"
                  className="qr-btn qr-btn-accent fac-btn"
                  disabled={!isOnline || busy === a.id}
                  onClick={() => void claim(a.id)}
                >
                  {busy === a.id ? t.L('Se rezervă…', 'Reserving…') : t.L('Rezervă', 'Reserve')}
                </button>
                {!isOnline && (
                  <p className="fac-note">
                    {t.L(
                      'Ai nevoie de conexiune ca să rezervi oferta. Voucherul merge apoi și fără semnal.',
                      'You need a connection to reserve the offer. The voucher then works without signal too.',
                    )}
                  </p>
                )}
              </>
            )}
          </section>
        );
      })}
      {orphanPasses.map((p) => (
        <section key={p.voucherId} className="fac" aria-label={`${t.L('Voucher activare', 'Activation voucher')}: ${flashTitle(p.venueName, t)}`}>
          <div className="kicker">{t.L('Rezervarea ta', 'Your reservation')} · {p.sponsorName}</div>
          <PassView pass={p} serverNow={serverNow} isOnline={isOnline} />
        </section>
      ))}
      {error && (
        <p className="fac-note" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

let focusClaim: { id: string; at: number } | null = null;

// Festival time, whatever zone the phone is set to.
const CLOCK_FMT = new Intl.DateTimeFormat('ro-RO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Bucharest' });
function clockRo(ms: number): string {
  return CLOCK_FMT.format(ms);
}

/**
 * One pass, one state: usable (QR + code + a single deadline), used (compact, nothing to scan),
 * expired, or waiting for the network to confirm whether an offline scan happened.
 */
function PassView({ pass, serverNow, isOnline, perkRo }: { pass: IssuedVoucher; serverNow: number; isOnline: boolean; perkRo?: string }) {
  const t = useFanPrefs();
  if (pass.status === 'redeemed') {
    return (
      <p className="fac-done" role="status">
        ✓ {t.L('Folosit', 'Used')}: {flashTitle(pass.venueName, t)}
        {pass.redeemedVia === 'offline' ? t.L(' (scanat fără semnal)', ' (scanned offline)') : ''}. {t.L('Distracție plăcută!', 'Have fun!')}
      </p>
    );
  }
  const leftMs = pass.expiresAtSec * 1000 - serverNow;
  if (pass.status === 'expired' || leftMs <= 0) {
    return isOnline ? (
      <p className="fac-note fac-ended">
        {t.L(
          `Expirat la ${clockRo(pass.expiresAtSec * 1000)}. Codul ${pass.shortCode} nu mai e valabil.`,
          `Expired at ${clockRo(pass.expiresAtSec * 1000)}. Code ${pass.shortCode} is no longer valid.`,
        )}
      </p>
    ) : (
      <p className="fac-note fac-ended">
        {t.L(
          `Se confirmă la reconectare: dacă ai fost scanat fără semnal, apare aici ca folosit; altfel a expirat la ${clockRo(pass.expiresAtSec * 1000)}.`,
          `Confirmed when you reconnect: if it was scanned offline, it shows here as used; otherwise it expired at ${clockRo(pass.expiresAtSec * 1000)}.`,
        )}
      </p>
    );
  }
  return (
    <div className="fac-pass">
      <QrSvg value={pass.qrPayload} size={132} label={`${t.L('Cod', 'Code')} ${pass.shortCode}`} />
      <div className="fac-pass-text">
        <div className="fac-venue">{flashTitle(pass.venueName, t)}</div>
        {perkRo && <div className="fac-sub">{perkRo}</div>}
        <div className="fac-code font-code">{pass.shortCode}</div>
        <div className="fac-sub num" aria-label={t.L(
            `Folosește-l până la ${clockRo(pass.expiresAtSec * 1000)}, încă ${mmss(leftMs)}`,
            `Use it by ${clockRo(pass.expiresAtSec * 1000)}, ${mmss(leftMs)} left`,
          )}
        >
          {t.L('Folosește-l până la', 'Use it by')} <strong>{clockRo(pass.expiresAtSec * 1000)}</strong>{' '}
          {t.L(`(încă ${mmss(leftMs)})`, `(${mmss(leftMs)} left)`)}
        </div>
      </div>
    </div>
  );
}
