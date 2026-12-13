import { useFanPrefs, type FanText } from '@/lib/fan-prefs';
import { FanRewards } from '@/features/rewards/Rewards';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useFocusIfLost } from '@/lib/use-focus-if-lost';
import { ChevronRight, CreditCard, Navigation, Ticket, Check, Timer, WifiOff } from 'lucide-react';
import type { IssuedVoucher, VenueLiveState, VoucherCampaign } from '@/engine/types';
import { VENUE_BY_ID, funderLineRo, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { QrSvg } from '@/components/QrSvg';
import { effectiveExpiresAtSec, isPausedAt } from '@/engine/arrival-pause';
import { ArrivalPauseControl, useArrivalCheck, withArrivalPause } from './ArrivalPauseControl';
import { voucherBrand } from './voucher-brand';
import { useSwipeCarousel } from './use-swipe-carousel';
import type { HostContext } from '@/lib/host-bridge';
import {
  allocationDiscount,
  claimableAllocations,
  displayWait,
  ronFor,
  voucherDiscount,
  voucherPhase,
  voucherRedeemedVia,
} from './fan-format';

export interface VoucherPassTabProps {
  /** Server clock minus this phone's clock: the pass expires on the server's time, not the phone's. */
  clockSkewMs?: number;
  /** Rendered first inside the scroll area (offline status, flash card, alerts) so it never sits under the tab. */
  top?: ReactNode;
  vouchers: IssuedVoucher[];
  live: Record<string, VenueLiveState>;
  activeCampaign: VoucherCampaign | null;
  userZoneId: string | null;
  hostContext: HostContext;
  isOnline: boolean;
  claiming: boolean;
  onClaimQuickVoucher: (venueId?: string) => void;
  onOpenRouteOnMap: (venueId: string) => void;
  onWalletOpen: (venueId: string, shortCode: string) => void;
  /** Kept for host callers; the tab bar already links back to the map. */
  onBackToMap?: () => void;
}

/* Pass geometry. The notch (tokens.css --notch-y) sits on the tear line between stub and QR. */
const BAND_H = 64;
const NOTCH_Y = 300;
/* Space between passes in the swipe track; with the page's 16px gutter the next pass peeks 6px. */
const SLIDE_GAP = 10;

/* Text on the always-white pass: darken system colours so they stay legible in both themes. */
const onPaper = (token: string) => `color-mix(in srgb, var(${token}) 72%, var(--paper-ink))`;

const meetingTime = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', hour: '2-digit', minute: '2-digit' });

function formatCountdown(remainingSec: number): string {
  const clamped = Math.max(0, Math.floor(remainingSec));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

type PassTone = 'active' | 'redeemed' | 'expired';

/* Lifecycle (GLOSSARY): Claimed -> Redeemed | Expired. */
function getStateMeta(voucher: IssuedVoucher, nowSec: number, t: FanText): { label: string; tone: PassTone } {
  const phase = voucherPhase(voucher, nowSec);
  if (phase === 'redeemed') {
    const via = voucherRedeemedVia(voucher);
    return { label: via === 'offline' ? t.L('Folosit · offline', 'Used · offline') : t.L('Folosit', 'Used'), tone: 'redeemed' };
  }
  if (phase === 'expired') return { label: t.L('Expirat', 'Expired'), tone: 'expired' };
  return { label: t.L('Revendicat', 'Claimed'), tone: 'active' };
}

/* Header band per state: sponsor brand while live, deep green once used, grey when expired. */
function bandStyle(tone: PassTone, sponsorName?: string): CSSProperties {
  if (tone === 'redeemed') {
    return {
      background: 'color-mix(in srgb, var(--clear) 64%, var(--paper-ink))',
      color: 'var(--paper)',
    };
  }
  if (tone === 'expired') {
    return {
      background: 'var(--paper-muted)',
      color: 'var(--paper)',
    };
  }
  const brand = voucherBrand(sponsorName);
  return {
    background: brand.band,
    color: brand.ink,
    boxShadow: `inset 0 -4px 0 ${brand.stripe}`,
  };
}

/* Queue state: colour + glyph + minutes, never colour alone. */
function queueMark(min: number): { glyph: string; color: string } {
  if (min <= 5) return { glyph: '●', color: 'var(--clear)' };
  if (min <= 14) return { glyph: '▲', color: 'var(--build)' };
  return { glyph: '◆', color: 'var(--jam)' };
}

function PassBand({ voucher, nowSec }: { voucher: IssuedVoucher; nowSec: number }) {
  const t = useFanPrefs();
  const meta = getStateMeta(voucher, nowSec, t);
  const venueName = VENUE_BY_ID[voucher.venueId]?.shortName ?? voucher.venueName;
  return (
    <div
      style={{
        height: BAND_H,
        padding: '0 20px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        ...bandStyle(meta.tone, voucher.sponsorName),
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            fontSize: 17,
            fontWeight: 700,
            letterSpacing: '-0.02em',
            lineHeight: 1.15,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {funderLineRo(voucher.sponsorName, t.locale)}
        </div>
        {/* full white: at 85% it fell to 3.9:1 on the blue header */}
        <div style={{ fontSize: 13, fontWeight: 500, marginTop: 1 }}>
          Voucher · {venueName}
        </div>
      </div>
      <span
        className="num"
        style={{
          flexShrink: 0,
          height: 26,
          padding: '0 10px',
          display: 'inline-flex',
          alignItems: 'center',
          borderRadius: 'var(--r-xs)',
          boxShadow: 'inset 0 0 0 1px currentColor',
          fontSize: 12,
          fontWeight: 600,
          whiteSpace: 'nowrap',
        }}
      >
        {(voucher.rallySize ?? 1) > 1 ? `${t.L('Grup', 'Group')} ×${voucher.rallySize} · ${meta.label}` : meta.label}
      </span>
    </div>
  );
}

function PassField({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="kicker" style={{ fontSize: 12, color: 'var(--paper-muted)' }}>
        {label}
      </div>
      <div
        className="num"
        style={{
          fontSize: 20,
          fontWeight: 700,
          letterSpacing: '-0.02em',
          color: 'var(--paper-ink)',
          marginTop: 3,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {value}
      </div>
    </div>
  );
}

/* A neighbouring pass in the swipe track: the same top half as the full pass, read-only, so the
   one sliding in already looks like what lands. Countdown and actions appear once it is selected. */
function PassPreview({
  voucher,
  nowSec,
  live,
  userZoneId,
}: {
  voucher: IssuedVoucher;
  nowSec: number;
  live: Record<string, VenueLiveState>;
  userZoneId: string | null;
}) {
  const t = useFanPrefs();
  const isLive = voucherPhase(voucher, nowSec) === 'claimed';
  const capRon = voucherDiscount(voucher).capRon;
  return (
    <div
      className="paper-ticket"
      style={{ overflow: 'hidden', boxShadow: 'inset 0 0 0 1px var(--paper-rule)', ['--notch-y' as string]: `${NOTCH_Y}px` }}
    >
      <PassBand voucher={voucher} nowSec={nowSec} />
      <div style={{ height: NOTCH_Y - BAND_H, padding: '18px 20px 22px', display: 'flex', flexDirection: 'column' }}>
        <div
          className="text-display num"
          style={{ fontSize: 76, color: isLive ? voucherBrand(voucher.sponsorName).figure : 'var(--paper-ink)' }}
        >
          −{voucher.discountPct}%
        </div>
        <div style={{ marginTop: 8, fontSize: 15, lineHeight: 1.35, color: 'var(--paper-body)' }}>
          <strong style={{ color: 'var(--paper-ink)', fontWeight: 600 }}>
            {VENUE_BY_ID[voucher.venueId]?.kind === 'food' ? t.L('La orice produs', 'On any item') : t.L('La orice băutură', 'On any drink')}
          </strong>
        </div>
        <div style={{ marginTop: 'auto', display: 'grid', gridTemplateColumns: 'repeat(3, auto)', justifyContent: 'space-between', gap: 12 }}>
          <PassField label={t.L('Plafon', 'Cap')} value={`${capRon ? ronFor(capRon, t.locale) : '—'} RON`} />
          <PassField label={t.L('Coadă acum', 'Queue now')} value={`${displayWait(live[voucher.venueId])} min`} />
          <PassField label={t.L('Pe jos', 'Walk')} value={`${walkMinBetween(userZoneId ?? 'bar-nord', voucher.venueId)} min`} />
        </div>
      </div>
      <div className="paper-ticket-perf" />
      <div style={{ padding: '26px 20px 20px', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
        <div
          style={{
            padding: 14,
            borderRadius: 'var(--r-lg)',
            boxShadow: 'inset 0 0 0 1px var(--paper-rule)',
            color: 'var(--paper-ink)',
            opacity: isLive ? 1 : 0.35,
          }}
        >
          <QrSvg value={voucher.qrPayload} size={172} fg="currentColor" bg="transparent" label="" />
        </div>
        <div
          className="font-code"
          style={{ marginTop: 14, fontSize: 24, fontWeight: 600, letterSpacing: '0.12em', color: 'var(--paper-ink)', lineHeight: 1.1 }}
        >
          {voucher.shortCode}
        </div>
      </div>
    </div>
  );
}

export function VoucherPassTab({
  vouchers,
  live,
  activeCampaign,
  userZoneId,
  hostContext,
  isOnline,
  claiming,
  onClaimQuickVoucher,
  onOpenRouteOnMap,
  onWalletOpen,
  top,
  clockSkewMs = 0,
}: VoucherPassTabProps) {
  const t = useFanPrefs();
  // Keep the selection by id: a new pass (group voucher, server push) shifts positions, and the
  // pass on screen at the till must not silently change to another one.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const foundIdx = selectedId ? vouchers.findIndex((v) => v.voucherId === selectedId) : -1;
  const selectedIdx = foundIdx >= 0 ? foundIdx : 0;
  const setSelectedIdx = (i: number) => setSelectedId(vouchers[i]?.voucherId ?? null);
  const shownId = vouchers[selectedIdx]?.voucherId ?? null;
  useEffect(() => {
    // Pin whatever is on screen, so a pass that arrives later doesn't replace it.
    if (shownId && shownId !== selectedId) setSelectedId(shownId);
  }, [shownId, selectedId]);
  const [showRewards, setShowRewards] = useState(false);
  const skewRef = useRef(clockSkewMs);
  skewRef.current = clockSkewMs;
  const [nowSec, setNowSec] = useState(() => Math.floor((Date.now() + clockSkewMs) / 1000));
  const [walletOpenedAt, setWalletOpenedAt] = useState<number | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowSec(Math.floor((Date.now() + skewRef.current) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);

  const listedVoucher = vouchers[selectedIdx] ?? null;
  const arrival = useArrivalCheck(listedVoucher?.voucherId ?? null, listedVoucher?.status === 'claimed');
  // Server-confirmed arrival pauses (#21) move the expiry; the client never freezes it alone.
  const currentVoucher = useMemo(() => {
    if (!listedVoucher) return null;
    const v = withArrivalPause(listedVoucher, arrival.pause);
    return v.arrivalPause ? { ...v, expiresAtSec: effectiveExpiresAtSec(v, nowSec * 1000) } : v;
  }, [listedVoucher, arrival.pause, nowSec]);
  const arrivalPaused = !!currentVoucher && isPausedAt(currentVoucher.arrivalPause, nowSec * 1000);

  const totalWindowSec = 900; // 15:00 standard voucher window
  const remainingSec = currentVoucher ? Math.max(0, currentVoucher.expiresAtSec - nowSec) : 0;
  const progressPct = currentVoucher
    ? Math.max(0, Math.min(100, (remainingSec / totalWindowSec) * 100))
    : 0;

  const phase = currentVoucher ? voucherPhase(currentVoucher, nowSec) : null;
  const isExpired = phase === 'expired';
  const isLive = phase === 'claimed';
  // a claim elsewhere switched to this tab under the pressed button: start reading here
  const titleRef = useRef<HTMLHeadingElement>(null);
  useFocusIfLost(titleRef, [shownId]);

  const venueInfo = useMemo(() => {
    if (!currentVoucher) return null;
    const node = VENUE_BY_ID[currentVoucher.venueId];
    const st = live[currentVoucher.venueId];
    const walkM = walkMetersBetween(userZoneId ?? 'bar-nord', currentVoucher.venueId);
    const walkMin = walkMinBetween(userZoneId ?? 'bar-nord', currentVoucher.venueId);
    return { node, st, walkM, walkMin };
  }, [currentVoucher, live, userZoneId]);

  const handleWalletTap = () => {
    if (!currentVoucher) return;
    onWalletOpen(currentVoucher.venueId, currentVoucher.shortCode);
    setWalletOpenedAt(Date.now());
  };

  // Cap in RON: the Allocation's own figure when its Campaign is still loaded, else the Voucher's EUR cap.
  const capRon = useMemo(() => {
    if (!currentVoucher) return null;
    const alloc =
      activeCampaign?.campaignId === currentVoucher.campaignId
        ? activeCampaign.allocations.find((a) => a.venueId === currentVoucher.venueId)
        : undefined;
    return allocationDiscount(alloc, activeCampaign)?.capRon ?? voucherDiscount(currentVoucher).capRon;
  }, [currentVoucher, activeCampaign]);

  // Best Target bar a fan can still Claim at (lowest live wait); none when no Campaign is live.
  const bestAlloc = useMemo(() => {
    const list = claimableAllocations(activeCampaign, live);
    return [...list].sort((a, b) => displayWait(live[a.venueId]) - displayWait(live[b.venueId]))[0] ?? null;
  }, [activeCampaign, live]);
  const bestDiscount = allocationDiscount(bestAlloc, activeCampaign);
  // Don't tell the fan queues are small while a bar is jammed and simply no offer runs.
  const anyJam = useMemo(() => Object.values(live).some((s) => s.severity === 'jam'), [live]);

  const bestName = bestAlloc ? (VENUE_BY_ID[bestAlloc.venueId]?.shortName ?? bestAlloc.venueName) : null;
  const bestWait = bestAlloc ? displayWait(live[bestAlloc.venueId]) : 0;
  const bestMark = queueMark(bestWait);
  // Bar vouchers are 18+: a younger fan gets the age note, not an offer they can't claim.
  const minor = hostContext.ageBand === 'under16' || hostContext.ageBand === '16-17';

  const urgent = isLive && remainingSec < 120;
  const venueWait = displayWait(venueInfo?.st);
  // After a swipe the new pass is already in place: no entrance slide.
  const swipedRef = useRef(false);
  const pick = (i: number) => {
    swipedRef.current = true;
    setSelectedIdx(i);
  };
  const carousel = useSwipeCarousel({ index: selectedIdx, count: vouchers.length, gap: SLIDE_GAP, onIndexChange: pick });

  return (
    <div
      className="no-scrollbar qa-scroll"
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        // Page colour, so .group / .card surfaces stand out; the pass keeps its edge via its own rule.
        background: 'var(--bg)',
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        padding: 'calc(var(--head-h) + 16px) 16px calc(var(--dock-h) + 24px)',
      }}
    >
      {top ? <div style={{ marginBottom: 12 }}>{top}</div> : null}
      {/* Large title row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h1 ref={titleRef} tabIndex={-1} className="text-title" style={{ margin: 0, color: 'var(--ink)', outline: 'none' }}>
            {t.L('Vouchere', 'Vouchers')}
          </h1>
          {vouchers.length > 0 && (
            <div className="num" style={{ fontSize: 15, color: 'var(--body)', marginTop: 6 }}>
              {`${selectedIdx + 1} ${t.L('din', 'of')} ${vouchers.length} · ${isLive ? t.L('arată-l la casă', 'show it at the till') : isExpired ? t.L('expirat', 'expired') : t.L('folosit', 'used')}`}
            </div>
          )}
        </div>
      </div>

      {!currentVoucher ? (
        /* Empty state: what it is, what is on offer now, one action */
        <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column' }}>
          <h2 style={{ margin: '0 0 6px', fontSize: 20, fontWeight: 700, letterSpacing: '-0.02em', color: 'var(--ink)' }}>
            {minor
              ? t.L('Voucherele la bar sunt de la 18 ani.', 'Bar vouchers are 18+.')
              : bestAlloc
              ? bestDiscount
                ? t.L(`Sari peste coadă, primești −${bestDiscount.pct}%.`, `Skip the queue, get −${bestDiscount.pct}%.`)
                : t.L('Sari peste coadă.', 'Skip the queue.')
              : t.L('Niciun voucher acum.', 'No vouchers right now.')}
          </h2>
          {!minor && (<p
            style={{
              margin: 0,
              fontSize: 16,
              lineHeight: 1.45,
              color: 'var(--body)',
              maxWidth: 420,
            }}
          >
            {bestAlloc
              ? t.L(
                  'Barurile mari sunt pline. Mergi la un bar liber din apropiere și primești reducere. Voucherul merge și fără semnal.',
                  'The big bars are packed. Go to a quiet bar nearby and get a discount. The voucher works without signal too.',
                )
              : t.L(
                  'Voucherele apar doar când un bar se aglomerează: primești reducere ca să mergi la un bar liber din apropiere. ',
                  'Vouchers only show up when a bar gets crowded: you get a discount to go to a quiet bar nearby. ',
                ) +
                (anyJam
                  ? t.L('Acum nu rulează nicio ofertă.', 'No offer is running right now.')
                  : t.L('Acum cozile sunt mici, deci nu e nevoie.', 'Queues are short right now, so there is no need.'))}
          </p>)}

          {!minor && (<div
            className="group"
            style={{
              alignSelf: 'stretch',
              marginTop: 16,
            }}
          >
            {bestAlloc ? (
              <div
                style={{
                  minHeight: 48,
                  padding: '0 16px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 12,
                  fontSize: 15,
                }}
              >
                <span style={{ color: 'var(--body)' }}>{t.L('Recomandat acum', 'Best right now')}</span>
                <span className="num" style={{ fontWeight: 600, color: 'var(--ink)', textAlign: 'right' }}>
                  {bestName}{' '}
                  <span style={{ color: bestMark.color }}>
                    {bestMark.glyph} {bestWait} min
                  </span>
                  {bestDiscount ? ` · −${bestDiscount.pct}%` : ''}
                </span>
              </div>
            ) : (
              <div
                style={{
                  padding: '12px 16px',
                  fontSize: 15,
                  lineHeight: 1.45,
                  color: 'var(--body)',
                  textAlign: 'left',
                }}
              >
                {t.L('Te anunțăm aici când apare unul.', 'We’ll tell you here when one shows up.')}
              </div>
            )}
          </div>)}

          {hostContext.ageBand === 'under16' ? (
            <p
              style={{
                margin: '16px 0 0',
                fontSize: 14,
                color: 'var(--body)',
                lineHeight: 1.45,
              }}
            >
              {t.L(
                'Profil sub 16 ani: voucherele pentru baruri sunt dezactivate. Consultă harta pentru punctele de Apă Gratuită.',
                'Under-16 profile: bar vouchers are turned off. Check the map for Free Water points.',
              )}
            </p>
          ) : hostContext.ageBand === '16-17' ? (
            <p style={{ margin: '16px 0 0', fontSize: 14, color: 'var(--body)', lineHeight: 1.45 }}>
              {t.L(
                'Profil 16–17 ani: voucherele la bar cer 18+ (se servește alcool). Harta îți arată traseul și Apă Gratuită.',
                'Age 16–17 profile: bar vouchers need 18+ (alcohol is served). The map shows your route and Free Water.',
              )}
            </p>
          ) : (
            <div style={{ alignSelf: 'stretch', display: 'grid', gap: 10, marginTop: 16 }}>
              {bestAlloc && (
                <button
                  type="button"
                  className="qr-btn qr-btn-accent"
                  disabled={claiming || !isOnline}
                  onClick={() => onClaimQuickVoucher(bestAlloc.venueId)}
                  style={{ height: 54, fontSize: isOnline ? 17 : 15, padding: '0 20px' }}
                >
                  {isOnline ? <Ticket size={18} /> : <WifiOff size={17} />}
                  {!isOnline
                    ? t.L('Conectează-te ca să revendici', 'Go online to claim')
                    : claiming
                      ? t.L('Se revendică…', 'Claiming…')
                      : `${t.L('Revendică voucher', 'Claim voucher')} · ${bestName}`}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Swipe between passes: the track follows the finger, then springs onto the nearest one. */}
          <div
            {...carousel.viewportProps}
            role="region"
            aria-roledescription="carousel"
            aria-label={t.L('Voucherele tale', 'Your vouchers')}
            style={{
              margin: '20px -16px 0',
              padding: '0 16px',
              overflow: 'hidden',
              touchAction: 'pan-y',
              userSelect: vouchers.length > 1 ? 'none' : undefined,
            }}
          >
            <div
              ref={carousel.trackRef}
              style={{ display: 'flex', alignItems: 'flex-start', gap: SLIDE_GAP, transform: carousel.initialTransform, willChange: 'transform' }}
            >
            <div aria-hidden="true" style={{ flex: '0 0 100%' }}>
              {vouchers[selectedIdx - 1] && <PassPreview voucher={vouchers[selectedIdx - 1]} nowSec={nowSec} live={live} userZoneId={userZoneId} />}
            </div>
            <article
              key={currentVoucher.voucherId}
              className={swipedRef.current ? 'paper-ticket' : 'paper-ticket animate-sheet-in'}
              aria-roledescription={vouchers.length > 1 ? t.L('voucher', 'voucher') : undefined}
              aria-label={`Voucher ${currentVoucher.shortCode}${vouchers.length > 1 ? ` · ${selectedIdx + 1} ${t.L('din', 'of')} ${vouchers.length}` : ''}`}
              style={{
                position: 'relative',
                flex: '0 0 100%',
                minWidth: 0,
                overflow: 'hidden',
                boxShadow: 'inset 0 0 0 1px var(--paper-rule)',
                ['--notch-y' as string]: `${NOTCH_Y}px`,
              }}
            >
              <PassBand voucher={currentVoucher} nowSec={nowSec} />

              {/* Front of the pass: offer + fields. Height ends exactly on the tear line. */}
              <div
                style={{
                  height: NOTCH_Y - BAND_H,
                  padding: '18px 20px 22px',
                  display: 'flex',
                  flexDirection: 'column',
                }}
              >
                <div
                  className="text-display num"
                  style={{
                    fontSize: 76,
                    color: isLive ? voucherBrand(currentVoucher.sponsorName).figure : 'var(--paper-ink)',
                  }}
                >
                  −{currentVoucher.discountPct}%
                </div>
                <div
                  style={{
                    marginTop: 8,
                    fontSize: 15,
                    lineHeight: 1.35,
                    color: 'var(--paper-body)',
                  }}
                >
                  <strong style={{ color: 'var(--paper-ink)', fontWeight: 600 }}>
                    {VENUE_BY_ID[currentVoucher.venueId]?.kind === 'food'
                      ? t.L('La orice produs', 'On any item')
                      : t.L('La orice băutură', 'On any drink')}
                  </strong>
                  {isLive
                    ? t.L('. Arată ecranul la casă sau spune codul.', '. Show this screen at the till or say the code.')
                    : isExpired
                      ? t.L('. Voucherul a expirat.', '. The voucher has expired.')
                      : t.L('. Voucherul a fost folosit.', '. The voucher has been used.')}
                </div>

                <div
                  style={{
                    marginTop: 'auto',
                    display: 'grid',
                    // Sized to content: equal thirds cut "7,5 RON" on 320 px phones.
                    gridTemplateColumns: 'repeat(3, auto)',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <PassField label={t.L('Plafon', 'Cap')} value={`${capRon ? ronFor(capRon, t.locale) : "—"} RON`} />
                  <PassField label={t.L('Coadă acum', 'Queue now')} value={`${venueWait} min`} />
                  <PassField label={t.L('Pe jos', 'Walk')} value={`${venueInfo?.walkMin ?? 1} min`} />
                </div>
              </div>

              {/* Perforated tear line (notch cut by the mask in tokens.css) */}
              <div className="paper-ticket-perf" />

              {/* Back of the pass: signed QR + Crockford code + live countdown */}
              <div
                style={{
                  padding: '26px 20px 20px',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                }}
              >
                {/* Squad Rally meeting window: below the tear line, so the fixed-height front
                    keeps the perforation and side notches on its seam. */}
                {isLive && currentVoucher.rallyArrival && nowSec * 1000 < currentVoucher.rallyArrival.endMs && (
                  <div style={{ alignSelf: 'stretch', marginBottom: 16, color: 'var(--paper-ink)', fontSize: 14, lineHeight: 1.35 }}>
                    <strong>{t.L('Întâlnire la', 'Meet at')} {currentVoucher.venueName} · {meetingTime.format(currentVoucher.rallyArrival.startMs)}–{meetingTime.format(currentVoucher.rallyArrival.endMs)}</strong>
                    <div style={{ color: 'var(--paper-body)' }}>{t.L('Interval sugerat după cel mai lung drum din grup.', 'Time window set by the longest walk in the group.')}</div>
                  </div>
                )}
                <div
                  style={{
                    padding: 14,
                    borderRadius: 'var(--r-lg)',
                    background: 'var(--paper)',
                    color: 'var(--paper-ink)',
                    boxShadow: 'inset 0 0 0 1px var(--paper-rule)',
                    opacity: isLive ? 1 : 0.35,
                    transition: 'opacity 300ms ease',
                  }}
                >
                  <QrSvg
                    value={currentVoucher.qrPayload}
                    size={172}
                    fg="currentColor"
                    bg="transparent"
                    label={`${t.L('Cod QR voucher', 'Voucher QR code')} ${currentVoucher.shortCode}`}
                  />
                </div>

                <div
                  className="font-code"
                  style={{
                    marginTop: 14,
                    fontSize: 24,
                    fontWeight: 600,
                    letterSpacing: '0.12em',
                    color: 'var(--paper-ink)',
                    lineHeight: 1.1,
                  }}
                >
                  {currentVoucher.shortCode}
                </div>
                <div
                  style={{
                    marginTop: 6,
                    fontSize: 13,
                    lineHeight: 1.4,
                    color: 'var(--paper-muted)',
                    textAlign: 'center',
                    maxWidth: 280,
                  }}
                >
                  {isLive
                    ? t.L(
                        'Merge și fără internet. Casierul scanează QR-ul sau tastează codul la casă.',
                        'Works without internet too. The cashier scans the QR or types the code at the till.',
                      )
                    : t.L('Nu mai poate fi folosit la casă.', 'It can no longer be used at the till.')}
                </div>

                {/* Live-Activity style countdown: a capsule that drains as time runs out */}
                <div
                  role="timer"
                  style={{
                    position: 'relative',
                    alignSelf: 'stretch',
                    marginTop: 18,
                    height: 52,
                    borderRadius: 'var(--r-sm)',
                    background: 'var(--paper-raised)',
                    overflow: 'hidden',
                    isolation: 'isolate',
                  }}
                >
                  <div
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      inset: 0,
                      zIndex: -1,
                      transformOrigin: 'left center',
                      transform: `scaleX(${(isLive ? progressPct : 0) / 100})`,
                      background: urgent
                        ? 'color-mix(in srgb, var(--jam) 22%, var(--paper))'
                        : 'color-mix(in srgb, var(--accent) 16%, var(--paper))',
                      transition: 'transform 1000ms linear, background-color 300ms ease',
                    }}
                  />
                  <div
                    style={{
                      height: '100%',
                      padding: '0 18px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 15,
                        fontWeight: 600,
                        color: urgent ? onPaper('--jam') : 'var(--paper-body)',
                      }}
                    >
                      <Timer size={17} />
                      {isLive
                        ? arrivalPaused
                          ? t.L('Pe pauză, mai ai', 'Paused, time left')
                          : t.L('Expiră în', 'Expires in')
                        : isExpired
                          ? t.L('Expirat', 'Expired')
                          : t.L('Folosit la bar', 'Used at the bar')}
                    </span>
                    <span
                      className="num"
                      style={{
                        fontSize: 22,
                        fontWeight: 700,
                        letterSpacing: '-0.02em',
                        color: urgent ? onPaper('--jam') : 'var(--paper-ink)',
                      }}
                    >
                      {isLive ? formatCountdown(remainingSec) : '00:00'}
                    </span>
                  </div>
                </div>
                {isLive && <ArrivalPauseControl check={arrival} voucher={currentVoucher} nowMs={nowSec * 1000} />}
              </div>

              {!isLive && (
                <div
                  aria-hidden="true"
                  style={{
                    // Over the faded QR, like a void stamp: next to the discount it
                    // covered the "−10%" on narrow phones.
                    position: 'absolute',
                    left: '50%',
                    top: NOTCH_Y + 26 + 100,
                    transform: 'translate(-50%, -50%) rotate(-8deg)',
                    padding: '6px 14px',
                    borderRadius: 'var(--r-sm)',
                    background: 'var(--paper)',
                    boxShadow: `inset 0 0 0 2.5px ${isExpired ? onPaper('--jam') : onPaper('--clear')}`,
                    color: isExpired ? onPaper('--jam') : onPaper('--clear'),
                    fontFamily: 'var(--display)',
                    fontWeight: 800,
                    fontSize: 24,
                    letterSpacing: '-0.02em',
                    lineHeight: 1,
                    opacity: 0.9,
                    pointerEvents: 'none',
                  }}
                >
                  {isExpired ? t.L('Expirat', 'Expired') : t.L('Folosit', 'Used')}
                </div>
              )}
            </article>
            <div aria-hidden="true" style={{ flex: '0 0 100%' }}>
              {vouchers[selectedIdx + 1] && <PassPreview voucher={vouchers[selectedIdx + 1]} nowSec={nowSec} live={live} userZoneId={userZoneId} />}
            </div>
            </div>
          </div>
          {vouchers.length > 1 && (
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 4, marginBottom: -12 }}>
              {vouchers.map((v, i) => (
                <button
                  key={v.voucherId}
                  type="button"
                  aria-current={i === selectedIdx ? 'true' : undefined}
                  aria-label={`${t.L('Arată voucherul', 'Show voucher')} ${i + 1} · ${VENUE_BY_ID[v.venueId]?.shortName ?? v.venueName}`}
                  onClick={() => (Math.abs(i - selectedIdx) === 1 ? carousel.go(i > selectedIdx ? 1 : -1) : pick(i))}
                  style={{ width: 28, height: 44, padding: 0, border: 0, background: 'transparent', display: 'grid', placeItems: 'center', cursor: 'pointer' }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      background: i === selectedIdx ? 'var(--ink)' : 'var(--rule-strong)',
                      transition: 'background-color 120ms ease',
                    }}
                  />
                </button>
              ))}
            </div>
          )}

          {/* Primary action: walk there */}
          {venueInfo && (
            <button
              type="button"
              onClick={() => onOpenRouteOnMap(currentVoucher.venueId)}
              className={`qr-btn ${isLive ? 'qr-btn-accent' : 'qr-btn-quiet'} num`}
              style={{ marginTop: 20, width: '100%', height: 52, fontSize: 17, padding: '0 20px' }}
            >
              <Navigation size={18} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t.L('Traseu spre', 'Route to')} {venueInfo.node?.shortName ?? currentVoucher.venueName}
              </span>
              <span style={{ flexShrink: 0, whiteSpace: 'nowrap', marginLeft: -4 }}>· {t.dist(venueInfo.walkM)}</span>
            </button>
          )}

          {/* Inset-grouped details */}
          <div className="group" style={{ marginTop: 16 }}>
            {venueInfo && (
              <button
                type="button"
                onClick={() => onOpenRouteOnMap(currentVoucher.venueId)}
                style={{
                  width: '100%',
                  minHeight: 60,
                  padding: '10px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  background: 'transparent',
                  border: 0,
                  textAlign: 'left',
                  cursor: 'pointer',
                  color: 'inherit',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 'var(--r-xs)',
                    display: 'grid',
                    placeItems: 'center',
                    color: queueMark(venueWait).color,
                    flexShrink: 0,
                    fontSize: 14,
                  }}
                >
                  {queueMark(venueWait).glyph}
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span className="num" style={{ display: 'block', fontSize: 15, fontWeight: 600, color: 'var(--ink)' }}>
                    {venueInfo.node?.shortName ?? currentVoucher.venueName} · {t.L('coadă', 'queue')} {venueWait} min
                  </span>
                  <span className="num" style={{ display: 'block', fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                    {t.dist(venueInfo.walkM)} · {venueInfo.walkMin} min {t.L('pe jos · deschide pe hartă', 'walk · open on map')}
                  </span>
                </span>
                <ChevronRight size={18} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              </button>
            )}

            {/* BT Pay instant top-up (calls postToHost qr:wallet-open) */}
            <div
              style={{
                minHeight: 60,
                padding: '10px 12px 10px 16px',
                display: 'flex',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 'var(--r-xs)',
                  display: 'grid',
                  placeItems: 'center',
                  color: 'var(--build)',
                  flexShrink: 0,
                }}
              >
                <CreditCard size={17} />
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)' }}>
                  {t.L('Brățara BT Pay', 'BT Pay wristband')}
                </div>
                <div className="num" style={{ fontSize: 13, color: 'var(--muted)', marginTop: 2 }}>
                  {hostContext.walletBalanceRon !== undefined
                    ? t.L(
                        `Sold brățară: ${ronFor(hostContext.walletBalanceRon, 'ro')} RON · fără coadă`,
                        `Wristband balance: ${ronFor(hostContext.walletBalanceRon, 'en')} RON · no queue`,
                      )
                    : t.L('Alimentează brățara înainte să ajungi la bar', 'Top up your wristband before you reach the bar')}
                </div>
              </div>
              <button
                type="button"
                onClick={handleWalletTap}
                className="qr-btn qr-btn-quiet"
                style={{ height: 44, padding: '0 14px', fontSize: 14, flexShrink: 0 }}
              >
                {walletOpenedAt && Date.now() - walletOpenedAt < 4000 ? (
                  <>
                    <Check size={14} />
                    {t.L('Deschis', 'Opened')}
                  </>
                ) : (
                  t.L('Alimentează', 'Top up')
                )}
              </button>
            </div>
          </div>
        </>
      )}
      {/* Optional sponsor challenge: one row until the fan asks for it. */}
      <div className="group" style={{ marginTop: 20 }}>
        <button
          type="button"
          className="qr-btn"
          aria-expanded={showRewards}
          onClick={() => setShowRewards((v) => !v)}
          style={{
            width: '100%',
            minHeight: 48,
            padding: '0 12px 0 16px',
            justifyContent: 'space-between',
            gap: 12,
            borderRadius: 0,
            background: 'transparent',
            color: 'var(--ink)',
            fontSize: 15,
            fontWeight: 600,
          }}
        >
          <span>{t.L('Joc sponsor: 2 ștampile = €1 (de test)', 'Sponsor game: 2 stamps = €1 (test)')}</span>
          <ChevronRight
            size={17}
            strokeWidth={2.4}
            aria-hidden="true"
            style={{ color: 'var(--muted)', transform: showRewards ? 'rotate(90deg)' : undefined, transition: 'transform 160ms ease' }}
          />
        </button>
      </div>
      {showRewards && <FanRewards isOnline={isOnline} />}
    </div>
  );
}

export default VoucherPassTab;
