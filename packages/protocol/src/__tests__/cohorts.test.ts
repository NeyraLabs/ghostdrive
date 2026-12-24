import { describe, expect, it } from 'vitest';
import { HOT_LIST_COHORT, assessCohorts, cohortLabel, cohortNote, cohortOf, cohortsNeeded, maxPerCohort, type PlacedShard } from '../cohorts.js';

const A = '0x00000000000000000000000000000000000000aa';
const B = '0x00000000000000000000000000000000000000bb';

/** A small seeded generator, so a failing case can be replayed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

describe('operator cohorts', () => {
  it('lets one cohort hold at most m shards, so losing it leaves k', () => {
    expect(maxPerCohort({ k: 10, m: 4 })).toBe(4);
    expect(maxPerCohort({ k: 1, m: 2 })).toBe(2);
    expect(maxPerCohort({ k: 3, m: 0 })).toBe(1);
    expect(cohortsNeeded({ k: 10, m: 4 })).toBe(4);
    expect(cohortsNeeded({ k: 1, m: 2 })).toBe(2);
  });

  it('reads a cohort from the owner’s map, then the declaration, then the hot list, then the wallet', () => {
    const src = { pinned: { [A.toUpperCase().replace('0X', '0x')]: 'Acme' }, hotList: [A, B] };
    expect(cohortOf({ address: A, operator: 'other' }, src)).toBe('acme');
    expect(cohortOf({ address: B, operator: 'Operator-One' }, src)).toBe('operator-one');
    expect(cohortOf({ address: B }, src)).toBe(HOT_LIST_COHORT);
    expect(cohortOf({ address: B })).toBe(`wallet:${B}`);
    // a label that is not one (spaces, too long, a non-string) is ignored, never trusted
    expect(cohortOf({ address: B, operator: 'two words' })).toBe(`wallet:${B}`);
    expect(cohortLabel('x'.repeat(49))).toBeNull();
    expect(cohortLabel(42)).toBeNull();
  });

  it('flags a hot pin whose three copies one operator runs, and moves exactly one copy', () => {
    const risk = assessCohorts([0, 1, 2].map((index) => ({ index, cohort: HOT_LIST_COHORT })), { k: 1, m: 2 });
    expect(risk.singleOperatorRisk).toBe(true);
    expect(risk.worst).toEqual({ cohort: HOT_LIST_COHORT, count: 3 });
    expect(risk.excess).toEqual([2]);
    expect(cohortNote(risk, { k: 1, m: 2 })).toMatch(/^Single-operator risk: 3 of 3 shards/);
  });

  it('counts only placed shards, and calls a spread file compliant', () => {
    const shards: PlacedShard[] = [{ index: 0, cohort: 'a' }, { index: 1, cohort: 'b' }, { index: 2, cohort: null }];
    const risk = assessCohorts(shards, { k: 1, m: 2 });
    expect(risk).toMatchObject({ compliant: true, cohorts: 2, excess: [] });
    expect(cohortNote(assessCohorts([], { k: 1, m: 2 }), { k: 1, m: 2 })).toBe('Not placed yet.');
  });

  it('never calls a no-parity (m = 0) placement single-operator-loss tolerant', () => {
    const risk = assessCohorts([{ index: 0, cohort: 'a' }, { index: 1, cohort: 'b' }], { k: 2, m: 0 });
    expect(risk.singleOperatorRisk).toBe(true);
    expect(risk.compliant).toBe(false);
    expect(risk.excess).toEqual([]); // nothing to move: no spread of a no-parity file survives a loss
    expect(cohortNote(risk, { k: 2, m: 0 })).toMatch(/losing any shard loses the file/);
    expect(cohortNote(risk, { k: 2, m: 0 })).not.toMatch(/leaves enough to rebuild/);
    // one operator holding both is the same risk, and an unplaced no-parity file is not yet at risk
    expect(assessCohorts([{ index: 0, cohort: 'a' }, { index: 1, cohort: 'a' }], { k: 2, m: 0 }).singleOperatorRisk).toBe(true);
    expect(assessCohorts([{ index: 0, cohort: null }], { k: 1, m: 0 }).singleOperatorRisk).toBe(false);
  });

  it('property: after moving the excess to new cohorts no cohort is over the cap, and no fewer moves would do', () => {
    const next = rng(369);
    for (let run = 0; run < 500; run++) {
      const k = 1 + Math.floor(next() * 10);
      const m = Math.floor(next() * 5);
      const layout = { k, m };
      const pool = 1 + Math.floor(next() * 4);
      const shards: PlacedShard[] = Array.from({ length: k + m }, (_, index) => ({ index, cohort: next() < 0.1 ? null : `c${Math.floor(next() * pool)}` }));
      const risk = assessCohorts(shards, layout);
      // the fewest moves: every cohort over the cap must lose exactly its overflow
      const overflow = Object.values(risk.counts).reduce((n, c) => n + Math.max(0, c - risk.cap), 0);
      expect(risk.excess.length).toBe(overflow);
      expect(new Set(risk.excess).size).toBe(risk.excess.length);
      const moved = shards.map((s) => (risk.excess.includes(s.index) ? { ...s, cohort: `new${s.index}` } : s));
      const after = assessCohorts(moved, layout);
      // moving the excess meets the cap; a placed no-parity file still cannot survive losing a cohort
      expect(after.compliant).toBe(m > 0 || after.cohorts === 0);
      for (const c of Object.values(after.counts)) expect(c).toBeLessThanOrEqual(after.cap);
      // losing any one cohort leaves at least k placed shards whenever every shard is placed
      if (m > 0 && moved.every((s) => s.cohort !== null)) {
        for (const lost of Object.keys(after.counts)) expect(moved.filter((s) => s.cohort !== lost).length).toBeGreaterThanOrEqual(k);
      }
    }
  });
});
