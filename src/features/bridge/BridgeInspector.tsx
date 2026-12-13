import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  BatteryMedium,
  Bell,
  Check,
  ChevronRight,
  Copy,
  Lock,
  MapPin,
  Music,
  Radar,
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
import { useRadar } from '@/lib/radar-client';
import { countRo } from '@/lib/ro-plural';

// ─────────────────────────────────────────────────────────────────────────────
// /bridge — Host App Bridge Inspector
// Left: the official festival app (native chrome) hosting the real attendee PWA in a
// WebView stand-in (<iframe src="/?hostSim=1">) with a window.ReactNativeWebView shim.
// Right: the host hooks from host-bridge.ts, a two-way wire log and the RN drop-in code.
// ─────────────────────────────────────────────────────────────────────────────

type AgeBand = '16+' | '16-17' | 'under16';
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

const DROP_IN_CODE = `import { forwardRef, useImperativeHandle, useRef } from 'react';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

// '16+' is the adult band (18+: Squad and bar vouchers); '16-17' gets Squad but no alcohol vouchers.
type AgeBand = '16+' | '16-17' | 'under16' | 'unknown';
type HostContext = { hostApp: 'nibiru' | 'beach-please'; ageBand: AgeBand; walletBalanceRon?: number };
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

// Log grid: time · direction capsule · type + payload · chevron. EXPANDED_INDENT lines the JSON up under the type column.
const LOG_COLS = '92px 72px minmax(0, 1fr) 16px';
const EXPANDED_INDENT = 16 + 92 + 12 + 72 + 12;

const PAGE_CSS = `
.bi-root { height: 100vh; min-height: 640px; display: flex; flex-direction: column; color: var(--ink); overflow: hidden;
  background-color: var(--bg); }

/* Xcode Previews-style canvas: a faint dot grid. */
.bi-canvas { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px;
  min-height: 0; padding: 22px 24px 18px; border-radius: var(--r-xl); overflow: hidden;
  background:
    radial-gradient(circle, var(--rule-strong) 1px, transparent 1.4px) 0 0 / 20px 20px,
    var(--raised);
  box-shadow: inset 0 0 0 0.5px var(--rule), var(--card-shadow); }

.bi-stat + .bi-stat { box-shadow: inset 0.5px 0 0 var(--rule); }
.bi-h1 { font-size: 34px; letter-spacing: -0.035em; }
.bi-h1 em { font-style: normal; color: var(--accent-text); }

/* Short screens (1280×720 projectors): the page scrolls instead of clipping the phone and log. */
@media (max-height: 820px) {
  .bi-root { height: auto; min-height: 100vh; overflow: visible; }
}

/* Phones and narrow windows: one scrolling column instead of a clipped two-pane desk. */
@media (max-width: 900px) {
  .bi-root { height: auto; min-height: 100vh; overflow: visible; }
  .bi-head { flex-direction: column; align-items: stretch !important; gap: 16px !important; padding: 20px 16px 16px !important; }
  .bi-head > .surface-sheet { align-self: flex-start; max-width: 100%; }
  .bi-h1 { font-size: 26px; }
  .bi-main { display: flex !important; flex-direction: column; padding: 0 16px 20px !important; }
  .bi-canvas { padding: 16px 8px 14px; }
  .bi-device { width: 100% !important; max-width: 392px; height: 760px; flex: none !important; }
  .bi-controls { grid-template-columns: minmax(0, 1fr) !important; }
  .bi-stats { align-self: stretch !important; }
  .bi-stats .bi-stat { flex: 1 1 0; min-width: 0 !important; padding: 2px 10px !important; }
  .bi-stats .bi-stat .num { font-size: 15px !important; overflow: hidden; text-overflow: ellipsis; }
}

/* Phones: drop the time column and the deep JSON indent so the payload gets the width. */
@media (max-width: 520px) {
  .bi-row, .bi-loghead { grid-template-columns: 62px minmax(0, 1fr) 14px !important; gap: 8px !important; }
  .bi-row > :first-child, .bi-loghead > :first-child { display: none; }
  .bi-logpre { padding-left: 16px !important; }
}
.bi-native-title { font-size: 20px; line-height: 1.1; letter-spacing: -0.025em; }
.bi-app-icon { background: var(--accent); color: var(--accent-ink); }

/* Beach, Please! brand (Shift+B): the simulated host chrome follows the festival app. */
:root[data-brand="beach-please"] .bi-h1 { font-size: 46px; letter-spacing: 0; }
:root[data-brand="beach-please"][data-theme="paper"] .bi-h1 em { color: var(--clear); }
:root[data-brand="beach-please"] .bi-native-title { font-size: 26px; line-height: 0.9; letter-spacing: 0; }
:root[data-brand="beach-please"] .bi-btn { font-weight: 800; }
/* Labels that name API hooks or paths keep their real case. */
:root[data-brand="beach-please"] .bi-kicker-code { text-transform: none; letter-spacing: 0.01em; }
:root[data-brand="beach-please"] .bi-native-tab { font-weight: 800; font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; }
:root[data-brand="beach-please"] .bi-native-tab[data-on="true"] { color: var(--ink); }
:root[data-brand="beach-please"] .bi-native-tab[data-on="true"] svg { color: var(--accent-text); }
:root[data-brand="beach-please"][data-theme="paper"] .bi-native-tab[data-on="true"] svg { color: var(--clear); filter: none; }

/* Inspector controls. */
.bi-btn { display: inline-flex; align-items: center; gap: 7px; height: 34px; padding: 0 14px; border-radius: var(--r-sm); border: 0;
  background: var(--fill-2); color: var(--ink); font: 600 13px/1 var(--sans); letter-spacing: -0.01em;
  cursor: pointer; white-space: nowrap;
  transition: transform 180ms var(--ease-spring), background-color 180ms ease, color 180ms ease; }
.bi-btn:active { transform: scale(0.96); }
.bi-btn[data-on="true"] { background: var(--accent); color: var(--accent-ink); }
.bi-btn code { font: 500 12px/1 var(--code); color: var(--muted); }
.bi-btn[data-on="true"] code { color: inherit; opacity: 0.75; }
@media (hover: hover) { .bi-btn:not([data-on="true"]):hover { background: var(--fill); } }
.bi-root .seg > button { display: inline-flex; align-items: center; gap: 5px; height: 30px; }

/* Native (host app) tab bar items inside the floating capsule. */
.bi-native-tab { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; border: 0;
  border-radius: var(--r-pill); background: transparent; color: var(--muted); cursor: pointer; font: 600 12px/1 var(--sans);
  transition: color 160ms ease, background-color 220ms var(--ease-out), transform 180ms var(--ease-spring); }
.bi-native-tab:active { transform: scale(0.94); }
.bi-native-tab[data-on="true"] { color: var(--accent-text); background: var(--fill-2); }

/* Dark code surfaces (console + sample). Fixed dark in both themes, like Xcode's console. */
.bi-code { --code-bg: #161618; --code-ink: #F2F2F7; --code-body: #C7C7CC; --code-muted: #8E8E93; --code-rule: rgba(255, 255, 255, 0.07);
  color-scheme: dark; background: var(--code-bg); color: var(--code-ink); border-radius: var(--r-lg);
  box-shadow: inset 0 0 0 0.5px rgba(255, 255, 255, 0.1); }
.bi-row { display: grid; grid-template-columns: ${LOG_COLS}; gap: 12px; align-items: center; width: 100%; padding: 8px 16px;
  border: 0; box-shadow: inset 0 -0.5px 0 var(--code-rule); background: none; color: var(--code-body); text-align: left;
  cursor: pointer; font: 400 12px/1.35 var(--code); transition: background-color 140ms ease; }
.bi-row:hover { background: rgba(255, 255, 255, 0.045); }
.bi-row[aria-expanded="true"] { background: rgba(255, 255, 255, 0.06); box-shadow: none; }
.bi-dir { display: inline-flex; align-items: center; justify-self: start; height: 20px; padding: 0 8px; border-radius: var(--r-xs);
  font: 600 12px/1 var(--sans); letter-spacing: 0; white-space: nowrap; }
.bi-dir[data-dir="host"] { background: color-mix(in srgb, var(--accent) 24%, transparent); color: color-mix(in srgb, var(--accent) 62%, #FFFFFF); }
.bi-dir[data-dir="web"] { background: rgba(48, 209, 88, 0.17); color: #30D158; }
.bi-ln { display: block; padding-right: 24px; }
.bi-ln-n { display: inline-block; width: 46px; padding-right: 18px; text-align: right; color: #5B5B60; user-select: none; -webkit-user-select: none; }
.tk-kw { color: #FF7AB2; font-weight: 600; }
.tk-str { color: #FF9F0A; }
.tk-type { color: #64D2FF; }
.tk-num { color: #FFD60A; }
.tk-com { color: #8E8E93; font-style: italic; }
.tk-key { color: #DA8FFF; }
.bi-icode { font: 500 0.9em var(--code); padding: 2px 6px; border-radius: 6px; background: var(--fill-2); color: var(--ink); }

.bi-scroll::-webkit-scrollbar { width: 11px; height: 11px; }
.bi-scroll::-webkit-scrollbar-thumb { background: var(--rule-strong) padding-box; border: 3px solid transparent; border-radius: 11px; }
.bi-code.bi-scroll::-webkit-scrollbar-thumb { background-color: rgba(255, 255, 255, 0.2); }
.bi-scroll::-webkit-scrollbar-corner { background: transparent; }

@keyframes biPushIn { from { transform: translateY(-10px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes biRowIn { from { background-color: color-mix(in srgb, var(--accent) 18%, transparent); } to { background-color: transparent; } }
`;

// Decorative device hardware: action button, volume up/down (left), side button (right).
const SIDE_BUTTONS = [
  { side: 'left', top: 120, h: 30 },
  { side: 'left', top: 174, h: 58 },
  { side: 'left', top: 244, h: 58 },
  { side: 'right', top: 200, h: 94 },
] as const;

// ── Tiny highlighters for the dark code surfaces (iOS dark palette) ──
const TS_TOKEN =
  /(\/\/[^\n]*)|('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(import|from|export|const|let|function|return|type|typeof|as|true|false|undefined|null|new|void)\b|\b([A-Z][A-Za-z0-9]*)\b|\b(\d+(?:\.\d+)?)\b/g;
const TS_CLASSES = ['tk-com', 'tk-str', 'tk-kw', 'tk-type', 'tk-num'];

function highlightTs(src: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of src.matchAll(TS_TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(src.slice(last, at));
    const group = m.slice(1).findIndex((g) => g !== undefined);
    out.push(
      <span key={k++} className={TS_CLASSES[group]}>
        {m[0]}
      </span>,
    );
    last = at + m[0].length;
  }
  if (last < src.length) out.push(src.slice(last));
  return out;
}

const JSON_TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

function highlightJson(src: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of src.matchAll(JSON_TOKEN)) {
    const at = m.index ?? 0;
    if (at > last) out.push(src.slice(last, at));
    if (m[1] !== undefined) {
      out.push(
        <span key={k++} className={m[2] !== undefined ? 'tk-key' : 'tk-str'}>
          {m[1]}
        </span>,
      );
      if (m[2] !== undefined) out.push(m[2]);
    } else {
      out.push(
        <span key={k++} className={m[3] !== undefined ? 'tk-kw' : 'tk-num'}>
          {m[0]}
        </span>,
      );
    }
    last = at + m[0].length;
  }
  if (last < src.length) out.push(src.slice(last));
  return out;
}

const DROP_IN_LINES = DROP_IN_CODE.split('\n').map((line) => highlightTs(line));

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
  // The simulated host app follows the visual direction: Beach, Please! brand ⇔ Beach, Please! host.
  const { brand, setBrand } = useRadar();
  const hostApp: HostContext['hostApp'] = brand === 'beach-please' ? 'beach-please' : 'nibiru';
  const ctxRef = useRef({ ageBand, balance, hostApp });
  ctxRef.current = { ageBand, balance, hostApp };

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
  /** Installs the shim + host context once per document. Returns false if not possible yet. */
  const injectHost = useCallback((): boolean => {
    const win = iframeRef.current?.contentWindow as FrameWindow | null | undefined;
    try {
      if (!win || !win.location.href.includes('hostSim=1')) return false;
      if (win.__qrHostShim) return true;
      win.__qrHostShim = true;
      handshakeRef.current = { ready: false, logos: null }; // new document, new handshake
      if (!win.ReactNativeWebView) {
        win.ReactNativeWebView = { postMessage: (data: string) => outboundRef.current(data) };
      }
      win.__NIBIRU_HOST_CONTEXT__ = {
        hostApp: ctxRef.current.hostApp,
        ageBand: ctxRef.current.ageBand,
        walletBalanceRon: ctxRef.current.balance,
      };
      return true;
    } catch {
      return false; // cross-origin or navigating
    }
  }, []);

  useEffect(() => {
    let raf = 0;
    const started = performance.now();
    const tick = () => {
      if (injectHost()) return;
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
  }, [frameKey, injectHost]);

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

  // On a reload the app can boot before the rAF injection lands, keeping its default host context.
  // onLoad runs after the module scripts, so if the injection was missed, send the context as the
  // native app would (setHostContext) so the selected host app and age band survive the reload.
  const onFrameLoad = () => {
    const win = frameWin();
    let missed = false;
    try {
      missed = !!win && win.location.href.includes('hostSim=1') && !win.__qrHostShim;
    } catch {
      return;
    }
    if (!missed || !injectHost()) return;
    const { hostApp: h, ageBand: a, balance: b } = ctxRef.current;
    postInbound('setHostContext', { hostApp: h, ageBand: a, walletBalanceRon: b } satisfies Partial<HostContext>);
  };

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
      body: 'Red Bull Bar · 0 coadă acum · arată QR-ul la bar',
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

  // Wallet sheet behaves like a native modal: focus moves in, Escape closes, focus goes back.
  const walletCloseRef = useRef<HTMLButtonElement>(null);
  const walletOpen = wallet !== null;
  useEffect(() => {
    if (!walletOpen) return;
    const back = document.activeElement as HTMLElement | null;
    const id = requestAnimationFrame(() => walletCloseRef.current?.focus({ preventScroll: true }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWallet(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener('keydown', onKey);
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [walletOpen]);

  const reloadFrame = () => {
    handshakeRef.current = { ready: false, logos: null };
    setReady(null);
    setSelection(null);
    // The new WebView starts without a pushed zone, open wallet sheet or pending push
    // (passes saved in the Wallet stay: they live in the host).
    setZone(null);
    setWallet(null);
    setPush(null);
    setFrameKey((k) => k + 1);
  };

  // Host app is injected at WebView load (as in the real app), so switching reloads the WebView.
  // Also follows Shift+B: the iframe reads the brand from localStorage on boot.
  const prevHostRef = useRef(hostApp);
  useEffect(() => {
    if (prevHostRef.current === hostApp) return;
    prevHostRef.current = hostApp;
    reloadFrame();
  }, [hostApp]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return log.filter(
      (e) =>
        (dir === 'all' || e.direction === dir) &&
        (!q || e.type.toLowerCase().includes(q) || JSON.stringify(e.payload ?? null).toLowerCase().includes(q)),
    );
  }, [log, query, dir]);

  const logBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = logBoxRef.current;
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    // Scroll only the log box: scrollIntoView would also move the page around it.
    if (nearBottom) box.scrollTop = box.scrollHeight;
    // The newest row, not the count: the log stops growing at its cap.
  }, [filtered[filtered.length - 1]?.id]);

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
        className="bi-head"
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: 32,
          padding: '28px 40px 20px',
          flexShrink: 0,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div className="kicker">Queue Radar · Host App Bridge · for the Nibiru / Beach, Please! app team</div>
          <h1 className="text-title bi-h1" style={{ margin: '6px 0 0' }}>
            Your WebView, our module, <em>same wire</em> as /harta.
          </h1>
        </div>
        <div className="surface-sheet bi-stats" style={{ display: 'flex', padding: '12px 4px', borderRadius: 'var(--r-lg)', flexShrink: 0 }}>
          <Stat label="Handshake" value={ready ? `ready · v${ready.version}` : 'waiting…'} tone={ready ? 'clear' : 'build'} />
          <Stat label="Web → host" value={String(webCount)} />
          <Stat label="Host → web" value={String(hostCount)} />
        </div>
      </header>

      <main
        className="bi-main"
        style={{
          flex: 1,
          minHeight: 0,
          display: 'grid',
          gridTemplateColumns: 'minmax(440px, 0.72fr) minmax(0, 1fr)',
          gap: 24,
          padding: '0 40px 28px',
        }}
      >
        {/* ── Left: device on the preview canvas ── */}
        <section className="bi-canvas">
          {/* iPhone: titanium band (55) → black bezel (51) → screen (42), concentric */}
          <div
            className="bi-device"
            style={{
              position: 'relative',
              width: 392,
              flex: '0 1 844px',
              maxHeight: 844,
              minHeight: 0,
              borderRadius: 55,
              padding: 4,
              background: 'linear-gradient(145deg, #A1A1A6 0%, #55555A 18%, #2C2C2F 48%, #48484C 80%, #A8A8AD 100%)',
              boxShadow:
                'inset 0 0 0 0.5px rgba(255,255,255,0.5), inset 0 1px 1.5px rgba(255,255,255,0.4), 0 40px 80px -30px rgba(0,0,0,0.55), 0 12px 24px -12px rgba(0,0,0,0.35)',
            }}
          >
            {SIDE_BUTTONS.map((b) => (
              <span
                key={`${b.side}-${b.top}`}
                aria-hidden
                style={{
                  position: 'absolute',
                  left: b.side === 'left' ? -2.5 : undefined,
                  right: b.side === 'right' ? -2.5 : undefined,
                  top: b.top,
                  width: 3,
                  height: b.h,
                  borderRadius: b.side === 'left' ? '2px 0 0 2px' : '0 2px 2px 0',
                  background:
                    b.side === 'left'
                      ? 'linear-gradient(90deg, #6E6E73, #B0B0B5)'
                      : 'linear-gradient(90deg, #B0B0B5, #6E6E73)',
                }}
              />
            ))}
            <div
              style={{
                height: '100%',
                borderRadius: 51,
                padding: 9,
                background: '#000',
                boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.07)',
              }}
            >
              <div
                style={{
                  position: 'relative',
                  height: '100%',
                  borderRadius: 42,
                  overflow: 'hidden',
                  isolation: 'isolate',
                  background: 'var(--bg)',
                  display: 'flex',
                  flexDirection: 'column',
                  color: 'var(--ink)',
                }}
              >
                {/* iOS status bar + Dynamic Island */}
                <div
                  style={{
                    height: 52,
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '2px 28px 0 38px',
                    font: '600 15px/1 var(--sans)',
                    letterSpacing: '-0.01em',
                  }}
                >
                  <span className="num">23:04</span>
                  <span
                    aria-hidden
                    style={{
                      position: 'absolute',
                      left: '50%',
                      top: 11,
                      width: 122,
                      height: 35,
                      marginLeft: -61,
                      borderRadius: 'var(--r-pill)',
                      background: '#000',
                      zIndex: 12,
                    }}
                  >
                    <span
                      style={{
                        position: 'absolute',
                        right: 12,
                        top: 11.5,
                        width: 12,
                        height: 12,
                        borderRadius: '50%',
                        background: 'radial-gradient(circle at 35% 35%, #2E3D5C 0%, #0B0F1A 55%, #000 100%)',
                        boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.05)',
                      }}
                    />
                  </span>
                  <span style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                    <Signal size={15} strokeWidth={2.4} />
                    <Wifi size={15} strokeWidth={2.4} />
                    <BatteryMedium size={22} strokeWidth={1.8} />
                  </span>
                </div>

                {/* Native header */}
                <div style={{ padding: '4px 16px 12px', boxShadow: 'inset 0 -0.5px 0 var(--rule)', flexShrink: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="text-title bi-native-title">
                        {hostApp === 'beach-please' ? 'Beach, Please!' : 'Nibiru · Costinești'}
                      </div>
                      <div
                        style={{
                          font: '400 12.5px/1.3 var(--sans)',
                          color: 'var(--muted)',
                          marginTop: 3,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {selection
                          ? `Selectat: ${selection.name} · ~${selection.waitMin} min`
                          : zone
                            ? `Zona ta: ${venueName(zone)}`
                            : 'Queue Radar · cozi live'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="qr-btn qr-btn-quiet num"
                        onClick={() => setWallet({ provider: 'btpay', reason: 'topup', venueId: selection?.featureId ?? 'sunset-bar' })}
                        style={{ height: 30, minHeight: 30, padding: '0 11px', gap: 5, fontSize: 12.5, borderRadius: 'var(--r-sm)' }}
                      >
                        <Wallet size={13} /> {balance} RON
                      </button>
                      <span
                        title="Age band passed into the WebView"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          height: 30,
                          padding: '0 10px',
                          borderRadius: 'var(--r-sm)',
                          font: '600 12px/1 var(--sans)',
                          color: ageBand === '16+' ? 'var(--clear)' : 'var(--build)',
                          background: ageBand === '16+' ? 'var(--clear-bg)' : 'var(--build-bg)',
                        }}
                      >
                        {ageBand === 'under16' && <Lock size={11} />}
                        {ageBand === '16+' ? '18+' : ageBand === '16-17' ? '16–17' : '<16'}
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
                    onLoad={onFrameLoad}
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
                  {nativeTab !== 'harta' && <NativeScreen tab={nativeTab} balance={balance} vouchers={walletVouchers} hostApp={hostApp} />}

                  {/* Native toast */}
                  {toast && (
                    <div
                      className="surface-sheet animate-toast-in"
                      style={{
                        position: 'absolute',
                        left: 12,
                        right: 12,
                        bottom: 12,
                        padding: '12px 16px',
                        borderRadius: 'var(--r-lg)',
                        font: '600 13px/1.3 var(--sans)',
                        letterSpacing: '-0.01em',
                        zIndex: 3,
                      }}
                    >
                      {toast}
                    </div>
                  )}
                </div>

                {/* Native bottom tabs: floating capsule */}
                <div style={{ flexShrink: 0, padding: '8px 14px 24px', background: 'var(--bg)' }}>
                  {/* The one bottom bar. The module tab is "Radar" (Hartă is a section inside it); its id stays 'harta'. */}
                  <nav
                    className="map-chip"
                    aria-label="Festival app"
                    style={{ display: 'flex', height: 60, padding: 4, borderRadius: 'var(--r-pill)' }}
                  >
                    {(
                      [
                        ['lineup', 'Lineup', Music, undefined],
                        ['harta', 'Radar', Radar, 'Queue Radar'],
                        ['wallet', 'Portofel', Wallet, undefined],
                        ['bilete', 'Bilete', Ticket, undefined],
                      ] as const
                    ).map(([id, label, Icon, name]) => (
                      <button
                        key={id}
                        type="button"
                        className="bi-native-tab"
                        data-on={nativeTab === id}
                        aria-current={nativeTab === id ? 'page' : undefined}
                        aria-label={name}
                        onClick={() => setNativeTab(id)}
                        style={{ position: 'relative' }}
                      >
                        <Icon size={20} aria-hidden="true" />
                        {label}
                        {id === 'wallet' && walletVouchers > 0 && (
                          <span
                            className="num"
                            style={{
                              position: 'absolute',
                              top: 3,
                              left: '50%',
                              marginLeft: 6,
                              minWidth: 17,
                              height: 17,
                              padding: '0 5px',
                              borderRadius: 'var(--r-pill)',
                              background: 'var(--jam-fill)',
                              color: 'var(--on-status)',
                              fontSize: 12,
                              fontWeight: 700,
                              lineHeight: '17px',
                              boxShadow: '0 0 0 2px var(--bg)',
                            }}
                          >
                            {walletVouchers}
                          </span>
                        )}
                      </button>
                    ))}
                  </nav>
                </div>

                {/* Wallet drawer (native sheet): solid sheet, concentric with the screen */}
                <div
                  aria-hidden={!wallet}
                  onClick={() => setWallet(null)}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'rgba(0,0,0,0.32)',
                    opacity: wallet ? 1 : 0,
                    pointerEvents: wallet ? 'auto' : 'none',
                    transition: 'opacity 220ms ease',
                    zIndex: 6,
                  }}
                />
                <div
                  role="dialog"
                  aria-modal={wallet ? true : undefined}
                  aria-hidden={!wallet}
                  aria-label="Portofel festival"
                  className="surface-sheet"
                  style={{
                    position: 'absolute',
                    left: 8,
                    right: 8,
                    bottom: 8,
                    padding: '8px 18px 26px',
                    borderRadius: 'var(--r-sheet)',
                    transform: wallet ? 'translateY(0)' : 'translateY(calc(100% + 24px))',
                    visibility: wallet ? 'visible' : 'hidden',
                    transition: wallet
                      ? 'transform 380ms var(--ease-drawer), visibility 0s'
                      : 'transform 380ms var(--ease-drawer), visibility 0s linear 380ms',
                    pointerEvents: wallet ? 'auto' : 'none',
                    zIndex: 7,
                  }}
                >
                  <div
                    style={{
                      width: 36,
                      height: 5,
                      borderRadius: 'var(--r-pill)',
                      background: 'var(--muted)',
                      opacity: 0.45,
                      margin: '0 auto 14px',
                    }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0 }}>
                      <div className="kicker">{wallet?.provider === 'nibiru-wallet' ? 'Nibiru Wallet' : 'BT Pay'} · nativ</div>
                      <div className="text-display num" style={{ fontSize: 44, marginTop: 8 }}>
                        {balance} <span style={{ fontSize: 22, fontWeight: 600, color: 'var(--muted)' }}>RON</span>
                      </div>
                      <div style={{ font: '400 13px/1.4 var(--sans)', color: 'var(--muted)', marginTop: 6 }}>
                        {wallet?.reason === 'redeem' ? 'Plată la' : 'Alimentare pentru'} {venueName(wallet?.venueId)}
                        {wallet?.shortCode ? (
                          <>
                            {' '}· cod{' '}
                            <span className="font-code" style={{ color: 'var(--ink)' }}>
                              {wallet.shortCode}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <button
                      ref={walletCloseRef}
                      type="button"
                      aria-label="Închide portofelul"
                      className="qr-btn qr-btn-quiet"
                      onClick={() => setWallet(null)}
                      style={{ width: 44, height: 44, minHeight: 44, padding: 0, flexShrink: 0, color: 'var(--body)' }}
                    >
                      <X size={16} strokeWidth={2.4} />
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
                    {[30, 50, 100].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        className="qr-btn qr-btn-quiet num"
                        onClick={() => topUp(amt)}
                        style={{ flex: 1, height: 44, fontSize: 15 }}
                      >
                        +{amt} RON
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="qr-btn qr-btn-accent"
                    onClick={() => setWallet(null)}
                    style={{ width: '100%', height: 50, marginTop: 10, fontSize: 16 }}
                  >
                    <Check size={17} strokeWidth={2.4} /> Gata, înapoi la Radar
                  </button>
                </div>

                {/* Simulated OS push banner */}
                {push && (
                  <button
                    key={push.id}
                    type="button"
                    className="surface-sheet"
                    onClick={tapPush}
                    style={{
                      position: 'absolute',
                      top: 56,
                      left: 8,
                      right: 8,
                      display: 'flex',
                      gap: 11,
                      alignItems: 'center',
                      padding: '12px 14px',
                      borderRadius: 'var(--r-lg)',
                      border: 0,
                      textAlign: 'left',
                      cursor: 'pointer',
                      color: 'var(--ink)',
                      animation: 'biPushIn 420ms var(--ease-spring) both',
                      zIndex: 10,
                    }}
                  >
                    <span
                      aria-hidden
                      className="bi-app-icon"
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 10,
                        display: 'grid',
                        placeItems: 'center',
                        flexShrink: 0,
                        font: '700 20px/1 var(--display)',
                        letterSpacing: '-0.03em',
                        boxShadow: 'inset 0 0 0 0.5px rgba(255,255,255,0.25)',
                      }}
                    >
                      {hostApp === 'beach-please' ? 'B' : 'N'}
                    </span>
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span
                        style={{ display: 'flex', justifyContent: 'space-between', font: '600 12.5px/1 var(--sans)', color: 'var(--muted)' }}
                      >
                        <span>{hostApp === 'beach-please' ? 'Beach, Please!' : 'Nibiru'}</span>
                        <span style={{ fontWeight: 400 }}>acum</span>
                      </span>
                      <span style={{ display: 'block', font: '600 14px/1.25 var(--sans)', letterSpacing: '-0.01em', marginTop: 4 }}>
                        {push.title}
                      </span>
                      <span style={{ display: 'block', font: '400 13px/1.3 var(--sans)', color: 'var(--body)', marginTop: 2 }}>
                        {push.body}
                      </span>
                    </span>
                  </button>
                )}

                {/* Home indicator */}
                <span
                  aria-hidden
                  style={{
                    position: 'absolute',
                    left: '50%',
                    bottom: 8,
                    width: 134,
                    height: 5,
                    marginLeft: -67,
                    borderRadius: 'var(--r-pill)',
                    background: 'var(--ink)',
                    opacity: 0.85,
                    pointerEvents: 'none',
                    zIndex: 12,
                  }}
                />
              </div>
            </div>
          </div>
          <div
            className="map-chip kicker bi-kicker-code"
            style={{ flexShrink: 0, padding: '8px 14px', borderRadius: 'var(--r-pill)', textAlign: 'center', color: 'var(--body)' }}
          >
            iframe{' '}
            <span className="font-code" style={{ color: 'var(--ink)', fontSize: 12 }}>
              {IFRAME_SRC}
            </span>{' '}
            · ReactNativeWebView shim
          </div>
        </section>

        {/* ── Right: inspector ── */}
        <section style={{ display: 'flex', flexDirection: 'column', gap: 16, minHeight: 0, minWidth: 0 }}>
          <div
            className="surface-sheet bi-controls"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: '20px 28px',
              padding: '18px 22px 20px',
              borderRadius: 'var(--r-xl)',
              flexShrink: 0,
            }}
          >
            <ControlGroup kicker="__nibiruSelectFeature · __nibiruClearSelection">
              <button type="button" className="bi-btn" onClick={() => selectFeature('motans-bar')}>
                Red Bull Bar <code>motans-bar</code>
              </button>
              <button type="button" className="bi-btn" onClick={() => selectFeature('bar-nord')}>
                BAR 13 <code>bar-nord</code>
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
                aria-pressed={zone === 'nibiru-arena'}
                onClick={() => pushLocation('nibiru-arena')}
              >
                <MapPin size={13} /> Arena
              </button>
              <button
                type="button"
                className="bi-btn"
                data-on={zone === 'sunset-bar'}
                aria-pressed={zone === 'sunset-bar'}
                onClick={() => pushLocation('sunset-bar')}
              >
                <MapPin size={13} /> Ursus Remix
              </button>
            </ControlGroup>
            <ControlGroup kicker="Native push → nativePushTap">
              <button type="button" className="bi-btn" onClick={deliverPush}>
                <Bell size={13} /> Deliver push · Red Bull Bar
              </button>
              <button type="button" className="bi-btn" onClick={reloadFrame} title="Reload the WebView">
                <RotateCw size={13} /> Reload WebView
              </button>
            </ControlGroup>
            <ControlGroup kicker="Host app (injected at load)">
              <div className="seg">
                <button type="button" aria-pressed={hostApp === 'nibiru'} onClick={() => setBrand('base')}>
                  Nibiru
                </button>
                <button type="button" aria-pressed={hostApp === 'beach-please'} onClick={() => setBrand('beach-please')}>
                  Beach, Please!
                </button>
              </div>
              <span style={{ font: '400 12.5px/1.35 var(--sans)', color: 'var(--muted)' }}>
                {hostApp === 'beach-please'
                  ? 'Module wears the festival look (neon, condensed type).'
                  : 'Module uses the default Board look.'}
              </span>
            </ControlGroup>
            <ControlGroup kicker="setHostContext · age band (Law 190/2018, 16+)">
              <div className="seg">
                <button type="button" aria-pressed={ageBand === '16+'} onClick={() => changeAge('16+')}>
                  18+
                </button>
                <button type="button" aria-pressed={ageBand === '16-17'} onClick={() => changeAge('16-17')}>
                  16–17
                </button>
                <button type="button" aria-pressed={ageBand === 'under16'} onClick={() => changeAge('under16')}>
                  <Lock size={12} /> under 16
                </button>
              </div>
              <span style={{ font: '400 12.5px/1.35 var(--sans)', color: 'var(--muted)' }}>
                {ageBand === 'under16'
                  ? 'Squad sharing locks; queues stay.'
                  : ageBand === '16-17'
                    ? 'Squad works; bar vouchers need 18+ (alcohol), routes stay free.'
                    : 'Adult: Squad sharing and bar vouchers available.'}
              </span>
            </ControlGroup>
          </div>

          {/* Console / code card */}
          <div
            className="surface-sheet"
            style={{
              flex: 1,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              padding: 6,
              borderRadius: 'var(--r-xl)',
            }}
          >
            {/* Toolbar */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 6px 12px', flexShrink: 0, flexWrap: 'wrap' }}>
              <div className="seg">
                <button type="button" aria-pressed={rightTab === 'log'} onClick={() => setRightTab('log')}>
                  Message log{' '}
                  <span className="num" style={{ color: 'var(--muted)' }}>
                    {log.length}
                  </span>
                </button>
                <button type="button" aria-pressed={rightTab === 'code'} onClick={() => setRightTab('code')}>
                  Drop-in code
                </button>
              </div>
              <div style={{ flex: 1 }} />
              {rightTab === 'log' ? (
                <>
                  <input
                    className="field"
                    placeholder="filter type or payload"
                    aria-label="Filter messages by type or payload"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    style={{ width: 170, height: 34, padding: '0 14px', borderRadius: 'var(--r-sm)', fontSize: 13 }}
                  />
                  <div className="seg">
                    {(['all', 'WEB -> HOST', 'HOST -> WEB'] as const).map((d) => (
                      <button key={d} type="button" aria-pressed={dir === d} onClick={() => setDir(d)}>
                        {d === 'all' ? 'All' : d === 'WEB -> HOST' ? 'Web → host' : 'Host → web'}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="bi-btn"
                    onClick={() => {
                      setLog([]);
                      setExpanded(new Set());
                    }}
                  >
                    <Trash2 size={13} /> Clear
                  </button>
                </>
              ) : (
                <button type="button" className="bi-btn" data-on={copied} onClick={copyCode}>
                  {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}
                </button>
              )}
            </div>

            {rightTab === 'log' ? (
              <div ref={logBoxRef} className="bi-code bi-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
                <div
                  className="bi-loghead"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: LOG_COLS,
                    gap: 12,
                    padding: '12px 16px 10px',
                    position: 'sticky',
                    top: 0,
                    background: 'var(--code-bg)',
                    boxShadow: 'inset 0 -0.5px 0 rgba(255,255,255,0.12)',
                    font: '600 12px/1 var(--sans)',
                    color: 'var(--code-muted)',
                    zIndex: 1,
                  }}
                >
                  <span>Time</span>
                  <span>Direction</span>
                  <span>Type · payload</span>
                  <span />
                </div>
                {filtered.length === 0 && (
                  <div style={{ padding: '28px 16px', color: 'var(--code-muted)', font: '400 13px/1.5 var(--sans)' }}>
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
                        <span className="num" style={{ color: 'var(--code-muted)', fontFamily: 'var(--code)' }}>
                          {clock(e.tsMs)}
                        </span>
                        <span className="bi-dir" data-dir={web ? 'host' : 'web'} title={web ? 'WEB → HOST' : 'HOST → WEB'}>
                          {web ? '→ host' : '← web'}
                        </span>
                        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <span style={{ color: 'var(--code-ink)', fontWeight: 600 }}>{e.type}</span>{' '}
                          <span style={{ color: 'var(--code-muted)' }}>{JSON.stringify(e.payload ?? null)}</span>
                        </span>
                        <ChevronRight
                          size={14}
                          style={{
                            color: 'var(--code-muted)',
                            transform: open ? 'rotate(90deg)' : 'none',
                            transition: 'transform 160ms var(--ease-out)',
                          }}
                        />
                      </button>
                      {open && (
                        <pre
                          className="bi-logpre"
                          style={{
                            margin: 0,
                            padding: `2px 16px 14px ${EXPANDED_INDENT}px`,
                            background: 'rgba(255,255,255,0.06)',
                            boxShadow: 'inset 0 -0.5px 0 var(--code-rule)',
                            font: '400 12px/1.55 var(--code)',
                            color: 'var(--code-body)',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                          }}
                        >
                          {highlightJson(JSON.stringify({ type: e.type, payload: e.payload }, null, 2))}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="bi-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <p style={{ margin: 0, padding: '0 8px', maxWidth: 720, font: '400 14px/1.55 var(--sans)', color: 'var(--body)' }}>
                  The whole native side. <code className="bi-icode">react-native-webview</code> gives{' '}
                  <code className="bi-icode">onMessage</code> for web → host and{' '}
                  <code className="bi-icode">injectJavaScript</code> for host → web: the same pattern{' '}
                  <code className="bi-icode">nibiru.net/harta</code> already uses.
                </p>
                <pre
                  className="bi-code bi-scroll"
                  style={{
                    margin: 0,
                    padding: '16px 0',
                    flexShrink: 0,
                    font: '400 12.5px/1.65 var(--code)',
                    whiteSpace: 'pre',
                    overflowX: 'auto',
                  }}
                >
                  <code>
                    {DROP_IN_LINES.map((line, i) => (
                      <span key={i} className="bi-ln">
                        <span className="bi-ln-n">{i + 1}</span>
                        {line}
                      </span>
                    ))}
                  </code>
                </pre>
                {ready && (
                  <p className="font-code" style={{ margin: 0, padding: '0 8px 8px', fontSize: 12, lineHeight: 1.5, color: 'var(--muted)' }}>
                    capabilities announced by the module: {ready.capabilities.join(' · ') || '—'}
                  </p>
                )}
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'clear' | 'build' }) {
  return (
    <div className="bi-stat" style={{ padding: '2px 18px', minWidth: 96 }}>
      <div className="kicker" style={{ fontSize: 12 }}>
        {label}
      </div>
      <div
        className="num"
        style={{
          marginTop: 5,
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          fontSize: 17,
          fontWeight: 600,
          letterSpacing: '-0.02em',
          whiteSpace: 'nowrap',
          color: tone ? `var(--${tone})` : 'var(--ink)',
        }}
      >
        {tone && (
          <span className="live-dot" style={{ background: `var(--${tone})` }} />
        )}
        {value}
      </div>
    </div>
  );
}

function ControlGroup({ kicker, children }: { kicker: string; children: ReactNode }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="kicker bi-kicker-code" style={{ marginBottom: 10 }}>
        {kicker}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>{children}</div>
    </div>
  );
}

const NATIVE_ROW: CSSProperties = { padding: '12px 16px' };

function NativeScreen({
  tab,
  balance,
  vouchers,
  hostApp,
}: {
  tab: Exclude<NativeTab, 'harta'>;
  balance: number;
  vouchers: number;
  hostApp: HostContext['hostApp'];
}) {
  const wrap: CSSProperties = { position: 'absolute', inset: 0, background: 'var(--bg)', padding: '16px 16px 20px', overflowY: 'auto' };
  const sub: CSSProperties = { fontSize: 13, lineHeight: 1.3, color: 'var(--muted)', marginTop: 3 };
  if (tab === 'lineup') {
    return (
      <div style={wrap} className="no-scrollbar">
        <div className="kicker" style={{ padding: '0 4px' }}>
          Ecran nativ · Lineup
        </div>
        <div className="group" style={{ marginTop: 8 }}>
          {STAGE_SCHEDULE.map((s) => (
            <div key={s.stageId} style={NATIVE_ROW}>
              <div style={{ font: '600 15px/1.3 var(--sans)', letterSpacing: '-0.012em' }}>{s.artist}</div>
              <div className="num" style={sub}>
                se termină la {s.endClock} · ~{countRo(s.expectedExitCrowd, 'fan', 'fani')} ies
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (tab === 'wallet') {
    return (
      <div style={wrap} className="no-scrollbar">
        <div className="kicker" style={{ padding: '0 4px' }}>
          Ecran nativ · Portofel
        </div>
        <div className="text-display num" style={{ fontSize: 52, margin: '14px 4px 0' }}>
          {balance} <span style={{ fontSize: 24, fontWeight: 600, color: 'var(--muted)' }}>RON</span>
        </div>
        <div className="group" style={{ marginTop: 18 }}>
          <div style={NATIVE_ROW}>
            <div style={{ font: '600 15px/1.3 var(--sans)', letterSpacing: '-0.012em' }}>Vouchere Queue Radar</div>
            <div className="num" style={sub}>
              {countRo(vouchers, 'voucher salvat', 'vouchere salvate')} în această sesiune (prin <span className="font-code">qr:voucher-claimed</span>)
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div style={wrap} className="no-scrollbar">
      <div className="kicker" style={{ padding: '0 4px' }}>
        Ecran nativ · Bilete
      </div>
      <div className="group" style={{ marginTop: 8 }}>
        <div style={NATIVE_ROW}>
          <div style={{ font: '600 15px/1.3 var(--sans)', letterSpacing: '-0.012em' }}>
            {hostApp === 'beach-please' ? 'Abonament Beach, Please! · Costinești' : 'Abonament Nibiru · Costinești'}
          </div>
          <div style={sub}>gestionat de aplicația gazdă, nu de modul</div>
        </div>
      </div>
    </div>
  );
}
