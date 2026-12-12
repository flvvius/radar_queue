/**
 * Vercel Function entry: every /api/* request is rewritten here (vercel.json)
 * and handed to the same Fastify app the Node server uses. Vercel has no
 * WebSockets, so clients use the SSE fallback at /api/stream.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from '../server/app.js';

const ready = buildApp({ serveStatic: false }).then(async (built) => {
  await built.app.ready();
  return built.app;
});

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const app = await ready;
  app.server.emit('request', req, res);
}
