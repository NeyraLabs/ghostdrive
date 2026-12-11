/**
 * The signing machinery every signed object shares: canonical JSON, the hash of a value, the signed envelope with its
 * domain tag, and signing and verifying one. Nothing here knows what any kind of object means; the receipt chain and the files that sign
 * their own objects build on it.
 */

import { sha256, toHex } from './cid.js';
import { base64urlDecode, base64urlEncode } from './crypto.js';
import { ghostIdOf, publicKeyOf, verifySignature } from './identity.js';
import type { Signer } from './identity.js';

const te = new TextEncoder();

export const RECEIPT_DOMAIN = 'drive369/v3/signed/';

export class ReceiptError extends Error {
  override readonly name = 'ReceiptError';
}

// ── canonical bytes ─────────────────────────────────────────────────────────────────────────────────────────────

export type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };

/** JSON with sorted keys and no insignificant whitespace. Rejects undefined, NaN, Infinity and non-integers. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new ReceiptError('canonical JSON allows safe integers only');
    return String(value);
  }
  if (Array.isArray(value)) return `[${(value as readonly Json[]).map((v) => canonicalJson(v)).join(',')}]`;
  const o = value as { readonly [k: string]: Json };
  const keys = Object.keys(o).sort();
  return `{${keys.map((k) => {
    if (o[k] === undefined) throw new ReceiptError(`undefined value at "${k}"`);
    return `${JSON.stringify(k)}:${canonicalJson(o[k])}`;
  }).join(',')}}`;
}

export const hashOf = async (value: Json): Promise<string> => toHex(await sha256(te.encode(canonicalJson(value))));

// ── signed envelope ─────────────────────────────────────────────────────────────────────────────────────────────

export type SignedKind =
  | 'consent_grant' | 'contribution_manifest' | 'model_manifest' | 'compute_job' | 'compute_receipt' | 'receipt_v1'
  | 'eval_plan' | 'eval_report' | 'consent_record' | 'screening_receipt' | 'key_release' | 'experiment_record'
  | 'network_ai_request' | 'network_ai_answer' | 'consent_revocation' | 'receipt_checkpoint' | 'storage_service'
  /** The one-click testnet faucet (faucet.ts): a Ghost ID asks for test tokens for one wallet. */
  | 'faucet_request'
  /** Retrieval probes (retrievalProbe.ts): an owner's daily pass and fail counts per storage provider. */
  | 'probe_report'
  /** Storage for people without a node (storageQuota.ts): keep blocks, release them, read one's own usage. */
  | 'storage_put' | 'storage_drop' | 'storage_usage' | 'storage_buy'
  /** Delegated repair (repairTicket.ts): what a delegate needs to rebuild a pin's lost shard while its owner is away. */
  | 'repair_ticket'
  /** Unlinkable storage credits (storageTokens.ts): a Ghost ID asks for blind-signed tokens; an account redeems them. */
  | 'storage_issue' | 'storage_redeem'
  // ── identifiers reserved for products built on the protocol ──────────────────────────────────────────────────
  // Signed object types that name a product. They are wire constants: a signature commits to the type string, so the
  // values never change. Their schemas and checks live in the product code, not here.
  | 'intake_request' | 'intake_stats' | 'point_award' | 'invite_record' | 'claim_wallet' | 'sos_request'
  | 'city_house' | 'city_visit' | 'city_message' | 'city_place' | 'city_intent' | 'city_lease' | 'city_head'
  | 'city_index' | 'city_search' | 'city_search_result' | 'city_search_far' | 'city_reputation' | 'city_digest'
  | 'city_pass' | 'city_pass_request' | 'city_pass_gift' | 'city_pass_redeem' | 'city_invite_join'
  | 'neighbour_proof' | 'note_share' | 'note_share_revoke' | 'secret_link' | 'secret_link_revoke' | 'secret_link_status'
  | 'a2a_link' | 'origin_claim' | 'origin_checkpoint' | 'agent_mandate' | 'member_contact';

export interface Signed<K extends SignedKind, B extends { readonly [k: string]: Json }> {
  readonly kind: K;
  readonly body: B;
  /** Ghost ID of the signer. */
  readonly signer: string;
  /** base64url Ed25519 signature over `RECEIPT_DOMAIN + kind + "\0" + canonical(body)`. */
  readonly sig: string;
}

const signingBytes = (kind: SignedKind, body: Json): Uint8Array => te.encode(`${RECEIPT_DOMAIN}${kind}\0${canonicalJson(body)}`);

export async function signObject<K extends SignedKind, B extends { readonly [k: string]: Json }>(
  id: Signer, kind: K, body: B,
): Promise<Signed<K, B>> {
  // Snapshot the body: the signature commits to these bytes, so a caller mutating its object afterwards
  // must not rewrite the signed object into one that no longer verifies.
  const snapshot = JSON.parse(canonicalJson(body)) as B;
  return { kind, body: snapshot, signer: id.ghostId, sig: base64urlEncode(await id.sign(signingBytes(kind, snapshot))) };
}

/**
 * Where verifyObject checks a signature. Unset (the default, and always in Node and in workers): right here. A page
 * may hand the work to a worker (setSignedCheck) so a burst of signed messages never stalls a frame; the worker runs
 * this same function with no check set, so the answer is the same.
 */
let signedCheck: ((obj: Signed<SignedKind, { readonly [k: string]: Json }>) => Promise<boolean>) | null = null;

/** Sends every verifyObject in this realm to `check` (null: back to checking here). */
export function setSignedCheck(check: ((obj: Signed<SignedKind, { readonly [k: string]: Json }>) => Promise<boolean>) | null): void { signedCheck = check; }

/** Checks a signature here, whatever setSignedCheck says: what a worker answering for the page runs. */
export async function verifyObjectHere(obj: Signed<SignedKind, { readonly [k: string]: Json }>): Promise<boolean> {
  try {
    // the signer as ghostIdOf writes it: another spelling of the same key would count as another signer
    const key = publicKeyOf(obj.signer);
    if (ghostIdOf(key) !== obj.signer) return false;
    return await verifySignature(key, signingBytes(obj.kind, obj.body), base64urlDecode(obj.sig));
  } catch { return false; }
}

export async function verifyObject(obj: Signed<SignedKind, { readonly [k: string]: Json }>): Promise<boolean> {
  return signedCheck ? signedCheck(obj).catch(() => false) : verifyObjectHere(obj);
}
