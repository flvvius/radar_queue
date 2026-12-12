/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** Full WebSocket URL of the API (e.g. wss://api.queues.live/ws); default: same host /ws */
  readonly VITE_WS_URL?: string;
}
