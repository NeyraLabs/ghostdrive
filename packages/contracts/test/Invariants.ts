/**
 * Invariant tests in the Foundry/Echidna style, on the Hardhat network: random sequences of operations (valid and
 * invalid), with the invariants checked after every step. Seeds are fixed, so a failure is reproducible; set
 * INVARIANT_RUNS to run more sequences.
 *
 *   MiningVault      balance + totalClaimed = reserve; totalClaimed ≤ current total ≤ unlocked(now);
 *                    lastEpoch and the current total never decrease; liveness after any propose/veto/pause sequence.
 *   StorageEscrow    per-deal conservation: balance = Σ owed + Σ what each live deal still holds.
 *   ProviderRegistry balance = Σ stakes; each deal is slashed at most once; a provider with an open deal cannot
 *                    withdraw its bond.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { hexToBytes, stringToHex, type Hex } from 'viem';
import { StorageTree, answerEpoch } from '../../protocol/dist/index.js';
import { emissionTable, DEFAULT_MINING_RESERVE } from '../../protocol/src/emission.ts';
import { accumulate, buildClaimsTree, type ClaimsTree } from '../../protocol/src/miningClaims.ts';
import { miningRootTypedData } from '../scripts/lib/signing.ts';

const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const wallets = await viem.getWalletClients();
const [admin, guardian, e1, e2, e3, a1, a2, a3] = wallets;
const DAY = 86_400n;
const Z = `0x${'0'.repeat(64)}` as Hex;
const FOREVER = 2n ** 64n - 1n;
const RUNS = Number(process.env.INVARIANT_RUNS ?? 3);

function prng(seed: bigint) {
  let s = seed;
  return (n: bigint | number): bigint => {
    s = (s * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
    return (s >> 11n) % BigInt(n);
  };
}
const now = async (): Promise<bigint> => BigInt((await publicClient.getBlock()).timestamp);
const ok = async (p: Promise<unknown>): Promise<boolean> => p.then(() => true, () => false);

describe('MiningVault invariants (random propose / veto / pause / claim sequences)', () => {
  for (let run = 0; run < RUNS; run++) {
    it(`run ${run}: conservation, monotonicity and liveness hold after every step`, async () => {
      const rand = prng(369n + BigInt(run));
      const token = await viem.deployContract('MockToken');
      const start = await now();
      const vault = await viem.deployContract('MiningVault', [
        token.address, emissionTable() as never, start, DAY, admin!.account.address, guardian!.account.address,
        [e1!.account.address, e2!.account.address, e3!.account.address], 2n,
      '0x0000000000000000000000000000000000000000']);
      await token.write.mint([vault.address, DEFAULT_MINING_RESERVE]);
      const people = [a1!, a2!, a3!].map((w) => w.account.address);
      const trees = new Map<string, ClaimsTree>([[Z, buildClaimsTree(new Map())]]);
      const totalsOf = new Map<string, Map<string, bigint>>([[Z, new Map()]]);
      let lastEpoch = 0n;
      let lastTotal = 0n;
      const stats = { proposed: 0, vetoed: 0, claimed: 0, pauses: 0 };

      const sign = async (signers: typeof e1[], epoch: bigint, root: Hex, total: bigint) => {
        const [prevRoot, , , prevEpoch] = await vault.read.current();
        const td = miningRootTypedData(vault.address, chainId, { epoch, root, cumulativeTotal: total, proofHash: Z, prevEpoch, prevRoot, validUntil: FOREVER });
        return Promise.all(signers.map((s) => s!.signTypedData({ account: s!.account, ...td })));
      };
      const proposeValid = async (): Promise<boolean> => {
        await vault.write.finalize();
        const [curRoot] = await vault.read.current();
        const base = totalsOf.get(curRoot)!;
        const sum = [...base.values()].reduce((s, v) => s + v, 0n);
        const room = (await vault.read.unlocked([await now()])) - sum;
        const alloc = new Map(people.map((p) => [p, room > 3n ? rand(room / 3n) : 0n] as const));
        const totals = accumulate(base, alloc);
        const tree = buildClaimsTree(totals);
        const epoch = (await vault.read.lastEpoch()) + 1n;
        const pair = [[e1, e2], [e2, e3], [e1, e3]][Number(rand(3))]!;
        const done = await ok(vault.write.propose([epoch, tree.root, tree.total, Z, FOREVER, await sign(pair, epoch, tree.root, tree.total)]));
        if (done) { trees.set(tree.root, tree); totalsOf.set(tree.root, totals); stats.proposed += 1; }
        return done;
      };

      for (let step = 0; step < 40; step++) {
        const op = Number(rand(9));
        if (op === 0) await networkHelpers.time.increase(rand(3n * DAY));
        else if (op === 1 || op === 2) await proposeValid();
        else if (op === 3) {
          // Invalid proposals must always revert: a skipped epoch, too much, one signature.
          const epoch = (await vault.read.lastEpoch()) + 1n;
          const huge = buildClaimsTree(new Map([[people[0]!, DEFAULT_MINING_RESERVE + 1n]]));
          assert.equal(await ok(vault.write.propose([epoch + 1n, huge.root, 0n, Z, FOREVER, await sign([e1, e2], epoch + 1n, huge.root, 0n)])), false);
          assert.equal(await ok(vault.write.propose([epoch, huge.root, huge.total, Z, FOREVER, await sign([e1, e2], epoch, huge.root, huge.total)])), false);
          assert.equal(await ok(vault.write.propose([epoch, huge.root, 0n, Z, FOREVER, await sign([e1], epoch, huge.root, 0n)])), false);
        } else if (op === 4) { if (await ok(vault.write.veto({ account: guardian!.account }))) stats.vetoed += 1; }
        else if (op === 5) { await vault.write.pause({ account: guardian!.account }); stats.pauses += 1; }
        else if (op === 6) await vault.write.unpause({ account: admin!.account });
        else if (op === 7) await vault.write.finalize();
        else {
          const [curRoot] = await vault.read.current();
          const tree = trees.get(curRoot)!;
          const who = people[Number(rand(3))]!;
          if (tree.amount(who) > 0n && await ok(vault.write.claim([who, tree.amount(who), tree.proof(who)]))) stats.claimed += 1;
        }

        const [, curTotal, , curEpoch] = await vault.read.current();
        const paid = await vault.read.totalClaimed();
        const epochNow = await vault.read.lastEpoch();
        assert.equal((await token.read.balanceOf([vault.address])) + paid, DEFAULT_MINING_RESERVE, 'conservation');
        assert.ok(paid <= curTotal, 'claims ≤ declared');
        assert.ok(curTotal <= (await vault.read.unlocked([await now()])), 'declared ≤ unlocked');
        assert.ok(epochNow >= lastEpoch && curTotal >= lastTotal && curEpoch <= epochNow, 'monotone');
        lastEpoch = epochNow; lastTotal = curTotal;
      }

      // Liveness: whatever happened, the admin can resume and the next epoch can be proposed, finalized and paid.
      await vault.write.unpause({ account: admin!.account });
      await ok(vault.write.veto({ account: guardian!.account }));
      await networkHelpers.time.increase(DAY);
      assert.ok(await proposeValid(), 'a valid next epoch is always accepted');
      await networkHelpers.time.increase(DAY);
      await vault.write.finalize();
      const [root, , , epoch] = await vault.read.current();
      assert.equal(epoch, await vault.read.lastEpoch());
      const tree = trees.get(root)!;
      for (const p of people) {
        const due = tree.amount(p) - (await vault.read.claimed([p]));
        if (due > 0n) await vault.write.claim([p, tree.amount(p), tree.proof(p)]);
      }
      assert.equal(await vault.read.totalClaimed(), tree.total);
      console.log(`      ${JSON.stringify(stats)}`);
      assert.ok(stats.proposed > 0, 'the sequence exercised the vault');
    });
  }
});

describe('StorageEscrow + ProviderRegistry invariants (random deal lifecycles)', () => {
  for (let run = 0; run < RUNS; run++) {
    it(`run ${run}: escrow conservation, registry balance = Σ stakes, one slash per deal, no withdrawal with open deals`, async () => {
      const rand = prng(963n + BigInt(run));
      const token = await viem.deployContract('MockToken');
      const escrow = await viem.deployContract('StorageEscrow', [0n, '0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000000']);
      const registry = await viem.deployContract('ProviderRegistry', [token.address, 100n, DAY, escrow.address, 2000]);
      const owner = a1!;
      const providers = [a2!, a3!];
      const accounts = [owner, ...providers, admin!];
      await token.write.mint([owner.account.address, 10n ** 9n]);
      await token.write.approve([escrow.address, 10n ** 9n], { account: owner.account });
      for (const p of providers) {
        await token.write.mint([p.account.address, 10n ** 6n]);
        await token.write.approve([escrow.address, 10n ** 6n], { account: p.account });
        await token.write.approve([registry.address, 10n ** 6n], { account: p.account });
        await registry.write.register(['/ip4/1.2.3.4/tcp/1/p2p/x', 1n, 10, stringToHex('DE', { size: 2 }), 1000n], { account: p.account });
      }
      const tree = await StorageTree.build([new Uint8Array(4096).fill(9)]);
      const root = `0x${tree.commitment().root}` as Hex;
      const slashed = new Set<bigint>();
      const stats = { proofs: 0, failed: 0, closed: 0, slashed: 0, withdrawals: 0 };

      for (let step = 0; step < 120; step++) {
        const op = [0, 1, 2, 2, 3, 3, 3, 3, 4, 4, 5, 6, 7, 7, 8, 9][Number(rand(16))]!;
        const n = await escrow.read.dealCount();
        // Mostly act on the newest deals, so lifecycles run to the end.
        const id = n === 0n ? 0n : n - (rand(4) < 3n ? rand(n < 3n ? n : 3n) : rand(n));
        const p = providers[Number(rand(2))]!;
        if (op <= 1) {
          await escrow.write.createDeal([p.account.address, token.address, root, 4n, 2n + rand(3), 12n, 1n + rand(20), rand(11), 2], { account: owner.account });
        } else if (op === 2 && id > 0n) {
          const d = await escrow.read.deals([id]);
          await ok(escrow.write.acceptDeal([id], { account: (d[1].toLowerCase() === providers[0]!.account.address.toLowerCase() ? providers[0] : providers[1])!.account }));
        } else if (op === 3 && id > 0n) {
          // The provider proves the epoch whose window is open (if any).
          const d = await escrow.read.deals([id]);
          const block = (await publicClient.getBlockNumber()) + 1n; // the block the proof lands in
          if (d[13] === 1 && block > d[7]) {
            const e = (block - d[7] - 1n) / d[6];
            if (e < d[5]) {
              const start = d[7] + e * d[6];
              const beacon = hexToBytes((await publicClient.getBlock({ blockNumber: start })).hash);
              const proofs = await answerEpoch(tree, beacon, id, e, 2);
              const who = providers.find((w) => w.account.address.toLowerCase() === d[1].toLowerCase())!;
              if (await ok(escrow.write.submitProof([id, e, '0x', proofs.map((x) => `0x${x.segment}` as Hex), proofs.map((x) => x.path.map((h) => `0x${h}` as Hex))], { account: who.account }))) stats.proofs += 1;
            }
          }
        } else if (op === 4) await networkHelpers.mine(1 + Number(rand(30)));
        else if (op === 5 && id > 0n) await ok(escrow.write.settle([id, 10n]));
        else if (op === 6 && id > 0n) await ok(escrow.write.closeDeal([id]));
        else if (op === 7 && id > 0n) {
          const dp = (await escrow.read.deals([id]))[1];
          const done = await ok(registry.write.slash([dp, id], { account: admin!.account }));
          if (done) { assert.ok(!slashed.has(id), 'a deal is slashed at most once'); slashed.add(id); stats.slashed += 1; }
          if (slashed.has(id)) assert.equal(await ok(registry.write.slash([dp, id], { account: admin!.account })), false);
        } else if (op === 8) {
          const who = accounts[Number(rand(accounts.length))]!;
          if (await ok(escrow.write.withdraw([token.address], { account: who.account }))) stats.withdrawals += 1;
        } else if (op === 9) {
          await ok(registry.write.requestExit({ account: p.account }));
          await networkHelpers.time.increase(rand(2n * DAY));
          const open = await escrow.read.openDeals([p.account.address]);
          const withdrew = await ok(registry.write.withdraw({ account: p.account }));
          if (open > 0n) assert.equal(withdrew, false, 'no withdrawal while a deal is open');
        }

        // Escrow conservation.
        let held = 0n;
        const count = await escrow.read.dealCount();
        for (let i = 1n; i <= count; i++) {
          const d = await escrow.read.deals([i]);
          const [price, stake, epochs, proven, status] = [d[8], d[9], d[5], d[11], d[13]];
          if (status === 0) held += price * epochs;
          else if (status === 1) held += price * (epochs - proven) + stake;
        }
        let owed = 0n;
        for (const w of accounts) owed += await escrow.read.owed([token.address, w.account.address]);
        assert.equal(await token.read.balanceOf([escrow.address]), held + owed, 'escrow conservation');
        // Registry: balance equals the sum of bonds.
        let stakes = 0n;
        for (const w of providers) stakes += (await registry.read.providerOf([w.account.address])).stake;
        assert.equal(await token.read.balanceOf([registry.address]), stakes, 'registry balance = Σ stakes');
      }
      for (let i = 1n; i <= (await escrow.read.dealCount()); i++) {
        const st = (await escrow.read.deals([i]))[13];
        if (st === 2) stats.failed += 1; else if (st === 3) stats.closed += 1;
      }
      console.log(`      ${JSON.stringify(stats)}`);
      assert.ok(stats.proofs > 0, 'the sequence exercised the escrow');
    });
  }
});
