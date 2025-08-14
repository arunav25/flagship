import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

const entry = new URL('../dist/server.js', import.meta.url).pathname;
const run = existsSync(entry) ? describe : describe.skip;

run('built server', () => {
  it('exits 1 naming PORT on invalid config', () => {
    const r = spawnSync(process.execPath, [entry], { env: { ...process.env, PORT: 'abc' }, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/PORT/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it('exits 1 naming PORT when it is out of range', () => {
    const r = spawnSync(process.execPath, [entry], { env: { ...process.env, PORT: '70000' }, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/PORT/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it('serves /health, logs JSON, and exits 0 on SIGTERM', async () => {
    const port = 39000 + Math.floor(Math.random() * 900);
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', FLAGSHIP_DB_PATH: ':memory:' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    try {
      let res: Response | undefined;
      for (let i = 0; i < 100 && !res; i++) {
        res = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
        if (!res) await new Promise((r) => setTimeout(r, 100));
      }
      expect(res?.status).toBe(200);
      expect(await res?.json()).toEqual({ status: 'ok', version: pkg.version });
    } finally {
      child.kill('SIGTERM');
    }
    expect(await exited).toBe(0);
    const first = out.trim().split('\n')[0] ?? '';
    expect(() => JSON.parse(first)).not.toThrow();
  }, 20000);
});
