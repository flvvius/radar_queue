import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  BatteryMedium,
  Bell,
  Check,
  ChevronRight,
  Copy,
  Lock,
  Map as MapIcon,
  MapPin,
  Music,
  RotateCw,
  Signal,
  Ticket,
  Trash2,
  Wallet,
  Wifi,
  X,
} from 'lucide-react';
import type { BridgeWireEntry, HostBridgeOutbound, HostContext } from '@/lib/host-bridge';
import { STAGE_SCHEDULE, VENUE_BY_ID } from '@/engine/nibiru-venues';

// ─────────────────────────────────────────────────────────────────────────────
// /bridge — Host App Bridge Inspector
// Left: the official festival app (native chrome) hosting the real attendee PWA in a
// WebView stand-in (<iframe src="/?hostSim=1">) with a window.ReactNativeWebView shim.
// Right: the host hooks from host-bridge.ts, a two-way wire log and the RN drop-in code.
// ─────────────────────────────────────────────────────────────────────────────

type AgeBand = '16+' | 'under16';
type NativeTab = 'lineup' | 'harta' | 'wallet' | 'bilete';
type RightTab = 'log' | 'code';
type DirFilter = 'all' | BridgeWireEntry['direction'];

interface WalletRequest {
  provider: 'btpay' | 'nibiru-wallet';
  reason: 'topup' | 'redeem';
  venueId: string;
  shortCode?: string;
}

interface PushBanner {
  id: number;
  title: string;
  body: string;
  venueId: string;
}

type FrameWindow = Window & { __qrHostShim?: boolean };

const IFRAME_SRC = '/?hostSim=1';
const MODULE_URL = 'https://radar-queue-nibiru.fly.dev/';
const PUSH_VENUE = 'motans-bar';
const MAX_LOG = 400;

const TAP_TRANSITION =
  'transform 140ms var(--ease-out), background-color 180ms ease, color 180ms ease, border-color 180ms ease, opacity 180ms ease';

const DROP_IN_CODE = `import { forwardRef, useImperativeHandle, useRef } from 'react';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

type HostContext = { hostApp: 'nibiru' | 'beach-please'; ageBand: '16+' | 'under16'; walletBalanceRon?: number };
type BridgeMsg = { type: string; payload?: unknown };
export type QueueRadarHandle = {
  selectFeature(id: string): void;
  clearSelection(): void;
  pushLocation(zoneId: string, accuracyM?: number): void;
  setHostContext(ctx: Partial<HostContext>): void;
  nativePushTap(venueId: string): void;
};

export const QueueRadarWebView = forwardRef<QueueRadarHandle, { ctx: HostContext; onMessage(msg: BridgeMsg): void }>(
  function QueueRadarWebView({ ctx, onMessage }, ref) {
    const web = useRef<WebView>(null);
    const run = (js: string) => web.current?.injectJavaScript(\`\${js}; true;\`);
    const call = (fn: string, arg?: unknown) => run(\`window.\${fn}?.(\${arg === undefined ? '' : JSON.stringify(arg)})\`);
    const post = (fn: string, args: object) =>
      run(\`window.postMessage(\${JSON.stringify({ __qrBridgeInbound: true, fn, args })}, '*')\`);
    useImperativeHandle(ref, () => ({
      selectFeature: (id) => call('__nibiruSelectFeature', id),
      clearSelection: () => call('__nibiruClearSelection'),
      pushLocation: (zoneId, accuracyM = 8) => call('__nibiruPushLocation', { zoneId, accuracyM }),
      setHostContext: (next) => post('setHostContext', next),
      nativePushTap: (venueId) => post('nativePushTap', { venueId }),
    }));
    return (
      <WebView
        ref={web}
        source={{ uri: '${MODULE_URL}' }}
        injectedJavaScriptBeforeContentLoaded={\`window.__NIBIRU_HOST_CONTEXT__ = \${JSON.stringify(ctx)}; true;\`}
        onMessage={(e: WebViewMessageEvent) => onMessage(JSON.parse(e.nativeEvent.data))} // ready, selection, qr:wallet-open…
        geolocationEnabled
      />
    );
  },
);`;

const PAGE_CSS = `
.bi-root { height: 100vh; min-height: 640px; display: flex; flex-direction: column; background: var(--bg); color: var(--ink); overflow: hidden; }
.bi-btn { display: inline-flex; align-items: center; gap: 8px; height: 34px; padding: 0 12px; border-radius: 9px; border: 0;
  background: transparent; color: var(--ink); box-shadow: inset 0 0 0 1px var(--rule-strong); font: 500 12.5px/1 var(--sans);
  cursor: pointer; white-space: nowrap; transition: ${TAP_TRANSITION}; }
.bi-btn:hover { background: var(--raised-2); }
.bi-btn:active { transform: scale(0.97); }
.bi-btn[data-on="true"] { background: var(--ink); color: var(--bg); box-shadow: none; }
.bi-btn code { font: 500 11px/1 var(--mono); color: var(--muted); }
.bi-btn[data-on="true"] code { color: var(--bg); opacity: 0.7; }
.bi-tab { height: 40px; padding: 0 2px; margin-right: 22px; border: 0; background: none; cursor: pointer; color: var(--muted);
  font: 500 13px/1 var(--sans); box-shadow: inset 0 -2px 0 transparent; transition: color 160ms ease, box-shadow 160ms ease; }
.bi-tab[data-on="true"] { color: var(--ink); box-shadow: inset 0 -2px 0 var(--accent); }
.bi-row { display: grid; grid-template-columns: 96px 108px 1fr 16px; gap: 12px; align-items: center; width: 100%; padding: 8px 0;
  border: 0; border-bottom: 1px solid var(--rule); background: none; color: var(--body); text-align: left; cursor: pointer;
  font: 400 12px/1.35 var(--mono); transition: background-color 140ms ease; }
.bi-row:hover { background: var(--raised); }
.bi-native-tab { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px; padding-top: 8px; border: 0;
  background: none; cursor: pointer; font: 500 10px/1 var(--sans); transition: color 160ms ease; }
.bi-input { height: 32px; border-radius: 8px; border: 0; box-shadow: inset 0 0 0 1px var(--rule-strong); background: transparent;
  color: var(--ink); padding: 0 10px; font: 400 12px/1 var(--mono); outline: none; }
.bi-input:focus { box-shadow: inset 0 0 0 1px var(--ink); }
.bi-scroll::-webkit-scrollbar { width: 8px; } .bi-scroll::-webkit-scrollbar-thumb { background: var(--rule-strong); border-radius: 8px; }
@keyframes biPushIn { from { transform: translateY(-120%); opacity: 0; } to { transform: translateY(0); opacity: 1; } }
@keyframes biRowIn { from { background-color: var(--raised-2); } to { background-color: transparent; } }
`;

function clock(tsMs: number): string {
  const d = new Date(tsMs);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function venueName(id: string | undefined): string {
  if (!id) return '—';
  return VENUE_BY_ID[id]?.shortName ?? id;
}

function isOutbound(v: unknown): v is HostBridgeOutbound {
  return typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';
}

export default function BridgeInspector() {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const seqRef = useRef(0);
  const [frameKey, setFrameKey] = useState(0);

  const [ageBand, setAgeBand] = useState<AgeBand>('16+');
  const [balance, setBalance] = useState(145);
  const ctxRef = useRef({ ageBand, balance });
  ctxRef.current = { ageBand, balance };

  const [log, setLog] = useState<BridgeWireEntry[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const [dir, setDir] = useState<DirFilter>('all');
  const [rightTab, setRightTab] = useState<RightTab>('log');
  const [copied, setCopied] = useState(false);

  const [ready, setReady] = useState<{ version: string; capabilities: string[] } | null>(null);
  const [selection, setSelection] = useState<{ featureId: string; name: string; waitMin: number } | null>(null);
  const [zone, setZone] = useState<string | null>(null);
  const [nativeTab, setNativeTab] = useState<NativeTab>('harta');
  const [wallet, setWallet] = useState<WalletRequest | null>(null);
  const [push, setPush] = useState<PushBanner | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [walletVouchers, setWalletVouchers] = useState(0);

  const append = useCallback((direction: BridgeWireEntry['direction'], type: string, payload: unknown) => {
    seqRef.current += 1;
    const entry: BridgeWireEntry = { id: `m${seqRef.current}`, direction, type, payload, tsMs: Date.now() };
    setLog((prev) => (prev.length >= MAX_LOG ? [...prev.slice(1 - MAX_LOG), entry] : [...prev, entry]));
  }, []);

  const flashToast = useCallback((text: string) => setToast(text), []);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    if (!push) return;
    const t = window.setTimeout(() => setPush((p) => (p?.id === push.id ? null : p)), 7000);
    return () => window.clearTimeout(t);
  }, [push]);

  // ── WEB → HOST: everything the module posts through window.ReactNativeWebView ──
  // One handshake per frame load: drop a repeated `ready` (StrictMode / HMR re-runs) and unchanged `logos`.
  const handshakeRef = useRef<{ ready: boolean; logos: string | null }>({ ready: false, logos: null });
  const handleOutbound = useCallback(
    (raw: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        append('WEB -> HOST', 'invalid-json', raw);
        return;
      }
      if (!isOutbound(parsed)) {
        append('WEB -> HOST', 'unknown', parsed);
        return;
      }
      const msg = parsed;
      if (msg.type === 'ready') {
        if (handshakeRef.current.ready) return;
        handshakeRef.current.ready = true;
      } else if (msg.type === 'logos') {
        const key = JSON.stringify(msg.payload);
        if (handshakeRef.current.logos === key) return;
        handshakeRef.current.logos = key;
      }
      append('WEB -> HOST', msg.type, msg.payload);
      switch (msg.type) {
        case 'ready':
          setReady({ version: msg.payload.version, capabilities: msg.payload.capabilities });
          break;
        case 'selection':
          setSelection(msg.payload);
          break;
        case 'route-request':
          flashToast(`Traseu nativ · ${venueName(msg.payload.toFeatureId)} · ${msg.payload.walkMin} min`);
          break;
        case 'qr:wallet-open':
          setWallet(msg.payload);
          break;
        case 'qr:notify-request':
          setPush({
            id: Date.now(),
            title: msg.payload.title,
            body: msg.payload.body,
            venueId: msg.payload.targetFeatureId ?? PUSH_VENUE,
          });
          break;
        case 'qr:voucher-claimed':
          setWalletVouchers((n) => n + 1);
          flashToast(`Voucher −${msg.payload.discountPct}% salvat în Wallet`);
          break;
        case 'qr:checkin':
          setZone(msg.payload.zoneId);
          break;
        default:
          break;
      }
    },
    [append, flashToast],
  );
  const outboundRef = useRef(handleOutbound);
  outboundRef.current = handleOutbound;

  // Inject the ReactNativeWebView shim + host context into the iframe before its module scripts run
  // (same origin). If the app boots first, host-bridge.ts installs its own shim that forwards to
  // window.parent, which the message listener below also handles.
  useEffect(() => {
    let raf = 0;
    const started = performance.now();
    const tick = () => {
      const win = iframeRef.current?.contentWindow as FrameWindow | null | undefined;
      try {
        if (win && win.location.href.includes('hostSim=1') && !win.__qrHostShim) {
          win.__qrHostShim = true;
          handshakeRef.current = { ready: false, logos: null }; // new document, new handshake
          if (!win.ReactNativeWebView) {
            win.ReactNativeWebView = { postMessage: (data: string) => outboundRef.current(data) };
          }
          win.__NIBIRU_HOST_CONTEXT__ = {
            hostApp: 'nibiru',
            ageBand: ctxRef.current.ageBand,
            walletBalanceRon: ctxRef.current.balance,
          };
          return;
        }
      } catch {
        // cross-origin or navigating; try next frame
      }
      if (performance.now() - started < 8000) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const onMessage = (evt: MessageEvent) => {
      if (evt.source !== iframeRef.current?.contentWindow) return;
      const data = evt.data as { __qrBridgeOutbound?: boolean; raw?: unknown };
      if (data?.__qrBridgeOutbound && typeof data.raw === 'string') outboundRef.current(data.raw);
    };
    window.addEventListener('message', onMessage);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('message', onMessage);
    };
  }, [frameKey]);

  // ── HOST → WEB: the same calls react-native-webview makes via injectJavaScript ──
  const frameWin = () => iframeRef.current?.contentWindow as FrameWindow | null | undefined;

  const callHook = useCallback(
    (fn: '__nibiruSelectFeature' | '__nibiruClearSelection' | '__nibiruPushLocation', args: Record<string, unknown>) => {
      append('HOST -> WEB', fn, args);
      const win = frameWin();
      if (!win) return;
      // Direct call, like injectJavaScript(`window.__nibiru…()`); postMessage relay if hooks aren't registered yet.
      if (fn === '__nibiruSelectFeature' && win.__nibiruSelectFeature) win.__nibiruSelectFeature(String(args.featureId));
      else if (fn === '__nibiruClearSelection' && win.__nibiruClearSelection) win.__nibiruClearSelection();
      else if (fn === '__nibiruPushLocation' && win.__nibiruPushLocation)
        win.__nibiruPushLocation({ zoneId: String(args.zoneId), accuracyM: Number(args.accuracyM ?? 8) });
      else win.postMessage({ __qrBridgeInbound: true, fn, args }, '*');
    },
    [append],
  );

  const postInbound = useCallback(
    (fn: 'setHostContext' | 'nativePushTap', args: Record<string, unknown>) => {
      append('HOST -> WEB', fn, args);
      frameWin()?.postMessage({ __qrBridgeInbound: true, fn, args }, '*');
    },
    [append],
  );

  const selectFeature = (featureId: string) => {
    setNativeTab('harta');
    callHook('__nibiruSelectFeature', { featureId });
  };
  const clearSelection = () => {
    setSelection(null);
    callHook('__nibiruClearSelection', {});
  };
  const pushLocation = (zoneId: string) => {
    setZone(zoneId);
    callHook('__nibiruPushLocation', { zoneId, accuracyM: 8 });
  };

  const changeAge = (next: AgeBand) => {
    if (next === ageBand) return;
    setAgeBand(next);
    const win = frameWin();
    try {
      if (win?.__NIBIRU_HOST_CONTEXT__) win.__NIBIRU_HOST_CONTEXT__ = { ...win.__NIBIRU_HOST_CONTEXT__, ageBand: next };
    } catch {
      /* ignore */
    }
    postInbound('setHostContext', { ageBand: next } satisfies Partial<HostContext>);
  };

  const deliverPush = () =>
    setPush({
      id: Date.now(),
      title: 'Voucherul tău expiră în 4 min',
      body: 'The Motans Karaoke Bar · 0 coadă acum · arată QR-ul la bar',
      venueId: PUSH_VENUE,
    });

  const tapPush = () => {
    if (!push) return;
    const venueId = push.venueId;
    setPush(null);
    setWallet(null);
    setNativeTab('harta');
    postInbound('nativePushTap', { venueId });
  };

  const topUp = (amount: number) => {
    const next = balance + amount;
    setBalance(next);
    postInbound('setHostContext', { walletBalanceRon: next } satisfies Partial<HostContext>);
    flashToast(`BT Pay · +${amount} RON pe brățară`);
  };

  const reloadFrame = () => {
    handshakeRef.current = { ready: false, logos: null };
    setReady(null);
    setSelection(null);
    setFrameKey((k) => k + 1);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return log.filter(
      (e) =>
        (dir === 'all' || e.direction === dir) &&
        (!q || e.type.toLowerCase().includes(q) || JSON.stringify(e.payload ?? null).toLowerCase().includes(q)),
    );
  }, [log, query, dir]);

  const logEndRef = useRef<HTMLDivElement>(null);
  const logBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = logBoxRef.current;
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (nearBottom) logEndRef.current?.scrollIntoView({ block: 'end' });
  }, [filtered.length]);

  const toggleRow = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(DROP_IN_CODE);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard blocked */
    }
  };

  const webCount = log.filter((e) => e.direction === 'WEB -> HOST').length;
  const hostCount = log.length - webCount;

  return (
    <div className="bi-root">
      <style>{PAGE_CSS}</style>

      {/* Masthead */}
      <header
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: 24,
          padding: '20px 40px 16px',
          borderBottom: '1px solid var(--rule)',
          flexShrink: 0,
        }}
      >
        <div>
          <div className="kicker">Queue Radar · Host App Bridge · for the Nibiru / Beach, Please! app team</div>
          <h1 className="font-serif-display" style={{ margin: '8px 0 0', fontSize: 38 }}>
            Your WebView, our module, <em style={{ color: 'var(--accent)' }}>same wire</em> as /harta.
          </h1>
        </div>
        <div style={{ display: 'flex', gap: 28, alignItems: 'flex-end' }}>
          <Stat label="Handshake" value={ready ? `ready · v${ready.version}` : 'waiting…'} tone={ready ? 'clear' : 'build'} />
          <Stat label="Web → host" value={String(webCount)} />
          <Stat label="Host → web" value={String(hostCount)} />
        </div>
      </header>

      <main
        style={{
          flex: 1,
          minHeight: 0,
          display: 'grid',
          gridTemplateColumns: 'auto minmax(0, 1fr)',
          gap: 40,
          padding: '20px 40px 20px',
        }}
      >
        {/* ── Left: native app frame ── */}
        <section style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', minHeight: 0 }}>
          <div
            style={{
              position: 'relative',
              width: 380,
              height: 'min(812px, 100%)',
              borderRadius: 46,
              padding: 10,
              background: '#0A0908',
              boxShadow: 'inset 0 0 0 1px var(--rule-strong), var(--panel-shadow)',
              flexShrink: 0,
            }}
          >
            <div
              style={{
                position: 'relative',
                height: '100%',
                borderRadius: 37,
                overflow: 'hidden',
                background: '#0E0D0B',
                display: 'flex',
                flexDirection: 'column',
                color: '#F6F1E6',
              }}
            >
              {/* iOS status bar */}
              <div
                style={{
                  height: 44,
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '0 26px 0 30px',
                  font: '600 14px/1 var(--sans)',
                  position: 'relative',
                }}
              >
                <span>23:04</span>
                <span
                  style={{
                    position: 'absolute',
                    left: '50%',
                    top: 10,
                    width: 104,
                    height: 28,
                    marginLeft: -52,
                    borderRadius: 20,
                    background: '#000',
                  }}
                />
                <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                  <Signal size={14} />
                  <Wifi size={14} />
                  <BatteryMedium size={18} />
                </span>
              </div>

              {/* Native header */}
              <div style={{ padding: '6px 18px 12px', borderBottom: '1px solid rgba(246,241,230,0.1)', flexShrink: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ font: '700 17px/1.1 var(--sans)', letterSpacing: '-0.02em' }}>Nibiru · Costinești</div>
                    <div style={{ font: '400 11.5px/1.3 var(--sans)', color: '#A1978A', marginTop: 2 }}>
                      {selection
                        ? `Selectat: ${selection.name} · ~${selection.waitMin} min`
                        : zone
                          ? `Zona ta: ${venueName(zone)}`
                          : 'Harta oficială · live'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      onClick={() => setWallet({ provider: 'btpay', reason: 'topup', venueId: selection?.featureId ?? 'sunset-bar' })}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        height: 26,
                        padding: '0 9px',
                        borderRadius: 13,
                        border: 0,
                        cursor: 'pointer',
                        background: 'rgba(246,241,230,0.08)',
                        color: '#F6F1E6',
                        font: '600 11.5px/1 var(--mono)',
                      }}
                    >
                      <Wallet size={12} /> {balance} RON
                    </button>
                    <span
                      title="Age band passed into the WebView"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        height: 26,
                        padding: '0 8px',
                        borderRadius: 13,
                        font: '600 11px/1 var(--mono)',
                        color: ageBand === '16+' ? 'var(--clear)' : 'var(--build)',
                        boxShadow: `inset 0 0 0 1px ${ageBand === '16+' ? 'var(--clear)' : 'var(--build)'}`,
                      }}
                    >
                      {ageBand === 'under16' && <Lock size={10} />}
                      {ageBand === '16+' ? '16+' : '<16'}
                    </span>
                  </div>
                </div>
              </div>

              {/* WebView area (clips the wallet sheet so it never shows over the native tab bar) */}
              <div style={{ position: 'relative', flex: 1, minHeight: 0, background: 'var(--bg)', overflow: 'hidden' }}>
                <iframe
                  key={frameKey}
                  ref={iframeRef}
                  src={IFRAME_SRC}
                  title="Queue Radar inside the festival app WebView"
                  allow="geolocation; clipboard-write"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    border: 0,
                    visibility: nativeTab === 'harta' ? 'visible' : 'hidden',
                  }}
                />
                {nativeTab !== 'harta' && <NativeScreen tab={nativeTab} balance={balance} vouchers={walletVouchers} />}

                {/* Native toast */}
                {toast && (
                  <div
                    className="animate-toast-in"
                    style={{
                      position: 'absolute',
                      left: 14,
                      right: 14,
                      bottom: 12,
                      padding: '10px 12px',
                      borderRadius: 12,
                      background: 'rgba(20,18,15,0.94)',
                      boxShadow: 'inset 0 0 0 1px rgba(246,241,230,0.12)',
                      font: '500 12.5px/1.3 var(--sans)',
                      zIndex: 3,
                    }}
                  >
                    {toast}
                  </div>
                )}

                {/* Wallet drawer (native sheet) */}
                <div
                  aria-hidden={!wallet}
                  onClick={() => setWallet(null)}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'rgba(0,0,0,0.45)',
                    opacity: wallet ? 1 : 0,
                    pointerEvents: wallet ? 'auto' : 'none',
                    transition: 'opacity 220ms ease',
                    zIndex: 4,
                  }}
                />
                <div
                  role="dialog"
                  aria-hidden={!wallet}
                  aria-label="Festival wallet"
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    padding: '10px 20px 20px',
                    borderRadius: '22px 22px 0 0',
                    background: '#1B1814',
                    boxShadow: '0 -1px 0 rgba(246,241,230,0.12)',
                    transform: wallet ? 'translateY(0)' : 'translateY(110%)',
                    visibility: wallet ? 'visible' : 'hidden',
                    transition: wallet
                      ? 'transform 380ms var(--ease-drawer), visibility 0s'
                      : 'transform 380ms var(--ease-drawer), visibility 0s linear 380ms',
                    pointerEvents: wallet ? 'auto' : 'none',
                    zIndex: 5,
                  }}
                >
                  <div style={{ width: 38, height: 4, borderRadius: 2, background: 'rgba(246,241,230,0.25)', margin: '0 auto 14px' }} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <div>
                      <div className="kicker" style={{ color: '#A1978A' }}>
                        {wallet?.provider === 'nibiru-wallet' ? 'Nibiru Wallet' : 'BT Pay'} · native
                      </div>
                      <div className="font-serif-display" style={{ fontSize: 40, marginTop: 6 }}>
                        {balance} <span style={{ fontSize: 22 }}>RON</span>
                      </div>
                      <div style={{ font: '400 12px/1.4 var(--sans)', color: '#A1978A', marginTop: 4 }}>
                        {wallet?.reason === 'redeem' ? 'Plată la' : 'Alimentare pentru'} {venueName(wallet?.venueId)}
                        {wallet?.shortCode ? (
                          <>
                            {' '}· cod <span style={{ fontFamily: 'var(--mono)', color: '#F6F1E6' }}>{wallet.shortCode}</span>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label="Close wallet"
                      onClick={() => setWallet(null)}
                      style={{ border: 0, background: 'none', color: '#A1978A', cursor: 'pointer', padding: 4 }}
                    >
                      <X size={18} />
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
                    {[30, 50, 100].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        className="qr-btn qr-btn-quiet"
                        onClick={() => topUp(amt)}
                        style={{ flex: 1, height: 44, color: '#F6F1E6' }}
                      >
                        +{amt} RON
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="qr-btn qr-btn-accent"
                    onClick={() => setWallet(null)}
                    style={{ width: '100%', height: 46, marginTop: 10 }}
                  >
                    <Check size={16} /> Gata, înapoi la hartă
                  </button>
                </div>
              </div>

              {/* Native bottom tabs */}
              <nav
                style={{
                  height: 62,
                  flexShrink: 0,
                  display: 'flex',
                  borderTop: '1px solid rgba(246,241,230,0.1)',
                  background: '#0E0D0B',
                  paddingBottom: 6,
                }}
              >
                {(
                  [
                    ['lineup', 'Lineup', Music],
                    ['harta', 'Hartă', MapIcon],
                    ['wallet', 'Wallet', Wallet],
                    ['bilete', 'Bilete', Ticket],
                  ] as const
                ).map(([id, label, Icon]) => (
                  <button
                    key={id}
                    type="button"
                    className="bi-native-tab"
                    onClick={() => setNativeTab(id)}
                    style={{ color: nativeTab === id ? '#F2543A' : '#8B8274', position: 'relative' }}
                  >
                    <Icon size={20} />
                    {label}
                    {id === 'wallet' && walletVouchers > 0 && (
                      <span
                        style={{
                          position: 'absolute',
                          top: 5,
                          left: '50%',
                          marginLeft: 7,
                          minWidth: 15,
                          height: 15,
                          borderRadius: 8,
                          background: '#F2543A',
                          color: '#FAF7EF',
                          font: '700 9.5px/15px var(--mono)',
                        }}
                      >
                        {walletVouchers}
                      </span>
                    )}
                  </button>
                ))}
              </nav>

              {/* Simulated OS push banner */}
              {push && (
                <button
                  key={push.id}
                  type="button"
                  onClick={tapPush}
                  style={{
                    position: 'absolute',
                    top: 50,
                    left: 10,
                    right: 10,
                    display: 'flex',
                    gap: 10,
                    alignItems: 'flex-start',
                    padding: '11px 12px',
                    borderRadius: 18,
                    border: 0,
                    textAlign: 'left',
                    cursor: 'pointer',
                    color: '#1A1613',
                    background: 'rgba(242,237,225,0.92)',
                    WebkitBackdropFilter: 'blur(20px)',
                    backdropFilter: 'blur(20px)',
                    boxShadow: '0 12px 30px -10px rgba(0,0,0,0.6)',
                    animation: 'biPushIn 360ms var(--ease-drawer) both',
                    zIndex: 10,
                  }}
                >
                  <span
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 8,
                      background: '#12100D',
                      color: '#F2543A',
                      display: 'grid',
                      placeItems: 'center',
                      flexShrink: 0,
                      font: '400 20px/1 var(--serif)',
                    }}
                  >
                    N
                  </span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={{ display: 'flex', justifyContent: 'space-between', font: '500 11px/1 var(--sans)', color: '#6F6556' }}>
                      <span>NIBIRU</span>
                      <span>acum</span>
                    </span>
                    <span style={{ display: 'block', font: '600 13.5px/1.25 var(--sans)', marginTop: 4 }}>{push.title}</span>
                    <span style={{ display: 'block', font: '400 12.5px/1.3 var(--sans)', color: '#3D352C', marginTop: 1 }}>
                      {push.body}
                    </span>
                  </span>
                </button>
              )}
            </div>
          </div>
          <div className="kicker" style={{ marginTop: 10, textAlign: 'center' }}>
            iframe <span style={{ color: 'var(--ink)' }}>{IFRAME_SRC}</span> · ReactNativeWebView shim
          </div>
        </section>

        {/* ── Right: inspector ── */}
        <section style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', columnGap: 32, flexShrink: 0 }}>
            <ControlGroup kicker="__nibiruSelectFeature · __nibiruClearSelection">
              <button type="button" className="bi-btn" onClick={() => selectFeature('motans-bar')}>
                The Motans Karaoke Bar <code>motans-bar</code>
              </button>
              <button type="button" className="bi-btn" onClick={() => selectFeature('bar-nord')}>
                Bar Nord <code>bar-nord</code>
              </button>
              <button type="button" className="bi-btn" onClick={clearSelection}>
                <X size={13} /> Clear
              </button>
            </ControlGroup>
            <ControlGroup kicker="__nibiruPushLocation · host GPS / QR zone">
              <button
                type="button"
                className="bi-btn"
                data-on={zone === 'nibiru-arena'}
                onClick={() => pushLocation('nibiru-arena')}
              >
                <MapPin size={13} /> Arena
              </button>
              <button
                type="button"
                className="bi-btn"
                data-on={zone === 'sunset-bar'}
                onClick={() => pushLocation('sunset-bar')}
              >
                <MapPin size={13} /> Sunset
              </button>
            </ControlGroup>
            <ControlGroup kicker="Native push → nativePushTap">
              <button type="button" className="bi-btn" onClick={deliverPush}>
                <Bell size={13} /> Deliver push · The Motans Bar
              </button>
              <button type="button" className="bi-btn" onClick={reloadFrame} title="Reload the WebView">
                <RotateCw size={13} /> Reload WebView
              </button>
            </ControlGroup>
            <ControlGroup kicker="setHostContext · age band (Law 190/2018, 16+)">
              <button type="button" className="bi-btn" data-on={ageBand === '16+'} onClick={() => changeAge('16+')}>
                16+
              </button>
              <button type="button" className="bi-btn" data-on={ageBand === 'under16'} onClick={() => changeAge('under16')}>
                <Lock size={12} /> under 16
              </button>
              <span style={{ font: '400 11.5px/1.35 var(--sans)', color: 'var(--muted)', alignSelf: 'center' }}>
                {ageBand === 'under16' ? 'Squad sharing locks; queues stay.' : 'Squad sharing available.'}
              </span>
            </ControlGroup>
          </div>

          {/* Tabs */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              borderBottom: '1px solid var(--rule)',
              marginTop: 6,
              flexShrink: 0,
            }}
          >
            <button type="button" className="bi-tab" data-on={rightTab === 'log'} onClick={() => setRightTab('log')}>
              Message log <span style={{ fontFamily: 'var(--mono)', color: 'var(--muted)' }}>{log.length}</span>
            </button>
            <button type="button" className="bi-tab" data-on={rightTab === 'code'} onClick={() => setRightTab('code')}>
              Drop-in code
            </button>
            <div style={{ flex: 1 }} />
            {rightTab === 'log' ? (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  className="bi-input"
                  placeholder="filter type or payload"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  style={{ width: 190 }}
                />
                {(['all', 'WEB -> HOST', 'HOST -> WEB'] as const).map((d) => (
                  <button key={d} type="button" className="bi-btn" data-on={dir === d} onClick={() => setDir(d)} style={{ height: 32 }}>
                    {d === 'all' ? 'All' : d.replace('->', '→')}
                  </button>
                ))}
                <button
                  type="button"
                  className="bi-btn"
                  onClick={() => {
                    setLog([]);
                    setExpanded(new Set());
                  }}
                  style={{ height: 32 }}
                >
                  <Trash2 size={13} /> Clear
                </button>
              </div>
            ) : (
              <button type="button" className="bi-btn" onClick={copyCode} style={{ height: 32 }}>
                {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}
              </button>
            )}
          </div>

          {rightTab === 'log' ? (
            <div ref={logBoxRef} className="bi-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              <div
                className="kicker"
                style={{
                  display: 'grid',
                  gridTemplateColumns: '96px 108px 1fr 16px',
                  gap: 12,
                  padding: '10px 0 8px',
                  borderBottom: '1px solid var(--rule-strong)',
                  position: 'sticky',
                  top: 0,
                  background: 'var(--bg)',
                  zIndex: 1,
                }}
              >
                <span>Time</span>
                <span>Direction</span>
                <span>Type · payload</span>
                <span />
              </div>
              {filtered.length === 0 && (
                <div style={{ padding: '28px 0', color: 'var(--muted)', font: '400 13px/1.5 var(--sans)' }}>
                  {log.length === 0
                    ? 'No traffic yet. The module posts `ready` once it boots; then tap a bar in the WebView or use the hooks above.'
                    : 'No messages match this filter.'}
                </div>
              )}
              {filtered.map((e) => {
                const open = expanded.has(e.id);
                const web = e.direction === 'WEB -> HOST';
                return (
                  <div key={e.id}>
                    <button
                      type="button"
                      className="bi-row"
                      onClick={() => toggleRow(e.id)}
                      aria-expanded={open}
                      style={{ animation: 'biRowIn 900ms ease-out' }}
                    >
                      <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{clock(e.tsMs)}</span>
                      <span style={{ color: web ? 'var(--clear)' : 'var(--build)', fontWeight: 500 }}>
                        {web ? 'WEB → HOST' : 'HOST → WEB'}
                      </span>
                      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <span style={{ color: 'var(--ink)', fontWeight: 500 }}>{e.type}</span>{' '}
                        <span style={{ color: 'var(--muted)' }}>{JSON.stringify(e.payload ?? null)}</span>
                      </span>
                      <ChevronRight
                        size={14}
                        style={{
                          color: 'var(--muted)',
                          transform: open ? 'rotate(90deg)' : 'none',
                          transition: 'transform 160ms var(--ease-out)',
                        }}
                      />
                    </button>
                    {open && (
                      <pre
                        style={{
                          margin: 0,
                          padding: '10px 0 12px 228px',
                          borderBottom: '1px solid var(--rule)',
                          font: '400 12px/1.5 var(--mono)',
                          color: 'var(--body)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {JSON.stringify({ type: e.type, payload: e.payload }, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              })}
              <div ref={logEndRef} />
            </div>
          ) : (
            <div className="bi-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingTop: 14 }}>
              <p style={{ margin: '0 0 12px', maxWidth: 720, font: '400 13.5px/1.55 var(--sans)', color: 'var(--body)' }}>
                The whole native side. <code style={{ fontFamily: 'var(--mono)' }}>react-native-webview</code> gives{' '}
                <code style={{ fontFamily: 'var(--mono)' }}>onMessage</code> for web → host and{' '}
                <code style={{ fontFamily: 'var(--mono)' }}>injectJavaScript</code> for host → web: the same pattern{' '}
                <code style={{ fontFamily: 'var(--mono)' }}>nibiru.net/harta</code> already uses.
              </p>
              <pre
                style={{
                  margin: 0,
                  padding: '16px 0',
                  borderTop: '1px solid var(--rule)',
                  borderBottom: '1px solid var(--rule)',
                  font: '400 12.5px/1.6 var(--mono)',
                  color: 'var(--ink)',
                  whiteSpace: 'pre',
                  overflowX: 'auto',
                }}
              >
                {DROP_IN_CODE}
              </pre>
              {ready && (
                <p style={{ margin: '12px 0 0', font: '400 12px/1.5 var(--mono)', color: 'var(--muted)' }}>
                  capabilities announced by the module: {ready.capabilities.join(' · ') || '—'}
                </p>
              )}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'clear' | 'build' }) {
  return (
    <div style={{ textAlign: 'right' }}>
      <div className="kicker">{label}</div>
      <div
        className="font-mono-tabular"
        style={{ marginTop: 6, fontSize: 15, fontWeight: 500, color: tone ? `var(--${tone})` : 'var(--ink)' }}
      >
        {value}
      </div>
    </div>
  );
}

function ControlGroup({ kicker, children }: { kicker: string; children: ReactNode }) {
  return (
    <div style={{ padding: '10px 0 12px', borderBottom: '1px solid var(--rule)' }}>
      <div className="kicker" style={{ marginBottom: 8, textTransform: 'none', letterSpacing: '0.02em' }}>
        {kicker}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{children}</div>
    </div>
  );
}

function NativeScreen({ tab, balance, vouchers }: { tab: Exclude<NativeTab, 'harta'>; balance: number; vouchers: number }) {
  const wrap: CSSProperties = { position: 'absolute', inset: 0, background: '#0E0D0B', padding: '18px 20px', overflowY: 'auto' };
  const row: CSSProperties = { padding: '12px 0', borderBottom: '1px solid rgba(246,241,230,0.1)' };
  if (tab === 'lineup') {
    return (
      <div style={wrap}>
        <div className="kicker" style={{ color: '#A1978A' }}>Native screen · Lineup</div>
        {STAGE_SCHEDULE.map((s) => (
          <div key={s.stageId} style={row}>
            <div style={{ font: '600 14px/1.3 var(--sans)' }}>{s.artist}</div>
            <div style={{ font: '400 12px/1.3 var(--mono)', color: '#A1978A', marginTop: 3 }}>
              ends {s.endClock} · ~{s.expectedExitCrowd} fans exit
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (tab === 'wallet') {
    return (
      <div style={wrap}>
        <div className="kicker" style={{ color: '#A1978A' }}>Native screen · Wallet</div>
        <div className="font-serif-display" style={{ fontSize: 48, marginTop: 14 }}>
          {balance} <span style={{ fontSize: 24 }}>RON</span>
        </div>
        <div style={{ ...row, marginTop: 10 }}>
          <div style={{ font: '500 13px/1.3 var(--sans)' }}>Queue Radar vouchers</div>
          <div style={{ font: '400 12px/1.3 var(--mono)', color: '#A1978A', marginTop: 3 }}>
            {vouchers} claimed this session (via qr:voucher-claimed)
          </div>
        </div>
      </div>
    );
  }
  return (
    <div style={wrap}>
      <div className="kicker" style={{ color: '#A1978A' }}>Native screen · Bilete</div>
      <div style={row}>
        <div style={{ font: '600 14px/1.3 var(--sans)' }}>Abonament Nibiru · Costinești</div>
        <div style={{ font: '400 12px/1.3 var(--mono)', color: '#A1978A', marginTop: 3 }}>owned by the host app, not the module</div>
      </div>
    </div>
  );
}
