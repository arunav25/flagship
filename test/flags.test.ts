import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const KEY = 'test-key-123456';
const auth = { authorization: `Bearer ${KEY}` };
let app: Awaited<ReturnType<typeof buildApp>>;
afterEach(async () => {
  await app.close();
});

const make = (env: Record<string, string> = {}) =>
  buildApp(loadConfig({ FLAGSHIP_DB_PATH: ':memory:', LOG_LEVEL: 'silent', FLAGSHIP_API_KEYS: KEY, ...env }));
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1/flags${url}`, headers: auth, payload });
const create = (key: string, extra: object = {}) =>
  call('POST', '', { key, name: key, type: 'boolean', ...extra });

describe('flags API', () => {
  it('returns 401 on every route without a valid key', async () => {
    app = await make();
    const routes: [string, string][] = [
      ['POST', ''], ['GET', ''], ['GET', '/a'], ['PATCH', '/a'], ['DELETE', '/a'], ['POST', '/a/restore'],
    ];
    for (const [method, url] of routes) {
      for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: KEY }]) {
        const res = await app.inject({ method: method as 'GET', url: `/api/v1/flags${url}`, headers, payload: {} });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
        expect(res.headers['www-authenticate']).toBe('Bearer');
      }
    }
    expect((await app.inject('/health')).statusCode).toBe(200);
  });

  it('returns 401 for any key when none is configured', async () => {
    app = await make({ FLAGSHIP_API_KEYS: '' });
    expect((await call('GET', '')).statusCode).toBe(401);
  });

  it('creates a boolean flag with default variants', async () => {
    app = await make();
    const res = await create('new.flag');
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      key: 'new.flag', version: 1, enabled: false, archived: false, defaultVariant: 'on', offVariant: 'off',
      variants: [{ key: 'on', value: true }, { key: 'off', value: false }],
    });
    expect((await call('GET', '/new.flag')).json().key).toBe('new.flag');
  });

  it('rejects a duplicate key with 409', async () => {
    app = await make();
    await create('dup');
    expect((await create('dup')).statusCode).toBe(409);
  });

  it.each([
    ['bad key', { key: 'Bad Key' }, 'key'],
    ['duplicate variants', { type: 'string', variants: [{ key: 'a', value: 'x' }, { key: 'a', value: 'y' }], defaultVariant: 'a', offVariant: 'a' }, 'variants.1.key'],
    ['missing default variant', { type: 'string', variants: [{ key: 'a', value: 'x' }], defaultVariant: 'zz', offVariant: 'a' }, 'defaultVariant'],
    ['value type mismatch', { type: 'number', variants: [{ key: 'a', value: 'x' }], defaultVariant: 'a', offVariant: 'a' }, 'variants.0.value'],
  ])('rejects invalid body: %s', async (_name, body, path) => {
    app = await make();
    const res = await call('POST', '', { key: 'k', name: 'k', type: 'boolean', ...body });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    expect(res.json().error.details).toEqual([{ path, message: expect.any(String) }]);
  });

  it('returns 404 for unknown flags', async () => {
    app = await make();
    for (const [m, u, p] of [['GET', '/x'], ['PATCH', '/x', { version: 1, name: 'n' }], ['DELETE', '/x'], ['POST', '/x/restore']] as const) {
      expect((await call(m, u, p)).statusCode, `${m} ${u}`).toBe(404);
    }
  });

  it('updates with a version and rejects stale versions', async () => {
    app = await make();
    await create('v');
    const ok = await call('PATCH', '/v', { version: 1, name: 'Renamed' });
    expect(ok.json()).toMatchObject({ name: 'Renamed', version: 2 });
    // The stale write must fail in the guarded UPDATE and leave the flag unchanged.
    const stale = await call('PATCH', '/v', { version: 1, name: 'Other' });
    expect(stale.statusCode).toBe(409);
    expect((await call('GET', '/v')).json()).toEqual(ok.json());
    const noop = await call('PATCH', '/v', { version: 2, name: 'Renamed' });
    expect(noop.json()).toEqual(ok.json());
    for (const extra of [{ key: 'z' }, { type: 'string' }, { enabled: true }]) {
      expect((await call('PATCH', '/v', { version: 2, ...extra })).statusCode).toBe(400);
    }
  });

  it('archives and restores', async () => {
    app = await make();
    await create('arch');
    const gone = await call('DELETE', '/arch');
    expect(gone.json()).toMatchObject({ archived: true, version: 2 });
    expect((await call('GET', '')).json().items).toEqual([]);
    expect((await call('GET', '?includeArchived=true')).json().items).toHaveLength(1);
    expect((await call('PATCH', '/arch', { version: 2, name: 'n' })).statusCode).toBe(409);
    const back = await call('POST', '/arch/restore');
    expect(back.json()).toMatchObject({ archived: false, archivedAt: null, version: 3 });
    expect((await call('PATCH', '/arch', { version: 3, name: 'n' })).statusCode).toBe(200);
  });

  it('pages and filters the list', async () => {
    app = await make();
    for (const k of ['a', 'b', 'c', 'd', 'e']) {
      await create(k, { tags: k === 'b' || k === 'd' ? ['x'] : [], enabled: k === 'c' });
    }
    const seen: string[] = [];
    let cursor = '';
    for (;;) {
      const body = (await call('GET', `?limit=2${cursor}`)).json();
      seen.push(...body.items.map((f: { key: string }) => f.key));
      if (!body.nextCursor) break;
      cursor = `&cursor=${body.nextCursor}`;
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect((await call('GET', '?tag=x')).json().items.map((f: { key: string }) => f.key)).toEqual(['b', 'd']);
    expect((await call('GET', '?enabled=true')).json().items.map((f: { key: string }) => f.key)).toEqual(['c']);
    expect((await call('GET', '?limit=0')).statusCode).toBe(400);
  });

  it('never logs or returns the API key and logs no error for 4xx', async () => {
    const lines: string[] = [];
    const config = loadConfig({ FLAGSHIP_DB_PATH: ':memory:', LOG_LEVEL: 'info', FLAGSHIP_API_KEYS: KEY });
    // buildApp owns the pino logger, which writes to stdout, so capture that.
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (lines.push(String(c)), true)) as typeof process.stdout.write;
    try {
      app = await buildApp(config);
      const bodies = [
        (await app.inject({ url: '/api/v1/flags', headers: { authorization: `Bearer ${KEY}x` } })).body,
        (await call('GET', '/missing')).body,
        (await call('POST', '', {})).body,
        (await create('leak')).body,
        (await call('GET', '/leak/history')).body,
        (await app.inject({ url: '/api/v1/audit', headers: auth })).body,
      ];
      expect(bodies.join('')).not.toContain(KEY);
    } finally {
      process.stdout.write = write;
    }
    const all = lines.join('');
    expect(all).toContain('"req"');
    expect(all).not.toContain(KEY);
    for (const l of all.split('\n').filter(Boolean)) expect(JSON.parse(l).level).toBeLessThan(50);
  });

  const rollout = (weights: object[], extra: object = {}) => ({ rollout: { salt: 's', weights, ...extra } });
  const w = (variant: string, weight: number) => ({ variant, weight });

  it.each([
    ['sum not 100', rollout([w('on', 30), w('off', 60)]), 'fallthrough.rollout.weights'],
    ['unknown variant', rollout([w('on', 30), w('nope', 70)]), 'fallthrough.rollout.weights.1.variant'],
    ['3 decimals', rollout([w('on', 33.333), w('off', 66.67)]), 'fallthrough.rollout.weights.0.weight'],
    ['duplicate variant', rollout([w('on', 50), w('on', 50)]), 'fallthrough.rollout.weights.1.variant'],
  ])('rejects invalid fallthrough: %s', async (_name, fallthrough, path) => {
    app = await make();
    await create('ft');
    const res = await call('PATCH', '/ft', { version: 1, fallthrough });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([{ path, message: expect.any(String) }]);
    expect((await create('ft2', { fallthrough })).statusCode).toBe(400);
  });

  it('round-trips a rollout fallthrough and ignores an unchanged PATCH', async () => {
    app = await make();
    const fallthrough = rollout([w('on', 33.33), w('off', 66.67)], { bucketBy: 'plan' });
    const created = await create('ro', { fallthrough });
    expect(created.statusCode).toBe(201);
    expect((await call('GET', '/ro')).json().fallthrough).toEqual(fallthrough);
    const same = await call('PATCH', '/ro', { version: 1, fallthrough });
    expect(same.json().version).toBe(1);
  });

  it('serves defaultVariant when unset and follows a default change', async () => {
    app = await make();
    await create('fd');
    expect((await call('GET', '/fd')).json().fallthrough).toEqual({ variant: 'on' });
    const res = await call('PATCH', '/fd', { version: 1, defaultVariant: 'off' });
    expect(res.json().fallthrough).toEqual({ variant: 'off' });
  });

  describe('targeting rules', () => {
    const cond = (operator: string, values?: unknown[]) => ({ attribute: 'a', operator, values });
    const rule = (c: object, extra: object = {}) => ({ conditions: [c], serve: { variant: 'on' }, ...extra });

    it('stores rules in order, fills ids, and reads old flags as having none', async () => {
      app = await make();
      const res = await create('r', { rules: [rule(cond('eq', ['x'])), rule(cond('exists'), { id: 'mine' })] });
      expect(res.statusCode).toBe(201);
      const rules = res.json().rules;
      expect(rules.map((r: { id: string }) => r.id)).toEqual([expect.any(String), 'mine']);
      expect(rules[1].conditions[0].values).toEqual([]);
      expect((await call('GET', '/r')).json().rules).toEqual(rules);
      expect((await create('plain')).json().rules).toEqual([]);
    });

    it.each([
      ['an invalid regex', cond('matches', ['(']), 'values.0'],
      ['an over-long regex', cond('matches', ['a'.repeat(201)]), 'values.0'],
      ['a string for a number operator', cond('gt', ['5']), 'values.0'],
      ['values on exists', cond('exists', ['x']), 'values'],
      ['a bad version', cond('semverGt', ['abc']), 'values.0'],
    ])('rejects %s with 400 on create and update', async (_name, c, path) => {
      app = await make();
      const bad = await create('bad', { rules: [rule(c)] });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('validation_error');
      expect(bad.json().error.details[0].path).toBe(`rules.0.conditions.0.${path}`);
      await create('ok');
      expect((await call('PATCH', '/ok', { version: 1, rules: [rule(c)] })).statusCode).toBe(400);
    });

    it('rejects empty conditions, duplicate ids and unknown variants', async () => {
      app = await make();
      const r = (x: object) => create('x', { rules: x });
      expect((await r([{ conditions: [], serve: { variant: 'on' } }])).statusCode).toBe(400);
      expect((await r([rule(cond('exists'), { id: 'd' }), rule(cond('exists'), { id: 'd' })])).statusCode).toBe(400);
      expect((await r([rule(cond('exists'), { serve: { variant: 'nope' } })])).statusCode).toBe(400);
    });

    it('keeps the version when the same rules are sent again', async () => {
      app = await make();
      const rules = (await create('r', { rules: [rule(cond('eq', ['x']))] })).json().rules;
      const same = await call('PATCH', '/r', { version: 1, rules });
      expect(same.json().version).toBe(1);
      const changed = await call('PATCH', '/r', { version: 1, rules: [] });
      expect(changed.json()).toMatchObject({ version: 2, rules: [] });
    });
  });

  describe('kill switch and enable/disable', () => {
    const kill = (k: string, payload?: object, actor?: string) =>
      app.inject({ method: 'POST', url: `/api/v1/flags/${k}/kill`, headers: { ...auth, ...(actor && { 'x-actor': actor }) }, payload });

    it.each([
      ['missing', undefined],
      ['empty', { reason: '' }],
      ['too short', { reason: 'ab' }],
      ['too long', { reason: 'x'.repeat(501) }],
    ])('rejects a %s reason with 400', async (_n, body) => {
      app = await make();
      await create('k');
      const res = await kill('k', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
      expect((await call('GET', '/k')).json()).toMatchObject({ killed: false, version: 1 });
    });

    it('kills and revives once, and repeats change nothing', async () => {
      app = await make();
      await create('k', { enabled: true });
      const first = (await kill('k', { reason: 'bad deploy' }, 'alice')).json();
      expect(first).toMatchObject({ killed: true, killedReason: 'bad deploy', killedBy: 'alice', version: 2, enabled: true });
      expect(new Date(first.killedAt).toISOString()).toBe(first.killedAt);
      expect((await kill('k', { reason: 'other' }, 'bob')).json()).toEqual(first);
      expect((await kill('k', {})).statusCode).toBe(400);
      const revived = (await call('POST', '/k/revive')).json();
      expect(revived).toMatchObject({ killed: false, killedReason: null, killedAt: null, killedBy: null, version: 3 });
      expect((await call('POST', '/k/revive')).json()).toEqual(revived);
      expect((await kill('k', { reason: 'x'.repeat(500) })).json()).toMatchObject({ killedBy: 'api-key', version: 4 });
    });

    it('enables and disables with one version bump each', async () => {
      app = await make();
      await create('e');
      expect((await call('POST', '/e/disable')).json().version).toBe(1);
      expect((await call('POST', '/e/enable')).json()).toMatchObject({ enabled: true, version: 2 });
      expect((await call('POST', '/e/enable')).json().version).toBe(2);
      expect((await call('POST', '/e/disable')).json()).toMatchObject({ enabled: false, version: 3 });
    });

    it('returns 404 for an unknown key and 409 on an archived flag', async () => {
      app = await make();
      await create('a');
      await call('DELETE', '/a');
      for (const action of ['kill', 'revive', 'enable', 'disable']) {
        const body = action === 'kill' ? { reason: 'because' } : undefined;
        expect((await call('POST', `/a/${action}`, body)).statusCode, action).toBe(409);
        expect((await call('POST', `/nope/${action}`, body)).statusCode, action).toBe(404);
      }
    });

    it('keeps kill state after the database is reopened', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'flagship-'));
      try {
        app = await make({ FLAGSHIP_DB_PATH: join(dir, 'f.db') });
        await create('p');
        const killed = (await kill('p', { reason: 'persist me' }, 'alice')).json();
        await app.close();
        app = await make({ FLAGSHIP_DB_PATH: join(dir, 'f.db') });
        expect((await call('GET', '/p')).json()).toEqual(killed);
      } finally {
        await app.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
