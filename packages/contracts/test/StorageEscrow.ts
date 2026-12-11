import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { hexToBytes, zeroAddress, type Hex } from 'viem';
import {
  DEFAULT_CHALLENGES, SEGMENT_SIZE, StorageTree, answerEpoch, challengeIndex, mixBeacon, type SegmentProof,
} from '../../protocol/dist/index.js';

const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const [owner, provider, stranger] = await viem.getWalletClients();

function data(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

const hex = (s: string): Hex => `0x${s}`;
const toArgs = (proofs: SegmentProof[]) => [proofs.map((p) => hex(p.segment)), proofs.map((p) => p.path.map(hex))] as const;

async function deploy() {
  const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]); // drand off (dev chain)
  const token = await viem.deployContract('MockToken');
  await token.write.mint([owner!.account.address, 10_000n]);
  await token.write.mint([provider!.account.address, 1_000n]);
  await token.write.approve([escrow.address, 10_000n], { account: owner!.account });
  await token.write.approve([escrow.address, 1_000n], { account: provider!.account });
  return { escrow, token };
}

async function openDeal(escrow: Awaited<ReturnType<typeof deploy>>['escrow'], token: Awaited<ReturnType<typeof deploy>>['token'], tree: StorageTree, epochs = 3n, challenges = DEFAULT_CHALLENGES) {
  const c = tree.commitment();
  await escrow.write.createDeal([provider!.account.address, token.address, hex(c.root), BigInt(c.segmentCount), epochs, 10n, 10n, 50n, challenges], { account: owner!.account });
  const id = await escrow.read.dealCount();
  await escrow.write.acceptDeal([id], { account: provider!.account });
  return id;
}

async function beaconFor(escrow: Awaited<ReturnType<typeof deploy>>['escrow'], id: bigint, epoch: bigint): Promise<Uint8Array> {
  const start = await escrow.read.epochStart([id, epoch]);
  const now = await publicClient.getBlockNumber();
  if (now <= start) await networkHelpers.mine(Number(start - now) + 1);
  const block = await publicClient.getBlock({ blockNumber: start });
  return hexToBytes(block.hash);
}

describe('StorageEscrow ↔ storageProof.ts', () => {
  it('on-chain verification accepts proofs built in TypeScript and rejects tampering', async () => {
    const { escrow } = await deploy();
    for (const n of [1, 2, 3, 7, 64, 101]) {
      const tree = await StorageTree.build([data(n * SEGMENT_SIZE - 300, n)]);
      const c = tree.commitment();
      for (const i of [0, Math.floor(n / 2), n - 1]) {
        const p = tree.prove(i);
        assert.equal(await escrow.read.verifySegment([hex(c.root), BigInt(n), BigInt(i), hex(p.segment), p.path.map(hex)]), true, `n=${n} i=${i}`);
      }
      const p = tree.prove(n - 1);
      const bad = p.segment.slice(0, -2) + (p.segment.endsWith('00') ? '01' : '00');
      assert.equal(await escrow.read.verifySegment([hex(c.root), BigInt(n), BigInt(n - 1), hex(bad), p.path.map(hex)]), false);
    }
  });

  it('derives the same challenge indices as TypeScript', async () => {
    const { escrow } = await deploy();
    for (let s = 1; s <= 5; s++) {
      const beacon = data(32, s * 7);
      const onChain = await escrow.read.challengeIndex([hex(Buffer.from(beacon).toString('hex')), BigInt(s), BigInt(s * 3), s % 2, 1_000_003n]);
      assert.equal(Number(onChain), await challengeIndex(beacon, BigInt(s), BigInt(s * 3), s % 2, 1_000_003));
    }
  });
});

describe('deal lifecycle', () => {
  it('an honest provider is paid every epoch and gets its stake back', async () => {
    const { escrow, token } = await deploy();
    const tree = await StorageTree.build([data(300 * SEGMENT_SIZE, 11), data(40_000, 12)]);
    const id = await openDeal(escrow, token, tree);
    const before = await token.read.balanceOf([provider!.account.address]);
    let gas = 0n;
    for (const epoch of [0n, 1n, 2n]) {
      const proofs = await answerEpoch(tree, await beaconFor(escrow, id, epoch), id, epoch);
      const hash = await escrow.write.submitProof([id, epoch, '0x', ...toArgs(proofs)], { account: provider!.account });
      gas = (await publicClient.getTransactionReceipt({ hash })).gasUsed;
    }
    await networkHelpers.mine(20);
    await escrow.write.closeDeal([id], { account: stranger!.account });
    assert.equal(await escrow.read.owed([token.address, provider!.account.address]), 3n * 10n + 50n);
    await escrow.write.withdraw([token.address], { account: provider!.account }); // pull payment
    const after = await token.read.balanceOf([provider!.account.address]);
    // `before` was taken after the stake was posted: 3 epochs × 10 earned + the 50 stake returned on close.
    assert.equal(after - before, 3n * 10n + 50n);
    console.log(`      submitProof gas (${DEFAULT_CHALLENGES} challenges, ${tree.segmentCount} segments): ${gas}`);
  });

  it('suite v4: 3.69% of each proved epoch goes to the fee vault, the provider gets the rest', async () => {
    const vault = stranger!.account.address;
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, vault]);
    const token = await viem.deployContract('MockToken');
    await token.write.mint([owner!.account.address, 100_000n]);
    await token.write.mint([provider!.account.address, 1_000n]);
    await token.write.approve([escrow.address, 100_000n], { account: owner!.account });
    await token.write.approve([escrow.address, 1_000n], { account: provider!.account });
    const tree = await StorageTree.build([data(40 * SEGMENT_SIZE, 41)]);
    const c = tree.commitment();
    await escrow.write.createDeal([provider!.account.address, token.address, hex(c.root), BigInt(c.segmentCount), 2n, 10n, 10_000n, 50n, DEFAULT_CHALLENGES], { account: owner!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: provider!.account });
    for (const epoch of [0n, 1n]) {
      const proofs = await answerEpoch(tree, await beaconFor(escrow, id, epoch), id, epoch);
      await escrow.write.submitProof([id, epoch, '0x', ...toArgs(proofs)], { account: provider!.account });
    }
    assert.equal((await escrow.read.FEE_VAULT()).toLowerCase(), vault.toLowerCase());
    assert.equal(await token.read.balanceOf([vault]), 2n * 369n);
    assert.equal(await escrow.read.owed([token.address, provider!.account.address]), 2n * (10_000n - 369n));
  });

  it('a token that refuses the fee transfer cannot brick a proof or take the provider stake', async () => {
    const vault = stranger!.account.address;
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, vault]);
    const trap = await viem.deployContract('TrapToken');
    await trap.write.mint([owner!.account.address, 100_000n]);
    await trap.write.mint([provider!.account.address, 1_000n]);
    await trap.write.approve([escrow.address, 100_000n], { account: owner!.account });
    await trap.write.approve([escrow.address, 1_000n], { account: provider!.account });
    const tree = await StorageTree.build([data(40 * SEGMENT_SIZE, 43)]);
    const c = tree.commitment();
    await escrow.write.createDeal([provider!.account.address, trap.address, hex(c.root), BigInt(c.segmentCount), 2n, 10n, 10_000n, 50n, DEFAULT_CHALLENGES], { account: owner!.account });
    const id = await escrow.read.dealCount();
    await escrow.write.acceptDeal([id], { account: provider!.account });
    await trap.write.arm([vault]); // the fee transfer now reverts
    const proofs = await answerEpoch(tree, await beaconFor(escrow, id, 0n), id, 0n);
    await escrow.write.submitProof([id, 0n, '0x', ...toArgs(proofs)], { account: provider!.account });
    assert.equal(await escrow.read.proven([id, 0n]), true);
    assert.equal(await escrow.read.owed([trap.address, provider!.account.address]), 10_000n - 369n);
    assert.equal(await escrow.read.owed([trap.address, vault]), 369n); // fee credited, not lost
    assert.equal(await trap.read.balanceOf([vault]), 0n);
    await trap.write.arm([zeroAddress]);
    await escrow.write.withdrawTo([trap.address, vault], { account: owner!.account });
    assert.equal(await trap.read.balanceOf([vault]), 369n);
    assert.equal(await escrow.read.owed([trap.address, vault]), 0n);
  });

  it('rejects a proof made from different data', async () => {
    const { escrow, token } = await deploy();
    const real = await StorageTree.build([data(200 * SEGMENT_SIZE, 21)]);
    const fake = await StorageTree.build([data(200 * SEGMENT_SIZE, 22)]); // provider kept something else
    const id = await openDeal(escrow, token, real);
    const proofs = await answerEpoch(fake, await beaconFor(escrow, id, 0n), id, 0n);
    await assert.rejects(escrow.write.submitProof([id, 0n, '0x', ...toArgs(proofs)], { account: provider!.account }), /InvalidProof/);
  });

  it('two missed epochs fail the deal: stake and unpaid escrow go to the owner', async () => {
    const { escrow, token } = await deploy();
    const tree = await StorageTree.build([data(50 * SEGMENT_SIZE, 31)]);
    const id = await openDeal(escrow, token, tree, 4n);
    const ownerBefore = await token.read.balanceOf([owner!.account.address]);
    await networkHelpers.mine(25); // epochs 0 and 1 pass without proofs
    await escrow.write.settle([id, 10n], { account: stranger!.account });
    const deal = await escrow.read.deals([id]);
    assert.equal(deal[13], 2); // Status.Failed
    await escrow.write.withdraw([token.address], { account: owner!.account });
    const ownerAfter = await token.read.balanceOf([owner!.account.address]);
    assert.equal(ownerAfter - ownerBefore, 4n * 10n + 50n);
  });

  it('challenges are set per deal, bounded, and the proof must answer exactly that many', async () => {
    const { escrow, token } = await deploy();
    const tree = await StorageTree.build([data(64 * SEGMENT_SIZE, 51)]);
    const c = tree.commitment();
    const args = (n: number) => [provider!.account.address, token.address, hex(c.root), BigInt(c.segmentCount), 3n, 10n, 10n, 50n, n] as const;
    await assert.rejects(escrow.write.createDeal(args(1), { account: owner!.account }), /BadParams/);
    await assert.rejects(escrow.write.createDeal(args(65), { account: owner!.account }), /BadParams/);

    const id = await openDeal(escrow, token, tree, 3n, 2);
    assert.equal((await escrow.read.deals([id]))[14], 2);
    const beacon = await beaconFor(escrow, id, 0n);
    const tooMany = await answerEpoch(tree, beacon, id, 0n, 32);
    await assert.rejects(escrow.write.submitProof([id, 0n, '0x', ...toArgs(tooMany)], { account: provider!.account }), /BadParams/);
    await escrow.write.submitProof([id, 0n, '0x', ...toArgs(await answerEpoch(tree, beacon, id, 0n, 2))], { account: provider!.account });
  });

  it('enforces the proof window, the provider role and one proof per epoch', async () => {
    const { escrow, token } = await deploy();
    const tree = await StorageTree.build([data(20 * SEGMENT_SIZE, 41)]);
    const id = await openDeal(escrow, token, tree);
    const beacon = await beaconFor(escrow, id, 0n);
    const proofs = await answerEpoch(tree, beacon, id, 0n);
    await assert.rejects(escrow.write.submitProof([id, 0n, '0x', ...toArgs(proofs)], { account: stranger!.account }), /NotProvider/);
    await escrow.write.submitProof([id, 0n, '0x', ...toArgs(proofs)], { account: provider!.account });
    await assert.rejects(escrow.write.submitProof([id, 0n, '0x', ...toArgs(proofs)], { account: provider!.account }), /AlreadyProven/);
    await networkHelpers.mine(30); // epoch 1 window over
    const late = await answerEpoch(tree, await beaconFor(escrow, id, 1n), id, 1n);
    await assert.rejects(escrow.write.submitProof([id, 1n, '0x', ...toArgs(late)], { account: provider!.account }), /OutsideProofWindow/);
  });
});

describe('drand beacon (quicknet, verified on-chain)', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/drand-quicknet.json', import.meta.url), 'utf8')) as {
    genesisTime: number; period: number; rounds: { round: number; signature: string }[];
  };
  const sig = (round: number): Hex => `0x${fixture.rounds.find((r) => r.round === round)!.signature}`;
  const BASE_ROUND = 20_000_000;
  const T0 = fixture.genesisTime + (BASE_ROUND - 1) * fixture.period; // publication time of BASE_ROUND
  const SHIFT = fixture.period + 1;
  // Each test gets a chain whose clock starts just before the recorded rounds, so epoch start times map onto them.
  type Chain = Awaited<ReturnType<typeof network.create>>;
  let chain: Chain;
  let cOwner: Awaited<ReturnType<Chain['viem']['getWalletClients']>>[number];
  let cProvider: typeof cOwner;
  let cPublic: Awaited<ReturnType<Chain['viem']['getPublicClient']>>;

  async function deployDrand() {
    chain = await network.create({ override: { initialDate: new Date((T0 - 600) * 1000) } });
    [cOwner, cProvider] = await chain.viem.getWalletClients();
    cPublic = await chain.viem.getPublicClient();
    const verifier = await chain.viem.deployContract('DrandVerifier');
    // 3 s blocks and 10-block epochs: epoch e starts 30·e s after acceptance. The beacon round is the first one
    // published more than one period (PERIOD + 1 = 4 s) after the epoch starts, so a deal accepted at T0 − 4 maps
    // epoch e to BASE_ROUND + 10·e.
    const escrow = await chain.viem.deployContract('StorageEscrow', [3n, verifier.address, zeroAddress]);
    const token = await chain.viem.deployContract('MockToken');
    await token.write.mint([cOwner!.account.address, 10_000n]);
    await token.write.mint([cProvider!.account.address, 1_000n]);
    await token.write.approve([escrow.address, 10_000n], { account: cOwner!.account });
    await token.write.approve([escrow.address, 1_000n], { account: cProvider!.account });
    return { escrow, token };
  }

  async function openDrandDeal(escrow: Awaited<ReturnType<typeof deployDrand>>['escrow'], token: Awaited<ReturnType<typeof deployDrand>>['token'], tree: StorageTree) {
    const c = tree.commitment();
    await escrow.write.createDeal([cProvider!.account.address, token.address, hex(c.root), BigInt(c.segmentCount), 3n, 30n, 10n, 50n, 8], { account: cOwner!.account }); // 30 s epochs
    const id = await escrow.read.dealCount();
    await chain.networkHelpers.time.setNextBlockTimestamp(T0 - SHIFT);
    await escrow.write.acceptDeal([id], { account: cProvider!.account });
    return id;
  }

  /** Moves the clock into the epoch's window: with drand on, windows are seconds from the accepting block. */
  async function enterEpoch(escrow: Awaited<ReturnType<typeof deployDrand>>['escrow'], id: bigint, epoch: bigint): Promise<void> {
    const [byTime, opensAfter] = await escrow.read.windowOf([id, epoch]);
    assert.equal(byTime, true);
    await chain.networkHelpers.time.increaseTo(opensAfter + 5n);
  }

  it('maps each epoch to one fixed round and pays only for proofs over the mixed beacon', async () => {
    const { escrow, token } = await deployDrand();
    const tree = await StorageTree.build([data(120 * SEGMENT_SIZE, 61)]);
    const id = await openDrandDeal(escrow, token, tree);
    assert.equal(await escrow.read.dealStartTime([id]), BigInt(T0 - SHIFT));
    const before = await token.read.balanceOf([cProvider!.account.address]);
    let gas = 0n;
    for (const epoch of [0n, 1n, 2n]) {
      const round = Number(await escrow.read.beaconRound([id, epoch]));
      assert.equal(round, BASE_ROUND + 10 * Number(epoch));
      await enterEpoch(escrow, id, epoch);
      const beacon = await mixBeacon(new Uint8Array(32), hexToBytes(sig(round)));
      assert.equal(Buffer.from(beacon).toString('hex'), (await escrow.read.beaconOf([`0x${'00'.repeat(32)}`, sig(round)])).slice(2));
      // many blocks may pass inside one window on a fast chain; the window is time, not blocks
      await chain.networkHelpers.mine(300, { interval: 0 });
      const proofs = await answerEpoch(tree, beacon, id, epoch, 8);
      const hash = await escrow.write.submitProof([id, epoch, sig(round), ...toArgs(proofs)], { account: cProvider!.account });
      gas = (await cPublic.getTransactionReceipt({ hash })).gasUsed;
    }
    await escrow.write.withdraw([token.address], { account: cProvider!.account });
    assert.equal((await token.read.balanceOf([cProvider!.account.address])) - before, 30n);
    console.log(`      submitProof gas with drand (8 challenges, ${tree.segmentCount} segments): ${gas}`);
  });

  it('rejects a missing beacon, another round\'s beacon, and proofs over the bare block hash', async () => {
    const { escrow, token } = await deployDrand();
    const tree = await StorageTree.build([data(40 * SEGMENT_SIZE, 62)]);
    const id = await openDrandDeal(escrow, token, tree);
    await enterEpoch(escrow, id, 0n);
    const blockHash = hexToBytes((await cPublic.getBlock({ blockTag: 'latest' })).hash);
    const right = sig(BASE_ROUND);
    const bare = await answerEpoch(tree, blockHash, id, 0n, 8);
    await assert.rejects(escrow.write.submitProof([id, 0n, '0x', ...toArgs(bare)], { account: cProvider!.account }), /InvalidBeacon/);
    const other = await answerEpoch(tree, await mixBeacon(new Uint8Array(32), hexToBytes(sig(BASE_ROUND + 1))), id, 0n, 8);
    await assert.rejects(escrow.write.submitProof([id, 0n, sig(BASE_ROUND + 1), ...toArgs(other)], { account: cProvider!.account }), /InvalidBeacon/);
    await assert.rejects(escrow.write.submitProof([id, 0n, right, ...toArgs(bare)], { account: cProvider!.account }), /InvalidProof/);
    const good = await answerEpoch(tree, await mixBeacon(new Uint8Array(32), hexToBytes(right)), id, 0n, 8);
    await escrow.write.submitProof([id, 0n, right, ...toArgs(good)], { account: cProvider!.account });
  });

  it('requires a verifier exactly when drand is on, and windows long enough to fetch a round', async () => {
    const { escrow, token } = await deployDrand();
    const verifier = await chain.viem.deployContract('DrandVerifier');
    await assert.rejects(chain.viem.deployContract('StorageEscrow', [3n, zeroAddress, zeroAddress]));
    await assert.rejects(chain.viem.deployContract('StorageEscrow', [0n, verifier.address, zeroAddress]));
    const c = (await StorageTree.build([data(8 * SEGMENT_SIZE, 63)])).commitment();
    // 5 s < MIN_DRAND_WINDOW_SECONDS: too short to fetch the round
    await assert.rejects(escrow.write.createDeal([cProvider!.account.address, token.address, hex(c.root), BigInt(c.segmentCount), 3n, 5n, 10n, 50n, 8], { account: cOwner!.account }), /BadParams/);
  });

  it('a dev-chain escrow (drand off) refuses a drand signature', async () => {
    const { escrow, token } = await deploy();
    const tree = await StorageTree.build([data(20 * SEGMENT_SIZE, 64)]);
    const id = await openDeal(escrow, token, tree);
    const proofs = await answerEpoch(tree, await beaconFor(escrow, id, 0n), id, 0n);
    await assert.rejects(escrow.write.submitProof([id, 0n, sig(BASE_ROUND), ...toArgs(proofs)], { account: provider!.account }), /InvalidBeacon/);
  });
});
