import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toHex, zeroAddress } from 'viem';

const { viem, networkHelpers } = await network.create();
const [gov, steward, alice, bob, carol, next] = await viem.getWalletClients();
const HOUR = 3600;
const DAY = 86_400;
const KERNEL = keccak256(toHex('founding kernel'));
const FOUNDING = 369n;
enum Choice { None, For, Against, Abstain }
enum Status { Open, Kept, Struck, Adopted, NotAdopted, Hidden }

async function deploy(minVoices = 2) {
  return viem.deployContract('KernelBoard', [
    gov!.account.address, steward!.account.address, KERNEL, FOUNDING, 30 * DAY, 3 * DAY, HOUR, minVoices, 'ipfs://kernel',
  ]);
}
type Board = Awaited<ReturnType<typeof deploy>>;
const as = (w: typeof alice) => ({ account: w!.account });

async function propose(board: Board, who: typeof alice, body = 'We share one minute of quiet each day.', sphere = 0) {
  await board.write.propose([sphere, 'A minute of quiet', body], as(who));
  return (await board.read.count()) - 1n;
}

describe('KernelBoard', () => {
  it('commits the founding kernel and starts community ids after it', async () => {
    const board = await deploy();
    assert.equal(await board.read.kernelHash(), KERNEL);
    assert.equal(await board.read.count(), FOUNDING);
    const id = await propose(board, alice);
    assert.equal(id, FOUNDING);
    const v = await board.read.get([id]);
    assert.equal(v.author.toLowerCase(), alice!.account.address.toLowerCase());
    assert.equal(v.title, 'A minute of quiet');
    assert.equal(v.founding, false);
    assert.equal(v.status, Status.Open);
    const f = await board.read.get([0n]);
    assert.equal(f.founding, true);
    assert.equal(f.status, Status.Open);
    assert.equal(await board.read.inKernel([0n]), true);
  });

  it('counts characters, not bytes, and holds newcomers to 256 until 3 proposals are adopted', async () => {
    const board = await deploy();
    // 256 Cyrillic letters are 512 bytes and still fit.
    const ids = [await propose(board, alice, 'я'.repeat(256))];
    await assert.rejects(board.write.propose([0, 'Too long', 'a'.repeat(257)], as(bob)), /TooLong/);
    assert.equal(await board.read.bodyLimit([alice!.account.address]), 256n);
    for (let i = 0; i < 2; i++) { await networkHelpers.time.increase(HOUR); ids.push(await propose(board, alice)); }
    // Merely existing earns nothing: still open, still 256.
    assert.equal(await board.read.standing([alice!.account.address]), 0);
    assert.equal(await board.read.bodyLimit([alice!.account.address]), 256n);
    for (const id of ids) {
      await board.write.vote([id, Choice.For], as(alice));
      await board.write.vote([id, Choice.For], as(bob));
    }
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await board.read.standing([alice!.account.address]), 3);
    assert.equal(await board.read.bodyLimit([alice!.account.address]), 2048n);
    await networkHelpers.time.increase(HOUR);
    await propose(board, alice, 'b'.repeat(2048));
    await networkHelpers.time.increase(HOUR);
    await assert.rejects(board.write.propose([0, 'x', 'b'.repeat(2049)], as(alice)), /TooLong/);
  });

  it('refuses empty text, control characters, a long title, a bad sphere, and posting inside the cooldown', async () => {
    const board = await deploy();
    await assert.rejects(board.write.propose([0, 'Title', ''], as(alice)), /BadText/);
    await assert.rejects(board.write.propose([0, '', 'body'], as(alice)), /BadText/);
    await assert.rejects(board.write.propose([0, 'Ti\ntle', 'body'], as(alice)), /BadText/);
    await assert.rejects(board.write.propose([0, 'Title', 'bo\u0000dy'], as(alice)), /BadText/);
    await assert.rejects(board.write.propose([0, 't'.repeat(81), 'body'], as(alice)), /TooLong/);
    await assert.rejects(board.write.propose([9, 'Title', 'body'], as(alice)), /BadSphere/);
    await board.write.propose([0, 'Title', 'line one\nline two'], as(alice));
    await assert.rejects(board.write.propose([0, 'Again', 'body'], as(alice)), /TooSoon/);
    await networkHelpers.time.increase(HOUR);
    await board.write.propose([0, 'Again', 'body'], as(alice));
  });

  it('one account one voice, changeable while open, and adoption needs For > Against with minVoices', async () => {
    const board = await deploy(2);
    const id = await propose(board, alice);
    await board.write.vote([id, Choice.For], as(alice));
    await board.write.vote([id, Choice.For], as(alice)); // no double count
    await board.write.vote([id, Choice.Against], as(bob));
    await board.write.vote([id, Choice.For], as(bob)); // changed their mind
    await board.write.vote([id, Choice.Abstain], as(carol));
    const t = await board.read.tallyOf([id]);
    assert.deepEqual([t.forVotes, t.against, t.abstain], [2, 0, 1]);
    assert.equal(await board.read.choiceOf([id, bob!.account.address]), Choice.For);
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await board.read.status([id]), Status.Adopted);
    assert.equal(await board.read.inKernel([id]), true);
    await assert.rejects(board.write.vote([id, Choice.Against], as(carol)), /Closed/);
  });

  it('a community proposal without enough voices is not adopted', async () => {
    const board = await deploy(2);
    const id = await propose(board, alice);
    await board.write.vote([id, Choice.For], as(alice));
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await board.read.status([id]), Status.NotAdopted);
    assert.equal(await board.read.inKernel([id]), false);
  });

  it('a founding proposal stays in the kernel unless the network strikes it', async () => {
    const board = await deploy(2);
    await board.write.vote([5n, Choice.Against], as(alice));
    await board.write.vote([5n, Choice.Against], as(bob));
    await board.write.vote([6n, Choice.Against], as(alice));
    await board.write.vote([7n, Choice.For], as(alice));
    await networkHelpers.time.increase(30 * DAY);
    assert.equal(await board.read.status([5n]), Status.Struck);
    assert.equal(await board.read.status([6n]), Status.Kept); // one Against is below minVoices
    assert.equal(await board.read.status([7n]), Status.Kept);
    assert.equal(await board.read.status([8n]), Status.Kept);
    const [list] = await board.read.tallies([0n, 369n]);
    assert.equal(list.length, 369);
    assert.equal(list[5]!.against, 2);
  });

  it('the steward hides with a public reason and restores; hiding costs the author standing; nobody else can', async () => {
    const board = await deploy();
    const id = await propose(board, alice);
    await assert.rejects(board.write.hide([id, 'spam'], as(bob)), /NotSteward/);
    await assert.rejects(board.write.hide([id, ''], as(steward)), /BadText/);
    await board.write.hide([id, 'Insults another member'], as(steward));
    const v = await board.read.get([id]);
    assert.equal(v.hidden, true);
    assert.equal(v.status, Status.Hidden);
    assert.equal(v.hiddenReason, 'Insults another member');
    assert.equal(v.body.length > 0, true); // the words are never edited
    assert.equal(await board.read.standing([alice!.account.address]), 0);
    await assert.rejects(board.write.vote([id, Choice.For], as(bob)), /IsHidden/);
    await board.write.restore([id], as(steward));
    assert.equal(await board.read.standing([alice!.account.address]), 0); // restored but not adopted yet
    assert.equal((await board.read.get([id])).hiddenReason, '');
    // Once adopted it stands; hiding an adopted proposal takes the standing away, restoring gives it back.
    await board.write.vote([id, Choice.For], as(alice));
    await board.write.vote([id, Choice.For], as(bob));
    await networkHelpers.time.increase(3 * DAY);
    assert.equal(await board.read.standing([alice!.account.address]), 1);
    await board.write.hide([id, 'Spam after all'], as(steward));
    assert.equal(await board.read.standing([alice!.account.address]), 0);
    await board.write.restore([id], as(steward));
    assert.equal(await board.read.standing([alice!.account.address]), 1);
  });

  it('spam proposals that close NotAdopted never unlock the protocol body limit', async () => {
    const board = await deploy();
    const ids: bigint[] = [];
    for (let i = 0; i < 3; i++) {
      if (i > 0) await networkHelpers.time.increase(HOUR);
      ids.push(await propose(board, alice, 'junk'));
    }
    await networkHelpers.time.increase(HOUR);
    assert.equal(await board.read.standing([alice!.account.address]), 0);
    assert.equal(await board.read.bodyLimit([alice!.account.address]), 256n);
    await assert.rejects(board.write.propose([0, 'Long', 'a'.repeat(300)], as(alice)), /TooLong/);
    await networkHelpers.time.increase(3 * DAY);
    for (const id of ids) assert.equal(await board.read.status([id]), Status.NotAdopted);
    assert.equal(await board.read.standing([alice!.account.address]), 0);
    assert.equal(await board.read.bodyLimit([alice!.account.address]), 256n);
    await assert.rejects(board.write.propose([0, 'Long', 'a'.repeat(300)], as(alice)), /TooLong/);
  });

  it('stewardship moves in two steps; only governance sets bounded parameters', async () => {
    const board = await deploy();
    await assert.rejects(board.write.proposeSteward([next!.account.address], as(alice)), /NotSteward/);
    await board.write.proposeSteward([next!.account.address], as(gov));
    await assert.rejects(board.write.acceptStewardship(as(alice)), /NotSteward/);
    await board.write.acceptStewardship(as(next));
    assert.equal((await board.read.steward()).toLowerCase(), next!.account.address.toLowerCase());
    await assert.rejects(board.write.setParams([DAY, HOUR, 3, zeroAddress], as(steward)), /NotGovernance/);
    await assert.rejects(board.write.setParams([60, HOUR, 3, zeroAddress], as(gov)), /BadParams/);
    await assert.rejects(board.write.setParams([DAY, HOUR, 0, zeroAddress], as(gov)), /BadParams/);
    await board.write.setParams([DAY, 2 * HOUR, 3, zeroAddress], as(gov));
    assert.equal(await board.read.minVoices(), 3);
  });

  it('a voting period change does not move an open proposal', async () => {
    const board = await deploy();
    const id = await propose(board, alice);
    const before = await board.read.closesAt([id]);
    await board.write.setParams([HOUR, HOUR, 2, zeroAddress], as(gov));
    assert.equal(await board.read.closesAt([id]), before);
  });

  it('a voice gate, when set, decides who proposes and votes', async () => {
    const board = await deploy();
    const gate = await viem.deployContract('VoiceGateMock', [alice!.account.address]);
    await board.write.setParams([3 * DAY, HOUR, 2, gate.address], as(gov));
    const id = await propose(board, alice);
    await assert.rejects(board.write.vote([id, Choice.For], as(bob)), /NoVoice/);
    await assert.rejects(board.write.propose([0, 'Title', 'body'], as(bob)), /NoVoice/);
    await board.write.vote([id, Choice.For], as(alice));
  });

  it('pages proposals with their text', async () => {
    const board = await deploy();
    await propose(board, alice);
    await propose(board, bob, 'Second', 4);
    const list = await board.read.page([FOUNDING, 10n]);
    assert.equal(list.length, 2);
    assert.equal(list[1]!.body, 'Second');
    assert.equal(list[1]!.sphere, 4);
    assert.equal((await board.read.page([1000n, 10n])).length, 0);
  });
});
