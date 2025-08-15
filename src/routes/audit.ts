import type { FastifyInstance } from 'fastify';
import { zodDetails, AppError } from '../errors.js';
import { auditQuery, decodeCursor, listEvents, toPage } from '../store/audit.js';

export default async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async (req) => {
    const r = auditQuery.safeParse(req.query ?? {});
    if (!r.success) throw new AppError(400, 'validation_error', 'Invalid request', zodDetails(r.error, 'query'));
    const { limit, cursor, ...filter } = r.data;
    const rows = listEvents(app.db, filter, limit + 1, cursor === undefined ? undefined : decodeCursor(cursor));
    return toPage(rows, limit);
  });
}
