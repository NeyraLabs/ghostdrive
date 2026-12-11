import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import {
  encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, keccak256, parseEther, parseSignature, stringToHex, toHex, zeroAddress, zeroHash,
  type Address, type Hex,
} from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const W = (await viem.getWalletClients()) as any[];
const [deployer, controller, treasury, alice, bob, carol, ev1, ev2, ev3, seller, facilitator, stranger] = W;
const as = (w: any) => ({ account: w.account });
const addr = (w: any): Address => getAddress(w.account.address);
const HOUR = 3600n;
const DAY = 86_400n;
const YEAR = 365n * DAY;
const gas: Record<string, bigint> = {};
const record = async (name: string, hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (!gas[name]) gas[name] = r.gasUsed;
  return r;
};
const now = async () => BigInt((await publicClient.getBlock()).timestamp);

// Deterministic PRNG for the property tests (same sequence every run).
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const randBig = (r: () => number, max: bigint) => (BigInt(Math.floor(r() * 2 ** 52)) * max) / 2n ** 52n;

const BOUNDS = [HOUR, 90n * DAY, parseEther('369'), parseEther('369000')] as const;
const NODE = parseEther('3690');
const EVAL = parseEther('36900');

async function stakingUnit(rewards: 'usdc+drive' | 'none' = 'usdc+drive') {
  const drive = await viem.deployContract('MockToken');
  const usdc = await viem.deployContract('Mock3009');
  const staking = await viem.deployContract('StakingVault', [
    drive.address, addr(controller), addr(treasury), rewards === 'none' ? [] : [usdc.address, drive.address], [...BOUNDS], 369n * HOUR, NODE, EVAL, addr(deployer),
  ]);
  for (const w of [alice, bob, carol, ev1, ev2, ev3]) {
    await drive.write.mint([addr(w), parseEther('1000000')]);
    await drive.write.approve([staking.address, parseEther('1000000')], as(w));
  }
  return { drive, usdc, staking };
}

describe('StakingVault: voice, bond, fee share', () => {
  it('stake mints non-transferable stDRIVE, delegates the voice to the staker and counts the wallet once', async () => {
    const { staking } = await stakingUnit();
    await record('stake', await staking.write.stake([parseEther('5000')], as(alice)));
    await staking.write.stake([parseEther('1000')], as(alice));
    assert.equal(await staking.read.balanceOf([addr(alice)]), parseEther('6000'));
    assert.equal(await staking.read.getVotes([addr(alice)]), parseEther('6000'));
    assert.equal(await staking.read.distinctWallets(), 1n);
    await assert.rejects(staking.write.transfer([addr(bob), 1n], as(alice)), /Untransferable/);
    await assert.rejects((staking.write as any).approve([addr(bob), 1n], as(alice)), /Untransferable/);
    await assert.rejects(staking.write.stake([0n], as(alice)), /ZeroAmount/);
  });

  it('unstaking ends voice and bond at once and releases DRIVE only after the delay', async () => {
    const { drive, staking } = await stakingUnit();
    await staking.write.stake([NODE], as(alice));
    assert.equal(await staking.read.isBonded([addr(alice), false]), true);
    assert.equal(await staking.read.canVoice([addr(alice)]), true);
    await record('requestUnstake', await staking.write.requestUnstake([1n], as(alice)));
    assert.equal(await staking.read.isBonded([addr(alice), false]), false);
    assert.equal(await staking.read.getVotes([addr(alice)]), NODE - 1n);
    await assert.rejects(staking.write.withdraw(as(alice)), /NotReady/);
    await networkHelpers.time.increase(369n * HOUR);
    const before = await drive.read.balanceOf([addr(alice)]);
    await record('withdraw', await staking.write.withdraw(as(alice)));
    assert.equal(await drive.read.balanceOf([addr(alice)]) - before, 1n);
    await assert.rejects(staking.write.withdraw(as(alice)), /ZeroAmount/);
    await assert.rejects(staking.write.requestUnstake([NODE], as(alice)), /ERC20InsufficientBalance/);
  });

  it('only the controller moves bonds and the delay, and only inside the bounds fixed at deploy', async () => {
    const { staking } = await stakingUnit();
    await assert.rejects(staking.write.setParams([HOUR, NODE, EVAL], as(stranger)), /NotController/);
    await assert.rejects(staking.write.setParams([HOUR - 1n, NODE, EVAL], as(controller)), /OutOfBounds/);
    await assert.rejects(staking.write.setParams([HOUR, parseEther('368'), EVAL], as(controller)), /OutOfBounds/);
    await assert.rejects(staking.write.setParams([HOUR, NODE, NODE - 1n], as(controller)), /OutOfBounds/);
    await staking.write.setParams([HOUR, parseEther('369'), parseEther('369000')], as(controller));
    assert.equal(await staking.read.nodeBond(), parseEther('369'));
    await assert.rejects(staking.write.setSlasher([addr(bob), true], as(stranger)), /NotController/);
  });

  it('the deployer names the first slashers once and keeps nothing', async () => {
    const { staking } = await stakingUnit();
    await assert.rejects(staking.write.finishSetup([[addr(bob)]], as(stranger)), /NotController/);
    await staking.write.finishSetup([[addr(bob)]], as(deployer));
    assert.equal(await staking.read.isSlasher([addr(bob)]), true);
    assert.equal(await staking.read.setup(), zeroAddress);
    await assert.rejects(staking.write.finishSetup([[addr(carol)]], as(deployer)), /NotController/);
  });

  it('a proved fault takes 3.69% (stake, then unbonding), at most 10% a year, to the treasury', async () => {
    const { drive, staking } = await stakingUnit();
    await staking.write.finishSetup([[addr(bob)]], as(deployer));
    await staking.write.stake([parseEther('100000')], as(alice));
    await assert.rejects(staking.write.slash([addr(alice), zeroHash], as(stranger)), /NotSlasher/);
    await record('slash', await staking.write.slash([addr(alice), zeroHash], as(bob)));
    assert.equal(await drive.read.balanceOf([addr(treasury)]), parseEther('3690'));
    await staking.write.requestUnstake([await staking.read.balanceOf([addr(alice)])], as(alice)); // try to run
    await staking.write.slash([addr(alice), zeroHash], as(bob)); // reaches the unbonding queue
    await staking.write.slash([addr(alice), zeroHash], as(bob));
    await staking.write.slash([addr(alice), zeroHash], as(bob)); // capped: 10% of 100,000 in the window
    assert.equal(await drive.read.balanceOf([addr(treasury)]), parseEther('10000'));
    const u = await staking.read.unbonding([addr(alice)]);
    assert.equal(u[0], parseEther('90000'));
    await networkHelpers.time.increase(YEAR);
    await staking.write.slash([addr(alice), zeroHash], as(bob)); // a new window
    assert.equal(await drive.read.balanceOf([addr(treasury)]), parseEther('10000') + (parseEther('90000') * 369n) / 10_000n);
  });

  it('fee rewards go pro rata to who staked when they arrived; nothing staked carries them forward', async () => {
    const { usdc, staking, drive } = await stakingUnit();
    await usdc.write.mint([addr(carol), 10_000_000_000n]);
    await usdc.write.approve([staking.address, 10_000_000_000n], as(carol));
    await staking.write.notifyReward([usdc.address, 300_000_000n], as(carol)); // nobody staked: carried
    assert.equal(await staking.read.carried([usdc.address]), 300_000_000n);
    await staking.write.stake([parseEther('3000')], as(alice));
    await staking.write.stake([parseEther('1000')], as(bob));
    await record('notifyReward', await staking.write.notifyReward([usdc.address, 100_000_000n], as(carol)));
    await staking.write.stake([parseEther('4000')], as(ev1)); // late: gets nothing from before
    assert.equal(await staking.read.pendingReward([usdc.address, addr(alice)]), 300_000_000n);
    assert.equal(await staking.read.pendingReward([usdc.address, addr(bob)]), 100_000_000n);
    assert.equal(await staking.read.pendingReward([usdc.address, addr(ev1)]), 0n);
    await record('claimRewards', await staking.write.claimRewards(as(alice)));
    assert.equal(await usdc.read.balanceOf([addr(alice)]), 300_000_000n);
    await assert.rejects(staking.write.notifyReward([drive.address === usdc.address ? zeroAddress : (await viem.deployContract('MockToken')).address, 1n], as(carol)), /NotRewardToken/);
  });

  it('refuses bad construction', async () => {
    const t = await viem.deployContract('MockToken');
    await assert.rejects(viem.deployContract('StakingVault', [zeroAddress, addr(controller), addr(treasury), [], [...BOUNDS], HOUR, NODE, EVAL, addr(deployer)]), /ZeroAddress/);
    await assert.rejects(viem.deployContract('StakingVault', [t.address, addr(controller), addr(treasury), [t.address, alice.account.address, bob.account.address, carol.account.address, ev1.account.address], [...BOUNDS], HOUR, NODE, EVAL, addr(deployer)]), /TooManyRewardTokens/);
    await assert.rejects(viem.deployContract('StakingVault', [t.address, addr(controller), addr(treasury), [], [2n * HOUR, HOUR, 0n, 1n], HOUR, NODE, EVAL, addr(deployer)]), /OutOfBounds/);
  });

  it('property: DRIVE held = stDRIVE supply + unbonding + DRIVE rewards owed, through random stake/unstake/slash/reward', async () => {
    const { drive, staking } = await stakingUnit();
    await staking.write.finishSetup([[addr(stranger)]], as(deployer));
    await drive.write.mint([addr(carol), parseEther('1000000')]);
    const r = rng(369);
    const who = [alice, bob, ev1, ev2];
    let rewardsIn = 0n;
    for (let i = 0; i < 60; i++) {
      const w = who[Math.floor(r() * who.length)]!;
      const op = r();
      const bal = (await staking.read.balanceOf([addr(w)])) as bigint;
      if (op < 0.4) await staking.write.stake([1n + randBig(r, parseEther('20000'))], as(w));
      else if (op < 0.6 && bal > 0n) await staking.write.requestUnstake([1n + randBig(r, bal - 1n)], as(w));
      else if (op < 0.7) await staking.write.slash([addr(w), zeroHash], as(stranger));
      else if (op < 0.85) { const a = randBig(r, parseEther('5000')); rewardsIn += a; await staking.write.notifyReward([drive.address, a], as(carol)); }
      else await staking.write.claimRewards(as(w));
      const held = (await drive.read.balanceOf([staking.address])) as bigint;
      const supply = (await staking.read.totalSupply()) as bigint;
      const unb = (await staking.read.totalUnbonding()) as bigint;
      let owed = (await staking.read.carried([drive.address])) as bigint;
      for (const x of who) owed += (await staking.read.pendingReward([drive.address, addr(x)])) as bigint;
      assert.ok(held >= supply + unb + owed - 10n, `step ${i}: held ${held} < ${supply}+${unb}+${owed}`); // rounding dust stays in the vault
      assert.ok(held - (supply + unb + owed) <= 1_000n, `step ${i}: unaccounted ${held - supply - unb - owed}`);
    }
    assert.ok(rewardsIn > 0n);
  });
});

describe('FeeRouter and FeeVault: 3.69% in the same transaction, split 50/30/20', () => {
  async function feeUnit() {
    const { drive, usdc, staking } = await stakingUnit();
    const vault = await viem.deployContract('FeeVault', [addr(controller), addr(treasury), staking.address, [5000n, 3000n, 2000n]]);
    const router = await viem.deployContract('FeeRouter', [vault.address]);
    await usdc.write.mint([addr(alice), 10_000_000_000n]);
    return { drive, usdc, staking, vault, router };
  }

  it('refuses itself as controller, treasury or staking, so the split cannot brick or trap', async () => {
    const { staking } = await feeUnit();
    // the address the next deploy from the deployer will land at
    const next = async () => getContractAddress({
      from: addr(deployer),
      nonce: BigInt(await publicClient.getTransactionCount({ address: addr(deployer) })),
    });
    await assert.rejects(
      viem.deployContract('FeeVault', [await next(), addr(treasury), staking.address, [5000n, 3000n, 2000n]]), /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('FeeVault', [addr(controller), await next(), staking.address, [5000n, 3000n, 2000n]]), /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('FeeVault', [addr(controller), addr(treasury), await next(), [5000n, 3000n, 2000n]]), /ZeroAddress/);
  });

  it('pay: the seller gets 96.31%, the vault 3.69%, nothing stays in the router', async () => {
    const { usdc, vault, router } = await feeUnit();
    await usdc.write.approve([router.address, 1_000_000_000n], as(alice));
    await record('feeRouter.pay', await router.write.pay([usdc.address, addr(seller), 1_000_000_000n, keccak256(toHex('job-1'))], as(alice)));
    assert.equal(await usdc.read.balanceOf([addr(seller)]), 963_100_000n);
    assert.equal(await usdc.read.balanceOf([vault.address]), 36_900_000n);
    assert.equal(await usdc.read.balanceOf([router.address]), 0n);
    await assert.rejects(router.write.pay([usdc.address, zeroAddress, 1n, zeroHash], as(alice)), /ZeroAddress/);
    await assert.rejects(router.write.pay([usdc.address, addr(seller), 0n, zeroHash], as(alice)), /ZeroAmount/);
  });

  it('refuses fee-on-transfer tokens', async () => {
    const { router } = await feeUnit();
    const ft = await viem.deployContract('FeeToken');
    await ft.write.mint([addr(alice), 1_000_000n]);
    await ft.write.approve([router.address, 1_000_000n], as(alice));
    await assert.rejects(router.write.pay([ft.address, addr(seller), 1_000_000n, zeroHash], as(alice)), /BadTransfer/);
  });

  it('payWithPermit: one call with an EIP-2612 permit', async () => {
    const { usdc, router, vault } = await feeUnit();
    const deadline = (await now()) + HOUR;
    const sig = await alice.signTypedData({
      domain: { name: 'Mock USDC', version: '1', chainId, verifyingContract: usdc.address },
      types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
      primaryType: 'Permit',
      message: { owner: addr(alice), spender: router.address, value: 10_000n, nonce: 0n, deadline },
    });
    const { v, r, s } = parseSignature(sig);
    await record('feeRouter.payWithPermit', await router.write.payWithPermit([usdc.address, addr(seller), 10_000n, zeroHash, deadline, Number(v), r, s], as(alice)));
    assert.equal(await usdc.read.balanceOf([vault.address]), 369n);
  });

  it('settle (x402, EIP-3009): a facilitator relays, but cannot redirect to another seller', async () => {
    const { usdc, router, vault } = await feeUnit();
    const ref = keccak256(toHex('x402-order-7')); const salt = keccak256(toHex('salt'));
    const nonce = (await router.read.orderNonce([addr(seller), ref, salt])) as Hex;
    const validBefore = (await now()) + HOUR;
    const sig = await alice.signTypedData({
      domain: { name: 'Mock USDC', version: '1', chainId, verifyingContract: usdc.address },
      types: { ReceiveWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      primaryType: 'ReceiveWithAuthorization',
      message: { from: addr(alice), to: router.address, value: 2_000_000n, validAfter: 0n, validBefore, nonce },
    });
    const { v, r, s } = parseSignature(sig);
    await assert.rejects(router.write.settle([usdc.address, addr(alice), addr(stranger), 2_000_000n, ref, salt, 0n, validBefore, Number(v), r, s], as(facilitator)), /bad signature/);
    await record('feeRouter.settle', await router.write.settle([usdc.address, addr(alice), addr(seller), 2_000_000n, ref, salt, 0n, validBefore, Number(v), r, s], as(facilitator)));
    assert.equal(await usdc.read.balanceOf([addr(seller)]), 2_000_000n - 73_800n);
    assert.equal(await usdc.read.balanceOf([vault.address]), 73_800n);
    await assert.rejects(router.write.settle([usdc.address, addr(alice), addr(seller), 2_000_000n, ref, salt, 0n, validBefore, Number(v), r, s], as(facilitator)), /used/);
  });

  it('distribute: 50/30/20 exact to the wei, remainder to the treasury; no stakers or not a reward token → stakers share to the treasury', async () => {
    const { usdc, staking, vault, drive } = await feeUnit();
    await usdc.write.mint([vault.address, 1_000_001n]);
    await vault.write.distribute([usdc.address]); // nobody staked
    assert.equal(await usdc.read.balanceOf([addr(treasury)]), 1_000_001n - 200_000n);
    assert.equal(await vault.read.liquidityHeld([usdc.address]), 200_000n);
    await staking.write.stake([NODE], as(bob));
    await usdc.write.mint([vault.address, 1_000_001n]);
    await record('feeVault.distribute', await vault.write.distribute([usdc.address]));
    const bobOwed = (await staking.read.pendingReward([usdc.address, addr(bob)])) as bigint;
    assert.ok(bobOwed <= 300_000n && bobOwed >= 299_999n, `${bobOwed}`); // rounds down by at most 1 wei; the dust stays in the vault
    assert.equal(await vault.read.liquidityHeld([usdc.address]), 400_000n);
    const other = await viem.deployContract('MockToken');
    await other.write.mint([vault.address, 100n]);
    await vault.write.distribute([other.address]);
    assert.equal(await other.read.balanceOf([addr(treasury)]), 80n);
    await assert.rejects(vault.write.withdrawLiquidity([usdc.address, addr(bob), 1n], as(stranger)), /NotController/);
    await assert.rejects(vault.write.withdrawLiquidity([usdc.address, addr(bob), 400_001n], as(controller)), /AboveHeld/);
    await vault.write.withdrawLiquidity([usdc.address, addr(bob), 400_000n], as(controller));
    await assert.rejects(vault.write.setSplit([[999n, 7000n, 2001n]], as(controller)), /BadSplit/);
    await assert.rejects(vault.write.setSplit([[5000n, 3000n, 2001n]], as(controller)), /BadSplit/);
    await assert.rejects(vault.write.setSplit([[5000n, 3000n, 2000n]], as(stranger)), /NotController/);
    await vault.write.setSplit([[7000n, 2000n, 1000n]], as(controller));
    void drive;
  });

  it('property: for random amounts, seller + fee = paid and treasury + stakers + liquidity = fee, to the wei', async () => {
    const { usdc, staking, vault, router } = await feeUnit();
    await staking.write.stake([NODE], as(bob));
    await usdc.write.mint([addr(alice), 10n ** 15n]);
    await usdc.write.approve([router.address, 10n ** 15n], as(alice));
    const r = rng(7);
    for (let i = 0; i < 40; i++) {
      const amount = 1n + randBig(r, 10n ** 12n);
      const sBefore = (await usdc.read.balanceOf([addr(seller)])) as bigint;
      const vBefore = (await usdc.read.balanceOf([vault.address])) as bigint;
      await router.write.pay([usdc.address, addr(seller), amount, zeroHash], as(alice));
      const toSeller = ((await usdc.read.balanceOf([addr(seller)])) as bigint) - sBefore;
      const fee = ((await usdc.read.balanceOf([vault.address])) as bigint) - vBefore;
      assert.equal(toSeller + fee, amount);
      assert.equal(fee, (amount * 369n) / 10_000n);
      assert.equal(await usdc.read.balanceOf([router.address]), 0n);
      const tB = (await usdc.read.balanceOf([addr(treasury)])) as bigint;
      const sB = (await usdc.read.balanceOf([staking.address])) as bigint;
      const lB = (await vault.read.liquidityHeld([usdc.address])) as bigint;
      const d = (await vault.read.distributable([usdc.address])) as bigint;
      await vault.write.distribute([usdc.address]);
      const dt = ((await usdc.read.balanceOf([addr(treasury)])) as bigint) - tB;
      const ds = ((await usdc.read.balanceOf([staking.address])) as bigint) - sB;
      const dl = ((await vault.read.liquidityHeld([usdc.address])) as bigint) - lB;
      assert.equal(dt + ds + dl, d);
      assert.equal(ds, (d * 3000n) / 10_000n);
      assert.equal(dl, (d * 2000n) / 10_000n);
    }
  });
});

describe('LiquidityManager: tranches by performance', () => {
  it('releases in order, only by the controller, after the wallet threshold and the spacing', async () => {
    const drive = await viem.deployContract('MockToken');
    const c1 = await viem.deployContract('MockCounter');
    const c2 = await viem.deployContract('MockCounter');
    const amounts = [parseEther('3690000'), parseEther('1845000'), parseEther('1845000'), parseEther('1845000')] as const;
    const lm = await viem.deployContract('LiquidityManager', [drive.address, addr(controller), addr(treasury), 90n * DAY, amounts, [0n, 3690n, 36900n, 369000n], [c1.address, c2.address]]);
    await drive.write.mint([lm.address, amounts.reduce((a: bigint, b) => a + b, 0n)]);
    await assert.rejects(lm.write.release(as(stranger)), /NotController/);
    await record('liquidity.release', await lm.write.release(as(controller))); // T0: a DAO vote only
    assert.equal(await drive.read.balanceOf([addr(treasury)]), amounts[0]);
    await c1.write.set([3000n]); await c2.write.set([690n]);
    await assert.rejects(lm.write.release(as(controller)), /TooSoon/);
    await networkHelpers.time.increase(90n * DAY);
    await c2.write.set([689n]);
    await assert.rejects(lm.write.release(as(controller)), /BelowThreshold/);
    await c2.write.set([690n]);
    await lm.write.release(as(controller));
    assert.equal(await lm.read.next(), 2n);
    await c1.write.set([400000n]);
    await networkHelpers.time.increase(90n * DAY);
    await lm.write.release(as(controller));
    await networkHelpers.time.increase(90n * DAY);
    await lm.write.release(as(controller));
    await assert.rejects(lm.write.release(as(controller)), /AllReleased/);
    assert.equal(await drive.read.balanceOf([lm.address]), 0n);
  });

  it('refuses bad construction and an underfunded tranche', async () => {
    const drive = await viem.deployContract('MockToken');
    const c = await viem.deployContract('MockCounter');
    const a = [1n, 1n, 1n, 1n] as const;
    await assert.rejects(viem.deployContract('LiquidityManager', [drive.address, addr(controller), addr(treasury), 0n, a, [1n, 2n, 3n, 4n], [c.address]]), /BadParams/);
    await assert.rejects(viem.deployContract('LiquidityManager', [drive.address, addr(controller), addr(treasury), 0n, a, [0n, 3n, 2n, 4n], [c.address]]), /BadParams/);
    await assert.rejects(viem.deployContract('LiquidityManager', [drive.address, addr(controller), addr(treasury), 0n, a, [0n, 1n, 2n, 3n], []]), /BadParams/);
    await assert.rejects(viem.deployContract('LiquidityManager', [drive.address, addr(controller), addr(treasury), 0n, [0n, 1n, 1n, 1n] as const, [0n, 1n, 2n, 3n], [c.address]]), /BadParams/);
    const lm = await viem.deployContract('LiquidityManager', [drive.address, addr(controller), addr(treasury), 0n, a, [0n, 1n, 2n, 3n], [c.address]]);
    await assert.rejects(lm.write.release(as(controller)), /Underfunded/);
  });
});


describe('gas', () => { it('per action', () => { console.log('  gas per action:', Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, Number(v)]))); }); });

void getAddress; void deployer; void stringToHex; void encodeFunctionData; void encodeAbiParameters;
