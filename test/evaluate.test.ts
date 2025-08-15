import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { evaluate } from '../src/evaluator.js';
import { pickVariant } from '../src/rollout.js';
import { FlagCache } from '../src/store/cache.js';
import type { Flag } from '../src/store/flags.js';

const KEY = 'test-key-123456';
const auth = { authorization: `Bearer ${KEY}` };
let app: Awaited<ReturnType<typeof buildApp>>;
afterEach(async () => {
  await app.close();
});

const make = (level = 'silent') =>
  buildApp(loadConfig({ FLAGSHIP_DB_PATH: ':memory:', LOG_LEVEL: level, FLAGSHIP_API_KEYS: KEY }));
const flags = (method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1/flags${url}`, headers: auth, payload });
const ev = (flagKey: string, context: object = { key: 'u1' }) =>
  app.inject({ method: 'POST', url: '/api/v1/evaluate', headers: auth, payload: { flagKey, context } });
const batch = (payload: object) =>
  app.inject({ method: 'POST', url: '/api/v1/evaluate/batch', headers: auth, payload });

const rule = { id: 'r1', conditions: [{ attribute: 'plan', operator: 'eq', values: ['pro'] }], serve: { variant: 'on' } };
const mk = (key: string, extra: object = {}) => flags('POST', '', { key, name: key, type: 'boolean', ...extra });
const half = (bucketBy?: string) => ({
  rollout: { salt: 's', ...(bucketBy && { bucketBy }), weights: [{ variant: 'off', weight: 50 }, { variant: 'on', weight: 50 }] },
});

describe('evaluate API', () => {
  it('walks the precedence: killed, disabled, rule, fallthrough', async () => {
    app = await make();
    await mk('f', { rules: [rule] });
    const pro = { key: 'u1', plan: 'pro' };
    await flags('POST', '/f/enable');
    await app.inject({ method: 'POST', url: '/api/v1/flags/f/kill', headers: auth, payload: { reason: 'incident' } });
    expect((await ev('f', pro)).json()).toEqual({ flagKey: 'f', variant: 'off', value: false, reason: 'KILLED', version: 3 });
    await flags('POST', '/f/revive');
    await flags('POST', '/f/disable');
    expect((await ev('f', pro)).json()).toMatchObject({ variant: 'off', reason: 'DISABLED' });
    await flags('POST', '/f/enable');
    expect((await ev('f', pro)).json()).toEqual({
      flagKey: 'f', variant: 'on', value: true, reason: 'RULE_MATCH', ruleId: 'r1', version: 6,
    });
    const res = (await ev('f', { key: 'u1', plan: 'free' })).json();
    expect(res).toEqual({ flagKey: 'f', variant: 'on', value: true, reason: 'FALLTHROUGH', version: 6 });
  });

  it('returns 404 for an unknown or archived flag', async () => {
    app = await make();
    await mk('gone');
    await flags('DELETE', '/gone');
    expect((await ev('nope')).statusCode).toBe(404);
    const res = await ev('gone');
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });

  it('batches all non-archived flags, or the listed keys with NOT_FOUND', async () => {
    app = await make();
    await mk('b');
    await mk('a');
    await mk('c');
    await flags('DELETE', '/c');
    const all = (await batch({ context: { key: 'u1' } })).json().items;
    expect(all.map((i: { flagKey: string }) => i.flagKey)).toEqual(['a', 'b']);
    const some = (await batch({ context: { key: 'u1' }, flagKeys: ['b', 'zzz', 'b', 'c'] })).json().items;
    expect(some).toEqual([
      expect.objectContaining({ flagKey: 'b', reason: 'DISABLED' }),
      { flagKey: 'zzz', variant: null, value: null, reason: 'NOT_FOUND' },
      { flagKey: 'c', variant: null, value: null, reason: 'NOT_FOUND' },
    ]);
  });

  it('sees a PATCH, enable, kill and archive on the next evaluate', async () => {
    app = await make();
    await mk('f', { type: 'string', variants: [{ key: 'a', value: 'x' }, { key: 'b', value: 'y' }], defaultVariant: 'a', offVariant: 'a' });
    await flags('POST', '/f/enable');
    expect((await ev('f')).json()).toMatchObject({ value: 'x', version: 2 });
    await flags('PATCH', '/f', { version: 2, defaultVariant: 'b' });
    expect((await ev('f')).json()).toMatchObject({ value: 'y', version: 3 });
    await flags('POST', '/f/disable');
    expect((await ev('f')).json()).toMatchObject({ reason: 'DISABLED', value: 'x' });
    await app.inject({ method: 'POST', url: '/api/v1/flags/f/kill', headers: auth, payload: { reason: 'oops' } });
    expect((await ev('f')).json().reason).toBe('KILLED');
    await flags('DELETE', '/f');
    expect((await ev('f')).statusCode).toBe(404);
    await flags('POST', '/f/restore');
    expect((await ev('f')).statusCode).toBe(200);
  });

  it('reads no database after the cache is warm', async () => {
    app = await make();
    await mk('f');
    const prepare = app.db.prepare.bind(app.db);
    let queries = 0;
    app.db.prepare = ((sql: string) => (queries++, prepare(sql))) as typeof app.db.prepare;
    await ev('f');
    await batch({ context: { key: 'u1' } });
    expect(queries).toBe(0);
  });

  it('warns once per flag for a missing bucketBy and logs no unit or key', async () => {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (lines.push(String(c)), true)) as typeof process.stdout.write;
    try {
      app = await make('info');
      await mk('f', { enabled: true, fallthrough: half('orgId') });
      const first = (await ev('f', { key: 'u1' })).json();
      await ev('f', { key: 'secret-unit-42' });
      expect(first).toMatchObject({ variant: 'off', reason: 'FALLTHROUGH' });
    } finally {
      process.stdout.write = write;
    }
    const all = lines.join('');
    expect(all.split('bucketBy attribute missing').length - 1).toBe(1);
    expect(all).not.toContain('secret-unit-42');
    expect(all).not.toContain(KEY);
  });

  it('buckets by the named attribute, or by key by default', async () => {
    app = await make();
    await mk('k', { enabled: true, fallthrough: half() });
    await mk('o', { enabled: true, fallthrough: half('orgId') });
    const flag = app.flagCache.get('k')!;
    for (const unit of ['u1', 'u2', 'u3']) {
      expect((await ev('k', { key: unit })).json().variant).toBe(pickVariant(flag.fallthrough, 'k', unit));
      const o = (await ev('o', { key: 'x', orgId: unit })).json().variant;
      expect(o).toBe(pickVariant(app.flagCache.get('o')!.fallthrough, 'o', unit));
    }
  });

  it('rejects a bad context with 400 details, and no key with 401', async () => {
    app = await make();
    await mk('f');
    const res = await ev('f', { plan: 'pro' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([{ path: 'context.key', message: expect.any(String) }]);
    expect((await batch({ context: { key: 1 } })).statusCode).toBe(400);
    const anon = await app.inject({ method: 'POST', url: '/api/v1/evaluate', payload: {} });
    expect(anon.statusCode).toBe(401);
  });

  it('evaluates a 10-rule flag 10k times with p99 under 2 ms', () => {
    const rules = Array.from({ length: 10 }, (_, i) => ({
      id: `r${i}`,
      conditions: [{ attribute: 'plan', operator: 'eq' as const, values: [i === 9 ? 'pro' : `p${i}`] }],
      serve: { rollout: { salt: 's', weights: [{ variant: 'on', weight: 50 }, { variant: 'off', weight: 50 }] } },
    }));
    const flag = {
      key: 'bench', enabled: true, killed: false, archived: false, version: 1, rules,
      variants: [{ key: 'on', value: true }, { key: 'off', value: false }],
      offVariant: 'off', defaultVariant: 'on', fallthrough: { variant: 'on' },
    } as unknown as Flag;
    const cache = new FlagCache([flag], () => undefined, () => undefined);
    const noop = () => undefined;
    const run = (i: number) => evaluate(cache.get('bench')!, { key: `u${i}`, plan: 'pro' }, noop);
    for (let i = 0; i < 500; i++) run(i);
    const times: number[] = [];
    for (let i = 0; i < 10_000; i++) {
      const t = performance.now();
      const r = run(i);
      times.push(performance.now() - t);
      expect(r.ruleId).toBe('r9');
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(0.99 * times.length)]!).toBeLessThan(2);
  });
});
