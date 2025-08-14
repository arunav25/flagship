import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { installShutdown } from '../src/shutdown.js';

function setup(close: () => Promise<void>) {
  const proc = new EventEmitter() as unknown as NodeJS.Process;
  const exit = vi.fn();
  const app = { close: vi.fn(close), log: { info: vi.fn(), error: vi.fn() } };
  installShutdown(app as never, proc, exit);
  return { proc, exit, app };
}
const tick = () => new Promise((r) => setImmediate(r));

describe('installShutdown', () => {
  it.each(['SIGTERM', 'SIGINT'])('closes once on %s and exits 0', async (sig) => {
    const { proc, exit, app } = setup(async () => {});
    proc.emit(sig);
    proc.emit('SIGTERM');
    await tick();
    expect(app.close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('forces exit 1 when close hangs', async () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const exit = vi.fn();
    const app = { close: vi.fn(() => new Promise<void>(() => {})), log: { info: vi.fn(), error: vi.fn() } };
    installShutdown(app as never, proc, exit, 10);
    proc.emit('SIGTERM');
    await new Promise((r) => setTimeout(r, 50));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits 1 when close fails', async () => {
    const { proc, exit } = setup(async () => {
      throw new Error('x');
    });
    proc.emit('SIGTERM');
    await tick();
    expect(exit).toHaveBeenCalledWith(1);
  });
});
