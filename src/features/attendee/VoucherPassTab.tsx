import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, CreditCard, Navigation, Ticket, Check, WifiOff } from 'lucide-react';
import type { IssuedVoucher, VenueLiveState, VoucherCampaign } from '@/engine/types';
import { VENUE_BY_ID, walkMetersBetween, walkMinBetween } from '@/engine/nibiru-venues';
import { QrSvg } from '@/components/QrSvg';
import type { HostContext } from '@/lib/host-bridge';
import {
  allocationDiscount,
  claimableAllocations,
  displayWait,
  voucherDiscount,
  voucherPhase,
  voucherRedeemedVia,
} from './fan-format';

export interface VoucherPassTabProps {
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
  onBackToMap: () => void;
}

function formatCountdown(remainingSec: number): string {
  const clamped = Math.max(0, Math.floor(remainingSec));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getStateMeta(voucher: IssuedVoucher, nowSec: number): { label: string; color: string } {
  const phase = voucherPhase(voucher, nowSec);
  if (phase === 'redeemed') {
    const via = voucherRedeemedVia(voucher);
    return { label: via === 'offline' ? 'FOLOSIT · OFFLINE' : 'FOLOSIT', color: '#2B6D2E' };
  }
  if (phase === 'expired') return { label: 'EXPIRAT', color: '#C4321C' };
  return { label: 'REVENDICAT', color: '#1A1613' };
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
  onBackToMap,
}: VoucherPassTabProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [walletOpenedAt, setWalletOpenedAt] = useState<number | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (selectedIdx >= vouchers.length && vouchers.length > 0) {
      setSelectedIdx(0);
    }
  }, [vouchers.length, selectedIdx]);

  const currentVoucher = vouchers[selectedIdx] ?? null;

  const totalWindowSec = 900; // 15:00 standard voucher window
  const remainingSec = currentVoucher ? Math.max(0, currentVoucher.expiresAtSec - nowSec) : 0;
  const progressPct = currentVoucher
    ? Math.max(0, Math.min(100, (remainingSec / totalWindowSec) * 100))
    : 0;

  const phase = currentVoucher ? voucherPhase(currentVoucher, nowSec) : null;
  const isExpired = phase === 'expired';
  const isLive = phase === 'claimed';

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

  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--bg)',
        overflowY: 'auto',
        WebkitOverflowScrolling: 'touch',
        padding: '14px 20px 20px',
      }}
    >
      {/* Top editorial nav row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          height: 44,
          marginBottom: 4,
        }}
      >
        <button
          type="button"
          onClick={onBackToMap}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            height: 44,
            background: 'transparent',
            border: 0,
            padding: '0 8px 0 0',
            color: 'var(--body)',
            fontSize: 15,
            fontWeight: 500,
            cursor: 'pointer',
          }}
        >
          <ChevronLeft size={18} />
          Vouchere
        </button>

        {vouchers.length > 0 && (
          <span className="kicker font-mono-tabular">
            {selectedIdx + 1} din {vouchers.length}
          </span>
        )}
      </div>

      {/* Quick switcher strip when multiple vouchers are active */}
      {vouchers.length > 1 && (
        <div
          style={{
            display: 'flex',
            gap: 6,
            marginBottom: 10,
            overflowX: 'auto',
            scrollbarWidth: 'none',
          }}
        >
          {vouchers.map((v, idx) => {
            const active = idx === selectedIdx;
            return (
              <button
                key={v.voucherId}
                type="button"
                onClick={() => setSelectedIdx(idx)}
                className="qr-btn font-mono-tabular"
                style={{
                  flex: 'none',
                  height: 44,
                  padding: '0 12px',
                  borderRadius: 10,
                  fontSize: 12,
                  fontWeight: active ? 600 : 500,
                  backgroundColor: active ? 'var(--ink)' : 'transparent',
                  color: active ? 'var(--bg)' : 'var(--body)',
                  boxShadow: active ? 'none' : 'inset 0 0 0 1px var(--rule-strong)',
                }}
              >
                {VENUE_BY_ID[v.venueId]?.shortName ?? v.venueName} · {v.shortCode}
              </button>
            );
          })}
        </div>
      )}

      {!currentVoucher ? (
        /* Empty editorial state */
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            padding: '24px 0',
          }}
        >
          <div className="kicker">Niciun bilet activ</div>
          <h1
            className="font-serif-display"
            style={{
              margin: '8px 0 10px',
              fontSize: 44,
              color: 'var(--ink)',
            }}
          >
            {bestDiscount ? `Sari peste coadă, primești −${bestDiscount.pct}%.` : 'Sari peste coadă.'}
          </h1>
          <p
            style={{
              margin: '0 0 20px',
              fontSize: 14.5,
              lineHeight: 1.5,
              color: 'var(--body)',
            }}
          >
            Când un bar de lângă scenă se aglomerează, sponsorii finanțează vouchere cu fereastră de 15 minute la barurile libere din apropiere. Biletul funcționează și fără semnal.
          </p>

          {bestAlloc ? (
            <div
              style={{
                borderTop: '1px solid var(--rule)',
                borderBottom: '1px solid var(--rule)',
                padding: '12px 0',
                marginBottom: 18,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 12,
                fontSize: 13,
                color: 'var(--muted)',
              }}
            >
              <span>Recomandat acum</span>
              <span className="font-mono-tabular" style={{ color: 'var(--clear)', fontWeight: 600, textAlign: 'right' }}>
                {VENUE_BY_ID[bestAlloc.venueId]?.shortName ?? bestAlloc.venueName} · {displayWait(live[bestAlloc.venueId])} min
                {bestDiscount ? ` · −${bestDiscount.pct}%` : ''}
              </span>
            </div>
          ) : (
            <div
              style={{
                borderTop: '1px solid var(--rule)',
                borderBottom: '1px solid var(--rule)',
                padding: '12px 0',
                marginBottom: 18,
                fontSize: 13,
                lineHeight: 1.45,
                color: 'var(--muted)',
              }}
            >
              Nicio campanie activă acum. Te anunțăm când un bar din apropiere are vouchere.
            </div>
          )}

          {hostContext.ageBand === 'under16' ? (
            <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
              Profil sub 16 ani: voucherele pentru baruri sunt dezactivate. Consultă harta pentru punctele de Apă Gratuită.
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 10 }}>
              {bestAlloc && (
                <button
                  type="button"
                  className="qr-btn qr-btn-primary"
                  disabled={claiming || !isOnline}
                  onClick={() => onClaimQuickVoucher(bestAlloc.venueId)}
                  style={{ height: 48, fontSize: isOnline ? 15.5 : 14 }}
                >
                  {isOnline ? <Ticket size={17} /> : <WifiOff size={16} />}
                  {!isOnline
                    ? 'Conectează-te ca să revendici'
                    : claiming
                      ? 'Se revendică…'
                      : `Revendică voucher · ${VENUE_BY_ID[bestAlloc.venueId]?.shortName ?? bestAlloc.venueName}`}
                </button>
              )}
              <button
                type="button"
                className="qr-btn qr-btn-quiet"
                onClick={onBackToMap}
                style={{ height: 44, fontSize: 14.5, fontWeight: 500 }}
              >
                Vezi harta live
              </button>
            </div>
          )}
        </div>
      ) : (
        /* Sole physical bone-paper ticket in the app */
        <>
          <article
            className="paper-ticket animate-sheet-in"
            aria-label={`Voucher ${currentVoucher.shortCode}`}
          >
            {/* Top stub — strictly 238px matching --notch-y in tokens.css */}
            <div
              style={{
                padding: '16px 20px 0',
                height: 238,
                boxSizing: 'border-box',
                display: 'flex',
                flexDirection: 'column',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span
                  className="kicker"
                  style={{ color: 'var(--paper-muted)' }}
                >
                  Voucher · {VENUE_BY_ID[currentVoucher.venueId]?.shortName ?? currentVoucher.venueName}
                </span>
                {(() => {
                  const stMeta = getStateMeta(currentVoucher, nowSec);
                  return (
                    <span
                      className="font-mono-tabular"
                      style={{
                        fontSize: 10,
                        fontWeight: 600,
                        letterSpacing: '0.1em',
                        padding: '2px 6px',
                        borderRadius: 4,
                        color: stMeta.color,
                        border: `1px solid ${stMeta.color}`,
                      }}
                    >
                      {(currentVoucher.rallySize ?? 1) > 1
                        ? `SQUAD ×${currentVoucher.rallySize} · ${stMeta.label}`
                        : stMeta.label}
                    </span>
                  );
                })()}
              </div>

              <div
                className="font-serif-display"
                style={{
                  fontSize: 72,
                  lineHeight: 0.88,
                  letterSpacing: '-0.025em',
                  margin: '8px 0 6px',
                  color: 'var(--paper-ink)',
                }}
              >
                −{currentVoucher.discountPct}%
              </div>

              <div
                style={{
                  fontSize: 14,
                  lineHeight: 1.4,
                  color: 'var(--paper-body)',
                }}
              >
                <strong style={{ color: 'var(--paper-ink)', fontWeight: 600 }}>
                  La orice băutură
                </strong>
                , plafonat la {capRon} RON. Arată ecranul la casă sau spune codul.
              </div>

              <div
                style={{
                  marginTop: 'auto',
                  paddingTop: 10,
                  paddingBottom: 14,
                  borderTop: '1px solid var(--paper-rule)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: 12,
                  color: 'var(--paper-body)',
                }}
              >
                <span>Oferit de</span>
                <span
                  style={{
                    fontFamily: 'var(--serif)',
                    fontStyle: 'italic',
                    fontSize: 21,
                    lineHeight: 1,
                    color: 'var(--paper-ink)',
                  }}
                >
                  {currentVoucher.sponsorName}
                </span>
              </div>
            </div>

            {/* Perforated tear line */}
            <div className="paper-ticket-perf" />

            {/* Bottom verification stub: real Q1: Ed25519 QR + Crockford Base32 code + live countdown */}
            <div
              style={{
                padding: '18px 20px 18px',
                display: 'grid',
                gridTemplateColumns: '112px 1fr',
                gap: 16,
                alignItems: 'center',
              }}
            >
              <div
                style={{
                  width: 112,
                  height: 112,
                  opacity: isLive ? 1 : 0.35,
                }}
              >
                <QrSvg
                  value={currentVoucher.qrPayload}
                  size={112}
                  fg="#1A1613"
                  bg="var(--paper)"
                  label={`Cod QR voucher ${currentVoucher.shortCode}`}
                />
              </div>

              <div style={{ minWidth: 0 }}>
                <div
                  className="font-mono-tabular"
                  style={{
                    fontSize: 22,
                    fontWeight: 600,
                    letterSpacing: '0.06em',
                    color: 'var(--paper-ink)',
                    lineHeight: 1.1,
                  }}
                >
                  {currentVoucher.shortCode}
                </div>
                <div
                  style={{
                    fontSize: 11.5,
                    lineHeight: 1.38,
                    color: 'var(--paper-body)',
                    marginTop: 5,
                  }}
                >
                  Merge și fără internet. Casierul scanează QR-ul sau tastează codul în POS.
                </div>

                <div style={{ marginTop: 11 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11.5,
                      color: 'var(--paper-body)',
                    }}
                  >
                    <span>{isLive ? 'Expiră în' : isExpired ? 'Expirat' : 'Folosit la bar'}</span>
                    <span
                      className="font-mono-tabular"
                      style={{ color: 'var(--paper-ink)', fontWeight: 600 }}
                    >
                      {isLive ? formatCountdown(remainingSec) : '00:00'}
                    </span>
                  </div>
                  <div
                    style={{
                      height: 3,
                      backgroundColor: 'var(--paper-rule)',
                      borderRadius: 2,
                      marginTop: 5,
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        height: '100%',
                        width: '100%',
                        transformOrigin: 'left center',
                        transform: `scaleX(${(isLive ? progressPct : 0) / 100})`,
                        backgroundColor: remainingSec < 120 ? 'var(--jam)' : 'var(--paper-ink)',
                        transition: 'transform 1000ms linear',
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
            {!isLive && (
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  right: 18,
                  top: 96,
                  transform: 'rotate(-8deg)',
                  padding: '4px 10px',
                  border: `2px solid ${isExpired ? '#C4321C' : '#2B6D2E'}`,
                  borderRadius: 6,
                  color: isExpired ? '#C4321C' : '#2B6D2E',
                  fontFamily: 'var(--serif)',
                  fontSize: 26,
                  lineHeight: 1,
                  opacity: 0.85,
                  pointerEvents: 'none',
                }}
              >
                {isExpired ? 'Expirat' : 'Folosit'}
              </div>
            )}
          </article>

          {/* Venue walking info row */}
          {venueInfo && (
            <button
              type="button"
              onClick={() => onOpenRouteOnMap(currentVoucher.venueId)}
              style={{
                marginTop: 16,
                width: '100%',
                textAlign: 'left',
                background: 'transparent',
                border: 0,
                borderTop: '1px solid var(--rule)',
                padding: '13px 0',
                display: 'grid',
                gridTemplateColumns: '1fr auto',
                alignItems: 'center',
                gap: 12,
                cursor: 'pointer',
                color: 'inherit',
              }}
            >
              <div>
                <div style={{ fontSize: 15, fontWeight: 500, color: 'var(--ink)' }}>
                  {venueInfo.node?.shortName ?? currentVoucher.venueName} · coadă{' '}
                  {displayWait(venueInfo.st)} min
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>
                  {venueInfo.walkM} m · {venueInfo.walkMin} min pe jos · deschide traseul pe hartă
                </div>
              </div>
              <Navigation size={17} style={{ color: 'var(--muted)' }} />
            </button>
          )}

          {/* BT Pay instant top-up strip (hairline editorial row, calls postToHost qr:wallet-open) */}
          <div
            style={{
              borderTop: '1px solid var(--rule)',
              borderBottom: '1px solid var(--rule)',
              padding: '13px 0',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 14,
                  fontWeight: 500,
                  color: 'var(--ink)',
                }}
              >
                <CreditCard size={15} style={{ color: 'var(--build)', flexShrink: 0 }} />
                <span>BT Pay · alimentează brățara</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                {hostContext.walletBalanceRon !== undefined
                  ? `Sold brățară: ${hostContext.walletBalanceRon} RON · alimentare fără coadă`
                  : 'Alimentează brățara înainte să ajungi la bar'}
              </div>
            </div>

            <button
              type="button"
              onClick={handleWalletTap}
              className="qr-btn qr-btn-quiet"
              style={{
                height: 44,
                padding: '0 14px',
                borderRadius: 12,
                fontSize: 12.5,
                fontWeight: 600,
                flexShrink: 0,
              }}
            >
              {walletOpenedAt && Date.now() - walletOpenedAt < 4000 ? (
                <>
                  <Check size={13} />
                  Deschis
                </>
              ) : (
                'Top-up'
              )}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export default VoucherPassTab;
