import { useCallback, useEffect, useState } from 'react';
import { useRadar } from '@/lib/radar-client';
import type { IssuedVoucher } from '@/engine/types';
import { FLASH_KINDS, passExpiresAtSec, type FlashKind } from '@/engine/flash-activations';
import { activePassOf } from '@/engine/active-pass';
import { allowanceCopyRo, redeemAllowance } from '@/engine/redemption-window';
import { QrSvg } from '@/components/QrSvg';
import './flash-activation-card.css';
import { countRo } from '@/lib/ro-plural';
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
    const t = setInterval(() => {
      if (isOnline) void refresh();
    }, 5000);
    const c = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(t);
      clearInterval(c);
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
      if (!d) setError('Serverul nu răspunde acum. Încearcă din nou.');
      else if (d.ok && d.pass) {
        merge([d.pass]);
        // the button that was pressed is replaced by the pass: say what happened
        setAnnounce(`Oferta e rezervată la ${d.pass.venueName}. Cod ${d.pass.shortCode}.`);
      }
      else setError(d.messageRo ?? 'Nu s-a putut rezerva oferta.');
    } catch {
      setError('Fără conexiune. Încearcă din nou când revine rețeaua.');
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
        return (
          <section key={a.id} className="fac" aria-label={`Activare flash: ${a.titleRo}`}>
            {pass ? (
              /* After the claim only the pass matters: venue, code and its own deadline. No offer clock. */
              <div className="kicker">Rezervarea ta · {a.sponsorName}</div>
            ) : (
              <div className="fac-top">
                <div>
                  <div className="kicker">Activare flash · {a.sponsorName}</div>
                  <div className="fac-perk">{a.perkRo}</div>
                  <div className="fac-where">
                    {FLASH_KINDS[a.kind]?.labelRo ?? a.titleRo} la {a.spotName} · {a.walkMin} min de mers de la {a.jamName}
                  </div>
                </div>
                <div className="fac-clock">
                  {/* mm:ss alone reads like a time of day: say it's the offer that ends. */}
                  <div className="fac-figure num" aria-label={`Oferta se încheie în ${mmss(a.endsAtMs - serverNow)}`}>
                    {mmss(a.endsAtMs - serverNow)}
                  </div>
                  <div className="fac-sub">până se încheie</div>
                  <div className="fac-sub">{countRo(a.slotsLeft, unitOne, unitMany)} în stoc</div>
                </div>
              </div>
            )}
            {pass ? (
              <PassView pass={pass} serverNow={serverNow} isOnline={isOnline} perkRo={a.perkRo} />
            ) : held ? (
              <p className="fac-note">
                Ai deja un voucher activ la {held.venueName} (cod <span className="font-code">{held.shortCode}</span>). Folosește-l sau
                lasă-l să expire, apoi poți rezerva această ofertă.
              </p>
            ) : (
              <>
                <button
                  type="button"
                  className="qr-btn qr-btn-accent fac-btn"
                  disabled={!isOnline || a.slotsLeft <= 0 || busy === a.id || !reachable}
                  onClick={() => void claim(a.id)}
                >
                  {a.slotsLeft <= 0 ? 'Stoc epuizat' : !reachable ? 'Nu mai ajungi la timp' : busy === a.id ? 'Se rezervă…' : (spec?.claimRo ?? 'Rezervă gratuit')}
                </button>
                {allowance && (
                  <p className="fac-note">
                    {reachable ? allowanceCopyRo(allowance, 'la loc') : 'Activarea se încheie înainte să ajungi acolo, așa că nu-ți rezervăm ceva ce nu poți ridica.'}
                  </p>
                )}
                {!isOnline && <p className="fac-note">Ai nevoie de conexiune ca să rezervi oferta. Voucherul merge apoi și fără semnal.</p>}
              </>
            )}
          </section>
        );
      })}
      {orphanPasses.map((p) => (
        <section key={p.voucherId} className="fac" aria-label={`Voucher activare: ${p.venueName}`}>
          <div className="kicker">Rezervarea ta · {p.sponsorName}</div>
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
  if (pass.status === 'redeemed') {
    return (
      <p className="fac-done" role="status">
        ✓ Folosit la {pass.venueName}
        {pass.redeemedVia === 'offline' ? ' (scanat fără semnal)' : ''}. Distracție plăcută!
      </p>
    );
  }
  const leftMs = pass.expiresAtSec * 1000 - serverNow;
  if (pass.status === 'expired' || leftMs <= 0) {
    return isOnline ? (
      <p className="fac-note fac-ended">Expirat la {clockRo(pass.expiresAtSec * 1000)}. Codul {pass.shortCode} nu mai e valabil.</p>
    ) : (
      <p className="fac-note fac-ended">
        Se confirmă la reconectare: dacă ai fost scanat fără semnal, apare aici ca folosit; altfel a expirat la{' '}
        {clockRo(pass.expiresAtSec * 1000)}.
      </p>
    );
  }
  return (
    <div className="fac-pass">
      <QrSvg value={pass.qrPayload} size={132} label={`Cod ${pass.shortCode}`} />
      <div className="fac-pass-text">
        <div className="fac-venue">{pass.venueName}</div>
        {perkRo && <div className="fac-sub">{perkRo}</div>}
        <div className="fac-code font-code">{pass.shortCode}</div>
        <div className="fac-sub num" aria-label={`Folosește-l până la ${clockRo(pass.expiresAtSec * 1000)}, încă ${mmss(leftMs)}`}>
          Folosește-l până la <strong>{clockRo(pass.expiresAtSec * 1000)}</strong> (încă {mmss(leftMs)})
        </div>
      </div>
    </div>
  );
}
