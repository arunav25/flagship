import type { FastifyInstance } from 'fastify';
import { AppError, zodDetails } from '../errors.js';
import { exposureQuery, summarize } from '../store/exposures.js';
import { getFlag } from '../store/flags.js';

export default async function exposuresRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { key: string } }>('/:key/exposures', async (req) => {
    const r = exposureQuery.safeParse(req.query ?? {});
    if (!r.success) throw new AppError(400, 'validation_error', 'Invalid request', zodDetails(r.error, 'query'));
    const { key } = req.params;
    if (!getFlag(app.db, key)) throw new AppError(404, 'not_found', `Flag "${key}" not found`);
    app.exposures.flush();
    return summarize(app.db, key, r.data.from, r.data.to);
  });
}
