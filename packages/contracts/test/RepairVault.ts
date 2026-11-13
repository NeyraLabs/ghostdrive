import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, encodeAbiParameters, zeroAddress, type Hex } from 'viem';
import { StorageTree, repairProof, repairRootsHash, segmentTag } from '../../protocol/dist/index.js';

const { viem, networkHelpers } = await network.create();
const [owner, delegate, provider, stranger, provider2] = await viem.getWalletClients();
const hex = (s: string): Hex => `0x${s}`;
const SET = hex('11'.repeat(32));

function data(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

/** A file of three shards: the vault commits to their roots, by index. */
async function fileShards() {
  const trees = await Promise.all([1, 2, 3].map((s) => StorageTree.build([data(3 * 1024, s)])));
  const shards = trees.map((t, index) => ({ index, root: t.commitment().root, segmentCount: t.commitment().segmentCount }));
  return { shards, rootsHash: hex(await repairRootsHash(shards)) };
}

async function deploy(budget = 1_000n, opts: { maxEpochs?: bigint; maxPrice?: bigint; ttl?: bigint; unique?: boolean } = {}) {
  const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]); // drand off (dev chain)
  const vault = await viem.deployContract('RepairVault', [escrow.address]);
  const token = await viem.deployContract('MockToken');
  for (const w of [owner!, provider!, provider2!]) await token.write.mint([w.account.address, 10_000n]);
  await token.write.approve([vault.address, 10_000n], { account: owner!.account });
  for (const w of [provider!, provider2!]) await token.write.approve([escrow.address, 10_000n], { account: w.account });
  const { shards: plain, rootsHash: plainHash } = await fileShards();
  // unique replicas: the shards are bound by index and segment count (their tag), not by a root
  const shards = opts.unique ? plain.map((x) => ({ ...x, root: segmentTag(x.segmentCount) })) : plain;
  const rootsHash = opts.unique ? hex(await repairRootsHash(shards)) : plainHash;
  const now = BigInt((await (await viem.getPublicClient()).getBlock()).timestamp);
  await vault.write.open([SET, token.address, budget, rootsHash, now + (opts.ttl ?? 86_400n), opts.maxEpochs ?? 10n, opts.maxPrice ?? 10n, [delegate!.account.address], opts.unique ?? false], { account: owner!.account });
  const id = await vault.read.budgetId([owner!.account.address, SET]);
  return { escrow, vault, token, shards, id };
}

type Ctx = Awaited<ReturnType<typeof deploy>>;
async function repair(c: Ctx, index: number, opts: { as?: typeof delegate; price?: bigint; epochs?: bigint; root?: string; proofOf?: number; prov?: typeof provider; segments?: number; nonce?: Hex } = {}) {
  const s = c.shards[index]!;
  const proof = (await repairProof(c.shards, opts.proofOf ?? index)).map(hex);
  return c.vault.write.repair([
    c.id, hex(opts.root ?? s.root), index, proof, (opts.prov ?? provider)!.account.address, BigInt(opts.segments ?? s.segmentCount),
    opts.epochs ?? 3n, 10n, opts.price ?? 10n, 50n, 2, opts.nonce ?? hex('00'.repeat(16)),
  ], { account: (opts.as ?? delegate)!.account });
}

const budgetOf = async (c: Ctx) => (await c.vault.read.budgets([c.id]))[6];

describe('RepairVault', () => {
  it('a delegate opens a replacement deal for one of the file\'s shards, paid from the budget, owned by the vault', async () => {
    const c = await deploy();
    await repair(c, 1);
    const dealId = await c.escrow.read.dealCount();
    const deal = await c.escrow.read.deals([dealId]);
    assert.equal(deal[0].toLowerCase(), c.vault.address.toLowerCase()); // refunds come back to the vault
    assert.equal(deal[3], hex(c.shards[1]!.root));
    assert.equal(await budgetOf(c), 1_000n - 30n);
    assert.equal(await c.vault.read.budgetOfDeal([dealId]), c.id);
    await c.escrow.write.acceptDeal([dealId], { account: provider!.account });
    assert.equal((await c.escrow.read.deals([dealId]))[13], 1); // Active
  });

  it('refuses strangers, shards that are not the file\'s, a wrong index, prices and terms over the caps, and an empty budget', async () => {
    const c = await deploy(40n);
    await assert.rejects(repair(c, 0, { as: stranger }), /NotDelegate/);
    await assert.rejects(repair(c, 0, { root: 'ee'.repeat(32) }), /NotInSet/);
    await assert.rejects(repair(c, 0, { proofOf: 1 }), /NotInSet/);
    await assert.rejects(repair(c, 0, { price: 11n }), /OverCap/);
    await assert.rejects(repair(c, 0, { epochs: 11n }), /OverCap/);
    await repair(c, 0); // 30 of 40
    await assert.rejects(repair(c, 1), /OverBudget/);
  });

  it('one repair at a time per shard: a second delegate cannot pay again while the first deal is open', async () => {
    const c = await deploy();
    await c.vault.write.setDelegate([c.id, stranger!.account.address, true], { account: owner!.account });
    await repair(c, 2);
    await assert.rejects(repair(c, 2, { as: stranger }), /RepairInFlight/);
    await repair(c, 0, { as: stranger }); // another shard is fine
  });

  it('a refused offer is cancelled and the budget gets the whole escrow back', async () => {
    const c = await deploy();
    await repair(c, 0);
    const dealId = await c.escrow.read.dealCount();
    await c.vault.write.cancel([dealId], { account: delegate!.account });
    assert.equal(await budgetOf(c), 1_000n);
    assert.equal(await c.token.read.balanceOf([c.vault.address]), 1_000n);
    await repair(c, 0); // the shard can be repaired again
  });

  it('a failed repair deal refunds the unpaid epochs and the provider\'s stake into the budget', async () => {
    const c = await deploy();
    await repair(c, 1);
    const dealId = await c.escrow.read.dealCount();
    await c.escrow.write.acceptDeal([dealId], { account: provider!.account });
    await networkHelpers.mine(25); // two epochs without proofs
    await c.escrow.write.settle([dealId, 10n], { account: stranger!.account });
    assert.equal((await c.escrow.read.deals([dealId]))[13], 2); // Failed
    await c.vault.write.reclaim([dealId], { account: stranger!.account });
    assert.equal(await budgetOf(c), 1_000n + 50n); // 30 back plus the 50 stake
    await assert.rejects(c.vault.write.reclaim([dealId], { account: stranger!.account }), /AlreadyReclaimed/);
    await repair(c, 1, { prov: provider2 }); // and the shard can be placed again
  });

  it('a delegate of one file cannot spend another file\'s budget', async () => {
    const c = await deploy();
    const other = hex('22'.repeat(32));
    const now = BigInt((await (await viem.getPublicClient()).getBlock()).timestamp);
    await c.vault.write.open([other, c.token.address, 500n, hex(await repairRootsHash(c.shards)), now + 86_400n, 10n, 10n, [stranger!.account.address], false], { account: owner!.account });
    const otherId = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [owner!.account.address, other]));
    const s = c.shards[0]!;
    await assert.rejects(c.vault.write.repair([otherId, hex(s.root), 0, (await repairProof(c.shards, 0)).map(hex), provider!.account.address, BigInt(s.segmentCount), 3n, 10n, 10n, 50n, 2, hex('00'.repeat(16))], { account: delegate!.account }), /NotDelegate/);
  });

  it('an expired budget repairs nothing; the owner takes back what is left', async () => {
    const c = await deploy(1_000n, { ttl: 3_600n });
    await networkHelpers.time.increase(3_601);
    await assert.rejects(repair(c, 0), /Expired/);
    const before = await c.token.read.balanceOf([owner!.account.address]);
    await c.vault.write.withdraw([c.id], { account: owner!.account });
    assert.equal(await c.token.read.balanceOf([owner!.account.address]), before + 1_000n);
  });

  it('a declared exit stops repairs and refunds the budget, while open repair deals run on', async () => {
    const c = await deploy();
    await repair(c, 0);
    const dealId = await c.escrow.read.dealCount();
    await c.escrow.write.acceptDeal([dealId], { account: provider!.account });
    await assert.rejects(c.vault.write.withdraw([c.id], { account: owner!.account }), /StillOpen/);
    await assert.rejects(c.vault.write.exit([c.id], { account: delegate!.account }), /NotOwner/);
    const before = await c.token.read.balanceOf([owner!.account.address]);
    await c.vault.write.exit([c.id], { account: owner!.account });
    assert.equal(await c.token.read.balanceOf([owner!.account.address]), before + 970n);
    await assert.rejects(repair(c, 1), /ExitedBudget/);
    assert.equal((await c.escrow.read.deals([dealId]))[13], 1); // the surviving copy is still Active
  });

  it('unique replicas: a repair deal\'s fresh whitened root is accepted for the right shard size, and its nonce is published', async () => {
    const c = await deploy(1_000n, { unique: true });
    const nonce = hex('ab'.repeat(16));
    await repair(c, 1, { root: '77'.repeat(32), nonce }); // a whitened copy: any root, right index and size
    const dealId = await c.escrow.read.dealCount();
    const events = await c.vault.getEvents.RepairOpened({ dealId });
    assert.equal(events[0]!.args.replicaNonce, nonce);
    assert.equal(events[0]!.args.index, 1);
    await assert.rejects(repair(c, 0, { root: '78'.repeat(32), segments: c.shards[0]!.segmentCount + 1 }), /NotInSet/);
    await assert.rejects(repair(c, 1, { root: '79'.repeat(32) }), /RepairInFlight/);
  });
});
