import { describe, expect, it } from 'vitest';
import {
  DAYS_PER_YEAR, DEFAULT_MINING_RESERVE, EMISSION_YEARS, FIRST_YEAR_DAYS, FIRST_YEAR_TAIL_DAYS, KNOWLEDGE_RESERVE, MINING_RESERVE_TOTAL, SUPPLY, UTILITY_RESERVE, WEI, dailyBudget, dayEmission, emissionTable, firstYearTable, formatDrive, isFirstYearTable, unlockedByDay,
} from '../emission.js';

const table = emissionTable();
const drive = (wei: bigint): number => Number(wei / 10n ** 12n) / 1e6;

describe('emission table', () => {
  it('starts at zero, ends exactly at the reserve, and only grows', () => {
    expect(table).toHaveLength(EMISSION_YEARS + 1);
    expect(table[0]).toBe(0n);
    expect(table[EMISSION_YEARS]).toBe(DEFAULT_MINING_RESERVE);
    for (let y = 1; y <= EMISSION_YEARS; y++) expect(table[y]! > table[y - 1]!).toBe(true);
  });

  it('matches the published schedule for the utility vault: year 1, half at 36.9 years, the last year', () => {
    expect(drive(table[1]!)).toBeCloseTo(4_763_327.11, 1);
    expect(drive(table[2]! - table[1]!)).toBeCloseTo(4_674_685.65, 1);
    expect(drive(table[37]!) / 255_717_000).toBeCloseTo(0.5014, 3);
    expect(drive(table[369]! - table[368]!)).toBeCloseTo(4_739.89, 0);
  });

  it('matches the allocation for the knowledge vault and the combined cap', () => {
    const k = emissionTable(KNOWLEDGE_RESERVE);
    expect(drive(k[1]!)).toBeCloseTo(253_631.70, 1);
    expect(drive(k[369]! - k[368]!)).toBeCloseTo(252.38, 1);
    expect(drive(table[1]! + k[1]!)).toBeCloseTo(5_016_958.81, 1);
  });

  it('allocation shares: 69.30% utility, 3.69% knowledge, 72.99% together', () => {
    expect(UTILITY_RESERVE * 10_000n / SUPPLY).toBe(6_930n);
    expect(KNOWLEDGE_RESERVE * 10_000n / SUPPLY).toBe(369n);
    expect(KNOWLEDGE_RESERVE + UTILITY_RESERVE).toBe(MINING_RESERVE_TOTAL);
    expect(MINING_RESERVE_TOTAL * 10_000n / SUPPLY).toBe(7_299n);
  });

  it('yearly releases never increase (each year releases less than the one before)', () => {
    for (let y = 2; y <= EMISSION_YEARS; y++) expect(table[y]! - table[y - 1]! <= table[y - 1]! - (table[y - 2] ?? 0n)).toBe(true);
  });

  it('is proportional for any reserve, e.g. an earlier utility vault size', () => {
    const v3 = emissionTable(255_717_000n * WEI);
    expect(drive(v3[1]!)).toBeCloseTo(4_763_327.11, 1);
  });
});

describe('daily release', () => {
  it('sums, day by day, to exactly the reserve over 369 years', () => {
    let sum = 0n;
    for (let day = 0; day < EMISSION_YEARS * DAYS_PER_YEAR; day++) sum += dayEmission(table, day);
    expect(sum).toBe(DEFAULT_MINING_RESERVE);
    expect(unlockedByDay(table, EMISSION_YEARS * DAYS_PER_YEAR + 100)).toBe(DEFAULT_MINING_RESERVE);
  });

  it('pays about 13,050 DRIVE from the utility vault on day one and about 13 on the last day', () => {
    expect(drive(dayEmission(table, 0))).toBeCloseTo(13_050.21, 0);
    expect(drive(dayEmission(table, EMISSION_YEARS * DAYS_PER_YEAR - 1))).toBeCloseTo(12.99, 0);
  });

  it('re-releases unspent budget at 1/369 per day, so nothing is lost and nothing is dumped', () => {
    const carry = 369n * WEI;
    const { budget, carryLeft } = dailyBudget(table, 0, carry);
    expect(budget).toBe(dayEmission(table, 0) + WEI);
    expect(carryLeft).toBe(368n * WEI);
  });
});

describe('knowledge vault: mined out in the first year after it opens', () => {
  const k = firstYearTable(KNOWLEDGE_RESERVE);
  /** Runs `days` epochs where each day allocates `take(budget, day)`; returns totals. */
  const run = (days: number, take: (budget: bigint, day: number) => bigint) => {
    let carry = 0n;
    let allocated = 0n;
    let maxOverCeiling = 0n;
    const budgets: bigint[] = [];
    for (let day = 0; day < days; day++) {
      const { budget, carryLeft } = dailyBudget(k, day, carry);
      expect(carryLeft >= 0n).toBe(true);
      const spent = take(budget, day);
      expect(spent <= budget).toBe(true);
      allocated += spent;
      carry = carryLeft + (budget - spent);
      // what the vault contract would accept by the end of this day
      const over = allocated - unlockedByDay(k, day + 1);
      if (over > maxOverCeiling) maxOverCeiling = over;
      expect(carry).toBe(unlockedByDay(k, day + 1) - allocated);
      budgets.push(budget);
    }
    return { allocated, carry, maxOverCeiling, budgets };
  };

  it('has the same 370-entry shape: 0 at opening, the whole reserve from the end of year 1', () => {
    expect(k).toHaveLength(EMISSION_YEARS + 1);
    expect(k[0]).toBe(0n);
    expect(k.slice(1).every((v) => v === KNOWLEDGE_RESERVE)).toBe(true);
    expect(isFirstYearTable(k)).toBe(true);
    expect(isFirstYearTable(emissionTable(KNOWLEDGE_RESERVE))).toBe(false);
    expect(unlockedByDay(k, FIRST_YEAR_DAYS)).toBe(KNOWLEDGE_RESERVE);
    expect(unlockedByDay(k, FIRST_YEAR_DAYS * 10)).toBe(KNOWLEDGE_RESERVE);
  });

  it('releases about 37,304 DRIVE a day and exactly the reserve, to the wei, in 365 days', () => {
    expect(drive(dayEmission(k, 0))).toBeCloseTo(37_304.38, 1);
    let sum = 0n;
    for (let day = 0; day < FIRST_YEAR_DAYS; day++) sum += dayEmission(k, day);
    expect(sum).toBe(KNOWLEDGE_RESERVE);
    expect(dayEmission(k, FIRST_YEAR_DAYS)).toBe(0n);
  });

  it('with work every day, allocates exactly the reserve by day 365 and never more than the vault unlocks', () => {
    const r = run(FIRST_YEAR_DAYS, (b) => b);
    expect(r.allocated).toBe(KNOWLEDGE_RESERVE);
    expect(r.carry).toBe(0n);
    expect(r.maxOverCeiling).toBe(0n);
  });

  it('spreads a quiet day over the days left, and the last day may take all that is left', () => {
    // nothing verified in the first 100 days, then full allocation
    const r = run(FIRST_YEAR_DAYS, (b, day) => (day < 100 ? 0n : b));
    expect(r.allocated).toBe(KNOWLEDGE_RESERVE);
    expect(r.maxOverCeiling).toBe(0n);
    expect(r.budgets[100]! > r.budgets[0]!).toBe(true);
  });

  it('never exceeds the on-chain ceiling, whatever share each day allocates (property)', () => {
    let seed = 7;
    const rnd = (): number => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    for (let trial = 0; trial < 20; trial++) {
      const r = run(FIRST_YEAR_DAYS + 5, (b) => (b * BigInt(Math.floor(rnd() * 1001))) / 1000n);
      expect(r.maxOverCeiling).toBe(0n);
      expect(r.allocated <= KNOWLEDGE_RESERVE).toBe(true);
    }
  });

  it('after the year, pays what is left at 1/30 per epoch (rounded up) until it is gone', () => {
    const half = run(FIRST_YEAR_DAYS, (b) => b / 2n);
    expect(half.carry > 0n).toBe(true);
    const left = half.carry;
    const { budget } = dailyBudget(k, FIRST_YEAR_DAYS, left);
    expect(budget).toBe((left + BigInt(FIRST_YEAR_TAIL_DAYS) - 1n) / BigInt(FIRST_YEAR_TAIL_DAYS));
    let carry = left;
    let day = FIRST_YEAR_DAYS;
    while (carry > 0n && day < FIRST_YEAR_DAYS + 3000) { const d = dailyBudget(k, day, carry); carry = d.carryLeft; day++; }
    expect(carry).toBe(0n);
  });
});

describe('malformed tables', () => {
  it('refuses a truncated, decreasing, negative-start or zero-reserve table instead of unlocking from it', () => {
    const dip = Array.from({ length: EMISSION_YEARS + 1 }, (_, y) => (y === 0 ? 0n : 1_000n));
    dip[2] = 0n; // unlocks 1,000 by year 1, then drops back to 0
    dip[3] = 2_000n; // and later exceeds the 1,000 reserve the table ends at
    const negStart = Array.from({ length: EMISSION_YEARS + 1 }, (_, y) => BigInt(y));
    negStart[0] = -5n;
    for (const bad of [[0n, 100n], dip, negStart, Array.from({ length: EMISSION_YEARS + 1 }, () => 0n)]) {
      expect(() => unlockedByDay(bad, 400)).toThrow(RangeError);
      expect(() => dailyBudget(bad, 0, 0n)).toThrow(RangeError);
    }
    expect(isFirstYearTable(dip)).toBe(false); // a first-year table is flat after year 1, not merely equal at both ends
  });
});

describe('18 decimals', () => {
  it('formats the smallest unit and whole amounts', () => {
    expect(formatDrive(1n)).toBe('0.000000000000000001');
    expect(formatDrive(15_065n * WEI + 180_000_000_000_000_000n)).toBe('15,065.18');
    expect(formatDrive(0n)).toBe('0');
  });
});
