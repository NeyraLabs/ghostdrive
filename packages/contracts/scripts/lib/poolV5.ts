/**
 * Launch maths for the tDRIVE pool (Uniswap v3, "pool" in config/v5.json: WETH; config/v6.json: Circle USDC): the start
 * price as sqrtPriceX96, its tick, and a position that holds tDRIVE only, so no quote token is needed. `ethUsd` is the
 * quote token's USD price (1 for USDC) and `quoteDecimals` its decimals (18 for WETH, 6 for USDC). Uniswap orders the pair by address; the price is
 * token1 per token0 and 1.0001^tick equals it. With tDRIVE as token0 the range starts at the first tick-spacing step
 * above the price (buyers pay at least the start price); as token1 it ends at the last step below it.
 */
import { getAddress, type Address } from 'viem';

const Q192 = 1n << 192n;
// Uniswap v3 TickMath bounds: a pool cannot be initialised or minted outside them.
const MIN_TICK = -887_272;
const MAX_TICK = 887_272;
const MIN_SQRT_RATIO = 4_295_128_739n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

/** A decimal string as an exact fraction. */
function fraction(s: string): [bigint, bigint] {
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a positive decimal: ${s}`);
  const [i, f = ''] = s.split('.');
  return [BigInt(i! + f), 10n ** BigInt(f.length)];
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x && x * x <= n && (x + 1n) * (x + 1n) > n) return x;
    x = y;
  }
}

/** Quote-token units per tDRIVE unit (tDRIVE has 18 decimals) as a fraction: price in USD over the quote's USD price. */
function wethPerToken(priceUsd: string, ethUsd: string, quoteDecimals = 18): [bigint, bigint] {
  const [pn, pd] = fraction(priceUsd);
  const [en, ed] = fraction(ethUsd);
  return [pn * ed * 10n ** BigInt(quoteDecimals), pd * en * 10n ** 18n];
}

/** sqrt(token1 per token0) · 2^96 for the pool where tDRIVE is token0 (`inverted`: tDRIVE is token1). */
export function sqrtPriceX96Of(priceUsd: string, ethUsd: string, inverted = false, quoteDecimals = 18): bigint {
  const [n, d] = wethPerToken(priceUsd, ethUsd, quoteDecimals);
  const [num, den] = inverted ? [d, n] : [n, d];
  return isqrt((num * Q192) / den);
}

/** The pool's tick at that price: the largest tick with 1.0001^tick ≤ price. */
export function tickOfPrice(priceUsd: string, ethUsd: string, inverted = false, quoteDecimals = 18): number {
  const [n, d] = wethPerToken(priceUsd, ethUsd, quoteDecimals);
  const p = inverted ? Number(d) / Number(n) : Number(n) / Number(d);
  return Math.floor(Math.log(p) / Math.log(1.0001));
}

export interface LaunchInput { token: string; weth: string; priceUsd: string; ethUsd: string; fee: number; tickSpacing: number; tickUpper: number; amount: bigint; quoteDecimals?: number }
export interface LaunchPosition {
  token0: Address; token1: Address; fee: number; sqrtPriceX96: bigint; tick: number; tickLower: number; tickUpper: number;
  amount0Desired: bigint; amount1Desired: bigint; amount0Min: bigint; amount1Min: bigint;
}

export function launchPosition(i: LaunchInput): LaunchPosition {
  const token = getAddress(i.token); const weth = getAddress(i.weth);
  const tokenIs0 = BigInt(token) < BigInt(weth);
  const sp = i.tickSpacing;
  // Refuse a position Uniswap cannot initialise or mint here, instead of building a Safe transaction
  // whose create/mint calls revert on-chain (a negative spacing even puts the range across the price).
  if (!Number.isInteger(i.fee) || i.fee <= 0 || i.fee >= 1_000_000) throw new Error('the pool fee must be an integer under 1,000,000 (100%)');
  if (!Number.isInteger(sp) || sp <= 0) throw new Error('the tick spacing must be a positive integer');
  if (!Number.isInteger(i.tickUpper) || i.tickUpper <= 0 || i.tickUpper > MAX_TICK) throw new Error(`tickUpper must be within 1..${MAX_TICK}`);
  if (i.tickUpper % sp !== 0) throw new Error('tickUpper must be a multiple of the tick spacing');
  const sqrtPriceX96 = sqrtPriceX96Of(i.priceUsd, i.ethUsd, !tokenIs0, i.quoteDecimals);
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 > MAX_SQRT_RATIO) throw new Error('the start price is outside the sqrt price range a Uniswap pool can hold');
  const tick = tickOfPrice(i.priceUsd, i.ethUsd, !tokenIs0, i.quoteDecimals);
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error('the start price tick is outside the range a Uniswap pool can hold');
  const min = (i.amount * 9_999n) / 10_000n; // the pool may take a few wei less than asked; anything more is a wrong price
  if (tokenIs0) {
    const tickLower = Math.floor(tick / sp) * sp + sp; // strictly above the price: tDRIVE only
    if (tickLower >= i.tickUpper) throw new Error('the price is above the range');
    return { token0: token, token1: weth, fee: i.fee, sqrtPriceX96, tick, tickLower, tickUpper: i.tickUpper, amount0Desired: i.amount, amount1Desired: 0n, amount0Min: min, amount1Min: 0n };
  }
  const tickUpper = Math.floor(tick / sp) * sp; // at or below the price: tDRIVE (token1) only
  if (tickUpper < MIN_TICK) throw new Error('the start price tick is outside the range a Uniswap pool can hold');
  return { token0: weth, token1: token, fee: i.fee, sqrtPriceX96, tick, tickLower: -i.tickUpper, tickUpper, amount0Desired: 0n, amount1Desired: i.amount, amount0Min: 0n, amount1Min: min };
}
