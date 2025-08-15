import { pickVariant, type Serve } from './rollout.js';
import { firstMatchingRule, type Context } from './rules.js';
import type { Flag, Json } from './store/flags.js';

export type Reason = 'KILLED' | 'DISABLED' | 'RULE_MATCH' | 'FALLTHROUGH';
export interface Evaluation {
  flagKey: string;
  variant: string;
  value: Json;
  reason: Reason;
  ruleId?: string;
  version: number;
}

/** The rollout unit as a string, or undefined when the named attribute is absent or not a scalar. */
function unitOf(serve: Extract<Serve, { rollout: unknown }>, context: Context): string | undefined {
  const { bucketBy } = serve.rollout;
  if (bucketBy === undefined) return context.key;
  const v: unknown = Object.hasOwn(context, bucketBy) ? context[bucketBy] : undefined;
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
}

/**
 * Pure and synchronous. Precedence: killed, disabled, first matching rule, fallthrough.
 * `warnOnce` is called when a named bucketBy attribute cannot be used as a unit.
 * `exposure`, when given, receives the exposure unit: the rollout's bucketing value, or the
 * context key when no rollout decided. It stays unset (and `skip` is true) when a rollout
 * could not use its bucketBy attribute.
 */
export function evaluate(
  flag: Flag,
  context: Context,
  warnOnce: (flagKey: string, attribute: string) => void,
  exposure?: { unit?: string; skip?: boolean },
): Evaluation {
  const done = (variant: string, reason: Reason, ruleId?: string): Evaluation => ({
    flagKey: flag.key,
    variant,
    value: flag.variants.find((v) => v.key === variant)?.value ?? null,
    reason,
    ...(ruleId !== undefined && { ruleId }),
    version: flag.version,
  });
  if (exposure) exposure.unit = context.key;
  if (flag.killed) return done(flag.offVariant, 'KILLED');
  if (!flag.enabled) return done(flag.offVariant, 'DISABLED');

  const rule = firstMatchingRule(flag.rules, context);
  const serve = rule?.serve ?? flag.fallthrough;
  let variant: string;
  if ('variant' in serve) {
    variant = serve.variant;
  } else {
    const unit = unitOf(serve, context);
    if (unit === undefined) {
      warnOnce(flag.key, serve.rollout.bucketBy as string);
      if (exposure) {
        exposure.unit = undefined;
        exposure.skip = true;
      }
      variant = serve.rollout.weights[0]!.variant;
    } else {
      variant = pickVariant(serve, flag.key, unit);
      if (exposure) exposure.unit = unit;
    }
  }
  return rule ? done(variant, 'RULE_MATCH', rule.id) : done(variant, 'FALLTHROUGH');
}
