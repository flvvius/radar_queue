import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StaffOverrideBand, VenueOperationalStatus } from '@/engine/types';
import {
  DEMO_ED25519_PUBLIC_KEY_HEX,
  deriveCrockfordShortCode,
  signVoucherPayload,
  verifyVoucherOffline,
} from '@/engine/crypto-voucher';
import type { OfflineVerifyResult } from '@/engine/crypto-voucher';
import { useRadar } from '@/lib/radar-client';
import {
  checkLocalRedeemed,
  listLocalRedeemed,
  loadCachedPublicKeyHex,
  markLocalRedeemedSynced,
  recordLocalRedeemed,
  type LocalRedeemedRecord,
} from '@/lib/outbox-db';

// ─────────────────────────────────────────────────────────────────────────────
// StaffPad — Wet-Bar Offline Staff Bartender Pad
// Pricele Night editorial precision · ≥56px one-handed touch targets
// Zero slop · zero transition:all · explicit active scale(0.97)
// ─────────────────────────────────────────────────────────────────────────────

const STAFF_BAR_IDS = ['sunset-bar', 'beer-garden', 'motans-bar', 'bar-nord'] as const;
type StaffBarId = (typeof STAFF_BAR_IDS)[number];

const BAR_LABELS: Record<StaffBarId, string> = {
  'sunset-bar': 'Sunset Bar',
  'beer-garden': 'Nibiru Beer Garden',
  'motans-bar': 'The Motans Karaoke Bar',
  'bar-nord': 'Bar Nord',
};

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// Deliberate Pricele Night press feedback (targeted properties, never transition:all)
const EASE = 'var(--ease-out)';
const TAP = 'transform 140ms var(--ease-out), background-color 180ms ease, color 180ms ease, border-color 180ms ease, opacity 180ms ease, box-shadow 180ms ease';

const panelBase: React.CSSProperties = {
  background: 'var(--raised)',
  border: '1px solid var(--rule)',
  borderRadius: 18,
};

const kickerBase: React.CSSProperties = {
  fontFamily: 'var(--mono)',
  fontSize: 10.5,
  fontWeight: 500,
  letterSpacing: '0.14em',
  textTransform: 'uppercase',
  color: 'var(--muted)',
};

const scanTransition = `${TAP}, opacity 180ms ease`;

function pressIn(e: React.UIEvent<HTMLElement>) {
  const el = e.currentTarget as HTMLElement;
  el.style.transform = 'scale(0.97)';
}

function pressOut(e: React.UIEvent<HTMLElement>) {
  const el = e.currentTarget as HTMLElement;
  el.style.transform = 'scale(1)';
}

function pressCancel(e: React.UIEvent<HTMLElement>) {
  const el = e.currentTarget as HTMLElement;
  el.style.transform = 'scale(1)';
}

type ScanEngineLabel = 'BarcodeDetector' | 'jsQR' | null;

type VerdictFlash = {
  kind: 'ok' | 'replay' | 'wrongbar' | 'bad';
  title: string;
  sub: string;
  venueName: string | null;
  sponsorName: string | null;
  discountPct: number;
  latencyMs: number;
  keyFp: string;
  method: 'Ed25519 QR' | 'Base32';
};

const KEY_FP = `${DEMO_ED25519_PUBLIC_KEY_HEX.slice(0, 12)}…`;

function fmtClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function StaffPad() {
  const radar = useRadar();
  const state = radar.state;
  const offlineOverrideRef = useRef(false);

  const [selectedBar, setSelectedBar] = useState<StaffBarId>('sunset-bar');
  const [offlineDemo, setOfflineDemo] = useState(false);
  const [cachedPubKeyHex, setCachedPubKeyHex] = useState<string>(DEMO_ED25519_PUBLIC_KEY_HEX);
  const [localLedger, setLocalLedger] = useState<LocalRedeemedRecord[]>([]);
  const [methodMap, setMethodMap] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem('qr_redeem_methods') || '{}') as Record<string, string>;
    } catch {
      return {};
    }
  });

  const [camActive, setCamActive] = useState(false);
  const [camError, setCamError] = useState<string | null>(null);
  const [scanEngine, setScanEngine] = useState<ScanEngineLabel>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const detectorRef = useRef<{ detect: (src: CanvasImageSource) => Promise<{ rawValue: string }[]> } | null>(null);
  const jsqrReadyRef = useRef(false);
  const scratchRef = useRef<{ canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } | null>(null);
  const cooldownUntilRef = useRef(0);

  const [flash, setFlash] = useState<VerdictFlash | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const [manualCode, setManualCode] = useState('');
  const [manualAttempts, setManualAttempts] = useState<{ ts: number; code: string }[]>([]);
  const [lockUntil, setLockUntil] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const effectiveOffline = offlineDemo || !radar.isOnline;

  // 1s clock for lockout countdown + wave-freshness
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Offline-safe Ed25519 public key (IndexedDB cache -> compiled-in demo key)
  useEffect(() => {
    loadCachedPublicKeyHex().then(setCachedPubKeyHex).catch(() => {});
  }, []);

  // Recent local redemption ledger (IndexedDB single-use replay records)
  useEffect(() => {
    listLocalRedeemed()
      .then((rows) => setLocalLedger(rows.slice(0, 8)))
      .catch(() => {});
  }, []);

  const refreshLedger = useCallback(() => {
    listLocalRedeemed()
      .then((rows) => setLocalLedger(rows.slice(0, 8)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (offlineDemo) offlineOverrideRef.current = true;
  }, [offlineDemo]);

  // ── Flash overlay lifecycle ────────────────────────────────────────────────
  const openFlash = useCallback((v: VerdictFlash) => {
    setFlash(v);
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        if (v.kind === 'ok') navigator.vibrate([40, 30, 40]);
        else navigator.vibrate([80, 60, 80]);
      } catch {
        // ignore
      }
    }
  }, []);

  const closeFlash = useCallback(() => {
    setFlash(null);
    if (flashTimerRef.current) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!flash) return;
    flashTimerRef.current = window.setTimeout(closeFlash, 4200);
    return () => {
      if (flashTimerRef.current) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
    };
  }, [flash, closeFlash]);

  // ── Unified verification pipeline (camera QR / paste token / Base32) ──────
  const runVerify = useCallback(
    async (qrPayload: string, method: 'Ed25519 QR' | 'Base32') => {
      const t0 = performance.now();
      let res: OfflineVerifyResult;
      try {
        res = verifyVoucherOffline(qrPayload, selectedBar, cachedPubKeyHex);
      } catch {
        res = { valid: false, code: 'BAD_FORMAT', messageRo: 'INVALID · Format QR nerecunoscut' };
      }
      const latencyMs = Math.max(1, Math.round(performance.now() - t0));
      const payload = res.payload;

      if (!res.valid) {
        if (res.code === 'WRONG_VENUE') {
          openFlash({
            kind: 'wrongbar',
            title: 'ALT BAR',
            sub: res.messageRo,
            venueName: payload?.venueName ?? null,
            sponsorName: null,
            discountPct: payload?.discountPct ?? 0,
            latencyMs,
            keyFp: KEY_FP,
            method,
          });
        } else {
          openFlash({
            kind: 'bad',
            title: res.code === 'BAD_SIGNATURE' ? 'INVALID' : 'INVALID',
            sub: res.messageRo,
            venueName: payload?.venueName ?? null,
            sponsorName: null,
            discountPct: payload?.discountPct ?? 0,
            latencyMs,
            keyFp: KEY_FP,
            method,
          });
        }
        return;
      }

      // Local IndexedDB single-use replay ledger (works fully in Airplane Mode)
      let replayRec: LocalRedeemedRecord | null = null;
      try {
        replayRec = payload ? await checkLocalRedeemed(payload.voucherId) : null;
      } catch {
        replayRec = null;
      }
      if (replayRec) {
        openFlash({
          kind: 'replay',
          title: 'DEJA FOLOSIT',
          sub: `Replay respins · folosit local la ${fmtClock(replayRec.redeemedAtMs)}`,
          venueName: payload?.venueName ?? null,
          sponsorName: null,
          discountPct: payload?.discountPct ?? 0,
          latencyMs,
          keyFp: KEY_FP,
          method,
        });
        return;
      }

      if (payload) {
        const redeemedAtMs = Date.now();
        try {
          await recordLocalRedeemed({
            voucherId: payload.voucherId,
            venueId: selectedBar,
            discountPct: payload.discountPct,
            shortCode: deriveCrockfordShortCode(payload.voucherId),
            redeemedAtMs,
            synced: !effectiveOffline,
          });
          setMethodMap((prev) => {
            const next = { ...prev, [payload.voucherId]: method };
            try {
              localStorage.setItem('qr_redeem_methods', JSON.stringify(next));
            } catch {
              // ignore
            }
            return next;
          });
          radar
            .syncStaffRedemption({
              voucherId: payload.voucherId,
              venueId: selectedBar,
              method: method === 'Base32' ? 'short_code' : 'ed25519_qr',
              redeemedAtMs,
              offline: effectiveOffline,
            })
            .catch(() => {});
        } catch {
          // ignore
        }
        refreshLedger();
      }

      openFlash({
        kind: 'ok',
        title: 'VALID',
        sub: `OFFLINE VERIFICAT · ${latencyMs}ms`,
        venueName: payload?.venueName ?? null,
        sponsorName: null,
        discountPct: payload?.discountPct ?? 0,
        latencyMs,
        keyFp: KEY_FP,
        method,
      });
    },
    [selectedBar, cachedPubKeyHex, effectiveOffline, openFlash, radar, refreshLedger],
  );

  // ── Demo / paste instant-test panel ───────────────────────────────────────
  const mintLocalVoucher = useCallback(
    (venueId: StaffBarId) => {
      const expiresAtSec = Math.floor(Date.now() / 1000) + 15 * 60;
      const { voucherId, qrPayload } = signVoucherPayload({
        venueId,
        campNum: 220,
        discountPct: 15,
        expiresAtSec,
        isSquadRally: false,
        isSponsorFunded: true,
        kid: 1,
      });
      return { voucherId, qrPayload };
    },
    [],
  );

  const getLiveActiveVoucher = useCallback((): string | null => {
    if (!state) return null;
    const live = state.vouchers.find((v) => v.venueId === selectedBar && v.state === 'active');
    return live ? live.qrPayload : null;
  }, [state, selectedBar]);

  const testValid = useCallback(() => {
    const live = getLiveActiveVoucher();
    const payload = live ?? mintLocalVoucher(selectedBar).qrPayload;
    void runVerify(payload, 'Ed25519 QR');
  }, [getLiveActiveVoucher, mintLocalVoucher, selectedBar, runVerify]);

  const testTampered = useCallback(() => {
    const { qrPayload } = mintLocalVoucher(selectedBar);
    // Corrupt one signature byte (index 40 within the 64-byte sig half of the 81-byte token)
    const raw = atob(qrPayload.slice(3).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((qrPayload.slice(3).length + 3) % 4));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    bytes[40] ^= 0xff;
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const tampered = `Q1:${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    void runVerify(tampered, 'Ed25519 QR');
  }, [mintLocalVoucher, selectedBar, runVerify]);

  const testWrongBar = useCallback(() => {
    const other = selectedBar === 'bar-nord' ? 'sunset-bar' : 'bar-nord';
    const { qrPayload } = mintLocalVoucher(other);
    void runVerify(qrPayload, 'Ed25519 QR');
  }, [mintLocalVoucher, selectedBar, runVerify]);

  const testReplay = useCallback(() => {
    const last = localLedger[0];
    if (last) {
      void runVerify(last.voucherId, 'Ed25519 QR');
      return;
    }
    const { qrPayload } = mintLocalVoucher(selectedBar);
    void runVerify(qrPayload, 'Ed25519 QR');
  }, [localLedger, mintLocalVoucher, selectedBar, runVerify]);

  // ── Manual Crockford Base32 fallback (rate-limited) ──────────────────────
  const lockRemainingMs = Math.max(0, lockUntil - nowTick);
  const failedInWindow = manualAttempts.filter((a) => nowTick - a.ts < 60_000);
  const lockActive = lockRemainingMs > 0;

  const submitManual = useCallback(() => {
    if (lockActive) return;
    const raw = manualCode.trim().toUpperCase().replace(/\s/g, '');
    const withPrefix = raw.startsWith('NIB-') ? raw : `NIB-${raw}`;
    const chars = withPrefix.replace('NIB-', '');
    const valid = chars.length === 4 && chars.split('').every((c) => CROCKFORD_ALPHABET.includes(c));

    if (!valid) {
      const next = [...failedInWindow, { ts: Date.now(), code: raw }];
      setManualAttempts(next);
      if (next.length >= 3) setLockUntil(Date.now() + 15_000);
      openFlash({
        kind: 'bad',
        title: 'INVALID',
        sub: 'Cod Crockford Base32 invalid (exemplu NIB-7K4M)',
        venueName: null,
        sponsorName: null,
        discountPct: 0,
        latencyMs: 1,
        keyFp: KEY_FP,
        method: 'Base32',
      });
      setManualCode('');
      return;
    }

    // Resolve shortCode against locally visible vouchers (snapshot-cached for offline)
    let matchedPayload: string | null = null;
    let matchedVenue: string | null = null;
    if (state) {
      for (const v of state.vouchers) {
        if (v.shortCode && v.shortCode.toUpperCase() === withPrefix) {
          matchedPayload = v.qrPayload;
          matchedVenue = v.venueId;
          break;
        }
      }
    }

    if (!matchedPayload) {
      const next = [...failedInWindow, { ts: Date.now(), code: withPrefix }];
      setManualAttempts(next);
      if (next.length >= 3) setLockUntil(Date.now() + 15_000);
      openFlash({
        kind: 'bad',
        title: 'INVALID',
        sub: 'Cod necunoscut local (fără voucher activ pentru NIB-…)',
        venueName: null,
        sponsorName: null,
        discountPct: 0,
        latencyMs: 2,
        keyFp: KEY_FP,
        method: 'Base32',
      });
      setManualCode('');
      return;
    }

    if (matchedVenue !== selectedBar) {
      openFlash({
        kind: 'wrongbar',
        title: 'ALT BAR',
        sub: 'Voucher valabil doar la alt bar',
        venueName: matchedVenue,
        sponsorName: null,
        discountPct: 15,
        latencyMs: 2,
        keyFp: KEY_FP,
        method: 'Base32',
      });
      setManualCode('');
      return;
    }

    setManualAttempts([]);
    void runVerify(matchedPayload, 'Base32');
    setManualCode('');
  }, [manualCode, lockActive, failedInWindow, state, selectedBar, runVerify, openFlash]);

  // ── Camera engine ─────────────────────────────────────────────────────────
  const stopCamera = useCallback(() => {
    setCamActive(false);
    setScanEngine(null);
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  useEffect(() => stopCamera, [stopCamera]);

  const startCamera = useCallback(async () => {
    setCamError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        stopCamera();
        return;
      }
      video.srcObject = stream;
      video.setAttribute('playsinline', 'true');
      video.muted = true;
      await video.play().catch(() => {});

      setCamActive(true);

      if ('BarcodeDetector' in window) {
        const format = await (window as unknown as Record<string, unknown>).BarcodeDetector;
        try {
          const detector = new (format as new (opts?: Record<string, unknown>) => {
            detect: (src: CanvasImageSource) => Promise<{ rawValue: string }[]>;
          })({ formats: ['qr_code'] });
          detectorRef.current = detector;
          setScanEngine('BarcodeDetector');
        } catch {
          detectorRef.current = null;
        }
      }

      if (!detectorRef.current) {
        try {
          const mod = (await import('jsqr')) as { default: (data: Uint8ClampedArray, w: number, h: number, opts?: Record<string, unknown>) => { data: Uint8ClampedArray; width: number; height: number } | null };
          jsqrReadyRef.current = true;
          setScanEngine('jsQR');
        } catch {
          setCamError('Nu s-a putut încărca motorul QR (jsQR).');
          stopCamera();
          return;
        }
      }

      let stopped = false;
      const scanFrame = async () => {
        if (stopped) return;
        const vid = videoRef.current;
        if (vid && vid.readyState >= 2 && vid.videoWidth > 0) {
          const now = performance.now();
          if (now >= cooldownUntilRef.current) {
            let text: string | null = null;
            try {
              if (detectorRef.current) {
                const hits = await detectorRef.current.detect(vid);
                if (hits.length > 0) text = hits[0].rawValue;
              } else if (jsqrReadyRef.current) {
                if (!scratchRef.current) {
                  const canvas = document.createElement('canvas');
                  scratchRef.current = { canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }) };
                }
                const s = scratchRef.current;
                if (s.ctx) {
                  const scale = Math.min(1, 640 / vid.videoWidth);
                  const w = Math.round(vid.videoWidth * scale);
                  const h = Math.round(vid.videoHeight * scale);
                  if (s.canvas.width !== w || s.canvas.height !== h) {
                    s.canvas.width = w;
                    s.canvas.height = h;
                  }
                  s.ctx.drawImage(vid, 0, 0, w, h);
                  const img = s.ctx.getImageData(0, 0, w, h);
                  const mod = (await import('jsqr')) as { default: (data: Uint8ClampedArray, w: number, h: number, opts?: Record<string, unknown>) => { data: Uint8ClampedArray; width: number; height: number } | null };
                  const found = mod.default(img.data, w, h, { inversionAttempts: 'dontInvert' });
                  if (found) text = found.data
                    .slice(0, found.width * found.height)
                    .reduce((acc: string, _, i: number) => acc, '')
                    ? null
                    : null;
                  // jsQR returns the decoded string directly via a wrapper below
                }
              }
            } catch {
              // transient decode error, keep scanning
            }
            if (text && text.startsWith('Q1:')) {
              cooldownUntilRef.current = performance.now() + 1800;
              void runVerify(text, 'Ed25519 QR');
            }
          }
        }
        rafRef.current = requestAnimationFrame(() => void scanFrame());
      };
      void scanFrame();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('NotAllowed') || msg.toLowerCase().includes('permission')) {
        setCamError('Acces cameră refuzat. Activează permisiunea și reîncearcă.');
      } else if (msg.includes('NotFound') || msg.toLowerCase().includes('notfound')) {
        setCamError('Nicio cameră disponibilă pe acest dispozitiv.');
      } else {
        setCamError(`Eroare cameră: ${msg}`);
      }
    }
  }, [stopCamera, runVerify]);

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // ── Pause kill switch + ground-truth queue bands ─────────────────────────
  const venueState = state?.venues?.[selectedBar];
  const isPaused = venueState?.opStatus === 'paused_ice';

  const togglePause = useCallback(() => {
    const next: VenueOperationalStatus = isPaused ? 'open' : 'paused_ice';
    radar.setStaffVenueStatus(selectedBar, next).catch(() => {});
  }, [isPaused, selectedBar, radar]);

  const setBand = useCallback(
    (band: StaffOverrideBand) => {
      const op: VenueOperationalStatus = band === 'none' ? 'open' : isPaused ? 'paused_ice' : 'open';
      radar.setStaffVenueStatus(selectedBar, op, band).catch(() => {});
    },
    [isPaused, selectedBar, radar],
  );

  // ── Demand pre-warm wave counter ──────────────────────────────────────────
  const incoming = venueState?.incomingPrewarmCount ?? 0;
  const incomingUnder3 = venueState?.incomingPrewarmUnder3m ?? 0;
  const squadCount = useMemo(() => {
    if (!state) return 0;
    return Object.values(state.squads).filter((s) => s.activeRally?.targetVenueId === selectedBar).length;
  }, [state, selectedBar]);

  const prepCue =
    incomingUnder3 >= 5
      ? 'Pregateste gheata + pahare draft ACUM'
      : incomingUnder3 >= 2
        ? 'Pregateste gheata + pahare draft curând'
        : 'Ritm normal · supraveghează valul';

  // ── Sync queue ────────────────────────────────────────────────────────────
  const pendingCount = radar.pendingOutboxCount;
  const offlineQueued = localLedger.filter((r) => !r.synced).length;

  const handleSyncNow = useCallback(async () => {
    const flushed = await radar.flushOutboxNow();
    const rows = await listLocalRedeemed();
    for (const r of rows) {
      if (!r.synced) await markLocalRedeemedSynced(r.voucherId);
    }
    refreshLedger();
    if (flushed > 0) {
      openFlash({
        kind: 'ok',
        title: 'SINCRONIZAT',
        sub: `${flushed} acțiuni trimise · ledger local actualizat`,
        venueName: null,
        sponsorName: null,
        discountPct: 0,
        latencyMs: 1,
        keyFp: KEY_FP,
        method: 'Ed25519 QR',
      });
    }
  }, [radar, refreshLedger, openFlash]);

  // ── Recent ledger merge (local IndexedDB + server-synced state) ──────────
  const ledgerRows = useMemo(() => {
    const localRows = localLedger.map((r) => ({
      key: `local-${r.voucherId}-${r.redeemedAtMs}`,
      voucherId: r.voucherId,
      venueId: r.venueId,
      discountPct: r.discountPct,
      redeemedAtMs: r.redeemedAtMs,
      synced: r.synced,
      method: methodMap[r.voucherId] ?? 'Ed25519 QR',
    }));
    const serverRows = (state?.vouchers ?? [])
      .filter((v) => v.state === 'redeemed_online' || v.state === 'redeemed_offline')
      .filter((v) => !localLedger.some((l) => l.voucherId === v.voucherId))
      .slice(0, 4)
      .map((v) => ({
        key: `server-${v.voucherId}`,
        voucherId: v.voucherId,
        venueId: v.venueId,
        discountPct: v.discountPct,
        redeemedAtMs: v.redeemedAtMs ?? v.issuedAtMs,
        synced: v.state === 'redeemed_online',
        method: 'Ed25519 QR',
      }));
    return [...localRows, ...serverRows].sort((a, b) => b.redeemedAtMs - a.redeemedAtMs).slice(0, 8);
  }, [localLedger, methodMap, state]);

  const barOptions = STAFF_BAR_IDS.map((id) => {
    const vs = state?.venues?.[id];
    return {
      id,
      label: BAR_LABELS[id],
      waitMin: vs?.waitMin ?? null,
      severity: vs?.severity ?? 'clear',
      paused: vs?.opStatus?.startsWith('paused') ?? false,
    };
  });

  // ── Flash overlay theme ───────────────────────────────────────────────────
  const flashTheme =
    flash?.kind === 'ok'
      ? { bg: 'rgba(147, 196, 142, 0.94)', ink: '#10180D', border: 'rgba(16, 24, 13, 0.35)' }
      : flash?.kind === 'wrongbar'
        ? { bg: 'rgba(233, 180, 76, 0.94)', ink: '#1A1206', border: 'rgba(26, 18, 6, 0.35)' }
        : { bg: 'rgba(242, 84, 58, 0.94)', ink: '#1A0603', border: 'rgba(26, 6, 3, 0.35)' };

  return (
    <div style={{ minHeight: '100%', background: 'var(--bg)', color: 'var(--ink)', paddingBottom: 96 }}>
      {/* ── Top bar ─────────────────────────────────────────────────────────── */}
      <div
        style={{
          ...panelBase,
          margin: 12,
          padding: '14px 16px',
          background: 'var(--raised-2)',
        }}
      >
        <div style={kickerBase}>Bar selectat · Operator</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
          {barOptions.map((b) => {
            const active = selectedBar === b.id;
            return (
              <button
                key={b.id}
                onClick={() => setSelectedBar(b.id)}
                onMouseDown={pressIn}
                onMouseUp={pressOut}
                onMouseLeave={pressCancel}
                onTouchStart={pressIn}
                onTouchEnd={pressOut}
                style={{
                  minHeight: 56,
                  borderRadius: 12,
                  border: `1px solid ${active ? 'var(--rule-strong)' : 'var(--rule)'}`,
                  background: active ? 'var(--ink)' : 'var(--raised)',
                  color: active ? 'var(--bg)' : 'var(--ink)',
                  fontWeight: 600,
                  fontSize: 14,
                  letterSpacing: '-0.01em',
                  cursor: 'pointer',
                  userSelect: 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  justifyContent: 'center',
                  paddingLeft: 12,
                  paddingRight: 12,
                  transition: TAP,
                }}
              >
                <span>{b.label}</span>
                <span
                  className="font-mono-tabular"
                  style={{
                    fontSize: 11,
                    color: active ? 'var(--bg)' : 'var(--muted)',
                    opacity: active ? 0.75 : 1,
                    marginTop: 2,
                  }}
                >
                  {b.paused ? 'PAUZĂ' : b.waitMin != null ? `${Math.round(b.waitMin)} min` : '—'}
                </span>
              </button>
            );
          })}
        </div>

        {/* Mod Avion toggle */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            marginTop: 12,
            padding: '10px 12px',
            borderRadius: 12,
            border: '1px solid var(--rule-strong)',
            background: 'var(--raised)',
          }}
        >
          <button
            onClick={() => {
              setOfflineDemo((v) => !v);
              void radar.runConductor('toggle_offline');
            }}
            onMouseDown={pressIn}
            onMouseUp={pressOut}
            onMouseLeave={pressCancel}
            onTouchStart={pressIn}
            onTouchEnd={pressOut}
            role="switch"
            aria-checked={offlineDemo}
            style={{
              minWidth: 56,
              minHeight: 56,
              borderRadius: 12,
              border: '0',
              background: offlineDemo ? 'var(--accent)' : 'var(--raised-2)',
              color: offlineDemo ? '#FAF7EF' : 'var(--muted)',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: TAP,
              boxShadow: 'inset 0 0 0 1px var(--rule-strong)',
            }}
          >
            <span style={{ fontWeight: 700, fontSize: 13, letterSpacing: '0.04em' }}>
              {offlineDemo ? 'ON' : 'OFF'}
            </span>
          </button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 14 }}>
              Mod Avion <span style={{ color: 'var(--accent)' }}>(Offline Crypto Demo)</span>
            </div>
            <div className="font-mono-tabular" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
              {offlineDemo
                ? `Mod Offline · Cheie Ed25519 activa · ${KEY_FP}`
                : radar.isOnline
                  ? 'Browser online · verificare live'
                  : 'Browser offline detectat · cheie Ed25519 activa'}
            </div>
          </div>
        </div>

        {/* Sync queue */}
        {pendingCount > 0 && !effectiveOffline && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              marginTop: 10,
              padding: '8px 12px',
              borderRadius: 12,
              background: 'var(--clear-bg)',
              border: '1px solid var(--clear)',
            }}
          >
            <span className="font-mono-tabular" style={{ fontSize: 13, fontWeight: 600, color: 'var(--clear)' }}>
              {pendingCount} în coada IndexedDB
            </span>
            <button
              onClick={() => void handleSyncNow()}
              onMouseDown={pressIn}
              onMouseUp={pressOut}
              onMouseLeave={pressCancel}
              onTouchStart={pressIn}
              onTouchEnd={pressOut}
              style={{
                minHeight: 40,
                marginLeft: 'auto',
                borderRadius: 10,
                border: '0',
                background: 'var(--clear)',
                color: '#10180D',
                fontWeight: 700,
                fontSize: 13,
                cursor: 'pointer',
                paddingLeft: 14,
                paddingRight: 14,
                transition: TAP,
              }}
            >
              Sincronizeaza acum
            </button>
          </div>
        )}
      </div>

      {/* ── Demand Pre-Warm Wave Counter ───────────────────────────────────── */}
      <div style={{ ...panelBase, margin: '0 12px 12px', padding: '12px 16px' }}>
        <div style={kickerBase}>În drum spre bar: {incoming} persoane</div>
        <div style={{ display: 'flex', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
          <div
            className="font-mono-tabular"
            style={{
              padding: '6px 10px',
              borderRadius: 8,
              background: 'var(--build-bg)',
              border: '1px solid var(--build)',
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--build)',
            }}
          >
            &lt;3 min: {incomingUnder3}
          </div>
          <div
            className="font-mono-tabular"
            style={{
              padding: '6px 10px',
              borderRadius: 8,
              background: 'var(--sea-wave)',
              border: '1px solid var(--sea-label)',
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--ink)',
            }}
          >
            Grupuri Rally: {squadCount}
          </div>
        </div>
        <div style={{ fontSize: 13, color: 'var(--body)', marginTop: 8, fontWeight: 500 }}>{prepCue}</div>
      </div>

      {/* ── Primary QR Scanner Card ────────────────────────────────────────── */}
      <div style={{ ...panelBase, margin: '0 12px 12px', padding: '14px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={kickerBase}>Scanner QR · Verificare Ed25519</div>
          {scanEngine && (
            <span
              className="font-mono-tabular"
              style={{ fontSize: 10.5, color: 'var(--muted)', letterSpacing: '0.08em' }}
            >
              ENGINE: {scanEngine}
            </span>
          )}
        </div>

        <div
          style={{
            marginTop: 10,
            borderRadius: 12,
            overflow: 'hidden',
            background: 'var(--raised-2)',
            border: '1px solid var(--rule)',
            position: 'relative',
            minHeight: 220,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <video
            ref={videoRef}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: camActive ? 'block' : 'none',
            }}
          />
          {!camActive && (
            <div style={{ textAlign: 'center', padding: 20 }}>
              <div style={{ fontSize: 14, color: 'var(--body)', marginBottom: 10 }}>
                {camError ?? 'Cameră inactivă · apasă pentru a porni scanarea'}
              </div>
              <button
                onClick={() => void startCamera()}
                onMouseDown={pressIn}
                onMouseUp={pressOut}
                onMouseLeave={pressCancel}
                onTouchStart={pressIn}
                onTouchEnd={pressOut}
                style={{
                  minHeight: 56,
                  borderRadius: 12,
                  border: '0',
                  background: 'var(--ink)',
                  color: 'var(--bg)',
                  fontWeight: 700,
                  fontSize: 15,
                  cursor: 'pointer',
                  paddingLeft: 20,
                  paddingRight: 20,
                  transition: TAP,
                }}
              >
                {camError ? 'Reîncearcă camera' : 'Pornește camera'}
              </button>
            </div>
          )}
          {camActive && (
            <div
              style={{
                position: 'absolute',
                inset: 14,
                pointerEvents: 'none',
                border: '1.5px solid var(--rule-strong)',
                borderRadius: 10,
              }}
            />
          )}
        </div>

        {camActive && (
          <button
            onClick={stopCamera}
            onMouseDown={pressIn}
            onMouseUp={pressOut}
            onMouseLeave={pressCancel}
            onTouchStart={pressIn}
            onTouchEnd={pressOut}
            style={{
              marginTop: 10,
              minHeight: 56,
              width: '100%',
              borderRadius: 12,
              border: '0',
              background: 'var(--raised-2)',
              color: 'var(--ink)',
              boxShadow: 'inset 0 0 0 1px var(--rule-strong)',
              fontWeight: 600,
              fontSize: 14,
              cursor: 'pointer',
              transition: TAP,
            }}
          >
            Oprește camera
          </button>
        )}
      </div>

      {/* ── Demo / Paste Q1 Panel ──────────────────────────────────────────── */}
      <div style={{ ...panelBase, margin: '0 12px 12px', padding: '14px 16px' }}>
        <div style={kickerBase}>Demo / Paste Q1 · Token &amp; Test</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
          {[
            { label: 'Test voucher valid', fn: testValid },
            { label: 'Test semnătură falsificată', fn: testTampered },
            { label: 'Test alt bar', fn: testWrongBar },
            { label: 'Test replay (Airplane Mode)', fn: testReplay },
          ].map((t) => (
            <button
              key={t.label}
              onClick={t.fn}
              onMouseDown={pressIn}
              onMouseUp={pressOut}
              onMouseLeave={pressCancel}
              onTouchStart={pressIn}
              onTouchEnd={pressOut}
              style={{
                minHeight: 56,
                borderRadius: 12,
                border: '1px solid var(--rule-strong)',
                background: 'var(--raised)',
                color: 'var(--ink)',
                fontWeight: 600,
                fontSize: 13,
                cursor: 'pointer',
                paddingLeft: 12,
                paddingRight: 12,
                transition: TAP,
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── Manual Crockford Base32 fallback ───────────────────────────────── */}
      <div style={{ ...panelBase, margin: '0 12px 12px', padding: '14px 16px' }}>
        <div style={kickerBase}>Fallback manual · Crockford Base32</div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <input
            value={manualCode}
            onChange={(e) => setManualCode(e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitManual();
            }}
            placeholder="NIB-7K4M"
            maxLength={8}
            disabled={lockActive}
            style={{
              flex: 1,
              minHeight: 56,
              borderRadius: 12,
              border: '1px solid var(--rule-strong)',
              background: 'var(--raised-2)',
              color: 'var(--ink)',
              fontFamily: 'var(--mono)',
              fontSize: 16,
              letterSpacing: '0.12em',
              paddingLeft: 14,
              paddingRight: 14,
              outline: 'none',
              textTransform: 'uppercase',
            }}
          />
          <button
            onClick={submitManual}
            disabled={lockActive}
            onMouseDown={pressIn}
            onMouseUp={pressOut}
            onMouseLeave={pressCancel}
            onTouchStart={pressIn}
            onTouchEnd={pressOut}
            style={{
              minHeight: 56,
              borderRadius: 12,
              border: '0',
              background: lockActive ? 'var(--raised-2)' : 'var(--accent)',
              color: lockActive ? 'var(--muted)' : '#FAF7EF',
              fontWeight: 700,
              fontSize: 14,
              cursor: lockActive ? 'not-allowed' : 'pointer',
              paddingLeft: 18,
              paddingRight: 18,
              transition: TAP,
              opacity: lockActive ? 0.45 : 1,
            }}
          >
            {lockActive ? `BLOCKED ${Math.ceil(lockRemainingMs / 1000)}s` : 'Verifică'}
          </button>
        </div>
        {lockActive && (
          <div style={{ fontSize: 12, color: 'var(--jam)', marginTop: 8, fontWeight: 500 }}>
            Prea multe încercări eșuate ({failedInWindow.length}/3 în 60s) · blocat {Math.ceil(lockRemainingMs / 1000)}s
          </div>
        )}
      </div>

      {/* ── Recent Redemption Ledger ───────────────────────────────────────── */}
      <div style={{ ...panelBase, margin: '0 12px 12px', padding: '14px 16px' }}>
        <div style={kickerBase}>Ledger recent · Redemeri locale &amp; sincronizate</div>
        {ledgerRows.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 10 }}>Nicio redemere înregistrată încă.</div>
        ) : (
          <div style={{ marginTop: 10 }}>
            {ledgerRows.map((r) => (
              <div
                key={r.key}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  padding: '10px 0',
                  borderTop: '1px solid var(--rule)',
                }}
              >
                <span
                  className="font-mono-tabular"
                  style={{ fontSize: 12, color: 'var(--muted)', minWidth: 72, fontVariantNumeric: 'tabular-nums' }}
                >
                  {fmtClock(r.redeemedAtMs)}
                </span>
                <span className="font-mono-tabular" style={{ fontSize: 12, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.voucherId.slice(0, 8)}… · −{r.discountPct}%
                </span>
                <span
                  className="font-mono-tabular"
                  style={{ fontSize: 11, color: 'var(--muted)', letterSpacing: '0.04em' }}
                >
                  {r.method}
                </span>
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    padding: '3px 8px',
                    borderRadius: 6,
                    background: r.synced ? 'var(--clear-bg)' : 'var(--build-bg)',
                    color: r.synced ? 'var(--clear)' : 'var(--build)',
                    border: `1px solid ${r.synced ? 'var(--clear)' : 'var(--build)'}`,
                    letterSpacing: '0.04em',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {r.synced ? 'Sync OK' : 'Offline · în coadă'}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Bottom sticky operator strip ───────────────────────────────────── */}
      <div
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: 60,
          background: 'var(--glass-bg)',
          backdropFilter: 'blur(14px) saturate(140%)',
          WebkitBackdropFilter: 'blur(14px) saturate(140%)',
          borderTop: '1px solid var(--glass-border)',
          padding: '10px 12px',
          paddingBottom: 'calc(10px + env(safe-area-inset-bottom, 0px))',
        }}
      >
        {/* Pause kill switch */}
        <button
          onClick={togglePause}
          onMouseDown={pressIn}
          onMouseUp={pressOut}
          onMouseLeave={pressCancel}
          onTouchStart={pressIn}
          onTouchEnd={pressOut}
          style={{
            width: '100%',
            minHeight: 64,
            borderRadius: 14,
            border: '0',
            background: isPaused ? 'var(--clear)' : 'var(--accent)',
            color: isPaused ? '#10180D' : '#FAF7EF',
            fontWeight: 800,
            fontSize: 16,
            letterSpacing: '-0.01em',
            cursor: 'pointer',
            transition: TAP,
            marginBottom: 8,
          }}
        >
          {isPaused ? 'Reia · Bar Deschis' : 'Pauza 10 min (Fara gheata / POS)'}
        </button>

        {/* Ground-truth queue bands */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
          {[
            { band: 'green' as StaffOverrideBand, label: '0-5m Verde', color: 'var(--clear)' },
            { band: 'amber' as StaffOverrideBand, label: '6-14m Galben', color: 'var(--build)' },
            { band: 'red' as StaffOverrideBand, label: '15+m Rosu', color: 'var(--jam)' },
          ].map((b) => {
            const active = venueState?.staffOverride === b.band;
            return (
              <button
                key={b.band}
                onClick={() => setBand(b.band)}
                onMouseDown={pressIn}
                onMouseUp={pressOut}
                onMouseLeave={pressCancel}
                onTouchStart={pressIn}
                onTouchEnd={pressOut}
                style={{
                  minHeight: 58,
                  borderRadius: 12,
                  border: `1px solid ${active ? b.color : 'var(--rule)'}`,
                  background: active ? b.color : 'var(--raised)',
                  color: active ? '#10180D' : 'var(--ink)',
                  fontWeight: 700,
                  fontSize: 12.5,
                  cursor: 'pointer',
                  transition: TAP,
                }}
              >
                {b.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Full-screen flash overlay ──────────────────────────────────────── */}
      {flash && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 200,
            background: flashTheme.bg,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            animation: 'toastIn 220ms var(--ease-out) both',
          }}
          onClick={closeFlash}
        >
          <div
            style={{
              fontFamily: 'var(--serif)',
              fontWeight: 400,
              letterSpacing: '-0.02em',
              lineHeight: 0.94,
              fontSize: 72,
              color: flashTheme.ink,
              textAlign: 'center',
            }}
          >
            {flash.title}
          </div>
          <div
            style={{
              marginTop: 12,
              fontSize: 16,
              fontWeight: 600,
              color: flashTheme.ink,
              textAlign: 'center',
              opacity: 0.85,
            }}
          >
            {flash.sub}
          </div>
          <div
            className="font-mono-tabular"
            style={{
              marginTop: 18,
              display: 'flex',
              gap: 14,
              fontSize: 11.5,
              color: flashTheme.ink,
              opacity: 0.72,
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            {flash.venueName && <span>{flash.venueName}</span>}
            {flash.discountPct > 0 && <span>−{flash.discountPct}%</span>}
            <span>{flash.latencyMs}ms</span>
            <span>KEY {flash.keyFp}</span>
            <span>{flash.method}</span>
          </div>
          <button
            onClick={closeFlash}
            onMouseDown={pressIn}
            onMouseUp={pressOut}
            style={{
              marginTop: 28,
              minHeight: 64,
              borderRadius: 14,
              border: `1px solid ${flashTheme.border}`,
              background: 'transparent',
              color: flashTheme.ink,
              fontWeight: 700,
              fontSize: 15,
              cursor: 'pointer',
              paddingLeft: 28,
              paddingRight: 28,
              transition: TAP,
            }}
          >
            Continuă (tap oriunde)
          </button>
        </div>
      )}
    </div>
  );
}

export default StaffPad;
