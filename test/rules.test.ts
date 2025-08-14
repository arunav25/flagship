import { describe, expect, it } from 'vitest';
import { firstMatchingRule, matchRule, ruleSchema, type Operator, type Rule } from '../src/rules.js';

const rule = (operator: Operator, values: (string | number | boolean)[] = [], attribute = 'a'): Rule => ({
  id: 'r',
  conditions: [{ attribute, operator, values }],
  serve: { variant: 'on' },
});

describe('matchRule operators', () => {
  // [operator, values, context attribute `a`, expected]. `undefined` means the attribute is absent.
  it.each<[Operator, (string | number | boolean)[], unknown, boolean]>([
    ['eq', ['x'], 'x', true],
    ['eq', [1], '1', false],
    ['eq', ['x'], ['q', 'x'], true],
    ['eq', ['x'], undefined, false],
    ['neq', ['x'], 'y', true],
    ['neq', ['x'], 'x', false],
    ['neq', ['x'], ['q', 'x'], false],
    ['neq', ['x'], undefined, false],
    ['in', ['a', 'b'], 'b', true],
    ['in', ['a', 'b'], 'c', false],
    ['notIn', ['a', 'b'], 'c', true],
    ['notIn', ['a', 'b'], ['c', 'a'], false],
    ['contains', ['ell'], 'hello', true],
    ['contains', ['ell'], 5, false],
    ['startsWith', ['he'], 'hello', true],
    ['endsWith', ['lo'], 'hello', true],
    ['endsWith', ['he'], 'hello', false],
    ['matches', ['^h.l+o$'], 'hello', true],
    ['matches', ['^h.l+o$'], 'help', false],
    ['matches', ['5'], 5, false],
    ['gt', [5], 6, true],
    ['gt', [5], 5, false],
    ['gt', [5], '6', false],
    ['gt', [5], [1, 9], true],
    ['gte', [5], 5, true],
    ['lt', [5], 4, true],
    ['lte', [5], 5, true],
    ['semverGt', ['1.2.3'], '1.10.0', true],
    ['semverGt', ['1.2.3'], '1.2.3-beta.1', false],
    ['semverGt', ['1.2.3'], 'abc', false],
    ['semverLt', ['1.2.3'], '1.2.3-beta.1', true],
    ['semverLt', ['1.2.3'], 2, false],
    ['exists', [], 'x', true],
    ['exists', [], undefined, false],
    ['notExists', [], undefined, true],
    ['notExists', [], 'x', false],
  ])('%s %j vs %j is %s', (operator, values, attr, expected) => {
    const ctx = attr === undefined ? { key: 'u' } : { key: 'u', a: attr };
    expect(matchRule(rule(operator, values), ctx)).toBe(expected);
  });

  it('reads own properties only and tolerates a bad context', () => {
    expect(matchRule(rule('exists', [], 'toString'), { key: 'u' })).toBe(false);
    expect(matchRule(rule('notExists', [], 'a'), null)).toBe(true);
  });

  it('ands the conditions of a rule', () => {
    const r: Rule = { ...rule('eq', ['x']), conditions: [...rule('eq', ['x']).conditions, ...rule('gt', [1], 'n').conditions] };
    expect(matchRule(r, { key: 'u', a: 'x', n: 2 })).toBe(true);
    expect(matchRule(r, { key: 'u', a: 'x', n: 0 })).toBe(false);
  });

  it('returns the first matching rule and does not read later ones', () => {
    const later = { get conditions(): never { throw new Error('read'); } } as unknown as Rule;
    const first = { ...rule('eq', ['x']), id: 'first' };
    const ctx = { key: 'u', a: 'x' };
    expect(firstMatchingRule([rule('eq', ['no']), first, later], ctx)?.id).toBe('first');
    expect(firstMatchingRule([rule('eq', ['no'])], ctx)).toBeUndefined();
  });

  it('fills a missing rule id', () => {
    const r = ruleSchema.parse({ conditions: [{ attribute: 'a', operator: 'exists' }], serve: { variant: 'on' } });
    expect(r.id).toMatch(/^[0-9a-f-]{36}$/);
  });
});
