import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';

// dist/routes or src/routes -> ../../package.json
const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async () => ({ status: 'ok', version: pkg.version }));
}
