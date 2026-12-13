import type { VenueKind } from '@/engine/types';

/**
 * Production-faithful adapter mirroring nibiru.net/harta's React Native WebView bridge:
 * - Outbound: window.ReactNativeWebView.postMessage (ready, selection, route-request, pin-filter, logos, qr:*)
 * - Inbound host hooks: window.__nibiruSelectFeature, window.__nibiruClearSelection, window.__nibiruPushLocation
 */

export type NibiruHartaOutbound =
  | { type: 'ready'; payload: { module: 'queue-radar'; version: string; capabilities: string[] } }
  | { type: 'selection'; payload: { featureId: string; name: string; waitMin: number; category: VenueKind } }
  | { type: 'route-request'; payload: { fromZoneId: string | null; toFeatureId: string; walkMeters: number; walkMin: number } }
  | { type: 'pin-filter'; payload: { category: 'all' | VenueKind } }
  | { type: 'logos'; payload: { visible: boolean; sponsors: string[] } };

export type QueueRadarHostExtension =
  | { type: 'qr:voucher-claimed'; payload: { voucherId: string; venueId: string; discountPct: number; expiresAtSec: number; partySize: number } }
  | { type: 'qr:wallet-open'; payload: { provider: 'btpay' | 'nibiru-wallet'; reason: 'topup' | 'redeem'; venueId: string; shortCode?: string } }
  | { type: 'qr:notify-request'; payload: { kind: 'voucher_expiring' | 'squad_ping' | 'flash_activation'; title: string; body: string; targetFeatureId?: string } }
  | { type: 'qr:checkin'; payload: { zoneId: string; source: 'qr_poster' | 'voucher_claim' | 'voucher_redeem'; ts: number } };

export type HostBridgeOutbound = NibiruHartaOutbound | QueueRadarHostExtension;

export type HostAgeBand = '16+' | '16-17' | 'under16' | 'unknown';

export interface HostContext {
  mode: 'rn-webview' | 'iframe-simulator' | 'standalone-pwa';
  hostApp: 'nibiru' | 'beach-please' | 'browser';
  /** '16-17': may use Squad, never gets a voucher at an alcohol venue (18+) */
  ageBand: HostAgeBand;
  walletBalanceRon?: number;
  injectedZoneId?: string;
}

export interface BridgeWireEntry {
  id: string;
  direction: 'WEB -> HOST' | 'HOST -> WEB';
  type: string;
  payload: unknown;
  tsMs: number;
}

declare global {
  interface Window {
    ReactNativeWebView?: {
      postMessage: (data: string) => void;
    };
    __nibiruSelectFeature?: (featureId: string) => void;
    __nibiruClearSelection?: () => void;
    __nibiruPushLocation?: (loc: { zoneId: string; accuracyM?: number }) => void;
    __NIBIRU_HOST_CONTEXT__?: {
      hostApp: 'nibiru' | 'beach-please';
      ageBand: HostAgeBand;
      walletBalanceRon?: number;
      injectedZoneId?: string;
    };
  }
}

export function detectHostContext(): HostContext {
  const params = new URLSearchParams(window.location.search);
  const isHostSim = params.get('hostSim') === '1';

  if (isHostSim && !window.ReactNativeWebView) {
    // Shim ReactNativeWebView so Queue Radar executes the exact production postMessage codepath inside /bridge
    window.ReactNativeWebView = {
      postMessage(data: string) {
        window.parent?.postMessage({ __qrBridgeOutbound: true, raw: data }, '*');
      },
    };
  }

  const injected = window.__NIBIRU_HOST_CONTEXT__;
  if (window.ReactNativeWebView) {
    return {
      mode: isHostSim ? 'iframe-simulator' : 'rn-webview',
      hostApp: injected?.hostApp ?? 'nibiru',
      ageBand: injected?.ageBand ?? '16+',
      walletBalanceRon: injected?.walletBalanceRon ?? 145,
      injectedZoneId: injected?.injectedZoneId,
    };
  }

  return {
    mode: 'standalone-pwa',
    hostApp: 'browser',
    ageBand: 'unknown',
  };
}

export function postToHost(msg: HostBridgeOutbound): boolean {
  if (typeof window === 'undefined') return false;
  if (window.ReactNativeWebView?.postMessage) {
    window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    return true;
  }
  return false;
}

const AGE_BANDS: readonly HostAgeBand[] = ['16+', '16-17', 'under16', 'unknown'];
const HOST_APPS: readonly HostContext['hostApp'][] = ['nibiru', 'beach-please', 'browser'];

/** Only known fields with valid values; how the app runs (mode) never comes from a message. */
function cleanHostContext(a: Record<string, unknown>): Partial<HostContext> {
  const out: Partial<HostContext> = {};
  if (AGE_BANDS.includes(a.ageBand as HostAgeBand)) out.ageBand = a.ageBand as HostAgeBand;
  if (HOST_APPS.includes(a.hostApp as HostContext['hostApp'])) out.hostApp = a.hostApp as HostContext['hostApp'];
  if (typeof a.walletBalanceRon === 'number' && Number.isFinite(a.walletBalanceRon)) out.walletBalanceRon = a.walletBalanceRon;
  if (typeof a.injectedZoneId === 'string') out.injectedZoneId = a.injectedZoneId;
  return out;
}

export function registerNibiruHostHooks(handlers: {
  onSelectFeature: (featureId: string) => void;
  onClearSelection: () => void;
  onPushLocation: (loc: { zoneId: string; accuracyM?: number }) => void;
  onHostContextUpdate?: (ctx: Partial<HostContext>) => void;
  onNativePushTap?: (venueId: string) => void;
}): () => void {
  window.__nibiruSelectFeature = (featureId: string) => {
    handlers.onSelectFeature(featureId);
  };
  window.__nibiruClearSelection = () => {
    handlers.onClearSelection();
  };
  window.__nibiruPushLocation = (loc) => {
    handlers.onPushLocation(loc);
  };

  const onMessage = (evt: MessageEvent) => {
    const data = evt.data as {
      __qrBridgeInbound?: boolean;
      fn?: string;
      args?: Record<string, unknown>;
    };
    if (!data || !data.__qrBridgeInbound) return;
    // Only the page itself (a native host's injectJavaScript) or the same-site /bridge frame around it:
    // another site that frames or opened the app must not change the age band, location or screen.
    if (evt.origin !== window.location.origin) return;
    if (evt.source !== window && evt.source !== window.parent) return;
    if (data.fn === '__nibiruSelectFeature' && typeof data.args?.featureId === 'string') {
      window.__nibiruSelectFeature?.(data.args.featureId);
    } else if (data.fn === '__nibiruClearSelection') {
      window.__nibiruClearSelection?.();
    } else if (data.fn === '__nibiruPushLocation' && typeof data.args?.zoneId === 'string') {
      window.__nibiruPushLocation?.({
        zoneId: data.args.zoneId,
        accuracyM: typeof data.args.accuracyM === 'number' ? data.args.accuracyM : 8,
      });
    } else if (data.fn === 'setHostContext' && data.args) {
      handlers.onHostContextUpdate?.(cleanHostContext(data.args));
    } else if (data.fn === 'nativePushTap' && typeof data.args?.venueId === 'string') {
      handlers.onNativePushTap?.(data.args.venueId);
    }
  };

  window.addEventListener('message', onMessage);
  return () => {
    window.removeEventListener('message', onMessage);
  };
}
