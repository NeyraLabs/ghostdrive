/**
 * Deploys VoiceStake (one wallet, one voice, with locked DRIVE) for the kernel board and, on a testnet, the Test
 * DRIVE faucet. Nothing changes on the board yet: governance turns the gate on (and funds the faucet from the
 * treasury) with the proposal printed at the end, which a governance client can submit.
 *
 *   BASE_DEPLOYER_KEY=… BASE_SEPOLIA_RPC_URL=… npx hardhat run scripts/deploy-voice-gate.ts --network baseSepolia
 *
 * Env: VOICE_MIN_STAKE (DRIVE, default 369), VOICE_MIN_UNLOCK_DELAY (seconds, default the board's voting period),
 * FAUCET_DRIP (Test DRIVE per wallet per day, default 369). DEPLOY_LOCAL=1 rehearses on the in-process chain.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { network } from 'hardhat';
import { getAddress, parseEther } from 'viem';
import { parse, stringify } from './lib/config.ts';
import type { DeploymentRecord } from './lib/suite.ts';
import { voiceGateProposal } from './lib/voiceGate.ts';

// The env terms are checked before anything deploys: Number('') read a blank VOICE_MIN_UNLOCK_DELAY as 0
// (not the board's voting period), '0x10' as 16 and '1.5' as a fractional uint32, and a zero VOICE_MIN_STAKE
// or a delay past 365 days only reverted in the VoiceStake constructor — after the local mocks, or in a
// paid deploy transaction. Refuse terms nobody named, and the ones the contract would reject, up front.
const driveEnv = (k: string): bigint => {
  const v = (process.env[k] ?? '369').trim();
  const value = /^\d+(\.\d{1,18})?$/.test(v) ? parseEther(v) : 0n;
  if (value === 0n || value > (1n << 256n) - 1n) { console.error(`${k} must be a positive decimal amount of DRIVE`); process.exit(2); }
  return value;
};
const minStake = driveEnv('VOICE_MIN_STAKE');
const drip = driveEnv('FAUCET_DRIP');
const unlockEnv = process.env.VOICE_MIN_UNLOCK_DELAY;
if (unlockEnv !== undefined && (!/^\d+$/.test(unlockEnv.trim()) || Number(unlockEnv) > 365 * 86_400)) {
  console.error('VOICE_MIN_UNLOCK_DELAY must be decimal seconds, at most 365 days'); process.exit(2);
}
const unlockOverride = unlockEnv === undefined ? undefined : Number(unlockEnv.trim());

const { viem, networkName } = await network.create();
const [deployer] = await viem.getWalletClients();
if (!deployer) { console.error('no deployer account: set BASE_DEPLOYER_KEY'); process.exit(2); }
const publicClient = await viem.getPublicClient();
const chainId = await publicClient.getChainId();
const local = process.env.DEPLOY_LOCAL === '1';
const testnet = chainId !== 1 && chainId !== 8453;

// DEPLOYMENT_NAME=84532-v3 deploys next to that suite (its token, timelock, guardian) and records it there.
const file = new URL(`../deployments/${process.env.DEPLOYMENT_NAME ?? chainId}.json`, import.meta.url);
const record = local ? null : parse<DeploymentRecord>(readFileSync(file, 'utf8'));
const contracts = (record?.contracts ?? {}) as Record<string, { address: `0x${string}` } | undefined>;
if (!local && !contracts.kernelBoard) { console.error('no kernelBoard in the deployment record: deploy the kernel board first'); process.exit(2); }

let token: `0x${string}`; let board: `0x${string}`; let governance: `0x${string}`;
if (local) {
  const t = await viem.deployContract('MockToken');
  const b = await viem.deployContract('KernelBoard', [deployer.account.address, deployer.account.address, `0x${'11'.repeat(32)}`, 369n, 30 * 86_400, 3 * 86_400, 3600, 3, '']);
  token = t.address; board = b.address; governance = deployer.account.address;
} else {
  token = contracts.token!.address; board = contracts.kernelBoard!.address; governance = contracts.timelock!.address;
}
const boardC = await viem.getContractAt('KernelBoard', board);
const [votingPeriod, cooldown, minVoices] = await Promise.all([boardC.read.votingPeriod(), boardC.read.cooldown(), boardC.read.minVoices()]);
const minUnlock = unlockOverride ?? Number(votingPeriod);

console.log(`network ${networkName} (chain ${chainId})${local ? ' — LOCAL REHEARSAL' : ''}, deployer ${deployer.account.address}`);
console.log(`token ${token}, board ${board}, governance ${governance}`);

const record1 = async (key: string, name: string, address: `0x${string}`, args: readonly unknown[], hash: `0x${string}`): Promise<void> => {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`${name} at ${address} (gas ${r.gasUsed})`);
  if (record) {
    (record.contracts as Record<string, unknown>)[key] = { name, address, args, tx: hash, block: r.blockNumber, gasUsed: r.gasUsed };
    writeFileSync(file, stringify(record) + '\n');
  }
};

const stakeArgs = [token, board, governance, minStake, minUnlock] as const;
const existingStake = contracts.voiceStake?.address;
let stake = existingStake;
if (!stake) {
  const d = await viem.sendDeploymentTransaction('VoiceStake', stakeArgs as never);
  stake = d.contract.address;
  await record1('voiceStake', 'VoiceStake', stake, stakeArgs, d.deploymentTransaction.hash);
}
// the one-click faucet (deploy-faucet-v2.ts) once it exists; the first faucet otherwise
let faucet = contracts.faucetV2?.address ?? contracts.faucet?.address;
if (testnet && !faucet) {
  const args = [token, drip, 86_400] as const;
  const d = await viem.sendDeploymentTransaction('TestDriveFaucet', args as never);
  faucet = d.contract.address;
  await record1('faucet', 'TestDriveFaucet', faucet, args, d.deploymentTransaction.hash);
}

const s = await viem.getContractAt('VoiceStake', stake);
const checks: [string, unknown, unknown][] = [
  ['stake.token', getAddress(await s.read.token()), getAddress(token)],
  ['stake.board', getAddress(await s.read.board()), getAddress(board)],
  ['stake.governance', getAddress(await s.read.governance()), getAddress(governance)],
  ['stake.minStake', await s.read.minStake(), minStake],
];
let failed = 0;
for (const [n, got, want] of checks) { const ok = got === want; if (!ok) failed++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}`); }

const p = voiceGateProposal({
  board, stake, votingPeriod: Number(votingPeriod), cooldown: Number(cooldown), minVoices: Number(minVoices),
  ...(testnet && faucet && contracts.treasury ? { treasury: contracts.treasury.address, faucet, faucetFund: drip * 1000n } : {}),
});
console.log('\ngovernance proposal (submit it through the governance flow):');
console.log(JSON.stringify({ targets: p.targets, values: p.values.map(String), calldatas: p.calldatas, description: p.description }, null, 2));
if (failed > 0) process.exit(1);
