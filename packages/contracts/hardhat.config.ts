import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, type HardhatUserConfig } from 'hardhat/config';

/**
 * Networks for deployment. Secrets never live in this file: `configVariable` reads them from the Hardhat keystore
 * (`npx hardhat keystore set BASE_DEPLOYER_KEY`, encrypted on disk) or from the environment, only when a task
 * actually uses that network. Tests run on the simulated chain and need none of them.
 */
const config: HardhatUserConfig = {
  plugins: [hardhatToolboxViemPlugin],
  solidity: {
    version: '0.8.28',
    // evmVersion pinned so bytecode does not change with a compiler default (Base supports cancun and prague;
    // the drand verifier calls the EIP-2537 precompiles, which need prague on the target chain, not in the compiler).
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: 'cancun' },
  },
  networks: {
    base: {
      type: 'http',
      chainType: 'op',
      chainId: 8453,
      url: configVariable('BASE_RPC_URL'),
      accounts: [configVariable('BASE_DEPLOYER_KEY')],
    },
    baseSepolia: {
      type: 'http',
      chainType: 'op',
      chainId: 84532,
      url: configVariable('BASE_SEPOLIA_RPC_URL'),
      accounts: [configVariable('BASE_DEPLOYER_KEY')],
    },
  },
  verify: {
    etherscan: { apiKey: configVariable('ETHERSCAN_API_KEY') },
    blockscout: { enabled: true },
  },
};

export default config;
