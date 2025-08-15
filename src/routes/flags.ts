import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { serveSchema, serveVariantProblems } from '../rollout.js';
import { ruleProblems, rulesSchema } from '../rules.js';
import { AppError, zodDetails, type ErrorDetail } from '../errors.js';
import { transaction } from '../store/db.js';
import {
  decodeCursor, pageQuery, listEvents, recordEvent, toPage, type AuditAction,
} from '../store/audit.js';
import {
  createFlag,
  getFlag,
  listFlags,
  setArchived,
  setEnabled,
  setKilled,
  updateFlag,
  type Flag,
  type FlagDefinition,
} from '../store/flags.js';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

const variants = z.array(z.strictObject({ key: z.string().min(1).max(64), value: z.json() })).min(1).max(50);
const fields = {
  name: z.string().min(1).max(200),
  description: z.string().max(2000),
  variants,
  defaultVariant: z.string(),
  offVariant: z.string(),
  tags: z.array(z.string().min(1).max(64)).max(20),
  fallthrough: serveSchema,
  rules: rulesSchema,
};

const createBody = z.strictObject({
  key: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/, 'must match ^[a-z0-9][a-z0-9_.-]{0,63}$'),
  type: z.enum(['boolean', 'string', 'number', 'json']),
  enabled: z.boolean().default(false),
  ...fields,
  description: fields.description.default(''),
  tags: fields.tags.default([]),
  variants: variants.optional(),
  defaultVariant: fields.defaultVariant.optional(),
  offVariant: fields.offVariant.optional(),
  fallthrough: serveSchema.optional(),
  rules: rulesSchema.default([]),
});

const patchBody = z.strictObject({
  version: z.number().int().positive(),
  ...z.object(fields).partial().shape,
});

const killBody = z.strictObject({ reason: z.string().trim().min(3).max(500) });

const listQuery = z.object({
  tag: z.string().min(1).optional(),
  enabled: bool.optional(),
  includeArchived: bool.default(false),
  limit: z
    .string()
    .regex(/^\d+$/, 'must be an integer')
    .transform(Number)
    .pipe(z.number().int().min(1).max(200))
    .default(50),
  cursor: z.string().max(256).optional(),
});

const valueChecks = {
  boolean: z.boolean(),
  string: z.string(),
  number: z.number().finite(),
  json: z.json(),
};

/** Checks cross-field rules on a complete definition. */
function validateDefinition(d: FlagDefinition): ErrorDetail[] {
  const out: ErrorDetail[] = [];
  const seen = new Set<string>();
  d.variants.forEach((v, i) => {
    if (seen.has(v.key)) out.push({ path: `variants.${i}.key`, message: 'Variant keys must be unique' });
    seen.add(v.key);
    if (!valueChecks[d.type].safeParse(v.value).success) {
      out.push({ path: `variants.${i}.value`, message: `Value must be of type ${d.type}` });
    }
  });
  for (const f of ['defaultVariant', 'offVariant'] as const) {
    if (!seen.has(d[f])) out.push({ path: f, message: 'Must be the key of an existing variant' });
  }
  if (d.fallthrough) out.push(...serveVariantProblems(d.fallthrough, seen, 'fallthrough'));
  out.push(...ruleProblems(d.rules ?? [], seen));
  if (new Set(d.tags).size !== d.tags.length) out.push({ path: 'tags', message: 'Tags must be unique' });
  return out;
}

function invalid(details: ErrorDetail[]): AppError {
  return new AppError(400, 'validation_error', 'Invalid request', details);
}

function parse<T extends z.ZodType>(schema: T, input: unknown, root: string): z.output<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw invalid(zodDetails(r.error, root));
  return r.data;
}

/** Stored form: a fallthrough that serves `defaultVariant` is left unset so it follows it. */
function toStored(d: FlagDefinition): FlagDefinition {
  const { fallthrough, rules, ...rest } = d;
  const serves = fallthrough && 'variant' in fallthrough && fallthrough.variant === d.defaultVariant;
  return {
    ...rest,
    ...(fallthrough && !serves && { fallthrough }),
    ...(rules && rules.length > 0 && { rules }),
  };
}

const definitionOf = ({ name, description, type, variants, defaultVariant, offVariant, tags, fallthrough, rules }: Flag): FlagDefinition =>
  toStored({ name, description, type, variants, defaultVariant, offVariant, tags, fallthrough, rules });

export default async function flagRoutes(app: FastifyInstance): Promise<void> {
  const notFound = (key: string) => new AppError(404, 'not_found', `Flag "${key}" not found`);
  /**
   * Runs a mutation and its audit event in one transaction. An error rolls both back. The event is
   * written only when the flag is new or its version changed, so no-ops leave no trace.
   */
  const audited = (req: FastifyRequest, action: AuditAction, key: string, reason: string | null, body: () => Flag): Flag => {
    const now = new Date();
    const flag = transaction(app.db, () => {
      const before = getFlag(app.db, key) ?? null;
      const after = body();
      if (before === null || after.version !== before.version) {
        recordEvent(app.db, { action, actor: req.actor, reason, before, after, now });
      }
      return after;
    });
    // Refresh before the response is sent. A failed transaction throws above and leaves the cache alone.
    app.flagCache.refresh(key);
    return flag;
  };
  const need = (key: string): Flag => getFlag(app.db, key) ?? ((): never => { throw notFound(key); })();

  app.post('/', async (req, reply) => {
    const b = parse(createBody, req.body, 'body');
    let { variants: vs, defaultVariant, offVariant } = b;
    if (b.type === 'boolean' && vs === undefined) {
      vs = [{ key: 'on', value: true }, { key: 'off', value: false }];
      defaultVariant ??= 'on';
      offVariant ??= 'off';
    }
    const missing = (['variants', 'defaultVariant', 'offVariant'] as const)
      .filter((f) => ({ variants: vs, defaultVariant, offVariant })[f] === undefined)
      .map((path) => ({ path, message: 'Required' }));
    if (missing.length || !vs || !defaultVariant || !offVariant) throw invalid(missing);
    const def: FlagDefinition = {
      name: b.name, description: b.description, type: b.type,
      variants: vs, defaultVariant, offVariant, tags: b.tags, fallthrough: b.fallthrough, rules: b.rules,
    };
    const problems = validateDefinition(def);
    if (problems.length) throw invalid(problems);
    const created = audited(req, 'create', b.key, null, () =>
      createFlag(app.db, { key: b.key, enabled: b.enabled, ...toStored(def) }, new Date()));
    return reply.status(201).send(created);
  });

  app.get('/', async (req) => {
    const q = parse(listQuery, req.query, 'query');
    let after: string | undefined;
    if (q.cursor !== undefined) {
      if (!/^[A-Za-z0-9_-]+$/.test(q.cursor)) throw invalid([{ path: 'cursor', message: 'Invalid cursor' }]);
      after = Buffer.from(q.cursor, 'base64url').toString('utf8');
    }
    const rows = listFlags(app.db, {
      tag: q.tag, enabled: q.enabled, includeArchived: q.includeArchived, limit: q.limit + 1, after,
    });
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    const nextCursor = rows.length > q.limit && last ? Buffer.from(last.key).toString('base64url') : null;
    return { items, nextCursor };
  });

  app.get<{ Params: { key: string } }>('/:key', async (req) => need(req.params.key));

  app.get<{ Params: { key: string } }>('/:key/history', async (req) => {
    const r = pageQuery.safeParse(req.query ?? {});
    if (!r.success) throw invalid(zodDetails(r.error, 'query'));
    const { limit, cursor } = r.data;
    const before = cursor === undefined ? undefined : decodeCursor(cursor);
    const rows = listEvents(app.db, { flagKey: req.params.key }, limit + 1, before);
    if (rows.length === 0 && !getFlag(app.db, req.params.key)) throw notFound(req.params.key);
    return toPage(rows, limit);
  });

  app.patch<{ Params: { key: string } }>('/:key', async (req) => {
    const { version, ...changes } = parse(patchBody, req.body, 'body');
    if (Object.keys(changes).length === 0) throw invalid([{ path: 'body', message: 'No editable field given' }]);
    return audited(req, 'update', req.params.key, null, () => patch(req.params.key, version, changes));
  });

  const patch = (key: string, version: number, changes: Partial<FlagDefinition>): Flag => {
    // Read, merge, validate and write run with no await between them.
    const current = need(key);
    const merged: FlagDefinition = { ...definitionOf(current), ...changes };
    const stored = toStored(merged);
    const problems = validateDefinition(merged);
    if (problems.length) throw invalid(problems);
    if (current.archived) throw new AppError(409, 'archived', 'Flag is archived; restore it first');
    if (current.version !== version) throw new AppError(409, 'conflict', 'Version does not match');
    if (JSON.stringify(stored) === JSON.stringify(definitionOf(current))) return current;
    // The guarded UPDATE (WHERE version = ?) is what rejects stale writers.
    if (!updateFlag(app.db, current.key, version, stored, new Date())) {
      throw new AppError(409, 'conflict', 'Version does not match');
    }
    return need(current.key);
  };

  app.delete<{ Params: { key: string } }>('/:key', async (req) => {
    const key = req.params.key;
    return audited(req, 'archive', key, null, () => setArchived(app.db, key, true, new Date()) ?? need(key));
  });

  app.post<{ Params: { key: string } }>('/:key/restore', async (req) => {
    const key = req.params.key;
    return audited(req, 'restore', key, null, () => setArchived(app.db, key, false, new Date()) ?? need(key));
  });

  /** 404 for a missing key, then 409 for an archived one, then the guarded write. */
  const lifecycle = (req: FastifyRequest, action: AuditAction, key: string, reason: string | null, apply: (now: Date) => Flag | undefined): Flag => {
    return audited(req, action, key, reason, () => {
      if (need(key).archived) throw new AppError(409, 'archived', 'Flag is archived; restore it first');
      return apply(new Date()) ?? need(key);
    });
  };

  app.post<{ Params: { key: string } }>('/:key/kill', async (req) => {
    need(req.params.key);
    const { reason } = parse(killBody, req.body, 'body');
    return lifecycle(req, 'kill', req.params.key, reason, (now) => setKilled(app.db, req.params.key, { reason, by: req.actor }, now));
  });

  app.post<{ Params: { key: string } }>('/:key/revive', async (req) =>
    lifecycle(req, 'revive', req.params.key, null, (now) => setKilled(app.db, req.params.key, null, now)));

  app.post<{ Params: { key: string } }>('/:key/enable', async (req) =>
    lifecycle(req, 'enable', req.params.key, null, (now) => setEnabled(app.db, req.params.key, true, now)));

  app.post<{ Params: { key: string } }>('/:key/disable', async (req) =>
    lifecycle(req, 'disable', req.params.key, null, (now) => setEnabled(app.db, req.params.key, false, now)));
}
