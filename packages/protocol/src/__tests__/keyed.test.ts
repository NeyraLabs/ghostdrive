import { describe, expect, it } from 'vitest';
import { keyed } from '../keyed.js';

const GOALS = keyed<{ x: number }>('goal:', 'goals');

describe('keyed collections', () => {
  it('keeps an item whose id is __proto__ instead of losing it to the prototype', () => {
    const d: Record<string, unknown> = {};
    GOALS.put(d, '__proto__', { x: 1 });
    const all = GOALS.all(d);
    expect(Object.keys(all)).toEqual(['__proto__']);
    expect(all['__proto__']).toEqual({ x: 1 });
    expect(Object.getPrototypeOf(all)).toBe(Object.prototype);
    expect(GOALS.get(d, '__proto__')).toEqual({ x: 1 });
  });
  it('does not resolve ids through the legacy map prototype', () => {
    const d: Record<string, unknown> = { goals: {} };
    expect(GOALS.get(d, 'toString')).toBeUndefined();
    expect(GOALS.get(d, '__proto__')).toBeUndefined();
    expect(GOALS.get(d, 'constructor')).toBeUndefined();
    expect(GOALS.edit(d, 'toString')).toBeUndefined();
    expect(d).toEqual({ goals: {} });
  });
  it('still reads, edits and upgrades ordinary legacy items', () => {
    const d: Record<string, unknown> = { goals: { a: { x: 1 }, b: { x: 2 } } };
    expect(GOALS.get(d, 'a')).toEqual({ x: 1 });
    expect(GOALS.edit(d, 'a')).toEqual({ x: 1 });
    expect(GOALS.upgrade(d)).toBe(1);
    expect(GOALS.all(d)).toEqual({ a: { x: 1 }, b: { x: 2 } });
  });
});
