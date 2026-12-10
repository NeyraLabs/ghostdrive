/**
 * Regression tests for defects found and fixed in the existing contracts. Each `it` reproduces one finding
 * and asserts the fixed behaviour; on the pre-fix contracts every one of them fails.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { hexToBytes, keccak256, stringToHex, zeroAddress, type Hex } from 'viem';
import { StorageTree, answerEpoch, type SegmentProof } from '../../protocol/dist/index.js';
import { emissionTable } from '../../protocol/src/emission.ts';
import { anchorTypedData, miningRootTypedData } from '../scripts/lib/signing.ts';

const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const [deployer, provider, attacker, e1, e2, guardian, other, carol] = await viem.getWalletClients();
const DE = stringToHex('DE', { size: 2 });
const Z = `0x${'0'.repeat(64)}` as Hex;
const FOREVER = 2n ** 64n - 1n;
const DAY = 86_400n;
const hex = (s: string): Hex => `0x${s}`;
const toArgs = (proofs: SegmentProof[]) => [proofs.map((p) => hex(p.segment)), proofs.map((p) => p.path.map(hex))] as const;

async function market(slashBps = 2000) {
  const drive = await viem.deployContract('MockToken');
  const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
  const registry = await viem.deployContract('ProviderRegistry', [drive.address, 100n, 7n * DAY, escrow.address, slashBps]);
  await drive.write.mint([provider!.account.address, 1000n]);
  await drive.write.approve([registry.address, 1000n], { account: provider!.account });
  await registry.write.register(['/ip4/1.2.3.4/tcp/1/p2p/x', 1n, 10, DE, 1000n], { account: provider!.account });
  return { drive, escrow, registry };
}

async function beacon(escrow: { read: { epochStart: (a: [bigint, bigint]) => Promise<bigint> } }, id: bigint, epoch: bigint): Promise<Uint8Array> {
  const start = await escrow.read.epochStart([id, epoch]);
  const now = await publicClient.getBlockNumber();
  if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
  return hexToBytes((await publicClient.getBlock({ blockNumber: start })).hash);
}

async function vaultWith(window = DAY, start?: bigint) {
  const token = await viem.deployContract('MockToken');
  const now = BigInt((await publicClient.getBlock()).timestamp);
  const vault = await viem.deployContract('MiningVault', [
    token.address, emissionTable() as never, start ?? now - 400n * DAY, window, deployer!.account.address,
    guardian!.account.address, [e1!.account.address, e2!.account.address], 2n,
  '0x0000000000000000000000000000000000000000']);
  return { token, vault };
}
type Vault = Awaited<ReturnType<typeof vaultWith>>['vault'];

async function signRoot(vault: Vault, signers: typeof e1[], epoch: bigint, root: Hex, total: bigint, validUntil = FOREVER, prev?: { epoch: bigint; root: Hex }) {
  const [curRoot, , , curEpoch] = await vault.read.current();
  const td = miningRootTypedData(vault.address, chainId, {
    epoch, root, cumulativeTotal: total, proofHash: Z, prevEpoch: prev?.epoch ?? curEpoch, prevRoot: prev?.root ?? curRoot, validUntil,
  });
  return Promise.all(signers.map((s) => s!.signTypedData({ account: s!.account, ...td })));
}

describe('a deal owner cannot force a failure with a hostile token, nor farm the registry bond', () => {
  it('an honest proof is accepted and credited even when the token refuses transfers to the provider', async () => {
    const { escrow, registry, drive } = await market();
    const trap = await viem.deployContract('TrapToken', [], { client: { wallet: attacker! } });
    await trap.write.mint([attacker!.account.address, 10n ** 30n], { account: attacker!.account });
    await trap.write.approve([escrow.address, 10n ** 30n], { account: attacker!.account });
    const tree = await StorageTree.build([new Uint8Array(4096).fill(7)]);
    const root = hex(tree.commitment().root);
    await escrow.write.createDeal([provider!.account.address, trap.address, root, 4n, 10n, 4n, 10n ** 24n, 0n, 2], { account: attacker!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: provider!.account });
    await trap.write.arm([provider!.account.address], { account: attacker!.account });
    const proofs = await answerEpoch(tree, await beacon(escrow, id, 0n), id, 0n, 2);
    // Before the fix this reverted with "trap" (push payment in submitProof), so the deal failed.
    await escrow.write.submitProof([id, 0n, '0x', ...toArgs(proofs)], { account: provider!.account });
    assert.equal(await escrow.read.proven([id, 0n]), true);
    assert.equal(await escrow.read.owed([trap.address, provider!.account.address]), 10n ** 24n);
    // Even if the deal fails later, the registry refuses to slash a deal that is not in its own token.
    await networkHelpers.mine(20);
    await trap.write.arm([zeroAddress], { account: attacker!.account });
    await escrow.write.settle([id, 10n]);
    assert.equal((await escrow.read.deals([id]))[13], 2, 'Failed');
    const before = await drive.read.balanceOf([attacker!.account.address]);
    await assert.rejects(registry.write.slash([provider!.account.address, id], { account: attacker!.account }), /NotSlashable/);
    assert.equal(await drive.read.balanceOf([attacker!.account.address]), before);
    assert.equal((await registry.read.providerOf([provider!.account.address])).stake, 1000n);
  });

  it('a slash is capped at the value the owner put into the deal', async () => {
    const { escrow, registry, drive } = await market(5000); // 50% of a 1000 bond would be 500
    await drive.write.mint([attacker!.account.address, 1000n]);
    await drive.write.approve([escrow.address, 1000n], { account: attacker!.account });
    await escrow.write.createDeal([provider!.account.address, drive.address, keccak256('0x01'), 4n, 3n, 4n, 2n, 0n, 2], { account: attacker!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: provider!.account });
    await networkHelpers.mine(20);
    await escrow.write.settle([id, 10n]);
    await registry.write.slash([provider!.account.address, id], { account: carol!.account });
    assert.equal((await registry.read.providerOf([provider!.account.address])).stake, 1000n - 6n, 'capped at 2 × 3 = 6');
  });

  it('a fee-on-transfer token cannot open a deal (escrow takes exactly what it books)', async () => {
    const { escrow } = await market();
    const fee = await viem.deployContract('FeeToken');
    await fee.write.mint([attacker!.account.address, 10_000n]);
    await fee.write.approve([escrow.address, 10_000n], { account: attacker!.account });
    await assert.rejects(escrow.write.createDeal([provider!.account.address, fee.address, keccak256('0x01'), 4n, 3n, 4n, 100n, 0n, 2], { account: attacker!.account }), /BadTransfer/);
  });

  it('a deal cannot be longer than MAX_EPOCHS (no epoch arithmetic overflow)', async () => {
    const { escrow, drive } = await market();
    await assert.rejects(escrow.write.createDeal([provider!.account.address, drive.address, keccak256('0x01'), 4n, 100_001n, 4n, 0n, 0n, 2], { account: attacker!.account }), /BadParams/);
  });
});

describe('a provider cannot withdraw its bond while a deal it accepted can still fail', () => {
  it('open deals block withdrawal; after the last deal ends, unbonding runs again', async () => {
    const { escrow, registry, drive } = await market();
    await drive.write.mint([other!.account.address, 1000n]);
    await drive.write.approve([escrow.address, 1000n], { account: other!.account });
    await escrow.write.createDeal([provider!.account.address, drive.address, keccak256('0x02'), 4n, 50n, 4n, 1n, 0n, 2], { account: other!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: provider!.account });
    await registry.write.requestExit({ account: provider!.account });
    await networkHelpers.time.increase(8n * DAY);
    // Before the fix: withdraw succeeded here and the later failure could not be slashed.
    await assert.rejects(registry.write.withdraw({ account: provider!.account }), /DealsOpen/);
    await networkHelpers.mine(20);
    await escrow.write.settle([id, 100n]);
    await registry.write.slash([provider!.account.address, id], { account: carol!.account }); // still slashable
    await assert.rejects(registry.write.withdraw({ account: provider!.account }), /StillBonded/);
    await networkHelpers.time.increase(7n * DAY);
    await registry.write.withdraw({ account: provider!.account });
  });
});

describe('pause stops the challenge clock', () => {
  it('a root cannot finalize while paused, the guardian can still veto, and unpause extends the window', async () => {
    const { vault } = await vaultWith();
    const leaf = keccak256(keccak256(`0x${other!.account.address.slice(2).padStart(64, '0')}${(1000n).toString(16).padStart(64, '0')}` as Hex));
    await vault.write.propose([1n, leaf, 1000n, Z, FOREVER, await signRoot(vault, [e1, e2], 1n, leaf, 1000n)]);
    await vault.write.pause({ account: guardian!.account });
    await networkHelpers.time.increase(2n * DAY);
    await vault.write.finalize({ account: other!.account });
    assert.equal((await vault.read.current())[0], Z, 'not final while paused');
    await vault.write.unpause();
    await networkHelpers.time.increase(DAY / 2n);
    await vault.write.finalize();
    assert.equal((await vault.read.current())[0], Z, 'paused time is added to the window');
    await vault.write.pause({ account: guardian!.account });
    await networkHelpers.time.increase(30n * DAY);
    await vault.write.veto({ account: guardian!.account }); // before the fix: NothingPending
    assert.equal((await vault.read.pending())[4], 0n);
  });
});

describe('one signed root cannot brick the vault', () => {
  it('epochs are consecutive: 2^64 − 1 is refused and the next epoch still works after a veto', async () => {
    const { vault } = await vaultWith();
    await assert.rejects(vault.write.propose([FOREVER, Z, 0n, Z, FOREVER, await signRoot(vault, [e1, e2], FOREVER, Z, 0n)]), /EpochNotNext/);
    await vault.write.propose([1n, keccak256('0x01'), 0n, Z, FOREVER, await signRoot(vault, [e1, e2], 1n, keccak256('0x01'), 0n)]);
    await vault.write.veto({ account: guardian!.account });
    await vault.write.propose([2n, keccak256('0x02'), 0n, Z, FOREVER, await signRoot(vault, [e1, e2], 2n, keccak256('0x02'), 0n)]);
  });

  it('the challenge window is bounded (1 hour … 30 days)', async () => {
    await assert.rejects(vaultWith(0n), /BadWindow/);
    await assert.rejects(vaultWith(31n * DAY), /BadWindow/);
    await assert.rejects(vaultWith(2n ** 64n - 1n), /BadWindow/);
  });
});

describe('committee change, signature binding, two-step admin', () => {
  it('setCommittee drops a pending root signed by the old committee', async () => {
    const { vault } = await vaultWith();
    await vault.write.propose([1n, keccak256('0x01'), 0n, Z, FOREVER, await signRoot(vault, [e1, e2], 1n, keccak256('0x01'), 0n)]);
    await vault.write.setCommittee([[e1!.account.address, other!.account.address], 2n]);
    assert.equal((await vault.read.pending())[4], 0n);
  });

  it('a signature expires and is bound to the root it builds on', async () => {
    const { vault } = await vaultWith();
    const now = BigInt((await publicClient.getBlock()).timestamp);
    await assert.rejects(vault.write.propose([1n, keccak256('0x01'), 0n, Z, now - 1n, await signRoot(vault, [e1, e2], 1n, keccak256('0x01'), 0n, now - 1n)]), /SignatureExpired/);
    // Signed over a different previous root: does not count.
    const wrongPrev = await signRoot(vault, [e1, e2], 1n, keccak256('0x01'), 0n, FOREVER, { epoch: 0n, root: keccak256('0x99') });
    await assert.rejects(vault.write.propose([1n, keccak256('0x01'), 0n, Z, FOREVER, wrongPrev]), /NotEnoughSignatures/);
    // More signatures than evaluators: refused before any recovery loop.
    const s = await signRoot(vault, [e1, e2], 1n, keccak256('0x01'), 0n);
    await assert.rejects(vault.write.propose([1n, keccak256('0x01'), 0n, Z, FOREVER, [...s, ...s]]), /TooManySignatures/);
  });

  it('a proposal signed over a stale parent does not count once the pending root can finalize', async () => {
    const { vault } = await vaultWith();
    const rootA = keccak256('0x01');
    const rootB = keccak256('0x02');
    await vault.write.propose([1n, rootA, 0n, Z, FOREVER, await signRoot(vault, [e1, e2], 1n, rootA, 0n)]);
    await networkHelpers.time.increase(2n * DAY);
    // The window has passed but nobody finalized, so `current` is still genesis and signRoot binds
    // epoch 2 to the genesis parent. Before the fix, propose() computed the digest against genesis
    // and only then finalized epoch 1 inside _propose, so these stale-parent signatures counted.
    const stale = await signRoot(vault, [e1, e2], 2n, rootB, 0n);
    await assert.rejects(vault.write.propose([2n, rootB, 0n, Z, FOREVER, stale]), /NotEnoughSignatures/);
    // Signed over the true parent (epoch 1), the same proposal is accepted and finalizes epoch 1.
    const fresh = await signRoot(vault, [e1, e2], 2n, rootB, 0n, FOREVER, { epoch: 1n, root: rootA });
    await vault.write.propose([2n, rootB, 0n, Z, FOREVER, fresh]);
    assert.equal((await vault.read.current())[3], 1n);
    assert.equal((await vault.read.pending())[3], 2n);
  });

  it('admin moves in two steps; the old admin keeps control until the new one accepts', async () => {
    const { vault } = await vaultWith();
    await vault.write.transferAdmin([other!.account.address]);
    assert.equal((await vault.read.admin()).toLowerCase(), deployer!.account.address.toLowerCase());
    await assert.rejects(vault.write.acceptAdmin({ account: carol!.account }), /NotPendingAdmin/);
    await vault.write.acceptAdmin({ account: other!.account });
    assert.equal((await vault.read.admin()).toLowerCase(), other!.account.address.toLowerCase());
    await assert.rejects(vault.write.unpause(), /NotAdmin/);
  });
});

describe('RegistryAnchor needs the committee and bounds the count', () => {
  async function anchor() {
    const a = await viem.deployContract('RegistryAnchor', [keccak256('0x01'), keccak256('0x02'), [e1!.account.address, e2!.account.address, other!.account.address], 2n, 1n, (await viem.getWalletClients())[0]!.account.address]);
    await a.write.setPublisher([deployer!.account.address, true]);
    return a;
  }
  const sign = async (a: Awaited<ReturnType<typeof anchor>>, who: typeof e1[], head: Hex, count: bigint, baseHead: Hex, baseCount: bigint, proofHash: Hex) => {
    const td = anchorTypedData(a.address, chainId, { head, count, baseHead, baseCount, proofHash });
    return Promise.all(who.map((w) => w!.signTypedData({ account: w!.account, ...td })));
  };

  it('a publisher alone cannot anchor; one bad count cannot brick it', async () => {
    const a = await anchor();
    const head = keccak256('0x03');
    await assert.rejects(a.write.publish([head, 5n, Z, 0n, keccak256('0x04'), []]), /NotEnoughSignatures/);
    await assert.rejects(a.write.publish([head, 2n ** 64n - 1n, Z, 0n, keccak256('0x04'), await sign(a, [e1, e2], head, 2n ** 64n - 1n, Z, 0n, keccak256('0x04'))]), /CountStepTooLarge/);
    await assert.rejects(a.write.publish([head, 5n, Z, 0n, keccak256('0x04'), await sign(a, [e1, carol], head, 5n, Z, 0n, keccak256('0x04'))]), /NotEnoughSignatures/);
    await a.write.publish([head, 5n, Z, 0n, keccak256('0x04'), await sign(a, [e1, e2], head, 5n, Z, 0n, keccak256('0x04'))]);
    assert.equal(await a.read.latestCount(), 5n);
  });
});
