import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, zodDetails } from '../errors.js';
import { evaluate, type Evaluation } from '../evaluator.js';
import type { Context } from '../rules.js';
import type { Flag } from '../store/flags.js';

const scalar = z.union([z.string().max(1024), z.number().finite(), z.boolean()]);
const contextSchema = z
  .object({ key: z.string().min(1).max(256) })
  .catchall(z.union([scalar, z.array(scalar).max(50)]))
  .superRefine((c, ctx) => {
    const names = Object.keys(c);
    if (names.length > 64) ctx.addIssue({ code: 'custom', message: 'At most 64 attributes' });
    for (const n of names) {
      if (n.length > 128 || n === '__proto__') {
        ctx.addIssue({ code: 'custom', path: [n], message: 'Invalid attribute name' });
      }
    }
  });
const trackQuery = z.object({ track: z.enum(['true', 'false']).optional() });
const flagKey = z.string().min(1).max(64);
const single = z.strictObject({ flagKey, context: contextSchema });
const batch = z.strictObject({ context: contextSchema, flagKeys: z.array(flagKey).max(200).optional() });

type BatchItem = Evaluation | { flagKey: string; variant: null; value: null; reason: 'NOT_FOUND' };

function parse<T extends z.ZodType>(schema: T, input: unknown, where: 'body' | 'query' = 'body'): z.output<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw new AppError(400, 'validation_error', 'Invalid request', zodDetails(r.error, where));
  return r.data;
}

export default async function evaluateRoutes(app: FastifyInstance): Promise<void> {
  const warned = new Set<string>();

  /** True when `?track=true`. Rejects other values before any evaluation. */
  const tracking = (query: unknown): boolean => parse(trackQuery, query, 'query').track === 'true';

  /** Evaluates and, when tracking, records the exposure. Recording never throws into the route. */
  const run = (flag: Flag, ctx: Context, warnOnce: ReturnType<typeof warn>, track: boolean): Evaluation => {
    const exposure: { unit?: string; skip?: boolean } = {};
    const result = evaluate(flag, ctx, warnOnce, track ? exposure : undefined);
    if (track && !exposure.skip && exposure.unit !== undefined) {
      try {
        app.exposures.record(result, exposure.unit);
      } catch (err) {
        app.log.error({ err }, 'exposure record failed');
      }
    }
    return result;
  };

  app.post('/', async (req) => {
    const track = tracking(req.query);
    const b = parse(single, req.body);
    const flag = app.flagCache.get(b.flagKey);
    if (!flag) throw new AppError(404, 'not_found', `Flag "${b.flagKey}" not found`);
    return run(flag, b.context as Context, warn(req.log), track);
  });

  app.post('/batch', async (req) => {
    const track = tracking(req.query);
    const b = parse(batch, req.body);
    const warnOnce = warn(req.log);
    const ctx = b.context as Context;
    const flags =
      b.flagKeys === undefined
        ? app.flagCache.all().map((f) => ({ key: f.key, flag: f }))
        : [...new Set(b.flagKeys)].map((key) => ({ key, flag: app.flagCache.get(key) }));
    const items: BatchItem[] = flags.map(({ key, flag }) =>
      flag ? run(flag, ctx, warnOnce, track) : { flagKey: key, variant: null, value: null, reason: 'NOT_FOUND' },
    );
    return { items };
  });

  /** Logs the flag key and attribute name only, never the unit. */
  function warn(log: FastifyInstance['log']) {
    return (key: string, attribute: string): void => {
      if (warned.has(key)) return;
      warned.add(key);
      log.warn({ flagKey: key, attribute }, 'bucketBy attribute missing; serving first variant');
    };
  }
}
