import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, zeroAddress } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, alice, bob] = await viem.getWalletClients();
// the address the next deploy from the deployer will land at
const next = async () => getContractAddress({
  from: deployer!.account.address,
  nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
});

describe('StorageEscrow self-reference', () => {
  it('refuses itself as the drand verifier, so proofs cannot brick', async () => {
    // itself as drand: submitProof calls DRAND.verify on the escrow, which has no
    // verify function, so every drand-mode proof reverts and deals can only fail.
    await assert.rejects(
      viem.deployContract('StorageEscrow', [2n, await next(), zeroAddress]), /BadParams/);
    const verifier = await viem.deployContract('DrandVerifier');
    const escrow = await viem.deployContract('StorageEscrow', [2n, verifier.address, zeroAddress]);
    assert.equal((await escrow.read.DRAND()).toLowerCase(), verifier.address.toLowerCase());
    // drand off (dev chain) is unchanged
    await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
  });
});
