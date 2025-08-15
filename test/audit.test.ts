import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const KEY = 'test-key-123456';
let app: Awaited<ReturnType<typeof buildApp>>;
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

const make = async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  app = await buildApp(loadConfig({ FLAGSHIP_DB_PATH: ':memory:', LOG_LEVEL: 'silent', FLAGSHIP_API_KEYS: KEY }));
};
const send = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, actor?: string) =>
  app.inject({
    method, url: `/api/v1${url}`, payload,
    headers: { authorization: `Bearer ${KEY}`, ...(actor && { 'x-actor': actor }) },
  });
const create = (key: string, extra: object = {}) =>
  send('POST', '/flags', { key, name: key, type: 'boolean', ...extra }, 'alice');
const events = async (url = '/flags/f/history') => (await send('GET', url)).json().items;
const tick = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('audit history', () => {
  // Each row seeds the state it needs, performs the action, and returns the expected diff keys.
  it.each([
    ['create', async () => create('f'), ['key', 'name', 'enabled'], null],
    ['update', async () => { await create('f'); return send('PATCH', '/flags/f', { version: 1, name: 'new' }, 'alice'); }, ['name'], null],
    ['archive', async () => { await create('f'); return send('DELETE', '/flags/f', undefined, 'alice'); }, ['archived', 'archivedAt'], null],
    ['restore', async () => { await create('f'); await send('DELETE', '/flags/f'); return send('POST', '/flags/f/restore', undefined, 'alice'); }, ['archived', 'archivedAt'], null],
    ['enable', async () => { await create('f'); return send('POST', '/flags/f/enable', undefined, 'alice'); }, ['enabled'], null],
    ['disable', async () => { await create('f', { enabled: true }); return send('POST', '/flags/f/disable', undefined, 'alice'); }, ['enabled'], null],
    ['kill', async () => { await create('f'); return send('POST', '/flags/f/kill', { reason: 'bad deploy' }, 'alice'); }, ['killed', 'killedReason', 'killedAt', 'killedBy'], 'bad deploy'],
    ['revive', async () => { await create('f'); await send('POST', '/flags/f/kill', { reason: 'bad deploy' }); return send('POST', '/flags/f/revive', undefined, 'alice'); }, ['killed', 'killedReason', 'killedAt', 'killedBy'], null],
  ] as const)('records one %s event', async (action, run, diffKeys, reason) => {
    await make();
    const res = await run();
    expect(res.statusCode, 'mutation status').toBeLessThan(300);
    const [latest] = (await events()) as {
      action: string; actor: string; reason: string | null; version: number; createdAt: string;
      before: { version: number } | null; after: { version: number }; diff: Record<string, unknown>;
    }[];
    expect(latest?.action, 'latest action').toBe(action);
    expect(latest).toMatchObject({ actor: 'alice', reason, version: res.json().version, createdAt: '2026-01-01T00:00:00.000Z' });
    expect(latest?.after, 'after snapshot').toEqual(res.json());
    expect(latest?.before?.version ?? null, 'before snapshot').toBe(action === 'create' ? null : res.json().version - 1);
    expect(Object.keys(latest?.diff ?? {}), 'diff keys').toEqual(expect.arrayContaining([...diffKeys]));
    if (action !== 'create') expect(Object.keys(latest?.diff ?? {}).sort(), 'compact diff').toEqual([...diffKeys].sort());
  });

  it('writes no event for no-ops, rejected requests or a failed insert', async () => {
    await make();
    await create('f', { enabled: true });
    const count = async () => (await events()).length;
    const calls: [string, 'POST' | 'PATCH' | 'DELETE', object | undefined][] = [
      ['/flags/f/enable', 'POST', undefined],
      ['/flags/f/revive', 'POST', undefined],
      ['/flags/f/restore', 'POST', undefined],
      ['/flags/f', 'PATCH', { version: 1, name: 'f' }],
      ['/flags/f', 'PATCH', { version: 9, name: 'x' }],
      ['/flags/f', 'PATCH', { version: 1, name: '' }],
      ['/flags/f/kill', 'POST', { reason: 'ab' }],
      ['/flags/nope/enable', 'POST', undefined],
      ['/flags', 'POST', { key: 'f', name: 'dup', type: 'boolean' }],
    ];
    for (const [url, method, body] of calls) await send(method, url, body);
    expect(await count(), 'after no-ops and rejects').toBe(1);
    await send('DELETE', '/flags/f');
    await send('DELETE', '/flags/f');
    await send('POST', '/flags/f/enable');
    expect(await count(), 'archive once, 409 on archived').toBe(2);

    await send('POST', '/flags/f/restore');
    app.db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const before = (await send('GET', '/flags/f')).json();
    for (const [url, method, body] of [
      ['/flags/f/disable', 'POST', undefined],
      ['/flags/f', 'DELETE', undefined],
      ['/flags', 'POST', { key: 'g', name: 'g', type: 'boolean' }],
    ] as const) {
      expect((await send(method, url, body)).statusCode, `${method} ${url}`).toBe(500);
    }
    expect((await send('GET', '/flags/f')).json(), 'flag unchanged').toEqual(before);
    expect((await send('GET', '/flags/g')).statusCode, 'flag not created').toBe(404);
  });

  it('pages history newest first and filters the audit feed', async () => {
    await make();
    await create('f');
    await create('g');
    for (let i = 0; i < 4; i++) {
      tick(1000);
      await send('POST', `/flags/f/${i % 2 ? 'disable' : 'enable'}`, undefined, i < 2 ? 'bob' : 'alice');
    }
    const seen: number[] = [];
    let cursor = '';
    for (let page = 0; page < 3; page++) {
      const body = (await send('GET', `/flags/f/history?limit=2${cursor}`)).json();
      seen.push(...body.items.map((e: { id: number }) => e.id));
      if (!body.nextCursor) break;
      cursor = `&cursor=${body.nextCursor}`;
    }
    expect(seen.length, 'create plus 4 toggles').toBe(5);
    expect(new Set(seen).size, 'no duplicates').toBe(5);
    expect([...seen].sort((a, b) => b - a), 'newest first').toEqual(seen);

    const feed = async (q: string) => (await events(`/audit?${q}`)).map((e: { flagKey: string; action: string }) => `${e.flagKey}:${e.action}`);
    expect(await feed('actor=bob'), 'actor').toEqual(['f:disable', 'f:enable']);
    expect(await feed('action=create'), 'action').toEqual(['g:create', 'f:create']);
    expect(await feed('from=2026-01-01T00:00:02.000Z&to=2026-01-01T00:00:04.000Z'), 'range, to exclusive').toEqual(['f:enable', 'f:disable']);
    expect(await feed('actor=alice&action=enable&from=2026-01-01T00:00:00Z'), 'combined').toEqual(['f:enable']);
    for (const q of ['cursor=!!', 'cursor=YWJj', 'limit=0', 'action=bogus', 'from=yesterday', 'from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z']) {
      const res = await send('GET', `/audit?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect((await send('GET', '/flags/nope/history')).statusCode, 'unknown key').toBe(404);
  });

  it('is read-only and needs auth', async () => {
    await make();
    await create('f');
    for (const url of ['/audit', '/flags/f/history', '/audit/1']) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
        expect([404, 405], `${method} ${url}`).toContain((await send(method, url, {})).statusCode);
      }
    }
    expect((await app.inject('/api/v1/audit')).statusCode).toBe(401);
    expect((await app.inject('/api/v1/flags/f/history')).statusCode).toBe(401);
    expect(() => app.db.exec('UPDATE audit_events SET actor = 1')).toThrow(/append-only/);
    expect(() => app.db.exec('DELETE FROM audit_events')).toThrow(/append-only/);
  });
});
