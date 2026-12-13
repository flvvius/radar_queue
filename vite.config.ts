import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'node:path';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'manifest.webmanifest'],
      manifest: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,woff2,json}'],
        // The camera counter's MediaPipe loaders and worker (~950 KB) only run on a prepared
        // staff device that downloads the model online first: don't push them to every fan.
        // Junction landmark stills (#53) download only when the fan asks (junction-pack.ts).
        globIgnores: ['**/assets/vision_*', '**/assets/detector.worker-*', '**/landmarks/**'],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/assets\//, /^\/vision\//],
        // Camera counter: the detector model and WASM are too big to precache;
        // cache them on first use so a prepared venue device keeps working offline.
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              (url.pathname.startsWith('/vision/') && !url.pathname.startsWith('/vision/demo/')) ||
              url.pathname.endsWith('.wasm') ||
              url.pathname.startsWith('/assets/vision_') ||
              url.pathname.startsWith('/assets/detector.worker-'),
            handler: 'CacheFirst',
            options: { cacheName: 'vision-assets', expiration: { maxEntries: 16 } },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3001',
        ws: true,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/three')) return 'three-vendor';
          if (id.includes('node_modules/jsqr')) return 'qr-scanner';
          return undefined;
        },
      },
    },
  },
});
