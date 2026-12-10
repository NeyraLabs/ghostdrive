import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { network } from 'hardhat';
import type { Hex } from 'viem';
import { anchorTypedData } from '../scripts/lib/signing.ts';

/** Real checkpoints produced by registry v2 on o1js (produced by the registry v2 circuit). */
const fixture = JSON.parse(readFileSync(new URL('./fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as {
  vkHash: Hex;
  committeeHash: Hex;
  checkpoints: { head: Hex; count: string; baseHead: Hex; baseCount: string; proofHash: Hex }[];
};
const [cp1, cp2] = fixture.checkpoints as [typeof fixture.checkpoints[number], typeof fixture.checkpoints[number]];

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [admin, publisher, stranger, s1, s2, s3, publisher2] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();

async function deploy() {
  const anchor = await viem.deployContract('RegistryAnchor', [fixture.vkHash, fixture.committeeHash, [s1!.account.address, s2!.account.address, s3!.account.address], 2n, 1n, (await viem.getWalletClients())[0]!.account.address]);
  await anchor.write.setPublisher([publisher!.account.address, true], { account: admin!.account });
  return anchor;
}
type Anchor = Awaited<ReturnType<typeof deploy>>;

/** publish() arguments for a checkpoint, signed 2-of-3 by the signer committee (EIP-712). */
async function signed(anchor: Anchor, c: { head: Hex; count: string | bigint; baseHead: Hex; baseCount: string | bigint; proofHash: Hex }, who = [s1, s2]) {
  const m = { head: c.head, count: BigInt(c.count), baseHead: c.baseHead, baseCount: BigInt(c.baseCount), proofHash: c.proofHash };
  const td = anchorTypedData(anchor.address, chainId, m);
  const sigs = await Promise.all(who.map((w) => w!.signTypedData({ account: w!.account, ...td })));
  return [m.head, m.count, m.baseHead, m.baseCount, m.proofHash, sigs] as const;
}

describe('RegistryAnchor', () => {
  it('anchors the real o1js checkpoint chain in order and timestamps it', async () => {
    const anchor = await deploy();
    await anchor.write.publish(await signed(anchor, cp1), { account: publisher!.account });
    const hash = await anchor.write.publish(await signed(anchor, cp2), { account: publisher!.account });
    const block = await publicClient.getBlock({ blockNumber: (await publicClient.getTransactionReceipt({ hash })).blockNumber });
    assert.equal(await anchor.read.checkpointCount(), 2n);
    assert.equal((await anchor.read.latestHead()).toLowerCase(), cp2.head.toLowerCase());
    const stored = await anchor.read.checkpointAt([1n]);
    assert.equal(stored.proofHash.toLowerCase(), cp2.proofHash.toLowerCase());
    assert.equal(stored.timestamp, block.timestamp);
    assert.equal((await anchor.read.vkHash()).toLowerCase(), fixture.vkHash.toLowerCase());
  });

  it('rejects a checkpoint that does not extend the latest one (rewritten history)', async () => {
    const anchor = await deploy();
    await anchor.write.publish(await signed(anchor, cp1), { account: publisher!.account });
    // A history rebuilt from genesis has base 0; it cannot follow cp1.
    const rewritten = { ...cp2, baseHead: `0x${'0'.repeat(64)}` as Hex, baseCount: '0' };
    await assert.rejects(anchor.write.publish(await signed(anchor, rewritten), { account: publisher!.account }), /DoesNotExtend/);
    // cp2 itself cannot be anchored before cp1 either.
    const fresh = await deploy();
    await assert.rejects(fresh.write.publish(await signed(fresh, cp2), { account: publisher!.account }), /DoesNotExtend/);
  });

  it('only allowed publishers anchor; counts must grow; the proof hash must be set', async () => {
    const anchor = await deploy();
    await assert.rejects(anchor.write.publish(await signed(anchor, cp1), { account: stranger!.account }), /NotPublisher/);
    await assert.rejects(anchor.write.setPublisher([stranger!.account.address, true], { account: stranger!.account }), /NotAdmin|0x7bfa4b9f/); // NotAdmin() selector; viem does not always decode the name
    await assert.rejects(anchor.write.publish(await signed(anchor, { ...cp1, count: 0n, baseCount: 0n }), { account: publisher!.account }), /CountNotIncreasing/);
    await assert.rejects(anchor.write.publish(await signed(anchor, { ...cp1, count: 2n, baseCount: 0n, proofHash: `0x${'0'.repeat(64)}` }), { account: publisher!.account }), /ZeroProofHash/);
  });
});

describe('RegistryAnchor with two provers', () => {
  async function deployTwo() {
    const anchor = await viem.deployContract('RegistryAnchor', [fixture.vkHash, fixture.committeeHash, [s1!.account.address, s2!.account.address, s3!.account.address], 2n, 2n, (await viem.getWalletClients())[0]!.account.address]);
    await anchor.write.setPublisher([publisher!.account.address, true], { account: admin!.account });
    await anchor.write.setPublisher([publisher2!.account.address, true], { account: admin!.account });
    return anchor;
  }

  it('one publisher endorses; the checkpoint is anchored only when a second, distinct publisher publishes the same arguments', async () => {
    const anchor = await deployTwo();
    const args = await signed(anchor, cp1);
    await anchor.write.publish(args, { account: publisher!.account });
    assert.equal(await anchor.read.checkpointCount(), 0n);
    assert.equal(await anchor.read.endorsements([await anchor.read.checkpointId([args[0], args[1], args[2], args[3], args[4]])]), 1n);
    await assert.rejects(anchor.write.publish(args, { account: publisher!.account }), /AlreadyEndorsed/);
    // a second prover that computed a different head does not count towards this one
    const divergent = await signed(anchor, { ...cp1, head: cp2.head });
    await anchor.write.publish(divergent, { account: publisher2!.account });
    assert.equal(await anchor.read.checkpointCount(), 0n);
    // the same head from the second prover anchors it
    await anchor.write.publish(args, { account: publisher2!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
    assert.equal((await anchor.read.latestHead()).toLowerCase(), cp1.head.toLowerCase());
    // the stale divergent endorsement can no longer be completed: its base is gone
    await assert.rejects(anchor.write.publish(divergent, { account: publisher!.account }), /DoesNotExtend/);
  });

  it('the admin sets the publisher threshold; zero is refused; one keeps the single-prover behaviour', async () => {
    const anchor = await deployTwo();
    await assert.rejects(anchor.write.setPublisherThreshold([0n], { account: admin!.account }), /BadPublisherThreshold/);
    await assert.rejects(anchor.write.setPublisherThreshold([1n], { account: stranger!.account }), /NotAdmin|0x7bfa4b9f/);
    await anchor.write.setPublisherThreshold([1n], { account: admin!.account });
    await anchor.write.publish(await signed(anchor, cp1), { account: publisher!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
  });

  it('lowering the threshold after an endorsement lets that publisher finalize instead of staying stuck', async () => {
    const anchor = await deployTwo();
    const args = await signed(anchor, cp1);
    await anchor.write.publish(args, { account: publisher!.account });
    assert.equal(await anchor.read.checkpointCount(), 0n);
    // One endorsement now meets the threshold, but the endorsing publisher cannot add another one.
    await anchor.write.setPublisherThreshold([1n], { account: admin!.account });
    await anchor.write.publish(args, { account: publisher!.account });
    assert.equal(await anchor.read.checkpointCount(), 1n);
    assert.equal((await anchor.read.latestHead()).toLowerCase(), cp1.head.toLowerCase());
    assert.equal(await anchor.read.endorsements([await anchor.read.checkpointId([args[0], args[1], args[2], args[3], args[4]])]), 1n);
  });
});
