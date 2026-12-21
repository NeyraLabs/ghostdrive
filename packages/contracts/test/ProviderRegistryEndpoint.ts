import { expect } from 'chai';
import { ethers } from 'hardhat';
import { loadFixture } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { deployFixture, PEER, BAD_PEER, SSD } from './fixtures/deploy';
describe('ProviderRegistry endpoint peer id', () => {
  it('reverts registration without a /p2p/<peer id> suffix', async () => {
    const { registry, provider } = await loadFixture(deployFixture);
    const bond = ethers.parseEther('0.01');
    for (const endpoint of ['/ip4/1.2.3.4/tcp/4001', '/dns4/host.example/tcp/443/wss', '/ip4/1.2.3.4/tcp/4001/p2p/', '/ip4/1.2.3.4/tcp/4001/p2p/peer/extra']) {
      await expect(registry.connect(provider).register(endpoint, 100, SSD, BAD_PEER, { value: bond })).to.be.revertedWithCustomError(registry, 'BadParams');
    }
  });
  it('accepts a relay endpoint ending in /p2p/<peer id>', async () => {
    const { registry, provider } = await loadFixture(deployFixture);
    const endpoint = '/dns4/relay.example/tcp/443/wss/p2p-circuit/p2p/' + PEER;
    await registry.connect(provider).register(endpoint, 100, SSD, BAD_PEER, { value: ethers.parseEther('0.01') });
    expect((await registry.providers(provider.address)).endpoint).to.equal(endpoint);
  });
});
