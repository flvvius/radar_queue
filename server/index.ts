/**
 * Queue Radar server: one long-running Node process (Docker, Fly, `pnpm start`).
 * Routes live in ./app; Vercel uses api/index.ts instead.
 */
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';

const { app, store } = await buildApp();

const shutdown = async () => {
  store.close();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: PORT, host: HOST });
console.log(`[radar] listening on http://${HOST}:${PORT} · db ${store.db.file}`);
