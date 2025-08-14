import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ErrorDetail } from './errors.js';
import { serveSchema, serveVariantProblems, type Serve } from './rollout.js';

export type Operator =
  | 'eq' | 'neq' | 'in' | 'notIn'
  | 'contains' | 'startsWith' | 'endsWith' | 'matches'
  | 'gt' | 'gte' | 'lt' | 'lte'
  | 'semverGt' | 'semverLt'
  | 'exists' | 'notExists';

type Scalar = string | number | boolean;
export type Context = { key: string; [attribute: string]: Scalar | Scalar[] };

export interface Condition {
  attribute: string;
  operator: Operator;
  values: Scalar[];
}
export interface Rule {
  id: string;
  description?: string;
  conditions: Condition[];
  serve: Serve;
}

const MAX_REGEX_LENGTH = 200;
const MAX_REGEXES = 10;
const MAX_VALUES = 50;

const OPERATORS = [
  'eq', 'neq', 'in', 'notIn', 'contains', 'startsWith', 'endsWith', 'matches',
  'gt', 'gte', 'lt', 'lte', 'semverGt', 'semverLt', 'exists', 'notExists',
] as const;

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

interface Semver {
  core: number[];
  pre: string[];
}

function parseSemver(s: string): Semver | undefined {
  const m = SEMVER.exec(s);
  if (!m) return undefined;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

/** Negative, zero or positive, as in semver.org precedence. Build metadata is ignored. */
function semverCmp(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i]! - b.core[i]!;
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]!;
    const y = b.pre[i]!;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isString = (v: unknown): v is string => typeof v === 'string';

type ValueKind = 'scalar' | 'string' | 'number' | 'semver' | 'regex';
const KIND: Record<Operator, ValueKind | 'none'> = {
  eq: 'scalar', neq: 'scalar', in: 'scalar', notIn: 'scalar',
  contains: 'string', startsWith: 'string', endsWith: 'string', matches: 'regex',
  gt: 'number', gte: 'number', lt: 'number', lte: 'number',
  semverGt: 'semver', semverLt: 'semver',
  exists: 'none', notExists: 'none',
};

/** Message for a value that does not fit the operator, or undefined when it does. */
function valueProblem(kind: ValueKind, v: unknown): string | undefined {
  switch (kind) {
    case 'scalar':
      return isString(v) || isNumber(v) || typeof v === 'boolean' ? undefined : 'Must be a string, number or boolean';
    case 'string':
      return isString(v) ? undefined : 'Must be a string';
    case 'number':
      return isNumber(v) ? undefined : 'Must be a number';
    case 'semver':
      return isString(v) && parseSemver(v) ? undefined : 'Must be a version like 1.2.3 or 1.2.3-beta.1';
    case 'regex':
      if (!isString(v)) return 'Must be a string';
      if (v.length > MAX_REGEX_LENGTH) return `Must be at most ${MAX_REGEX_LENGTH} characters`;
      try {
        new RegExp(v);
      } catch {
        return 'Must be a valid regular expression';
      }
      return undefined;
  }
}

export const conditionSchema = z
  .strictObject({
    attribute: z.string().min(1).max(128),
    operator: z.enum(OPERATORS),
    values: z.array(z.unknown()).default([]),
  })
  .superRefine((c, ctx) => {
    const kind = KIND[c.operator];
    if (kind === 'none') {
      if (c.values.length > 0) ctx.addIssue({ code: 'custom', path: ['values'], message: `${c.operator} takes no values` });
      return;
    }
    if (c.values.length === 0 || c.values.length > MAX_VALUES) {
      ctx.addIssue({ code: 'custom', path: ['values'], message: `Needs 1 to ${MAX_VALUES} values` });
      return;
    }
    if (kind === 'regex' && c.values.length > MAX_REGEXES) {
      ctx.addIssue({ code: 'custom', path: ['values'], message: `At most ${MAX_REGEXES} patterns` });
      return;
    }
    c.values.forEach((v, i) => {
      const message = valueProblem(kind, v);
      if (message) ctx.addIssue({ code: 'custom', path: ['values', i], message });
    });
  }) as unknown as z.ZodType<Condition, { attribute: string; operator: Operator; values?: unknown[] }>;

export const ruleSchema = z
  .strictObject({
    id: z.string().min(1).max(64).optional(),
    description: z.string().max(200).optional(),
    conditions: z.array(conditionSchema).min(1).max(20),
    serve: serveSchema,
  })
  .transform(({ id, description, conditions, serve }): Rule => ({
    id: id ?? randomUUID(),
    ...(description !== undefined && { description }),
    conditions,
    serve,
  }));

export const rulesSchema = z.array(ruleSchema).max(50);

function test(op: Operator, attr: unknown, values: readonly unknown[]): boolean {
  // The issue says a missing attribute matches only notExists, so neq and notIn do not match it.
  if (attr === undefined || attr === null) return op === 'notExists';
  const items: unknown[] = Array.isArray(attr) ? attr : [attr];
  const anyItem = (f: (item: unknown, value: unknown) => boolean): boolean =>
    items.some((item) => values.some((value) => f(item, value)));
  switch (op) {
    case 'exists': return true;
    case 'notExists': return false;
    case 'eq':
    case 'in': return anyItem((a, v) => a === v);
    case 'neq':
    case 'notIn': return !anyItem((a, v) => a === v);
    case 'contains': return anyItem((a, v) => isString(a) && isString(v) && a.includes(v));
    case 'startsWith': return anyItem((a, v) => isString(a) && isString(v) && a.startsWith(v));
    case 'endsWith': return anyItem((a, v) => isString(a) && isString(v) && a.endsWith(v));
    case 'matches': {
      const res = values.flatMap((v) => {
        try {
          return isString(v) ? [new RegExp(v)] : [];
        } catch {
          return [];
        }
      });
      return items.some((a) => isString(a) && res.some((re) => re.test(a)));
    }
    case 'gt': return anyItem((a, v) => isNumber(a) && isNumber(v) && a > v);
    case 'gte': return anyItem((a, v) => isNumber(a) && isNumber(v) && a >= v);
    case 'lt': return anyItem((a, v) => isNumber(a) && isNumber(v) && a < v);
    case 'lte': return anyItem((a, v) => isNumber(a) && isNumber(v) && a <= v);
    case 'semverGt':
    case 'semverLt': {
      const sign = op === 'semverGt' ? 1 : -1;
      return anyItem((a, v) => {
        const x = isString(a) ? parseSemver(a) : undefined;
        const y = isString(v) ? parseSemver(v) : undefined;
        return x !== undefined && y !== undefined && sign * semverCmp(x, y) > 0;
      });
    }
    default: return false;
  }
}

/** Pure. True when every condition matches. Never throws, even for a hostile context. */
export function matchRule(rule: Rule, context: unknown): boolean {
  try {
    const ctx = typeof context === 'object' && context !== null ? context : {};
    return rule.conditions.every((c) => {
      const attr = Object.hasOwn(ctx, c.attribute) ? (ctx as Record<string, unknown>)[c.attribute] : undefined;
      return test(c.operator, attr, c.values);
    });
  } catch {
    return false;
  }
}

/** The first rule that matches. Rules after it are not read. */
export function firstMatchingRule(rules: readonly Rule[], context: unknown): Rule | undefined {
  return rules.find((r) => matchRule(r, context));
}

/** Duplicate ids and unknown serve variants, as `rules.N...` details. */
export function ruleProblems(rules: readonly Rule[], variantKeys: ReadonlySet<string>): ErrorDetail[] {
  const out: ErrorDetail[] = [];
  const ids = new Set<string>();
  rules.forEach((r, i) => {
    if (ids.has(r.id)) out.push({ path: `rules.${i}.id`, message: 'Rule ids must be unique' });
    ids.add(r.id);
    out.push(...serveVariantProblems(r.serve, variantKeys, `rules.${i}.serve`));
  });
  return out;
}
