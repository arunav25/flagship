import { describe, expect, it } from 'vitest';
import { bucket, pickVariant, type Serve } from '../src/rollout.js';

const split = (...ws: [string, number][]): Serve => ({
  rollout: { salt: 's', weights: ws.map(([variant, weight]) => ({ variant, weight })) },
});
const units = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);

describe('rollout', () => {
  // Computed with sha256sum, not with this code. These values never change.
  it.each([
    ['checkout', 's1', 'user-1', 1590],
    ['checkout', '', 'user-2', 7945],
    ['new-ui', 's2', 'ünïcode-用户', 754],
  ])('bucket(%s, %j, %s) = %i', (flag, salt, unit, expected) => {
    expect(bucket(flag, salt, unit)).toBe(expected);
  });

  it('splits 100k units within 1% of a 30/70 target', () => {
    const serve = split(['a', 30], ['b', 70]);
    const a = units(100_000).filter((u) => pickVariant(serve, 'f', u) === 'a').length;
    expect(Math.abs(a / 100_000 - 0.3)).toBeLessThan(0.01);
  });

  it('reshuffles when the salt changes', () => {
    const at = (salt: string) => ({ rollout: { salt, weights: [{ variant: 'a', weight: 50 }, { variant: 'b', weight: 50 }] } });
    const moved = units(1000).filter((u) => pickVariant(at('x'), 'f', u) !== pickVariant(at('y'), 'f', u));
    expect(moved.length).toBeGreaterThan(300);
  });

  it('moves only last-variant units when a variant is appended', () => {
    const before = split(['a', 50], ['b', 50]);
    const after = split(['a', 50], ['b', 30], ['c', 20]);
    for (const u of units(5000)) {
      const was = pickVariant(before, 'f', u);
      if (was === 'a') expect(pickVariant(after, 'f', u)).toBe('a');
    }
  });
});
