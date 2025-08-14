import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export interface ErrorBody {
  error: { code: string; message: string };
}

function send(reply: FastifyReply, status: number, code: string, message: string): void {
  const body: ErrorBody = { error: { code, message } };
  void reply.status(status).send(body);
}

export function errorHandler(err: unknown, req: FastifyRequest, reply: FastifyReply): void {
  if (err instanceof AppError) {
    return send(reply, err.statusCode, err.code, err.message);
  }
  const e = err as { statusCode?: number; code?: string; message?: string; validation?: unknown };
  if (err instanceof ZodError || e.validation) {
    return send(reply, 400, 'validation_error', e.message ?? 'Invalid request');
  }
  if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
    const code = e.code ? e.code.toLowerCase().replace(/^fst_err_/, '') : 'bad_request';
    return send(reply, e.statusCode, code, e.message ?? 'Bad request');
  }
  req.log.error({ err }, 'unhandled error');
  send(reply, 500, 'internal_error', 'Internal Server Error');
}

export function notFoundHandler(req: FastifyRequest, reply: FastifyReply): void {
  send(reply, 404, 'not_found', `Route ${req.method} ${req.url.split('?')[0]} not found`);
}
