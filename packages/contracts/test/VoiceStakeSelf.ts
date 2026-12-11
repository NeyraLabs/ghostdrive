import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, type Address } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, board, governance] = await viem.getWalletClients();

describe('VoiceStake self-reference', () => {
  it('refuses itself as token, board or governance, so stakes cannot be trapped', async () => {
    const token = await viem.deployContract('MockToken');
    const args = (token_: Address, board_: Address, governance_: Address) =>
      [token_, board_, governance_, 1n, 0] as const;
    // the address the next deploy from the deployer will land at
    const next = async () => getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    // itself as the board: `requestUnlock` would read `votingPeriod()`/`foundingCloses()`
    // from the stake contract itself, where neither exists, so no unlock could ever start
    // and every locked token would stay here. Token/governance as itself can never work either.
    await assert.rejects(
      viem.deployContract('VoiceStake', args(await next(), board!.account.address, governance!.account.address)),
      /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('VoiceStake', args(token.address, await next(), governance!.account.address)),
      /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('VoiceStake', args(token.address, board!.account.address, await next())),
      /ZeroAddress/);
    const stake = await viem.deployContract(
      'VoiceStake', args(token.address, board!.account.address, governance!.account.address));
    assert.equal((await stake.read.board()).toLowerCase(), board!.account.address.toLowerCase());
  });
});
