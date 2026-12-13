/**
 * Queue Radar server: one long-running Node process (Docker, Fly, `pnpm start`).
 * Routes live in ./app.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}
if (process.argv.includes('--production')) process.env.NODE_ENV = 'production';
const { buildApp } = await import('./app.js');

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';

const { app, store } = await buildApp();

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  store.stop();
  await app.close();
  store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: PORT, host: HOST });
console.log(`[radar] listening on http://${HOST}:${PORT} · db ${store.db.file}`);
