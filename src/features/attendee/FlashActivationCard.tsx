import { useCallback, useEffect, useState } from 'react';
import { useRadar } from '@/lib/radar-client';
import type { IssuedVoucher } from '@/engine/types';
import { FLASH_KINDS, passExpiresAtSec, type FlashKind } from '@/engine/flash-activations';
import { activePassOf } from '@/engine/active-pass';
import { allowanceCopyRo, redeemAllowance, type RedeemAllowance } from '@/engine/redemption-window';
import { QrSvg } from '@/components/QrSvg';
import './flash-activation-card.css';
import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { timeoutSignal } from '@/lib/timeout-signal';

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

/** English for the client-side kind texts (FLASH_KINDS is Romanian only). */
const KIND_EN: Partial<Record<FlashKind, { label: string; unit: [string, string]; claim: string }>> = {
  sampling: { label: 'Free tasting', unit: ['can', 'cans'], claim: 'Get a free can' },
  dj: { label: 'Surprise DJ (retired)', unit: ['spot', 'spots'], claim: 'Unavailable' },
  merch: { label: 'Free merch', unit: ['T-shirt', 'T-shirts'], claim: 'Get a free T-shirt' },
  photo: { label: 'Photo booth', unit: ['print', 'prints'], claim: 'Get a free print' },
  water: { label: 'Free cold water', unit: ['bottle', 'bottles'], claim: 'Get a free bottle' },
};

function allowanceCopy(a: RedeemAllowance, t: FanText): string {
  if (t.locale !== 'en') return allowanceCopyRo(a, 'la loc');
  const total = Math.ceil(a.allowanceSec / 60);
  const buf = Math.round(a.bufferSec / 60);
  if (a.basis === 'at_venue') return `After you claim it, you have ${total} min to use it: you are already here.`;
  const walk = Math.max(1, Math.ceil(a.walkSec / 60));
  const why = a.basis === 'routed' ? '' : ' (we don’t know where you start, so we took the longest walk)';
  return `After you claim it, you have ${total} min: ${walk} min walk${why} + ${buf} min at the spot.`;
}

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

  const merge = useCallback((incoming: IssuedVoucher[]) => {
    if (!incoming.length) return;
    setPasses((prev) => {
      const byId = new Map(prev.map((p) => [p.voucherId, p]));
      for (const p of incoming) byId.set(p.voucherId, p);
      const next = [...byId.values()].sort((a, b) => b.issuedAtMs - a.issuedAtMs);
      writePasses(next);
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/flash');
      const d = (await res.json()) as { ok: boolean; serverTimeMs?: number; activations?: FlashPublic[]; passes?: IssuedVoucher[] };
      if (!d.ok) return;
      setItems(d.activations ?? []);
      if (d.serverTimeMs) setSkew(d.serverTimeMs - Date.now());
      merge(d.passes ?? []);
    } catch {
      // offline: keep the last list and the stored passes
    }
  }, [merge]);

  useEffect(() => {
    if (isOnline) void refresh();
    // Screen-only data: skip polls while the phone is locked or the app is in the background,
    // and catch up the moment it is visible again.
    const poll = setInterval(() => {
      if (isOnline && document.visibilityState !== 'hidden') void refresh();
    }, 5000);
    const c = setInterval(() => setNow(Date.now()), 1000);
    const onVisible = () => {
      if (isOnline && document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(poll);
      clearInterval(c);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isOnline, refresh]);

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
      const d = (await res.json().catch(() => null)) as { ok: boolean; pass?: IssuedVoucher; messageRo?: string } | null;
      if (!d) setError(t.L('Serverul nu răspunde acum. Încearcă din nou.', 'The server is not responding. Try again.'));
      else if (d.ok && d.pass) {
        merge([d.pass]);
        // the button that was pressed is replaced by the pass: say what happened
        setAnnounce(t.L(`Oferta e rezervată la ${d.pass.venueName}. Cod ${d.pass.shortCode}.`, `Offer reserved at ${d.pass.venueName}. Code ${d.pass.shortCode}.`));
      }
      else setError(d.messageRo ?? t.L('Nu s-a putut rezerva oferta.', 'Could not reserve the offer.'));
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
    <div className="fac-wrap">
      <p className="sr-only" role="status">
        {announce}
      </p>
      {visible.map((a) => {
        const pass = passFor(a.id);
        // same policy as the server: walk from the fan's verified zone + buffer, never past the end
        const allowance = redeemAllowance(userZoneId, a.spotVenueId);
        const reachable = !!allowance && passExpiresAtSec(serverNow, a.endsAtMs, allowance) !== null;
        const spec = FLASH_KINDS[a.kind];
        const unitOne = spec?.unitOneRo ?? 'bucată';
        const unitMany = spec?.unitManyRo ?? 'bucăți';
        const en = KIND_EN[a.kind];
        return (
          <section key={a.id} className="fac" aria-label={`${t.L('Activare flash', 'Flash activation')}: ${a.titleRo}`}>
            {pass ? (
              /* After the claim only the pass matters: venue, code and its own deadline. No offer clock. */
              <div className="kicker">{t.L('Rezervarea ta', 'Your reservation')} · {a.sponsorName}</div>
            ) : (
              <div className="fac-top">
                <div>
                  <div className="kicker">{t.L('Activare flash', 'Flash activation')} · {a.sponsorName}</div>
                  <div className="fac-perk">{a.perkRo}</div>
                  <div className="fac-where">
                    {spec ? t.L(spec.labelRo, en?.label) : a.titleRo} {t.L('la', 'at')} {a.spotName} · {a.walkMin}{' '}
                    {t.L(`min de mers de la ${a.jamName}`, `min walk from ${a.jamName}`)}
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
              <PassView pass={pass} serverNow={serverNow} isOnline={isOnline} perkRo={a.perkRo} />
            ) : held ? (
              <p className="fac-note">
                {t.L(`Ai deja un voucher activ la ${held.venueName} (cod `, `You already have an active voucher at ${held.venueName} (code `)}
                <span className="font-code">{held.shortCode}</span>
                {t.L(
                  '). Folosește-l sau lasă-l să expire, apoi poți rezerva această ofertă.',
                  '). Use it or let it expire, then you can reserve this offer.',
                )}
              </p>
            ) : (
              <>
                <button
                  type="button"
                  className="qr-btn qr-btn-accent fac-btn"
                  disabled={!isOnline || a.slotsLeft <= 0 || busy === a.id || !reachable}
                  onClick={() => void claim(a.id)}
                >
                  {a.slotsLeft <= 0
                    ? t.L('Stoc epuizat', 'Out of stock')
                    : !reachable
                      ? t.L('Nu mai ajungi la timp', 'You can’t make it in time')
                      : busy === a.id
                        ? t.L('Se rezervă…', 'Reserving…')
                        : spec
                          ? t.L(spec.claimRo, en?.claim)
                          : t.L('Rezervă gratuit', 'Reserve for free')}
                </button>
                {allowance && (
                  <p className="fac-note">
                    {reachable
                      ? allowanceCopy(allowance, t)
                      : t.L(
                          'Activarea se încheie înainte să ajungi acolo, așa că nu-ți rezervăm ceva ce nu poți ridica.',
                          'The activation ends before you can get there, so we won’t reserve something you can’t pick up.',
                        )}
                  </p>
                )}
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
        <section key={p.voucherId} className="fac" aria-label={`${t.L('Voucher activare', 'Activation voucher')}: ${p.venueName}`}>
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

function clockRo(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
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
        ✓ {t.L('Folosit la', 'Used at')} {pass.venueName}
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
        <div className="fac-venue">{pass.venueName}</div>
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
