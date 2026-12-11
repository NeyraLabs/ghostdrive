/**
 * Vanity CREATE2 addresses for suite v5 (every contract at 0x369…369). The salt is CreateX's permissioned,
 * chain-bound form: the deployer's 20 bytes, then 0x01, then 11 bytes we search. CreateX hashes it with the caller and
 * the chain id (`_guard`: keccak256(abi.encode(msg.sender, block.chainid, salt))) before CREATE2, so nobody else can use
 * our salt to take the address first, and the same salt means nothing on another chain. Tests use a plain CREATE2
 * factory (contracts/test/Create2Deployer.sol), where the salt goes in as it is (`mode: 'raw'`). The guardian Safe is a
 * SafeProxyFactory proxy (`mode: 'safe'`): there the salt is the saltNonce, hashed with the setup call.
 *
 * The address hashes the init code, constructor arguments included, so a contract is mined only once the contracts it
 * names are deployed, and the build must not change between mining and deploying.
 */
import { randomBytes } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { encodeAbiParameters, getAddress, keccak256, concat, type Address, type Hex } from 'viem';

export type VanityMode = 'createx' | 'raw' | 'safe';
export interface VanityTarget { prefix: string; suffix: string }

/** The chain id is written into CreateX's guard as a uint256, and the worker parses it in every mode. */
function checkChainId(chainId: number): void {
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new Error(`chainId must be a positive integer, got ${chainId}`);
}

/** The salt CREATE2 sees for `salt` sent by `sender` (CreateX guards a permissioned, chain-bound salt). */
export function effectiveSalt(mode: VanityMode, sender: Address, chainId: number, salt: Hex, initializerHash?: Hex): Hex {
  if (mode === 'raw') return salt;
  if (mode === 'safe') {
    if (!initializerHash) throw new Error('safe mode needs the initializer hash');
    return keccak256(concat([initializerHash, salt])); // SafeProxyFactory: keccak256(abi.encodePacked(keccak256(initializer), saltNonce))
  }
  checkChainId(chainId);
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }], [sender, BigInt(chainId), salt]));
}

export function create2Address(factory: Address, salt: Hex, initCodeHash: Hex): Address {
  return getAddress(`0x${keccak256(concat(['0xff', factory, salt, initCodeHash])).slice(26)}`);
}

export function matches(address: string, t: VanityTarget): boolean {
  const a = address.toLowerCase().slice(2);
  return a.startsWith(t.prefix) && a.endsWith(t.suffix);
}

/** Searches salts on every core until one gives a matching address; returns the salt to send and the address. */
export async function mineSalt(o: { mode: VanityMode; factory: Address; sender: Address; chainId: number; initCodeHash: Hex; initializerHash?: Hex; target: VanityTarget; workers?: number }): Promise<{ salt: Hex; address: Address }> {
  // A negative chain id encodes in the worker as 31 garbage guard bytes, so the search would run to completion
  // under a guard no chain reproduces and only fail when the found salt is checked; refuse it up front.
  checkChainId(o.chainId);
  const n = o.workers ?? Math.max(1, availableParallelism() - 1);
  const pool: Worker[] = [];
  try {
    const found = await new Promise<{ salt: Hex; address: string }>((resolve, reject) => {
      for (let i = 0; i < n; i++) {
        const w = new Worker(new URL('./vanityWorker.mjs', import.meta.url), {
          workerData: { mode: o.mode, factory: o.factory, sender: o.sender, chainId: o.chainId, initCodeHash: o.initCodeHash, initializerHash: o.initializerHash, prefix: o.target.prefix, suffix: o.target.suffix, seed: randomBytes(8).toString('hex') },
        });
        w.on('message', (m: { salt?: Hex; address?: string }) => { if (m.salt && m.address) resolve(m as { salt: Hex; address: string }); });
        w.on('error', reject);
        pool.push(w);
      }
    });
    const address = create2Address(o.factory, effectiveSalt(o.mode, o.sender, o.chainId, found.salt, o.initializerHash), o.initCodeHash);
    if (address.toLowerCase() !== found.address.toLowerCase() || !matches(address, o.target)) throw new Error(`mined salt does not reproduce: ${address} vs ${found.address}`);
    return { salt: found.salt, address };
  } finally {
    await Promise.all(pool.map((w) => w.terminate()));
  }
}
