/**
 * Unlinkable storage credits for the storage broker (storageQuota.ts).
 *
 * The broker must hold a quota per person without learning which blocks belong to which Ghost ID. So the Ghost ID
 * signs only "issue me N credits" (storage_issue), carrying N blinded messages; the broker signs them blind with its
 * token key (Chaum blind RSA over a full-domain hash) and counts N against that Ghost ID's allowance. The client
 * unblinds them into tokens, each worth TOKEN_BYTES, and later redeems them (storage_redeem) for a storage account:
 * a separate Ed25519 key derived from a Ghost ID signature that only its owner can make, never sent with the Ghost ID.
 * Puts, drops and usage are signed by the storage account. A token's nonce and signature are unrelated to the
 * blinded message the broker signed, so the broker cannot tell which issuance a token came from; each nonce
 * redeems once.
 *
 * Why RSA-FDH: one public key for everyone (a per-person key would tag them; anyone can compare the key the broker
 * serves), verification by anyone, and the private operation is the platform's raw RSA (Node: privateDecrypt with
 * no padding), so issuing a batch costs milliseconds. Security rests on the one-more-RSA assumption (Bellare et al.).
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { signObject, type Signed } from './signed.js';
import type { Signer } from './identity.js';

/** Bytes of quota one token buys: 1 MB, so the testnet's 10 MB free is ten tokens. */
export const TOKEN_BYTES = 1_000_000;
/** Blinded messages in one storage_issue, and tokens in one storage_redeem. */
export const TOKEN_BATCH_MAX = 32;
const DOMAIN = new TextEncoder().encode('ghostdrive/storage-token/v1');

/** The broker's token key as it publishes it (GET /storage/token-key): modulus and exponent, base64url big-endian. */
export interface TokenKey { readonly n: string; readonly e: string; readonly tokenBytes: number }

export interface StorageToken { readonly [k: string]: string; readonly nonce: string; readonly sig: string }

export interface StorageIssueBody { readonly [k: string]: number | string | readonly string[]; readonly v: 1; readonly at: number; readonly key: string; readonly blinded: readonly string[] }
export interface StorageRedeemBody { readonly [k: string]: number | readonly StorageToken[]; readonly v: 1; readonly at: number; readonly tokens: readonly StorageToken[] }
export type StorageIssue = Signed<'storage_issue', StorageIssueBody>;
export type StorageRedeem = Signed<'storage_redeem', StorageRedeemBody>;

// ── bytes and big integers ──────────────────────────────────────────────────────────────────────────────────────

const B64 = /^[A-Za-z0-9_-]+$/;

export function b64uEncode(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(s: string): Uint8Array {
  if (!B64.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export const bytesToBig = (b: Uint8Array): bigint => { let n = 0n; for (const x of b) n = (n << 8n) | BigInt(x); return n; };

export function bigToBytes(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  if (n !== 0n) throw new Error('number does not fit');
  return out;
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n; let b = base % mod; let e = exp;
  while (e > 0n) { if (e & 1n) r = (r * b) % mod; b = (b * b) % mod; e >>= 1n; }
  return r;
}

function modInverse(a: bigint, m: bigint): bigint {
  let [r0, r1] = [a % m, m]; let [s0, s1] = [1n, 0n];
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  if (r0 !== 1n) throw new Error('not invertible');
  return ((s0 % m) + m) % m;
}

function gcd(a: bigint, b: bigint): bigint { while (b) [a, b] = [b, a % b]; return a; }

/** The key's modulus, exponent and length in bytes; refuses keys under 2048 bits. */
export function tokenKeyParts(key: TokenKey): { n: bigint; e: bigint; k: number } {
  const nb = b64uDecode(key.n);
  const n = bytesToBig(nb);
  const e = bytesToBig(b64uDecode(key.e));
  if (n.toString(2).length < 2048) throw new Error('the token key is too short');
  if (e < 3n || e % 2n === 0n) throw new Error('the token key exponent is not usable');
  // k is the modulus length in bytes: leading zero bytes are spelling, not modulus. Dropping only one
  // inflated k for a key spelled with two or more, so its blinded messages came out longer than the
  // modulus (the broker's raw RSA refuses them) and valid tokens failed the length check under that spelling.
  let first = 0;
  while (first < nb.length - 1 && nb[first] === 0) first++;
  return { n, e, k: nb.length - first };
}

/** Full-domain hash of a nonce into [0, n): MGF1-SHA256 over the domain and nonce, one byte longer than n, mod n. */
export function tokenHash(nonce: Uint8Array, n: bigint, k: number): bigint {
  const len = k + 16;
  const out = new Uint8Array(len);
  const seed = new Uint8Array(DOMAIN.length + nonce.length);
  seed.set(DOMAIN); seed.set(nonce, DOMAIN.length);
  for (let i = 0, c = 0; i < len; c++) {
    const block = sha256(new Uint8Array([...seed, (c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255, c & 255]));
    out.set(block.subarray(0, Math.min(32, len - i)), i);
    i += 32;
  }
  return bytesToBig(out) % n;
}

/** A short id of a token key (what a client pins and what storage_issue names). */
export const tokenKeyId = (key: TokenKey): string => {
  // Of the key material, not its spelling: the same n/e with leading zero bytes (or non-canonical trailing
  // bits) is the same key a client pinned, so it must name the same id in storage_issue.
  const canon = (s: string): string => {
    const b = b64uDecode(s);
    let first = 0;
    while (first < b.length - 1 && b[first] === 0) first++;
    return b64uEncode(b.subarray(first));
  };
  return b64uEncode(sha256(new TextEncoder().encode(`${canon(key.n)}.${canon(key.e)}`)).subarray(0, 12));
};

// ── the client: blind, unblind, verify ──────────────────────────────────────────────────────────────────────────

/** What the client keeps between issuing and finishing: the nonces and blinding factors, never sent. */
export interface BlindState { readonly nonces: readonly Uint8Array[]; readonly factors: readonly bigint[] }

function randomBelow(n: bigint, k: number): bigint {
  for (;;) {
    const r = bytesToBig(crypto.getRandomValues(new Uint8Array(k))) % n;
    if (r > 1n && gcd(r, n) === 1n) return r;
  }
}

/** `count` fresh tokens to have signed blind: the blinded messages (to send) and the state (to keep). */
export function blindTokens(key: TokenKey, count: number): { blinded: string[]; state: BlindState } {
  if (!Number.isInteger(count) || count < 1 || count > TOKEN_BATCH_MAX) throw new Error(`ask for 1 to ${TOKEN_BATCH_MAX} tokens at a time`);
  const { n, e, k } = tokenKeyParts(key);
  const nonces: Uint8Array[] = []; const factors: bigint[] = []; const blinded: string[] = [];
  for (let i = 0; i < count; i++) {
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const r = randomBelow(n, k);
    nonces.push(nonce); factors.push(r);
    blinded.push(b64uEncode(bigToBytes((tokenHash(nonce, n, k) * modPow(r, e, n)) % n, k)));
  }
  return { blinded, state: { nonces, factors } };
}

/** The tokens from the broker's blind signatures; a signature that does not unblind to a valid token is refused. */
export function finishTokens(key: TokenKey, state: BlindState, blindSigs: readonly string[]): StorageToken[] {
  const { n, k } = tokenKeyParts(key);
  if (blindSigs.length !== state.nonces.length) throw new Error('the broker signed a different number of tokens');
  return blindSigs.map((s, i) => {
    const sig = (bytesToBig(b64uDecode(s)) * modInverse(state.factors[i]!, n)) % n;
    const token = { nonce: b64uEncode(state.nonces[i]!), sig: b64uEncode(bigToBytes(sig, k)) };
    if (!verifyToken(key, token)) throw new Error('the broker returned a token that does not verify');
    return token;
  });
}

/** Whether `t` is a token signed by `key`. */
export function verifyToken(key: TokenKey, t: StorageToken): boolean {
  try {
    const { n, e, k } = tokenKeyParts(key);
    const nonce = b64uDecode(t.nonce);
    const sigBytes = b64uDecode(t.sig);
    if (nonce.length !== 32 || sigBytes.length !== k) return false;
    const sig = bytesToBig(sigBytes);
    return sig < n && modPow(sig, e, n) === tokenHash(nonce, n, k);
  } catch { return false; }
}

/** A token's spend id: what the broker remembers so the nonce redeems once (not the nonce itself). */
export const tokenSpendId = (t: StorageToken): string => `tok:${b64uEncode(sha256(b64uDecode(t.nonce)).subarray(0, 16))}`;

// ── requests ────────────────────────────────────────────────────────────────────────────────────────────────────

export const signStorageIssue = (id: Signer, key: TokenKey, blinded: readonly string[], at = Date.now()): Promise<StorageIssue> =>
  signObject(id, 'storage_issue', { v: 1, at: Math.floor(at), key: tokenKeyId(key), blinded: [...blinded] });

export const signStorageRedeem = (account: Signer, tokens: readonly StorageToken[], at = Date.now()): Promise<StorageRedeem> =>
  signObject(account, 'storage_redeem', { v: 1, at: Math.floor(at), tokens: tokens.map((t) => ({ nonce: t.nonce, sig: t.sig })) });

/**
 * The storage account of a Ghost ID: an Ed25519 seed from the Ghost ID's (deterministic) signature over a fixed
 * label, so every device of the person gets the same account and nobody else can compute it or tie it to the Ghost
 * ID. The signature itself is never sent anywhere.
 */
export async function storageAccountSeed(id: Signer): Promise<Uint8Array> {
  const sig = await id.sign(new TextEncoder().encode('ghostdrive/storage-account/v1'));
  return sha256(sig);
}
