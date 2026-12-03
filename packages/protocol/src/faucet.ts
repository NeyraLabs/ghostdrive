/**
 * The one-click testnet faucet. A person asks for test tokens with two signatures, both made in a client without a
 * pop-up for the Ghostdrive wallet:
 *   - the wallet signs an EIP-712 `Claim(to, chain, nonce, deadline)` for TestDriveFaucetV2, which the relay submits
 *     and pays the gas for (the tokens can only go to that wallet, once a day);
 *   - the Ghost ID signs a `faucet_request` naming that wallet, so the relay can hold one claim a day per Ghost ID
 *     as well as per wallet and per address.
 * The claim names its chain because the EIP-712 domain does not: the domain is the faucet's name, version and address
 * only (that is what the deployed faucet verifies), so the chain field is what keeps a claim made for one testnet
 * from being replayed on another. A relay serves the chain its RPC reports and refuses mainnets; clients read the
 * chain from the relay's `/faucet/status` instead of assuming one.
 * Test tokens have no value and never count toward rewards.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { signObject, verifyObject, type Signed } from './signed.js';
import type { Signer } from './identity.js';

/** The DRIVE 369 testnet: the chain the live faucet relay serves, and the default a client assumes before it asks. */
export const FAUCET_CHAIN_ID = 6290369;
/** How long a signed request or claim stays good, in seconds. */
export const FAUCET_REQUEST_TTL = 600;

export const FAUCET_EIP712_NAME = 'Ghostdrive Test DRIVE Faucet';
export const FAUCET_EIP712_VERSION = '1';
export const FAUCET_EIP712_TYPES = {
  Claim: [{ name: 'to', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }],
} as const;

/** The EIP-712 domain the deployed faucet verifies: name, version and the faucet itself — no chainId (see above). */
export function faucetDomain(faucet: string): { name: string; version: string; verifyingContract: `0x${string}` } {
  return { name: FAUCET_EIP712_NAME, version: FAUCET_EIP712_VERSION, verifyingContract: faucet as `0x${string}` };
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** keccak256 of the Claim type string, as the contract's CLAIM_TYPEHASH holds it. */
export const FAUCET_CLAIM_TYPEHASH = `0x${hex(keccak_256(new TextEncoder().encode('Claim(address to,uint256 chain,uint256 nonce,uint256 deadline)')))}`;

/** The claim a wallet signs: the tokens go to `to`, on `chainId`, once (nonce), before `deadline` (unix seconds). */
export function faucetClaimMessage(to: string, chainId: number, nonce: bigint, deadline: bigint): { to: `0x${string}`; chain: bigint; nonce: bigint; deadline: bigint } {
  return { to: to.toLowerCase() as `0x${string}`, chain: BigInt(chainId), nonce, deadline };
}

export interface FaucetRequestBody { readonly [k: string]: number | string; readonly v: 1; readonly wallet: string; readonly chainId: number; readonly at: number }
export type FaucetRequest = Signed<'faucet_request', FaucetRequestBody>;

const WALLET = /^0x[0-9a-f]{40}$/;
const ID = /^[a-z2-7]{50,60}$/;

export async function signFaucetRequest(id: Signer, wallet: string, at = Date.now(), chainId = FAUCET_CHAIN_ID): Promise<FaucetRequest> {
  return signObject(id, 'faucet_request', { v: 1, wallet: wallet.toLowerCase(), chainId, at: Math.floor(at) });
}

/** Why a faucet request does not hold for `wallet` at `now`, or null when it does. */
export async function faucetRequestProblem(x: unknown, wallet: string, now = Date.now(), chainId = FAUCET_CHAIN_ID): Promise<string | null> {
  const r = x as FaucetRequest | null;
  if (!r || r.kind !== 'faucet_request' || typeof r.signer !== 'string' || typeof r.sig !== 'string' || !r.body) return 'not a faucet request';
  if (r.body.v !== 1 || !ID.test(r.signer)) return 'not a faucet request';
  if (typeof r.body.wallet !== 'string' || !WALLET.test(r.body.wallet) || r.body.wallet !== wallet.toLowerCase()) return 'the request names another wallet';
  if (r.body.chainId !== chainId) return 'the request is for another chain';
  if (!Number.isInteger(r.body.at) || Math.abs(now - r.body.at) > FAUCET_REQUEST_TTL * 1000) return 'the request is too old; try again';
  if (!(await verifyObject(r))) return 'the Ghost ID signature does not hold';
  return null;
}
