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

  it('does not promise a rebuild while placement is still partial', () => {
    // one of three hot copies placed, on the only operator: compliant (under the cap), but losing
    // that operator leaves nothing, so the note must not claim a rebuild is possible
    const partial = assessCohorts(
      [{ index: 0, cohort: 'a' }, { index: 1, cohort: null }, { index: 2, cohort: null }],
      { k: 1, m: 2 },
    );
    expect(partial.compliant).toBe(true);
    expect(cohortNote(partial, { k: 1, m: 2 })).toBe(
      'Spread over 1 operator so far: 1 of 3 shards placed, and losing the largest operator would leave 0 of the 1 needed to rebuild it.',
    );
    // a cold file with five of fourteen shards placed, one per operator, is in the same position
    const cold = assessCohorts(
      Array.from({ length: 14 }, (_, index) => ({ index, cohort: index < 5 ? `c${index}` : null })),
      { k: 10, m: 4 },
    );
    expect(cold.compliant).toBe(true);
    expect(cohortNote(cold, { k: 10, m: 4 })).toMatch(/5 of 14 shards placed, and losing the largest operator would leave 4 of the 10 needed/);
    // once enough shards are placed that losing the largest cohort still leaves k, the promise holds
    const enough = assessCohorts(
      [{ index: 0, cohort: 'a' }, { index: 1, cohort: 'b' }, { index: 2, cohort: null }],
      { k: 1, m: 2 },
    );
    expect(cohortNote(enough, { k: 1, m: 2 })).toBe(
      'Spread over 2 operators: losing any one of them leaves enough to rebuild it.',
    );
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
      expect(after.compliant).toBe(true);
      for (const c of Object.values(after.counts)) expect(c).toBeLessThanOrEqual(after.cap);
      // losing any one cohort leaves at least k placed shards whenever every shard is placed
      if (m > 0 && moved.every((s) => s.cohort !== null)) {
        for (const lost of Object.keys(after.counts)) expect(moved.filter((s) => s.cohort !== lost).length).toBeGreaterThanOrEqual(k);
      }
    }
  });
});
