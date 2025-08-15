import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { errorHandler, notFoundHandler } from './errors.js';
import authPlugin from './auth.js';
import auditRoutes from './routes/audit.js';
import flagRoutes from './routes/flags.js';
import evaluateRoutes from './routes/evaluate.js';
import exposuresRoutes from './routes/exposures.js';
import healthRoutes from './routes/health.js';
import { FlagCache, loadCache } from './store/cache.js';
import { ExposureTracker } from './store/exposures.js';
import { migrate, openDatabase } from './store/db.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: DatabaseSync;
    config: Config;
    flagCache: FlagCache;
    exposures: ExposureTracker;
  }
}

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      base: { pid: process.pid },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers["x-api-key"]',
          'req.headers.cookie',
          'apiKeys',
          '*.apiKeys',
        ],
        censor: '[redacted]',
      },
    },
    requestIdHeader: false,
    genReqId: (req) => {
      const inbound = req.headers['x-request-id'];
      return typeof inbound === 'string' && REQUEST_ID.test(inbound) ? inbound : randomUUID();
    },
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
    connectionTimeout: 10_000,
    keepAliveTimeout: 5_000,
  });

  const db = openDatabase(config.dbPath);
  try {
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  app.decorate('db', db);
  app.decorate('config', config);
  app.decorate('flagCache', loadCache(db, app.log));
  app.decorate('exposures', new ExposureTracker(db, app.log));
  app.addHook('onClose', async () => {
    db.close();
  });
  // onClose hooks run in reverse order: this one flushes while the database is still open.
  app.addHook('onClose', async () => {
    app.exposures.close();
  });
  app.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);
  await app.register(healthRoutes);
  if (config.apiKeys.length === 0) {
    app.log.warn('FLAGSHIP_API_KEYS is empty: every /api/v1 request will get 401');
  }
  await app.register(
    async (v1) => {
      await v1.register(authPlugin);
      await v1.register(flagRoutes, { prefix: '/flags' });
      await v1.register(exposuresRoutes, { prefix: '/flags' });
      await v1.register(auditRoutes, { prefix: '/audit' });
      await v1.register(evaluateRoutes, { prefix: '/evaluate' });
    },
    { prefix: '/api/v1' },
  );
  return app;
}
