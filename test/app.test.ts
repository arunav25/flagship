import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { AppError } from '../src/errors.js';
import pkg from '../package.json' with { type: 'json' };

const config = loadConfig({ FLAGSHIP_DB_PATH: ':memory:', LOG_LEVEL: 'silent' });
let app: Awaited<ReturnType<typeof buildApp>>;
afterEach(async () => {
  await app.close();
});

describe('app', () => {
  it('GET /health returns status and version without auth', async () => {
    app = await buildApp(config);
    const res = await app.inject('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', version: pkg.version });
  });

  it('returns the error shape for unknown routes', async () => {
    app = await buildApp(config);
    const res = await app.inject('/nope');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Route GET /nope not found' } });
  });

  it('hides internal error details on 500', async () => {
    app = await buildApp(config);
    app.get('/boom', async () => {
      throw new Error('secret detail');
    });
    const res = await app.inject('/boom');
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error', message: 'Internal Server Error' } });
  });

  it('maps AppError and validation errors', async () => {
    app = await buildApp(config);
    app.get('/teapot', async () => {
      throw new AppError(418, 'teapot', 'short and stout');
    });
    app.post('/v', { schema: { body: { type: 'object', required: ['x'] } } }, async () => ({}));
    expect((await app.inject('/teapot')).json()).toEqual({ error: { code: 'teapot', message: 'short and stout' } });
    const bad = await app.inject({ method: 'POST', url: '/v', payload: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('validation_error');
  });

  it('echoes a valid request id, replaces an invalid one, and generates one', async () => {
    app = await buildApp(config);
    const ok = await app.inject({ url: '/health', headers: { 'x-request-id': 'abc-123' } });
    expect(ok.headers['x-request-id']).toBe('abc-123');
    const bad = await app.inject({ url: '/health', headers: { 'x-request-id': 'bad id\u0000!' } });
    expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect((await app.inject('/health')).headers['x-request-id']).toBeTruthy();
  });

  it('closes the database on app close', async () => {
    app = await buildApp(config);
    const db = app.db;
    await app.close();
    expect(() => db.prepare('SELECT 1')).toThrow();
  });
});
