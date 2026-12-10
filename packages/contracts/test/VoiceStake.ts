import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getAddress, keccak256, parseEther, stringToHex, toHex } from 'viem';
import { loadSuiteConfig } from '../scripts/lib/config.ts';
import { deploySuite, newRecord } from '../scripts/lib/suite.ts';
import { voiceGateProposal } from '../scripts/lib/voiceGate.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const [deployer, guardian, publisher, ev1, ev2, ev3, owner, alice, bob, stranger] = (await viem.getWalletClients()) as any[];
const HOUR = 3600;
const DAY = 86_400;
const KERNEL = keccak256(toHex('founding kernel'));
const MIN = parseEther('369');
enum Choice { None, For, Against, Abstain }
const as = (w: any) => ({ account: w.account });

async function unit() {
  const token = await viem.deployContract('MockToken');
  const board = await viem.deployContract('KernelBoard', [owner.account.address, guardian.account.address, KERNEL, 369n, 30 * DAY, 3 * DAY, HOUR, 1, '']);
  const stake = await viem.deployContract('VoiceStake', [token.address, board.address, owner.account.address, MIN, 3 * DAY]);
  await board.write.setParams([3 * DAY, HOUR, 1, stake.address], as(owner));
  for (const w of [alice, bob]) {
    await token.write.mint([w.account.address, parseEther('10000')]);
    await token.write.approve([stake.address, parseEther('10000')], as(w));
  }
  return { token, board, stake };
}

describe('VoiceStake: one wallet, one voice, only with DRIVE', () => {
  it('no stake, no voice; enough locked gives exactly one voice however much is locked', async () => {
    const { board, stake } = await unit();
    await assert.rejects(board.write.vote([0n, Choice.For], as(alice)), /NoVoice/);
    await stake.write.lock([MIN - 1n], as(alice));
    assert.equal(await stake.read.canVoice([alice.account.address]), false);
    await stake.write.lock([parseEther('5000')], as(alice));
    await board.write.vote([0n, Choice.For], as(alice));
    await board.write.vote([0n, Choice.For], as(alice)); // the same wallet cannot add a second voice
    assert.equal((await board.read.tallyOf([0n])).forVotes, 1);
    await board.write.propose([0, 'A minute of quiet', 'We share one quiet minute each day.'], as(alice));
    await assert.rejects(board.write.propose([0, 'Another', 'Text'], as(bob)), /NoVoice/);
  });

  it('the same tokens cannot vote again from a second wallet while any vote they joined is open', async () => {
    const { token, board, stake } = await unit();
    await stake.write.lock([MIN], as(alice));
    await board.write.vote([5n, Choice.Against], as(alice));
    await stake.write.requestUnlock(as(alice));
    assert.equal(await stake.read.canVoice([alice.account.address]), false); // the voice ends at once
    assert.equal((await board.read.tallyOf([5n])).against, 1); // votes already cast stand
    const at = await stake.read.unlockAt([alice.account.address]);
    const closes = await board.read.foundingCloses();
    assert.ok(at >= closes, 'tokens stay locked until the founding vote closes');
    await assert.rejects(stake.write.withdraw(as(alice)), /TooEarly/);
    await networkHelpers.time.increaseTo(at);
    await assert.rejects(board.write.vote([5n, Choice.Against], as(bob)), /NoVoice|Closed/);
    await stake.write.withdraw(as(alice));
    assert.equal(await token.read.balanceOf([alice.account.address]), parseEther('10000'));
    // Moved to bob now, the founding vote has already closed.
    await token.write.transfer([bob.account.address, MIN], as(alice));
    await stake.write.lock([MIN], as(bob));
    await assert.rejects(board.write.vote([5n, Choice.Against], as(bob)), /Closed/);
  });

  it('lowering the voting period does not free tokens before an open proposal closes', async () => {
    const { token, board, stake } = await unit();
    await networkHelpers.time.increase(31 * DAY); // past the founding vote, so it cannot mask the delay
    await board.write.setParams([10 * DAY, HOUR, 1, stake.address], as(owner));
    await stake.write.lock([MIN], as(alice));
    await board.write.propose([0, 'A long vote', 'This proposal stays open for ten days.'], as(alice));
    const id = 369n;
    await board.write.vote([id, Choice.For], as(alice));
    const closes = await board.read.closesAt([id]);
    // Governance shortens future votes and the minimum delay; the open proposal keeps its ten days.
    await board.write.setParams([600, HOUR, 1, stake.address], as(owner));
    await stake.write.setParams([MIN, 0], as(owner));
    await stake.write.requestUnlock(as(alice));
    const at = await stake.read.unlockAt([alice.account.address]);
    assert.ok(at >= closes, 'tokens stay locked until the open proposal closes');
    await networkHelpers.time.increaseTo(closes - 1n);
    await assert.rejects(stake.write.withdraw(as(alice)), /TooEarly/);
    await networkHelpers.time.increaseTo(at);
    await stake.write.withdraw(as(alice));
    await token.write.transfer([bob.account.address, MIN], as(alice));
    await stake.write.lock([MIN], as(bob));
    await assert.rejects(board.write.vote([id, Choice.For], as(bob)), /Closed/);
    assert.equal((await board.read.tallyOf([id])).forVotes, 1); // one stake, one voice on the proposal
  });

  it('cancel takes the voice back; locking more is refused while an unlock is pending', async () => {
    const { stake } = await unit();
    await stake.write.lock([MIN], as(alice));
    await stake.write.requestUnlock(as(alice));
    await assert.rejects(stake.write.lock([1n], as(alice)), /UnlockPending/);
    await assert.rejects(stake.write.requestUnlock(as(alice)), /UnlockPending/);
    await stake.write.cancelUnlock(as(alice));
    assert.equal(await stake.read.canVoice([alice.account.address]), true);
    await assert.rejects(stake.write.withdraw(as(alice)), /NoUnlock/);
  });

  it('after the founding vote the delay is the longest of the voting period and the minimum', async () => {
    const { stake } = await unit();
    await networkHelpers.time.increase(31 * DAY);
    assert.equal(await stake.read.unlockDelay(), BigInt(3 * DAY));
  });

  it('only governance sets the minimum stake, within bounds; nobody can move a stake', async () => {
    const { stake } = await unit();
    await assert.rejects(stake.write.setParams([1n, 0], as(alice)), /NotGovernance/);
    await assert.rejects(stake.write.setParams([0n, 0], as(owner)), /BadParams/);
    await stake.write.lock([MIN], as(alice));
    await stake.write.setParams([MIN * 2n, DAY], as(owner));
    assert.equal(await stake.read.canVoice([alice.account.address]), false); // below the new minimum
    await stake.write.lock([MIN], as(alice));
    assert.equal(await stake.read.canVoice([alice.account.address]), true);
  });

  it('the faucet gives Test DRIVE once per interval and never on a mainnet', async () => {
    const { token } = await unit();
    const faucet = await viem.deployContract('TestDriveFaucet', [token.address, MIN, DAY]);
    await assert.rejects(faucet.write.drip(as(alice)), /Empty/);
    await token.write.mint([faucet.address, MIN * 3n]);
    await faucet.write.drip(as(stranger));
    await assert.rejects(faucet.write.drip(as(stranger)), /TooSoon/);
    await networkHelpers.time.increase(DAY);
    await faucet.write.drip(as(stranger));
    assert.equal(await token.read.balanceOf([stranger.account.address]), MIN * 2n);
  });

  it('the DAO turns the gate on and funds the faucet in one vote through the real Governor and timelock', async () => {
    const cfg = loadSuiteConfig({
      chainId, timing: 'rehearsal', drandBlockSeconds: 0, registry: null,
      roles: { guardian: guardian.account.address, communityPublisher: publisher.account.address, evaluators: [ev1, ev2, ev3].map((x: any) => x.account.address), threshold: 2 },
      earlyContributors: [{ beneficiary: owner.account.address, parts: 1 }],
    });
    const s: any = await deploySuite({ viem, publicClient, deployer }, cfg, newRecord(cfg, getAddress(deployer.account.address)), () => undefined);
    const board = await viem.deployContract('KernelBoard', [s.timelock.address, guardian.account.address, KERNEL, 369n, 30 * DAY, 3 * DAY, HOUR, 3, '']);
    const stake = await viem.deployContract('VoiceStake', [s.token.address, board.address, s.timelock.address, MIN, 3 * DAY]);
    const faucet = await viem.deployContract('TestDriveFaucet', [s.token.address, MIN, DAY]);

    // Before the vote anyone has a voice (testnet today); the owner votes on a founding proposal.
    await board.write.vote([0n, Choice.For], as(owner));

    // The owner's vested test tokens give the votes to propose (as on Base Sepolia).
    await networkHelpers.time.increase(2 * DAY);
    await s.vesting[0].write.release([s.token.address], as(stranger));
    await s.token.write.delegate([owner.account.address], as(owner));
    await networkHelpers.time.increase(1);

    const fund = parseEther('369000');
    const p = voiceGateProposal({ board: board.address, stake: stake.address, votingPeriod: 3 * DAY, cooldown: HOUR, minVoices: 3, treasury: s.treasury.address, faucet: faucet.address, faucetFund: fund });
    await s.governor.write.propose([p.targets, p.values, p.calldatas, p.description], as(owner));
    const id = await s.governor.read.getProposalId([p.targets, p.values, p.calldatas, keccak256(stringToHex(p.description))]);
    await networkHelpers.time.increase(Number(cfg.t.votingDelay) + 1);
    await s.governor.write.castVote([id, 1], as(owner));
    await networkHelpers.time.increase(Number(cfg.t.votingPeriod) + 1);
    await s.governor.write.queue([p.targets, p.values, p.calldatas, keccak256(stringToHex(p.description))], as(stranger));
    await networkHelpers.time.increase(Number(cfg.t.timelockDelay) + 1);
    await s.governor.write.execute([p.targets, p.values, p.calldatas, keccak256(stringToHex(p.description))], as(stranger));

    assert.equal(getAddress(await board.read.voiceGate()), getAddress(stake.address));
    assert.equal(await s.token.read.balanceOf([faucet.address]), fund);
    assert.equal(await board.read.minVoices(), 3);
    // The owner's earlier vote still counts; a new voice needs locked DRIVE.
    assert.equal((await board.read.tallyOf([0n])).forVotes, 1);
    await assert.rejects(board.write.vote([1n, Choice.For], as(alice)), /NoVoice/);
    await faucet.write.drip(as(alice));
    await s.token.write.approve([stake.address, MIN], as(alice));
    await stake.write.lock([MIN], as(alice));
    await board.write.vote([1n, Choice.For], as(alice));
    assert.equal((await board.read.tallyOf([1n])).forVotes, 1);
  });
});
