/**
 * Deploys GhostNames and prints what the owner needs next: the address, the line for a client build, the verify
 * command. No constructor arguments, no owner, no upgrade path: the contract is the same for everyone forever.
 *
 *   npx hardhat run scripts/deploy-ghostnames.ts --network baseSepolia     # rehearsal
 *   npx hardhat run scripts/deploy-ghostnames.ts --network base            # the real one
 *
 * Needs, in the keystore or the environment: BASE_RPC_URL (or BASE_SEPOLIA_RPC_URL) and BASE_DEPLOYER_KEY, a wallet
 * holding a little ETH on Base for the fee (about 0.0005 ETH at 2026 Base prices).
 */
import { network } from 'hardhat';

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY (npx hardhat keystore set BASE_DEPLOYER_KEY)'); process.exit(2); }
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
if (chainId !== 8453 && chainId !== 84532) { console.error(`connected to chain ${chainId}; GhostNames deploys only to Base (8453) or Base Sepolia (84532)`); process.exit(2); }
const balance = await publicClient.getBalance({ address: deployer.account.address });
console.log(`network ${networkName} (chain ${chainId}), deployer ${deployer.account.address}, balance ${Number(balance) / 1e18} ETH`);
if (balance === 0n) { console.error('the deployer holds no ETH on this chain; send a little for the fee first'); process.exit(2); }

const names = await viem.deployContract('GhostNames');
const block = await publicClient.getBlockNumber();
console.log(`\nGhostNames deployed at ${names.address} (around block ${block}, ${new Date().toISOString().slice(0, 10)})`);

// A read proves the address answers before anyone writes it anywhere.
const free = await names.read.available(['ghostdrive']);
console.log(`available("ghostdrive") → ${free}`);

const explorer = chainId === 8453 ? 'https://basescan.org/address/' : chainId === 84532 ? 'https://sepolia.basescan.org/address/' : '';
console.log(`
Next:
  1. Client:      put "address": "${names.address}", "chainId": ${chainId} and "deployBlock": ${block} in the client's names configuration
                  (deployBlock is where the reverse-name fallback starts reading events);
                  or override a client build with this address and chain id (${names.address}, ${chainId})
  2. Verify:      npx hardhat verify --network ${networkName} ${names.address}
  3. Explorer:    ${explorer}${names.address}
  4. Record it in docs/CHAIN.md (address, block, date) so the next person does not deploy twice.`);
