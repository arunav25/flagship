import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AppError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor: string;
  }
}

const DEFAULT_ACTOR = 'api-key';
const ACTOR = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/;
const BEARER = /^Bearer (.+)$/;

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Bearer-key auth for every route in the encapsulated scope. */
export default async function authPlugin(app: FastifyInstance): Promise<void> {
  const keys = app.config.apiKeys.map(digest);
  app.decorateRequest('actor', DEFAULT_ACTOR);
  app.addHook('onRequest', async (req, reply) => {
    const token = BEARER.exec(req.headers.authorization ?? '')?.[1]?.trim();
    const given = digest(token ?? '');
    // Compare against every key with no early exit.
    let ok = false;
    for (const k of keys) ok = timingSafeEqual(k, given) || ok;
    if (!ok || !token) {
      void reply.header('www-authenticate', 'Bearer');
      throw new AppError(401, 'unauthorized', 'Invalid or missing API key');
    }
    const actor = req.headers['x-actor'];
    req.actor = typeof actor === 'string' && ACTOR.test(actor.trim()) ? actor.trim() : DEFAULT_ACTOR;
  });
}

// Run the hooks in the parent scope so they cover the sibling flag routes (what fastify-plugin does).
(authPlugin as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;
