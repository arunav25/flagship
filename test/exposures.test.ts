import fs, { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const KEY = 'test-key-123456';
const auth = { authorization: `Bearer ${KEY}` };
let app: Awaited<ReturnType<typeof buildApp>>;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app.close().catch(() => {});
});

const make = async (dbPath = ':memory:', logLevel = 'silent') => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  app = await buildApp(loadConfig({ FLAGSHIP_DB_PATH: dbPath, LOG_LEVEL: logLevel, FLAGSHIP_API_KEYS: KEY }));
};
const send = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1${url}`, headers: auth, payload });
const half = (bucketBy?: string) => ({
  rollout: { salt: 's', ...(bucketBy && { bucketBy }), weights: [{ variant: 'off', weight: 50 }, { variant: 'on', weight: 50 }] },
});
const mk = async (key: string, fallthrough?: object) => {
  await send('POST', '/flags', { key, name: key, type: 'boolean', ...(fallthrough && { fallthrough }) });
  await send('POST', `/flags/${key}/enable`);
};
const track = (flagKey: string, context: object, query = 'track=true') =>
  send('POST', `/evaluate?${query}`, { flagKey, context });
const summary = async (key: string, query = '') => (await send('GET', `/flags/${key}/exposures${query}`)).json();
const rows = () => app.db.prepare('SELECT * FROM exposures ORDER BY id').all() as Record<string, unknown>[];
const hour = 3_600_000;

describe('exposures', () => {
  it('never stores, logs or returns the raw unit', async () => {
    const lines: string[] = [];
    const write = fs.write;
    vi.spyOn(fs, 'write').mockImplementation(((fd: number, data: unknown, ...rest: never[]) => {
      if (fd === 1) lines.push(String(data));
      return (write as (...a: unknown[]) => void)(fd, data, ...rest);
    }) as never);
    await make(':memory:', 'info');
    await mk('f', half());
    const res = await track('f', { key: 'user-secret-1' });
    await summary('f');
    app.exposures.flush();
    await new Promise((r) => setImmediate(r));
    const dump = JSON.stringify(rows()) + res.body + lines.join('');
    expect(lines.join('')).toContain('request completed');
    expect(dump).not.toContain('user-secret-1');
    expect(rows()[0]?.unit_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('dedupes within an hour, and records again after it or for another variant', async () => {
    await make();
    await mk('f', { variant: 'on' });
    await track('f', { key: 'u1' });
    vi.setSystemTime(Date.now() + hour - 1);
    await track('f', { key: 'u1' });
    expect((await summary('f')).total).toBe(1);
    vi.setSystemTime(Date.now() + 1);
    await track('f', { key: 'u1' });
    expect((await summary('f')).total).toBe(2);
    await send('POST', '/flags/f/disable'); // offVariant is served, so the variant differs
    await track('f', { key: 'u1' });
    expect((await summary('f')).total).toBe(3);
  });

  it('summarizes variants, reasons and unique units inside from (inclusive) and to (exclusive)', async () => {
    await make();
    await mk('f', half());
    for (let i = 0; i < 20; i++) await track('f', { key: `u${i}` });
    vi.setSystemTime(Date.now() + hour);
    await send('POST', '/flags/f/disable');
    await track('f', { key: 'late' });
    const all = await summary('f');
    expect(all).toMatchObject({ total: 21, uniqueUnits: 21, reasons: { FALLTHROUGH: 20, DISABLED: 1 } });
    expect(Object.values(all.variants as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(21);
    const cut = '2026-01-01T01:00:00.000Z';
    expect(await summary('f', `?to=${cut}`)).toMatchObject({ total: 20, reasons: { FALLTHROUGH: 20 } });
    expect(await summary('f', `?from=${cut}`)).toMatchObject({ total: 1, reasons: { DISABLED: 1 }, variants: { off: 1 } });
  });

  it('records only when track=true, skips NOT_FOUND, and tracks each found flag in a batch', async () => {
    await make();
    await mk('a');
    await mk('b');
    await track('a', { key: 'u1' }, '');
    await track('a', { key: 'u1' }, 'track=false');
    await track('nope', { key: 'u1' });
    expect(rows()).toHaveLength(0);
    const res = await send('POST', '/evaluate/batch?track=true', { context: { key: 'u1' }, flagKeys: ['a', 'b', 'nope'] });
    expect(res.json().items).toHaveLength(3);
    app.exposures.flush();
    expect(rows().map((r) => r.flag_key)).toEqual(['a', 'b']);
  });

  it('uses the bucketBy value for rollouts, the key otherwise, and skips an absent bucketBy', async () => {
    await make();
    await mk('r', half('org'));
    await mk('plain');
    await track('r', { key: 'u1', org: 'o1' });
    await track('r', { key: 'u1', org: 'o2' });
    await track('r', { key: 'u1' }); // bucketBy absent: not recorded
    await track('plain', { key: 'u1', org: 'o1' });
    await track('plain', { key: 'u1', org: 'o2' });
    app.exposures.flush();
    const r = rows();
    expect(r.filter((x) => x.flag_key === 'r')).toHaveLength(2);
    expect(r.filter((x) => x.flag_key === 'plain')).toHaveLength(1);
  });

  it('flushes at 500 events and on the 1 s timer', async () => {
    await make();
    await mk('f', half());
    const items = Array.from({ length: 499 }, (_, i) => ({ key: `u${i}` }));
    for (const context of items) await track('f', context);
    expect(rows()).toHaveLength(0);
    await track('f', { key: 'u499' });
    expect(rows()).toHaveLength(500);
    await track('f', { key: 'extra' });
    expect(rows()).toHaveLength(500);
    vi.advanceTimersByTime(1000);
    expect(rows()).toHaveLength(501);
  });

  it('flushes pending exposures on app.close()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'flagship-'));
    const path = join(dir, 'db.sqlite');
    await make(path);
    await mk('f', half());
    await track('f', { key: 'u1' });
    expect(readdirSync(dir).length).toBeGreaterThan(0);
    await app.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM exposures').get()).toEqual({ n: 1 });
    db.close();
    expect(readFileSync(path).includes('u1')).toBe(false);
  });

  it('validates track and the summary route, and requires auth', async () => {
    await make();
    await mk('f');
    expect((await track('f', { key: 'u1' }, 'track=yes')).json().error.details[0].path).toBe('track');
    expect((await send('GET', '/flags/f/exposures?from=nope')).statusCode).toBe(400);
    expect((await send('GET', '/flags/f/exposures?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z')).statusCode).toBe(400);
    expect((await send('GET', '/flags/missing/exposures')).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/flags/f/exposures' })).statusCode).toBe(401);
  });

  it('keeps evaluating when a flush fails, without logging the unit', async () => {
    const lines: string[] = [];
    await make(':memory:', 'error');
    app.log.error = ((...a: unknown[]) => lines.push(JSON.stringify(a, (_, v) => (v instanceof Error ? v.message : v)))) as never;
    await mk('f');
    app.db.exec('DROP TABLE exposures');
    const res = await track('f', { key: 'user-secret-2' });
    expect(res.statusCode).toBe(200);
    app.exposures.flush();
    expect(lines.join('')).toContain('exposure flush failed');
    expect(lines.join('')).not.toContain('user-secret-2');
  });
});
