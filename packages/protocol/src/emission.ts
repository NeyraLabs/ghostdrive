/**
 * DRIVE mining emission: a fixed reserve released over 369 years on a smooth curve that halves
 * every 36.9 years (ten halvings), exact to the wei (18 decimals).
 *
 *   cumulative(y) = M · (1 − 2^(−10·y/369)) / (1 − 2^(−10)),   y = 0 … 369 years
 *
 * so cumulative(0) = 0 and cumulative(369) = M exactly. The table holds the 370 cumulative values in wei; within a
 * year the release is linear by day, which is what MiningVault.sol enforces on Base with the same table. The
 * schedule is a ceiling on what can be claimed, never a promise: a day with no verified work leaves its budget in
 * the vault (`dailyBudget` re-releases unspent carry slowly), and nothing is ever minted.
 *
 * The knowledge vault is different: its 3.69% is for the first contributors and is
 * mined out in the FIRST YEAR after governance opens it (after a comparative experiment is published), not over 369 years. Its table is
 * `firstYearTable`: 0 at the opening, the whole reserve at the end of year 1, flat after that. The vault contract
 * reads it the same way (linear by day inside year 1), and `dailyBudget` spreads whatever is still unallocated
 * evenly over the days left in that year; see `FIRST_YEAR_DAYS`.
 */

export const EMISSION_YEARS = 369;
export const DAYS_PER_YEAR = 365;
export const HALVINGS = 10;
export const WEI = 10n ** 18n;
export const SUPPLY = 369_000_000n * WEI;
/** 72.99% of the supply goes to mining, in two vaults. */
export const MINING_RESERVE_TOTAL = 269_333_100n * WEI;
/** Proof-of-Utility: verified storage, compute and retrieval by nodes. 69.30%. */
export const UTILITY_RESERVE = 255_717_000n * WEI;
/** Knowledge mining: rights-cleared knowledge a model actually used (E4/E5). 3.69%, closed until its experiment is published, then
 *  mined out by the first contributors in the year after it opens (`firstYearTable`). */
export const KNOWLEDGE_RESERVE = 13_616_100n * WEI;
/** The knowledge vault is released over the first year after it opens. */
export const FIRST_YEAR_DAYS = DAYS_PER_YEAR;
/**
 * After its first year, anything the knowledge vault could not allocate (days with no verified work, rounding) keeps
 * paying contributors: each later epoch may allocate 1/30 of what is left, rounded up, so it runs out within months
 * instead of trickling for centuries. It never returns to anyone: the vault has no withdraw, by design.
 */
export const FIRST_YEAR_TAIL_DAYS = 30;
/** The reserve of the larger vault, used when none is given. */
export const DEFAULT_MINING_RESERVE = UTILITY_RESERVE;

const SCALE = 10n ** 60n;
// ln 2 to 60 decimals.
const LN2 = 693147180559945309417232121458176568075500134360255254120680n;

/** e^(−x) for x ≥ 0 at SCALE, by range reduction (x / 2^8) and a Taylor series, then squaring. */
function expNeg(x: bigint): bigint {
  const k = 8n;
  const r = x >> k;
  let term = SCALE;
  let sum = SCALE;
  for (let n = 1n; n < 60n; n++) {
    term = (term * r) / (SCALE * n);
    if (term === 0n) break;
    sum += n % 2n === 1n ? -term : term;
  }
  for (let i = 0n; i < k; i++) sum = (sum * sum) / SCALE;
  return sum;
}

/** 2^(−10·y/369) at SCALE. */
const decay = (years: number): bigint => expNeg((LN2 * BigInt(HALVINGS) * BigInt(years)) / BigInt(EMISSION_YEARS));

/** The 370 cumulative ceilings in wei: index y is the total releasable by the end of year y. Last entry = reserve. */
export function emissionTable(reserve: bigint = DEFAULT_MINING_RESERVE): bigint[] {
  if (reserve <= 0n) throw new RangeError('reserve must be positive');
  const out: bigint[] = [];
  for (let y = 0; y <= EMISSION_YEARS; y++) {
    if (y === EMISSION_YEARS) { out.push(reserve); break; }
    // M · (1 − d) · 1024 / 1023, floored to the wei.
    out.push((reserve * (SCALE - decay(y)) * 1024n) / (SCALE * 1023n));
  }
  return out;
}

/**
 * The knowledge vault's table: the whole reserve releases in year 1 (linear by day), nothing is left for years 2 …
 * 369. Same 370-entry shape as `emissionTable`, so MiningVault.sol takes it unchanged.
 */
export function firstYearTable(reserve: bigint = KNOWLEDGE_RESERVE): bigint[] {
  if (reserve <= 0n) throw new RangeError('reserve must be positive');
  return Array.from({ length: EMISSION_YEARS + 1 }, (_, y) => (y === 0 ? 0n : reserve));
}

/** True for a `firstYearTable` (everything unlocks in year 1, flat after that). */
export const isFirstYearTable = (table: readonly bigint[]): boolean =>
  table.length === EMISSION_YEARS + 1 && table[0] === 0n && (table[1] as bigint) > 0n &&
  table.every((v, y) => y === 0 || v === table[EMISSION_YEARS]);

/**
 * The table is the 370-entry cumulative schedule `emissionTable`/`firstYearTable` build: 0 at the opening,
 * never decreasing, a positive reserve at the end. Anything else (a truncated or hand-edited table revived
 * from stored state) is refused here instead of unlocking a decreasing or over-reserve amount, or dying on
 * an undefined entry in the arithmetic below.
 */
function checkTable(table: readonly bigint[]): void {
  const ok = table.length === EMISSION_YEARS + 1 && table[0] === 0n && (table[EMISSION_YEARS] as bigint) > 0n &&
    table.every((v, y) => typeof v === 'bigint' && v >= 0n && (y === 0 || v >= (table[y - 1] as bigint)));
  if (!ok) throw new RangeError('table must be the 370-entry cumulative emission schedule');
}

/** Total releasable by the end of day `day` (0-based days since start), linear inside each year. */
export function unlockedByDay(table: readonly bigint[], day: number): bigint {
  checkTable(table);
  if (day < 0) return 0n;
  const y = Math.floor(day / DAYS_PER_YEAR);
  if (y >= EMISSION_YEARS) return table[EMISSION_YEARS] as bigint;
  const d = BigInt(day % DAYS_PER_YEAR);
  const lo = table[y] as bigint;
  const hi = table[y + 1] as bigint;
  return lo + ((hi - lo) * d) / BigInt(DAYS_PER_YEAR);
}

/** The new emission of one day: what unlocks between the start of `day` and the start of the next. */
export const dayEmission = (table: readonly bigint[], day: number): bigint => unlockedByDay(table, day + 1) - unlockedByDay(table, day);

/**
 * The budget one epoch may allocate, and the carry that remains (`carry` = unlocked so far − allocated so far).
 *
 * 369-year vaults: that day's emission plus 1/369 of the carry, so a quiet period never turns into a later dump.
 *
 * First-year vault (`firstYearTable`): everything still unallocated, spread evenly over the days left in the year,
 * (reserve − allocated) / (365 − day), so a quiet day's share moves to the remaining days and the last day of the
 * year may allocate all that is left. This never exceeds the vault's on-chain ceiling for that day. After the year,
 * 1/30 of what is left per epoch (rounded up) until it is gone.
 */
export function dailyBudget(table: readonly bigint[], day: number, carry: bigint): { budget: bigint; carryLeft: bigint } {
  if (carry < 0n) throw new RangeError('carry must not be negative');
  const today = dayEmission(table, day);
  if (isFirstYearTable(table)) {
    const reserve = table[EMISSION_YEARS] as bigint;
    const left = reserve - unlockedByDay(table, day) + carry; // = reserve − allocated so far
    const budget = day < FIRST_YEAR_DAYS
      ? left / BigInt(FIRST_YEAR_DAYS - day)
      : (left + BigInt(FIRST_YEAR_TAIL_DAYS) - 1n) / BigInt(FIRST_YEAR_TAIL_DAYS);
    return { budget, carryLeft: carry + today - budget };
  }
  const release = carry / BigInt(EMISSION_YEARS);
  return { budget: today + release, carryLeft: carry - release };
}

/** Formats wei as DRIVE with all 18 decimals, trailing zeros trimmed ("0.000000000000000001"). */
export function formatDrive(wei: bigint): string {
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const whole = v / WEI;
  const frac = (v % WEI).toString().padStart(18, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}
