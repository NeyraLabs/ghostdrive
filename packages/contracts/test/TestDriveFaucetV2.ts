import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, parseEther } from 'viem';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const [, relayer, alice, bob] = (await viem.getWalletClients()) as any[];
const DAY = 86_400;
const DRIP = parseEther('369');
const as = (w: any) => ({ account: w.account });

const TYPES = { Claim: [{ name: 'to', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] } as const;

async function setup(fund = DRIP * 3n) {
  const token = await viem.deployContract('MockToken');
  const faucet = await viem.deployContract('TestDriveFaucetV2', [token.address, DRIP, DAY]);
  if (fund > 0n) await token.write.mint([faucet.address, fund]);
  return { token, faucet };
}

async function sign(w: any, faucet: `0x${string}`, nonce: bigint, deadline: bigint, to = w.account.address) {
  return w.signTypedData({
    account: w.account,
    domain: { name: 'Ghostdrive Test DRIVE Faucet', version: '1', chainId, verifyingContract: faucet },
    types: TYPES, primaryType: 'Claim', message: { to, nonce, deadline },
  }) as Promise<`0x${string}`>;
}

async function later(seconds: number): Promise<bigint> {
  return BigInt(await networkHelpers.time.latest()) + BigInt(seconds);
}

describe('TestDriveFaucetV2', () => {
  it('lets anyone submit a wallet’s signed claim and pay the gas; the tokens go to the wallet', async () => {
    const { token, faucet } = await setup();
    const deadline = await later(600);
    const sig = await sign(alice, faucet.address, 0n, deadline);
    const before = await publicClient.getBalance({ address: alice.account.address });
    await faucet.write.dripFor([alice.account.address, deadline, sig], as(relayer));
    assert.equal(await token.read.balanceOf([alice.account.address]), DRIP);
    assert.equal(await token.read.balanceOf([relayer.account.address]), 0n);
    assert.equal(await publicClient.getBalance({ address: alice.account.address }), before); // alice paid no gas
    assert.equal(await faucet.read.nonces([alice.account.address]), 1n);
  });

  it('refuses a replayed signature', async () => {
    const { faucet } = await setup();
    const deadline = await later(10 * DAY);
    const sig = await sign(alice, faucet.address, 0n, deadline);
    await faucet.write.dripFor([alice.account.address, deadline, sig], as(relayer));
    await networkHelpers.time.increase(DAY);
    await assert.rejects(faucet.write.dripFor([alice.account.address, deadline, sig], as(relayer)), /BadSignature/);
  });

  it('refuses an expired claim', async () => {
    const { faucet } = await setup();
    const deadline = await later(60);
    const sig = await sign(alice, faucet.address, 0n, deadline);
    await networkHelpers.time.increase(120);
    await assert.rejects(faucet.write.dripFor([alice.account.address, deadline, sig], as(relayer)), /Expired/);
  });

  it('refuses a claim signed by someone else, or for another wallet', async () => {
    const { faucet } = await setup();
    const deadline = await later(600);
    // bob signs a claim naming alice: the tokens would go to alice without her asking
    const bobForAlice = await sign(bob, faucet.address, 0n, deadline, alice.account.address);
    await assert.rejects(faucet.write.dripFor([alice.account.address, deadline, bobForAlice], as(relayer)), /BadSignature/);
    // alice's own claim cannot be redirected to bob
    const aliceSig = await sign(alice, faucet.address, 0n, deadline);
    await assert.rejects(faucet.write.dripFor([bob.account.address, deadline, aliceSig], as(relayer)), /BadSignature/);
    // a claim for another faucet (another domain) does not work here
    const other = await setup();
    const elsewhere = await sign(alice, other.faucet.address, 0n, deadline);
    await assert.rejects(faucet.write.dripFor([alice.account.address, deadline, elsewhere], as(relayer)), /BadSignature/);
  });

  it('gives once per interval, signed or not', async () => {
    const { faucet } = await setup();
    await faucet.write.drip(as(alice));
    const deadline = await later(600);
    const sig = await sign(alice, faucet.address, 0n, deadline);
    await assert.rejects(faucet.write.dripFor([alice.account.address, deadline, sig], as(relayer)), /TooSoon/);
    // the failed claim did not use the nonce: the same signature works once the day has passed
    assert.equal(await faucet.read.nonces([alice.account.address]), 0n);
    await networkHelpers.time.increase(DAY);
    const deadline2 = await later(600);
    const sig2 = await sign(alice, faucet.address, 0n, deadline2);
    await faucet.write.dripFor([alice.account.address, deadline2, sig2], as(relayer));
    assert.equal(await faucet.read.nextDripAt([alice.account.address]), BigInt(await networkHelpers.time.latest()) + BigInt(DAY));
  });

  it('says Empty when it runs out', async () => {
    const { faucet } = await setup(0n);
    const deadline = await later(600);
    const sig = await sign(alice, faucet.address, 0n, deadline);
    await assert.rejects(faucet.write.dripFor([alice.account.address, deadline, sig], as(relayer)), /Empty/);
  });

  it('has no owner and no way to take the tokens out', async () => {
    const { faucet } = await setup();
    const abi = faucet.abi as readonly { type: string; name?: string; stateMutability?: string }[];
    const writes = abi.filter((x) => x.type === 'function' && x.stateMutability !== 'view' && x.stateMutability !== 'pure').map((x) => x.name).sort();
    assert.deepEqual(writes, ['drip', 'dripFor']);
    assert.notEqual(getAddress(await faucet.read.token()), getAddress(alice.account.address));
  });

  it('refuses a zero amount or interval, which would lock or drain the fund', async () => {
    const { token } = await setup(0n);
    // amount 0: every drip transfers nothing and the funded tokens can never leave (no owner, no withdraw);
    // interval 0: the once-per-interval check never fires, so one wallet can drain the faucet at once.
    await assert.rejects(viem.deployContract('TestDriveFaucetV2', [token.address, 0n, DAY]), /BadParams/);
    await assert.rejects(viem.deployContract('TestDriveFaucetV2', [token.address, DRIP, 0]), /BadParams/);
    await assert.rejects(viem.deployContract('TestDriveFaucet', [token.address, 0n, DAY]), /BadParams/);
    await assert.rejects(viem.deployContract('TestDriveFaucet', [token.address, DRIP, 0]), /BadParams/);
  });

  it('refuses to deploy on Base mainnet', async () => {
    const main = await network.create({ override: { chainId: 8453 } });
    const token = await main.viem.deployContract('MockToken');
    await assert.rejects(main.viem.deployContract('TestDriveFaucetV2', [token.address, DRIP, DAY]), /NotATestnet/);
  });
});
