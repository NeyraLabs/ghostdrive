import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, zeroAddress, type Address } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, alice, bob] = await viem.getWalletClients();
// the address the next deploy from the deployer will land at
const next = async () => getContractAddress({
  from: deployer!.account.address,
  nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
});

describe('ProviderRegistry self-reference', () => {
  it('refuses itself as token or escrow, so bonds cannot trap', async () => {
    const token = await viem.deployContract('MockToken');
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const args = (token_: Address, escrow_: Address) => [token_, 100n, 604800n, escrow_, 2000] as const;
    // itself as token: register's transferFrom calls a contract with no ERC20 surface.
    await assert.rejects(viem.deployContract('ProviderRegistry', args(await next(), escrow.address)), /BadParams/);
    // itself as escrow: withdraw reads openDeals from a contract that has no such
    // function, so a posted bond could never be released.
    await assert.rejects(viem.deployContract('ProviderRegistry', args(token.address, await next())), /BadParams/);
    const registry = await viem.deployContract('ProviderRegistry', args(token.address, escrow.address));
    assert.equal((await registry.read.TOKEN()).toLowerCase(), token.address.toLowerCase());
  });
});
