import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { launchPosition, sqrtPriceX96Of, tickOfPrice } from '../scripts/lib/poolV5.ts';

const TDRIVE = '0x369dF5A47F35404bf56806cECb1596AF0F11ACCB';
const WETH = '0x4200000000000000000000000000000000000006';

describe('v5 pool launch maths', () => {
  it('prices $0.08 at ETH $2,116.53 as tick -101838 (Uniswap: 1.0001^tick = WETH per tDRIVE)', () => {
    assert.equal(tickOfPrice('0.08', '2116.53'), -101838);
    const sqrt = sqrtPriceX96Of('0.08', '2116.53');
    const price = Number(sqrt * sqrt) / 2 ** 192;
    assert.ok(Math.abs(price - 0.08 / 2116.53) / (0.08 / 2116.53) < 1e-9);
  });

  it('a 0x369 token sorts before WETH, so the position holds token0 only, starting at the next tick above the price', () => {
    const p = launchPosition({ token: TDRIVE, weth: WETH, priceUsd: '0.08', ethUsd: '2116.53', fee: 10000, tickSpacing: 200, tickUpper: 887200, amount: 3_690_000n * 10n ** 18n });
    assert.equal(p.token0.toLowerCase(), TDRIVE.toLowerCase());
    assert.equal(p.tickLower, -101800);
    assert.ok(p.tickLower > p.tick && p.tickLower % 200 === 0);
    assert.equal(p.tickUpper, 887200);
    assert.equal(p.amount0Desired, 3_690_000n * 10n ** 18n);
    assert.equal(p.amount1Desired, 0n);
    assert.equal(p.amount1Min, 0n);
    assert.ok(p.amount0Min >= (p.amount0Desired * 9_999n) / 10_000n);
  });

  it('a token that sorts after WETH is token1: the price inverts and the range goes below it', () => {
    const late = '0xF369000000000000000000000000000000000369';
    const p = launchPosition({ token: late, weth: WETH, priceUsd: '0.08', ethUsd: '2116.53', fee: 10000, tickSpacing: 200, tickUpper: 887200, amount: 10n ** 18n });
    assert.equal(p.token1.toLowerCase(), late.toLowerCase());
    assert.equal(p.tick, 101837); // 1.0001^tick = tDRIVE per WETH
    assert.ok(p.tickUpper < p.tick && p.tickUpper % 200 === 0);
    assert.equal(p.amount1Desired, 10n ** 18n);
    assert.equal(p.amount0Desired, 0n);
  });
  it('v6 pairs with Circle USDC (6 decimals): tDRIVE sorts after it, so the range ends at the $0.08 price and holds tDRIVE only', () => {
    const tdrive = '0x3690000000000000000000000000000000000369';
    const usdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
    const p = launchPosition({ token: tdrive, weth: usdc, priceUsd: '0.08', ethUsd: '1', fee: 10000, tickSpacing: 200, tickUpper: 887200, amount: 3_690_000n * 10n ** 18n, quoteDecimals: 6 });
    assert.equal(p.token0.toLowerCase(), usdc.toLowerCase());
    assert.equal(p.tick, 301582); // 1.0001^tick = 10^18 / (0.08 · 10^6) tDRIVE units per USDC unit
    assert.equal(p.tickUpper, Math.floor(301582 / 200) * 200);
    assert.equal(p.tickLower, -887200);
    assert.equal(p.amount1Desired, 3_690_000n * 10n ** 18n);
    assert.equal(p.amount0Desired, 0n);
    // the start price reproduces: (sqrtPriceX96 / 2^96)^2 ≈ 1.25e13
    const price = Number(p.sqrtPriceX96) ** 2 / 2 ** 192;
    assert.ok(Math.abs(price / 1.25e13 - 1) < 1e-9, String(price));
  });

  it('refuses a launch position outside Uniswap tick, fee and sqrt-price bounds', () => {
    const base = { token: TDRIVE, weth: WETH, priceUsd: '0.08', ethUsd: '2116.53', fee: 10000, tickSpacing: 200, tickUpper: 887200, amount: 10n ** 18n };
    assert.throws(() => launchPosition({ ...base, tickUpper: 887400 }), /tickUpper/);
    assert.throws(() => launchPosition({ ...base, tickSpacing: -200 }), /tick spacing/);
    assert.throws(() => launchPosition({ ...base, fee: 1_000_000 }), /pool fee/);
    // 1e-40 USD: tick -921081 and sqrtPriceX96 below MIN_SQRT_RATIO; the pool could not initialise there
    assert.throws(() => launchPosition({ ...base, priceUsd: '0.' + '0'.repeat(39) + '1', ethUsd: '1' }), /sqrt price|tick/);
  });
});
