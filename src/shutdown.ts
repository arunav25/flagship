import type { FastifyInstance } from 'fastify';

export function installShutdown(
  app: Pick<FastifyInstance, 'close' | 'log'>,
  proc: NodeJS.Process = process,
  exit: (code: number) => void = (code) => process.exit(code),
  forceExitMs = 10_000,
): void {
  let closing = false;
  const handler = (signal: string): void => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    setTimeout(() => {
      app.log.error('shutdown timed out, forcing exit');
      exit(1);
    }, forceExitMs).unref();
    app.close().then(
      () => exit(0),
      (err: unknown) => {
        app.log.error({ err }, 'error during shutdown');
        exit(1);
      },
    );
  };
  proc.on('SIGTERM', () => handler('SIGTERM'));
  proc.on('SIGINT', () => handler('SIGINT'));
}
