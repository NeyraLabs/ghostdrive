/**
 * The one-click testnet faucet. A person asks for test tokens with two signatures, both made in a client without a
 * pop-up for the Ghostdrive wallet:
 *   - the wallet signs an EIP-712 `Claim(to, nonce, deadline)` for TestDriveFaucetV2, which the relay submits and
 *     pays the gas for (the tokens can only go to that wallet, once a day);
 *   - the Ghost ID signs a `faucet_request` naming that wallet, so the relay can hold one claim a day per Ghost ID
 *     as well as per wallet and per address.
 * Test tokens have no value and never count toward rewards.
 */
import { signObject, verifyObject, type Signed } from './signed.js';
import type { Signer } from './identity.js';

/** Base Sepolia: the only chain the faucet relay serves. */
export const FAUCET_CHAIN_ID = 84532;
/** How long a signed request or claim stays good, in seconds. */
export const FAUCET_REQUEST_TTL = 600;

export const FAUCET_EIP712_NAME = 'Ghostdrive Test DRIVE Faucet';
export const FAUCET_EIP712_VERSION = '1';
export const FAUCET_EIP712_TYPES = {
  Claim: [{ name: 'to', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }],
} as const;

export function faucetDomain(faucet: string, chainId = FAUCET_CHAIN_ID): { name: string; version: string; chainId: number; verifyingContract: `0x${string}` } {
  return { name: FAUCET_EIP712_NAME, version: FAUCET_EIP712_VERSION, chainId, verifyingContract: faucet as `0x${string}` };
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
  // a NaN `now` compares false against every age, so it must fail closed here, not wave an old request through
  if (!Number.isFinite(now) || !Number.isInteger(r.body.at) || Math.abs(now - r.body.at) > FAUCET_REQUEST_TTL * 1000) return 'the request is too old; try again';
  if (!(await verifyObject(r))) return 'the Ghost ID signature does not hold';
  return null;
}
