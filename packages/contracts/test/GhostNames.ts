import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toHex, type Hex } from 'viem';

const { viem, networkHelpers } = await network.create();
const [alice, other, guard, stranger] = await viem.getWalletClients();
type Wallet = NonNullable<typeof alice>;
type Names = Awaited<ReturnType<typeof viem.deployContract<'GhostNames'>>>;

const id = (n: number): Hex => toHex(new Uint8Array(32).fill(n));
const ZERO: Hex = `0x${'0'.repeat(64)}`;
/** A 64-byte signature: the contract only stores it (readers verify Ed25519 off-chain). */
const SIG = (n: number): Hex => toHex(new Uint8Array(64).fill(n));
const DAY = 86_400;
const SALT = (n: number): Hex => toHex(new Uint8Array(32).fill(n + 100));

/** Commit, wait past MIN_COMMIT_AGE, reveal; this is how every registration goes now. */
async function claim(names: Names, who: Wallet, name: string, ghostId: Hex, recordHash: Hex, sig: Hex, salt: Hex = SALT(1)): Promise<void> {
  const c = await names.read.commitment([name, ghostId, who.account.address, salt]);
  await names.write.commit([c], { account: who.account });
  await networkHelpers.time.increase(61);
  await names.write.register([name, ghostId, recordHash, sig, salt], { account: who.account });
}

/** Like `claim`, but names the recovery wallet in the registration itself (`registerWithGuardian`). */
async function claimWithGuardian(names: Names, who: Wallet, name: string, ghostId: Hex, recordHash: Hex, sig: Hex, guardian: Hex, salt: Hex = SALT(1)): Promise<void> {
  const c = await names.read.commitment([name, ghostId, who.account.address, salt]);
  await names.write.commit([c], { account: who.account });
  await networkHelpers.time.increase(61);
  await names.write.registerWithGuardian([name, ghostId, recordHash, sig, salt, guardian], { account: who.account });
}

const same = (a: string, b: string): void => assert.equal(a.toLowerCase(), b.toLowerCase());

/** Propose a release, wait out CHANGE_DELAY, execute: how a release goes now. */
async function release(names: Names, who: Wallet, name: string): Promise<void> {
  await names.write.proposeRelease([name], { account: who.account });
  await networkHelpers.time.increase(7 * DAY);
  await names.write.execute([name], { account: who.account });
}

/** Propose a re-point to another Ghost ID, wait, execute. */
async function repoint(names: Names, who: Wallet, name: string, ghostId: Hex, recordHash: Hex, sig: Hex): Promise<void> {
  await names.write.proposeRepoint([name, ghostId, recordHash, sig], { account: who.account });
  await networkHelpers.time.increase(7 * DAY);
  await names.write.execute([name], { account: who.account });
}

describe('GhostNames', () => {
  it('registers a name with the Ghost ID signature, resolves both ways, and refuses a second claim', async () => {
    const names = await viem.deployContract('GhostNames');
    assert.equal(await names.read.available(['alice']), true);
    await claim(names, alice!, 'alice', id(1), id(9), SIG(7));
    const rec = await names.read.resolve(['alice']);
    assert.equal(rec.ghostId, id(1));
    assert.equal(rec.owner.toLowerCase(), alice!.account.address.toLowerCase());
    assert.equal(rec.name, 'alice');
    assert.equal(rec.ghostSig, SIG(7));
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
    assert.equal(await names.read.available(['alice']), false);
    await assert.rejects(claim(names, other!, 'alice', id(2), ZERO, SIG(1)), /NameTaken/);
  });

  it('a squatter cannot lock a Ghost ID out of its own name', async () => {
    const names = await viem.deployContract('GhostNames');
    // Mallory registers a name for Alice's Ghost ID first (her signature will not verify for readers).
    await claim(names, other!, 'mallory_for_alice', id(1), ZERO, SIG(3));
    // Alice can still register her own name for her own ID; the reverse lookup follows the latest registration.
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(7));
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
    // Releasing the squat does not clear Alice's reverse lookup.
    await release(names, other!, 'mallory_for_alice');
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
  });

  // a squat registered AFTER the person's own name took
  // the reverse pointer, and readers had no way back. The pointer still follows the latest registration (so nobody is
  // locked out); readers recover the person's name from the events indexed by Ghost ID and resolveHash.
  it('after a later squat the person\'s name is still findable by Ghost ID through the events', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(7));
    await claim(names, other!, 'squat_one', id(1), ZERO, SIG(3));
    assert.equal(await names.read.nameOf([id(1)]), 'squat_one');
    const registered = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'Registered', args: { ghostId: id(1) }, fromBlock: 0n });
    assert.deepEqual(registered.map((e) => e.args.name), ['alice', 'squat_one']);
    const back = await names.read.resolveHash([keccak256(toHex('alice'))]);
    assert.equal(back.name, 'alice');
    assert.equal(back.ghostId, id(1));
    // a re-point to the ID is indexed by Ghost ID too, so a rotated name is found the same way
    await claim(names, alice!, 'alice_two', id(2), ZERO, SIG(8));
    await repoint(names, alice!, 'alice_two', id(1), ZERO, SIG(9));
    const set = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'RecordSet', args: { ghostId: id(1) }, fromBlock: 0n });
    assert.equal(set.length, 1);
    assert.equal(set[0]!.args.nameHash, keccak256(toHex('alice_two')));
  });

  it('requires a 64-byte Ghost ID signature', async () => {
    const names = await viem.deployContract('GhostNames');
    await assert.rejects(claim(names, alice!, 'alice', id(1), ZERO, '0x'), /BadSignatureLength/);
    await assert.rejects(claim(names, alice!, 'alice', id(1), ZERO, toHex(new Uint8Array(65)), SALT(2)), /BadSignatureLength/);
  });

  it('validates names', async () => {
    const names = await viem.deployContract('GhostNames');
    for (const bad of ['ro', '9abc', 'Alice', 'ro-ma', 'a'.repeat(33), 'ro ma']) {
      assert.equal(await names.read.isValidName([bad]), false, bad);
    }
    assert.equal(await names.read.isValidName(['alice_example_369']), true);
    await assert.rejects(claim(names, alice!, 'Alice', id(1), ZERO, SIG(1)), /InvalidName/);
    await assert.rejects(claim(names, alice!, 'alice', ZERO, ZERO, SIG(1), SALT(2)), /ZeroId/);
  });

  it('only the owner updates, rotates, transfers or releases', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await assert.rejects(names.write.setRecord(['alice', id(1), id(5), SIG(1)], { account: other!.account }), /NotOwner/);
    await assert.rejects(names.write.proposeRepoint(['alice', id(2), id(5), SIG(2)], { account: other!.account }), /NotOwner/);
    await repoint(names, alice!, 'alice', id(2), id(5), SIG(2));
    assert.equal(await names.read.nameOf([id(1)]), '');
    assert.equal(await names.read.nameOf([id(2)]), 'alice');
    assert.equal((await names.read.resolve(['alice'])).recordHash, id(5));
    assert.equal((await names.read.resolve(['alice'])).ghostSig, SIG(2));
    assert.equal(keccak256(toHex('alice')), await names.read.nameHash(['alice']));
    await assert.rejects(names.write.proposeTransfer(['alice', other!.account.address], { account: other!.account }), /NotOwner/);
    await names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY);
    await names.write.execute(['alice'], { account: alice!.account });
    await assert.rejects(names.write.proposeRelease(['alice'], { account: alice!.account }), /NotOwner/);
    await release(names, other!, 'alice');
    assert.equal(await names.read.available(['alice']), true);
    assert.equal(await names.read.nameOf([id(2)]), '');
  });

  // front-running, replay and the commit window
  it('a reveal seen in the mempool cannot be copied or raced', async () => {
    const names = await viem.deployContract('GhostNames');
    const c = await names.read.commitment(['alice', id(1), alice!.account.address, SALT(1)]);
    await names.write.commit([c], { account: alice!.account });
    await networkHelpers.time.increase(61);
    // Mallory copies the reveal from her own wallet: the commitment names Alice's wallet, so hers does not exist
    await assert.rejects(names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: other!.account }), /NoCommit/);
    // she commits the same name after seeing it and reveals at once: too new
    const mc = await names.read.commitment(['alice', id(2), other!.account.address, SALT(2)]);
    await names.write.commit([mc], { account: other!.account });
    await assert.rejects(names.write.register(['alice', id(2), ZERO, SIG(3), SALT(2)], { account: other!.account }), /CommitTooNew/);
    // Alice's reveal lands
    await names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account });
    assert.equal((await names.read.resolve(['alice'])).owner.toLowerCase(), alice!.account.address.toLowerCase());
  });

  it('a reveal without a commit, with the wrong salt or name, or twice, is refused', async () => {
    const names = await viem.deployContract('GhostNames');
    await assert.rejects(names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account }), /NoCommit/);
    const c = await names.read.commitment(['alice', id(1), alice!.account.address, SALT(1)]);
    await names.write.commit([c], { account: alice!.account });
    await networkHelpers.time.increase(61);
    await assert.rejects(names.write.register(['alice', id(1), ZERO, SIG(7), SALT(9)], { account: alice!.account }), /NoCommit/);
    await assert.rejects(names.write.register(['romb', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account }), /NoCommit/);
    await assert.rejects(names.write.register(['alice', id(2), ZERO, SIG(7), SALT(1)], { account: alice!.account }), /NoCommit/);
    await names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account });
    // the commit is spent: after a release the same reveal does not work again
    await release(names, alice!, 'alice');
    await assert.rejects(names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account }), /NoCommit/);
  });

  it('a commit expires after a day and can then be made again', async () => {
    const names = await viem.deployContract('GhostNames');
    const c = await names.read.commitment(['alice', id(1), alice!.account.address, SALT(1)]);
    await names.write.commit([c], { account: alice!.account });
    await assert.rejects(names.write.commit([c], { account: alice!.account }), /CommitPending/);
    await networkHelpers.time.increase(86_400 + 1);
    await assert.rejects(names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account }), /CommitExpired/);
    await names.write.commit([c], { account: alice!.account });
    await networkHelpers.time.increase(61);
    await names.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account });
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
  });

  it('the commitment is bound to this chain and this contract', async () => {
    const a = await viem.deployContract('GhostNames');
    const b = await viem.deployContract('GhostNames');
    const ca = await a.read.commitment(['alice', id(1), alice!.account.address, SALT(1)]);
    assert.notEqual(ca, await b.read.commitment(['alice', id(1), alice!.account.address, SALT(1)]));
    await a.write.commit([ca], { account: alice!.account });
    await networkHelpers.time.increase(61);
    await assert.rejects(b.write.register(['alice', id(1), ZERO, SIG(7), SALT(1)], { account: alice!.account }), /NoCommit/);
  });

  it('refuses look-alikes of a registered name (0/o, 1/l, rn/m, vv/w, cl/d, underscores)', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'mike', id(1), ZERO, SIG(1));
    await claim(names, alice!, 'william', id(2), ZERO, SIG(2), SALT(2));
    await claim(names, alice!, 'dolly', id(3), ZERO, SIG(3), SALT(3));
    await claim(names, alice!, 'alice', id(4), ZERO, SIG(4), SALT(4));
    for (const fake of ['rnike', 'r_nike', 'mi_ke', 'mike_', 'vvilliam', 'wi11iam', 'cl0lly', 'c10lly', 'a1ice', 'al_ice']) {
      assert.equal(await names.read.available([fake]), false, fake);
      assert.notEqual(await names.read.lookalikeOf([fake]), '', fake);
      await assert.rejects(claim(names, other!, fake, id(9), ZERO, SIG(9), SALT(9)), /LooksLikeTaken/, fake);
    }
    assert.equal(await names.read.lookalikeOf(['rnike']), 'mike');
    assert.equal(await names.read.lookalikeOf(['mike']), '');
    for (const ok of ['mika', 'alicia', 'willy', 'doll']) assert.equal(await names.read.available([ok]), true, ok);
    // a release frees the look-alikes too
    await release(names, alice!, 'mike');
    assert.equal(await names.read.available(['rnike']), true);
  });

  it('skeleton folds the confusable groups and drops underscores', async () => {
    const names = await viem.deployContract('GhostNames');
    const sk = async (n: string): Promise<string> => Buffer.from((await names.read.skeleton([n])).slice(2), 'hex').toString();
    assert.equal(await sk('rnike'), 'mike');
    assert.equal(await sk('wi11iam_0'), 'williamo');
    assert.equal(await sk('vvclrn'), 'wdm');
    assert.equal(await sk('alice'), 'alice');
    assert.equal(await sk('c1aude'), await sk('claude'));
    assert.equal(await sk('r_nike'), 'mike');
  });

  // ---- delayed changes, guardian, sequence number ----
  const H = (n: string): Hex => keccak256(toHex(n));
  const seq = async (names: Names, n: string): Promise<bigint> => BigInt(await names.read.seqOf([H(n)]));

  it('setRecord with the same Ghost ID is instant and advances seqOf; another Ghost ID needs a proposal', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    assert.equal(await seq(names, 'alice'), 1n);
    await names.write.setRecord(['alice', id(1), id(5), SIG(2)], { account: alice!.account });
    assert.equal((await names.read.resolve(['alice'])).recordHash, id(5));
    assert.equal(await seq(names, 'alice'), 2n);
    await assert.rejects(names.write.setRecord(['alice', id(2), id(5), SIG(2)], { account: alice!.account }), /NeedsProposal/);
  });

  it('a re-point waits seven days, then moves nameOf and advances seqOf', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await names.write.proposeRepoint(['alice', id(2), id(5), SIG(2)], { account: alice!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 2);
    await networkHelpers.time.increase(7 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    assert.equal(await names.read.nameOf([id(2)]), 'alice');
    assert.equal(await names.read.nameOf([id(1)]), '');
    assert.equal(await seq(names, 'alice'), 2n);
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
  });

  it('a transfer executes after seven days and clears the guardian; the new owner\'s guardian proposal waits thirty days', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    same(await names.read.guardianOf([H('alice')]), guard!.account.address);
    await names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY);
    await names.write.execute(['alice'], { account: alice!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
    assert.equal(await names.read.guardianOf([H('alice')]), '0x0000000000000000000000000000000000000000');
    await assert.rejects(names.write.proposeRelease(['alice'], { account: alice!.account }), /NotOwner/);
    await assert.rejects(names.write.proposeTransfer(['alice', alice!.account.address], { account: alice!.account }), /NotOwner/);
    await names.write.proposeGuardian(['alice', stranger!.account.address], { account: other!.account });
    assert.equal(await names.read.guardianOf([H('alice')]), '0x0000000000000000000000000000000000000000');
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 4);
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: other!.account }), /NotReady/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: other!.account });
    same(await names.read.guardianOf([H('alice')]), stranger!.account.address);
  });

  it('a release executes after seven days, frees the name, and a later registration continues the count', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await release(names, alice!, 'alice');
    assert.equal(await names.read.available(['alice']), true);
    const afterRelease = await seq(names, 'alice');
    assert.ok(afterRelease > 1n);
    await claim(names, other!, 'alice', id(2), ZERO, SIG(2), SALT(2));
    // one higher than right after the release, and not back to 1 (execute and register each count)
    assert.equal(await seq(names, 'alice'), afterRelease + 1n);
  });

  it('the owner cancels its own pending change; execute then reverts NoPending', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await assert.rejects(names.write.cancel(['alice'], { account: alice!.account }), /NoPending/);
    await names.write.proposeRelease(['alice'], { account: alice!.account });
    await names.write.cancel(['alice'], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NoPending/);
    assert.equal(await names.read.available(['alice']), false);
  });

  it('a second proposal while one is pending reverts ChangePending', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await names.write.proposeRelease(['alice'], { account: alice!.account });
    await assert.rejects(names.write.proposeRelease(['alice'], { account: alice!.account }), /ChangePending/);
    await assert.rejects(names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account }), /ChangePending/);
    await assert.rejects(names.write.proposeRepoint(['alice', id(2), ZERO, SIG(2)], { account: alice!.account }), /ChangePending/);
    await networkHelpers.time.increase(2 * DAY);
    await assert.rejects(names.write.proposeGuardian(['alice', guard!.account.address], { account: alice!.account }), /ChangePending/);
  });

  it('registerWithGuardian sets the guardian in the registration; plain register leaves none and a proposal waits thirty days', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    same(await names.read.guardianOf([H('alice')]), guard!.account.address);
    assert.equal(await seq(names, 'alice'), 1n);
    const set = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'GuardianSet', args: { nameHash: H('alice') }, fromBlock: 0n });
    assert.equal(set.length, 1);
    same(set[0]!.args.guardian!, guard!.account.address);

    // a zero guardian or the registrant itself is refused (the commit stays, the reveal reverts)
    const c = await names.read.commitment(['late', id(3), alice!.account.address, SALT(3)]);
    await names.write.commit([c], { account: alice!.account });
    await networkHelpers.time.increase(61);
    await assert.rejects(names.write.registerWithGuardian(['late', id(3), ZERO, SIG(3), SALT(3), '0x0000000000000000000000000000000000000000'], { account: alice!.account }), /NotGuardian/);
    await assert.rejects(names.write.registerWithGuardian(['late', id(3), ZERO, SIG(3), SALT(3), alice!.account.address], { account: alice!.account }), /NotGuardian/);
    assert.equal(await names.read.available(['late']), true);

    // plain register: no guardian, and a proposal one second later is only pending, thirty days out
    await names.write.register(['late', id(3), ZERO, SIG(3), SALT(3)], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('late')]), '0x0000000000000000000000000000000000000000');
    await networkHelpers.time.increase(1);
    await names.write.proposeGuardian(['late', guard!.account.address], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('late')]), '0x0000000000000000000000000000000000000000');
    const pend = await names.read.pendingOf([H('late')]);
    assert.equal(pend.kind, 4);
    assert.equal(pend.readyAt, (await pub.getBlock()).timestamp + BigInt(30 * DAY));
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['late'], { account: alice!.account }), /NotReady/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['late'], { account: alice!.account });
    same(await names.read.guardianOf([H('late')]), guard!.account.address);
  });

  it('the guardian cancels a transfer the owner wallet proposed (the thief case)', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeTransfer(['alice', stranger!.account.address], { account: alice!.account });
    await names.write.cancel(['alice'], { account: guard!.account });
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NoPending/);
    same((await names.read.resolve(['alice'])).owner, alice!.account.address);
  });

  it('the guardian executes the owner\'s pending re-point at once (approval)', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeRepoint(['alice', id(2), id(5), SIG(2)], { account: alice!.account });
    await names.write.execute(['alice'], { account: guard!.account });
    assert.equal(await names.read.nameOf([id(2)]), 'alice');
    assert.equal((await names.read.resolve(['alice'])).ghostSig, SIG(2));
  });

  it('recovery: the owner can veto; otherwise the guardian takes the name after thirty days', async () => {
    const names = await viem.deployContract('GhostNames');
    // a name with no guardian: nobody can propose a recovery
    await claim(names, alice!, 'plain', id(7), ZERO, SIG(1), SALT(7));
    await assert.rejects(names.write.proposeRecovery(['plain', other!.account.address], { account: guard!.account }), /NotGuardian/);
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await assert.rejects(names.write.proposeRecovery(['alice', other!.account.address], { account: stranger!.account }), /NotGuardian/);
    await assert.rejects(names.write.proposeRecovery(['alice', other!.account.address], { account: alice!.account }), /NotGuardian/);
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await names.write.cancel(['alice'], { account: alice!.account });
    await networkHelpers.time.increase(30 * DAY);
    await assert.rejects(names.write.execute(['alice'], { account: guard!.account }), /NoPending/);
    same((await names.read.resolve(['alice'])).owner, alice!.account.address);

    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await networkHelpers.time.increase(30 * DAY - 120);
    await assert.rejects(names.write.execute(['alice'], { account: guard!.account }), /NotReady/);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotGuardian/);
    await networkHelpers.time.increase(240);
    const before = await seq(names, 'alice');
    await names.write.execute(['alice'], { account: guard!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
    same(await names.read.guardianOf([H('alice')]), guard!.account.address);
    assert.equal(await seq(names, 'alice'), before + 1n);
    await names.write.proposeRelease(['alice'], { account: other!.account });
  });

  it('a stranger cannot propose, cancel or execute anything', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    const s = { account: stranger!.account };
    await assert.rejects(names.write.proposeRepoint(['alice', id(2), ZERO, SIG(2)], s), /NotOwner/);
    await assert.rejects(names.write.proposeTransfer(['alice', stranger!.account.address], s), /NotOwner/);
    await assert.rejects(names.write.proposeRelease(['alice'], s), /NotOwner/);
    await assert.rejects(names.write.proposeGuardian(['alice', stranger!.account.address], s), /NotOwner/);
    await assert.rejects(names.write.proposeRecovery(['alice', stranger!.account.address], s), /NotGuardian/);
    await names.write.proposeRelease(['alice'], { account: alice!.account });
    await assert.rejects(names.write.cancel(['alice'], s), /NotOwner/);
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(names.write.execute(['alice'], s), /NotOwner/);
    // a name that does not exist has no owner and no guardian
    await assert.rejects(names.write.cancel(['nobody'], s), /NotOwner/);
  });

  // Stale is defence in depth: every path that changes the owner or the guardian deletes the pending change first,
  // so no public sequence leaves a pending whose proposer lost the role. This walks the closest one.
  it('after a recovery the old owner has no way back (Stale is unreachable through the public functions)', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await names.write.cancel(['alice'], { account: alice!.account });
    await names.write.proposeTransfer(['alice', stranger!.account.address], { account: alice!.account });
    await names.write.cancel(['alice'], { account: guard!.account });
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await networkHelpers.time.increase(30 * DAY);
    await names.write.execute(['alice'], { account: guard!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
    await assert.rejects(names.write.proposeTransfer(['alice', alice!.account.address], { account: alice!.account }), /NotOwner/);
    await assert.rejects(names.write.proposeRelease(['alice'], { account: alice!.account }), /NotOwner/);
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
  });

  it('the thief on day one: a guardian proposal blocks the transfer, and neither a stranger nor the owner can run it early', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    // the owner wallet (now the thief) names X and tries to hand the name over in the same hour
    await names.write.proposeGuardian(['alice', guard!.account.address], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('alice')]), '0x0000000000000000000000000000000000000000');
    await assert.rejects(names.write.proposeTransfer(['alice', stranger!.account.address], { account: alice!.account }), /ChangePending/);
    await names.write.cancel(['alice'], { account: alice!.account });
    await names.write.proposeTransfer(['alice', stranger!.account.address], { account: alice!.account });
    // X is not the guardian, so X cannot execute; the owner wallet must wait seven days
    await assert.rejects(names.write.execute(['alice'], { account: guard!.account }), /NotOwner/);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    await networkHelpers.time.increase(7 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
  });

  it('the owner cannot execute a transfer before seven days, and can at seven days', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    same((await names.read.resolve(['alice'])).owner, alice!.account.address);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
  });

  it('the owner cannot execute a release before seven days, and can at seven days', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    await names.write.proposeRelease(['alice'], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    assert.equal(await names.read.available(['alice']), false);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    assert.equal(await names.read.available(['alice']), true);
  });

  it('a release of a name with a guardian clears guardianOf and emits GuardianSet with the zero address', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await release(names, alice!, 'alice');
    assert.equal(await names.read.guardianOf([H('alice')]), '0x0000000000000000000000000000000000000000');
    const set = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'GuardianSet', args: { nameHash: H('alice') }, fromBlock: 0n });
    assert.equal(set.length, 2);
    same(set[0]!.args.guardian!, guard!.account.address);
    assert.equal(set[1]!.args.guardian, '0x0000000000000000000000000000000000000000');
  });

  it('the guardian executes the owner\'s pending transfer at once, and the owner\'s pending release at once (approval)', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account });
    await names.write.execute(['alice'], { account: guard!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);

    await claimWithGuardian(names, alice!, 'gone', id(2), ZERO, SIG(2), guard!.account.address, SALT(2));
    await names.write.proposeRelease(['gone'], { account: alice!.account });
    await names.write.execute(['gone'], { account: guard!.account });
    assert.equal(await names.read.available(['gone']), true);
  });

  it('replacing a guardian: the current guardian cannot cancel it; it needs thirty days and then takes effect', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeGuardian(['alice', stranger!.account.address], { account: alice!.account });
    await assert.rejects(names.write.cancel(['alice'], { account: guard!.account }), /GuardianCannotCancel/);
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 4);
    same(await names.read.guardianOf([H('alice')]), guard!.account.address);
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    same(await names.read.guardianOf([H('alice')]), guard!.account.address);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    same(await names.read.guardianOf([H('alice')]), stranger!.account.address);
  });

  it('a transfer to the owner\'s own address still takes seven days, clears the guardian, and a new guardian still waits thirty days', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeTransfer(['alice', alice!.account.address], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('alice')]), '0x0000000000000000000000000000000000000000');
    await names.write.proposeGuardian(['alice', stranger!.account.address], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('alice')]), '0x0000000000000000000000000000000000000000');
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    same(await names.read.guardianOf([H('alice')]), stranger!.account.address);
  });

  // ---- freeze ----
  const ADDR0 = '0x0000000000000000000000000000000000000000';
  const frozenOf = async (names: Names, n: string): Promise<boolean> => names.read.frozen([H(n)]);

  it('freeze, the thief case: the pending transfer is dropped, the owner wallet can change nothing, and the name stays put for sixty days', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeTransfer(['alice', stranger!.account.address], { account: alice!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal(await frozenOf(names, 'alice'), true);
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NoPending/);
    const o = { account: alice!.account };
    await assert.rejects(names.write.setRecord(['alice', id(1), id(5), SIG(2)], o), /NameFrozen/);
    await assert.rejects(names.write.proposeRepoint(['alice', id(2), id(5), SIG(2)], o), /NameFrozen/);
    await assert.rejects(names.write.proposeTransfer(['alice', stranger!.account.address], o), /NameFrozen/);
    await assert.rejects(names.write.proposeRelease(['alice'], o), /NameFrozen/);
    // the one exception: a guardian change may be proposed while frozen (the escape from a compromised guardian)
    await names.write.proposeGuardian(['alice', stranger!.account.address], o);
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 4);
    await networkHelpers.time.increase(60 * DAY);
    const rec = await names.read.resolve(['alice']);
    same(rec.owner, alice!.account.address);
    assert.equal(rec.ghostId, id(1));
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
  });

  it('only the guardian can freeze or unfreeze; a name with no guardian cannot be frozen', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await claim(names, alice!, 'plain', id(2), ZERO, SIG(2), SALT(2));
    for (const who of [alice!, stranger!]) {
      await assert.rejects(names.write.freeze(['alice'], { account: who.account }), /NotGuardian/);
      await assert.rejects(names.write.unfreeze(['alice'], { account: who.account }), /NotGuardian/);
      await assert.rejects(names.write.freeze(['plain'], { account: who.account }), /NotGuardian/);
      await assert.rejects(names.write.freeze(['nobody'], { account: who.account }), /NotGuardian/);
    }
    await assert.rejects(names.write.freeze(['plain'], { account: guard!.account }), /NotGuardian/);
    assert.equal(await frozenOf(names, 'alice'), false);
    assert.equal(await frozenOf(names, 'plain'), false);
  });

  it('unfreeze gives the owner its abilities back; freezing twice is allowed and each call counts in seqOf', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    const s0 = await seq(names, 'alice');
    await names.write.freeze(['alice'], { account: guard!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal(await seq(names, 'alice'), s0 + 2n);
    await names.write.unfreeze(['alice'], { account: guard!.account });
    assert.equal(await seq(names, 'alice'), s0 + 3n);
    assert.equal(await frozenOf(names, 'alice'), false);
    await names.write.setRecord(['alice', id(1), id(5), SIG(2)], { account: alice!.account });
    await names.write.proposeTransfer(['alice', other!.account.address], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY);
    await names.write.execute(['alice'], { account: alice!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
    const ev = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'Frozen', args: { nameHash: H('alice') }, fromBlock: 0n });
    assert.deepEqual(ev.map((e) => e.args.on), [true, true, false]);
    same(ev[0]!.args.by!, guard!.account.address);
  });

  it('while frozen the guardian proposes a recovery; the owner can still cancel it; otherwise it runs after thirty days and the new owner starts unfrozen', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.freeze(['alice'], { account: guard!.account });
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await names.write.cancel(['alice'], { account: alice!.account });
    await networkHelpers.time.increase(30 * DAY);
    await assert.rejects(names.write.execute(['alice'], { account: guard!.account }), /NoPending/);
    same((await names.read.resolve(['alice'])).owner, alice!.account.address);
    assert.equal(await frozenOf(names, 'alice'), true);

    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: guard!.account }), /NotReady/);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotGuardian/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: guard!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
    assert.equal(await frozenOf(names, 'alice'), false);
    const ev = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'Frozen', args: { nameHash: H('alice') }, fromBlock: 0n });
    assert.deepEqual(ev.map((e) => e.args.on), [true, false]);
    await names.write.setRecord(['alice', id(1), id(5), SIG(2)], { account: other!.account });
  });

  it('freeze does not delete a pending recovery', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    const pend = await names.read.pendingOf([H('alice')]);
    assert.equal(pend.kind, 5);
    same(pend.to, other!.account.address);
    await networkHelpers.time.increase(30 * DAY);
    await names.write.execute(['alice'], { account: guard!.account });
    same((await names.read.resolve(['alice'])).owner, other!.account.address);
  });

  it('GuardianSet is emitted when a transfer clears the guardian, when a guardian change runs, when a guardian is removed, and the guardian can approve a guardian change at once', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    const guardianEvents = async (n: string) => (await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'GuardianSet', args: { nameHash: H(n) }, fromBlock: 0n })).map((e) => (e.args.guardian as string).toLowerCase());
    // a transfer clears the guardian and says so
    await claimWithGuardian(names, alice!, 'trio', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeTransfer(['trio', other!.account.address], { account: alice!.account });
    await networkHelpers.time.increase(7 * DAY);
    await names.write.execute(['trio'], { account: alice!.account });
    assert.deepEqual(await guardianEvents('trio'), [guard!.account.address.toLowerCase(), ADDR0]);
    // a guardian change runs after thirty days: event, seqOf, new guardian
    await claimWithGuardian(names, alice!, 'swapp', id(2), ZERO, SIG(2), guard!.account.address, SALT(2));
    await names.write.proposeGuardian(['swapp', stranger!.account.address], { account: alice!.account });
    const before = await seq(names, 'swapp');
    await networkHelpers.time.increase(30 * DAY);
    await names.write.execute(['swapp'], { account: alice!.account });
    assert.equal(await seq(names, 'swapp'), before + 1n);
    assert.deepEqual(await guardianEvents('swapp'), [guard!.account.address.toLowerCase(), stranger!.account.address.toLowerCase()]);
    // removing a guardian with the zero address, after thirty days
    await claimWithGuardian(names, alice!, 'dropp', id(3), ZERO, SIG(3), guard!.account.address, SALT(3));
    await names.write.proposeGuardian(['dropp', ADDR0], { account: alice!.account });
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['dropp'], { account: alice!.account }), /NotReady/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['dropp'], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('dropp')]), ADDR0);
    assert.deepEqual(await guardianEvents('dropp'), [guard!.account.address.toLowerCase(), ADDR0]);
    // the current guardian approves a guardian change at once
    await claimWithGuardian(names, alice!, 'fasty', id(4), ZERO, SIG(4), guard!.account.address, SALT(4));
    await names.write.proposeGuardian(['fasty', stranger!.account.address], { account: alice!.account });
    await names.write.execute(['fasty'], { account: guard!.account });
    same(await names.read.guardianOf([H('fasty')]), stranger!.account.address);
  });

  it('freeze drops a pending re-point', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeRepoint(['alice', id(2), id(5), SIG(2)], { account: alice!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
    await names.write.unfreeze(['alice'], { account: guard!.account });
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NoPending/);
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
  });

  it('freeze drops a pending release', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeRelease(['alice'], { account: alice!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
    await names.write.unfreeze(['alice'], { account: guard!.account });
    await networkHelpers.time.increase(7 * DAY);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NoPending/);
    assert.equal(await names.read.available(['alice']), false);
  });

  it('freeze does not drop a pending guardian change, and it runs after thirty days while frozen', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.proposeGuardian(['alice', stranger!.account.address], { account: alice!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 4);
    await assert.rejects(names.write.cancel(['alice'], { account: guard!.account }), /GuardianCannotCancel/);
    // the slot stays taken: the guardian cannot displace it with a recovery
    await assert.rejects(names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account }), /ChangePending/);
    await networkHelpers.time.increase(30 * DAY);
    await names.write.execute(['alice'], { account: alice!.account });
    same(await names.read.guardianOf([H('alice')]), stranger!.account.address);
    // still frozen, but now the new guardian holds the unfreeze
    assert.equal(await frozenOf(names, 'alice'), true);
    await names.write.unfreeze(['alice'], { account: stranger!.account });
    assert.equal(await frozenOf(names, 'alice'), false);
  });

  it('a guardian that freezes first cannot lock the name: the owner proposes its removal while frozen and it runs after thirty days', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    // the owner can still cancel its own guardian proposal
    await names.write.proposeGuardian(['alice', stranger!.account.address], { account: alice!.account });
    await names.write.cancel(['alice'], { account: alice!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
    await names.write.freeze(['alice'], { account: guard!.account });
    await names.write.proposeGuardian(['alice', ADDR0], { account: alice!.account });
    await assert.rejects(names.write.cancel(['alice'], { account: guard!.account }), /GuardianCannotCancel/);
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 4);
    await networkHelpers.time.increase(30 * DAY - 60);
    await assert.rejects(names.write.execute(['alice'], { account: alice!.account }), /NotReady/);
    await networkHelpers.time.increase(120);
    await names.write.execute(['alice'], { account: alice!.account });
    assert.equal(await names.read.guardianOf([H('alice')]), ADDR0);
    // removing the guardian also lifts its freeze, or nobody could ever unfreeze
    assert.equal(await frozenOf(names, 'alice'), false);
  });

  it('freeze emits Cancelled when it drops a pending change, and not when there is none', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    const cancelled = () => pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'Cancelled', args: { nameHash: H('alice') }, fromBlock: 0n });
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.freeze(['alice'], { account: guard!.account });
    assert.equal((await cancelled()).length, 0);
    await names.write.unfreeze(['alice'], { account: guard!.account });
    await names.write.proposeTransfer(['alice', stranger!.account.address], { account: alice!.account });
    await names.write.freeze(['alice'], { account: guard!.account });
    const ev = await cancelled();
    assert.equal(ev.length, 1);
    same(ev[0]!.args.by!, guard!.account.address);
  });

  it('the guardian can cancel its own pending recovery while the name is frozen', async () => {
    const names = await viem.deployContract('GhostNames');
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.freeze(['alice'], { account: guard!.account });
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await names.write.cancel(['alice'], { account: guard!.account });
    assert.equal((await names.read.pendingOf([H('alice')])).kind, 0);
    assert.equal(await frozenOf(names, 'alice'), true);
  });

  it('Frozen(h, false) on a recovery carries the guardian as by', async () => {
    const names = await viem.deployContract('GhostNames');
    const pub = await viem.getPublicClient();
    await claimWithGuardian(names, alice!, 'alice', id(1), ZERO, SIG(1), guard!.account.address);
    await names.write.freeze(['alice'], { account: guard!.account });
    await names.write.proposeRecovery(['alice', other!.account.address], { account: guard!.account });
    await networkHelpers.time.increase(30 * DAY);
    await names.write.execute(['alice'], { account: guard!.account });
    const ev = await pub.getContractEvents({ address: names.address, abi: names.abi, eventName: 'Frozen', args: { nameHash: H('alice') }, fromBlock: 0n });
    assert.deepEqual(ev.map((e) => e.args.on), [true, false]);
    same(ev[1]!.args.by!, guard!.account.address);
  });

  it('a name untouched for ten years still resolves to the same owner and Ghost ID', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), id(5), SIG(1));
    await networkHelpers.time.increase(3650 * 24 * 3600);
    const rec = await names.read.resolve(['alice']);
    same(rec.owner, alice!.account.address);
    assert.equal(rec.ghostId, id(1));
    assert.equal(await names.read.nameOf([id(1)]), 'alice');
    assert.equal(await names.read.available(['alice']), false);
  });

  it('resolve still returns exactly the six Record fields a client reads, in order', async () => {
    const names = await viem.deployContract('GhostNames');
    await claim(names, alice!, 'alice', id(1), ZERO, SIG(1));
    const rec = await names.read.resolve(['alice']);
    assert.deepEqual(Object.keys(rec), ['ghostId', 'owner', 'recordHash', 'updated', 'name', 'ghostSig']);
    assert.deepEqual(Object.keys(await names.read.resolveHash([H('alice')])), ['ghostId', 'owner', 'recordHash', 'updated', 'name', 'ghostSig']);
  });
});
