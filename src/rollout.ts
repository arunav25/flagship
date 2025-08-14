import { createHash } from 'node:crypto';
import { z } from 'zod';

export type Serve =
  | { variant: string }
  | { rollout: { bucketBy?: string; salt?: string; weights: { variant: string; weight: number }[] } };

const BUCKETS = 10000;
const hundredths = (w: number): number => Math.round(w * 100);

const weight = z
  .number()
  .min(0)
  .max(100)
  .refine((w) => Math.abs(w * 100 - hundredths(w)) <= 1e-6, 'At most 2 decimals');

const rollout = z
  .strictObject({
    bucketBy: z.string().min(1).max(128).optional(),
    salt: z.string().max(128).optional(),
    weights: z
      .array(z.strictObject({ variant: z.string().min(1).max(64), weight }))
      .min(1)
      .max(50)
      .superRefine((ws, ctx) => {
        const seen = new Set<string>();
        ws.forEach((w, i) => {
          if (seen.has(w.variant)) ctx.addIssue({ code: 'custom', path: [i, 'variant'], message: 'Variant listed twice' });
          seen.add(w.variant);
        });
      }),
  })
  .superRefine((r, ctx) => {
    if (r.weights.reduce((sum, w) => sum + hundredths(w.weight), 0) !== BUCKETS) {
      ctx.addIssue({ code: 'custom', path: ['weights'], message: 'Weights must sum to 100' });
    }
  });

export const serveSchema: z.ZodType<Serve> = z.union([
  z.strictObject({ variant: z.string().min(1).max(64) }),
  z.strictObject({ rollout }),
]);

/** Bucket in [0, 9999]. The hash is a contract: changing it reassigns every unit. */
export function bucket(flagKey: string, salt: string, unitValue: string): number {
  const digest = createHash('sha256').update(`${flagKey}.${salt}.${unitValue}`).digest();
  return digest.readUIntBE(0, 6) % BUCKETS;
}

/** Variant key for an already resolved unit value. */
export function pickVariant(serve: Serve, flagKey: string, unitValue: string): string {
  if ('variant' in serve) return serve.variant;
  const { weights, salt } = serve.rollout;
  const b = bucket(flagKey, salt ?? '', unitValue);
  let upper = 0;
  for (const w of weights) {
    upper += hundredths(w.weight);
    if (b < upper) return w.variant;
  }
  return weights[weights.length - 1]!.variant;
}

/** Unknown-variant problems for a serve; `path` is where the serve sits in the request. */
export function serveVariantProblems(
  serve: Serve,
  variantKeys: ReadonlySet<string>,
  path: string,
): { path: string; message: string }[] {
  const message = 'Must be the key of an existing variant';
  if ('variant' in serve) {
    return variantKeys.has(serve.variant) ? [] : [{ path: `${path}.variant`, message }];
  }
  return serve.rollout.weights.flatMap((w, i) =>
    variantKeys.has(w.variant) ? [] : [{ path: `${path}.rollout.weights.${i}.variant`, message }],
  );
}
