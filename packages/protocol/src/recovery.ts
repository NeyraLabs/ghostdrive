/**
 * Vault roots that do not depend on a wallet.
 *
 *   root (32 random bytes) ── KeyRing.fromRootMaterial ──► every vault key
 *     ├─ recovery phrase: BIP-39, 24 English words (256 bits + checksum). Restores the root on any device.
 *     └─ passkey wrap:   AES-GCM(HKDF(WebAuthn PRF output), root). Unlocks this device with Face ID / Touch ID.
 *
 * The PRF output never leaves the authenticator unless the user verifies, and it differs per passkey, so a stolen
 * wrapped root is useless without the passkey. The phrase is the only thing a user must keep.
 */

import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { CryptoError, base64urlDecode, base64urlEncode, randomBytes } from './crypto.js';

export const ROOT_LENGTH = 32;
const te = new TextEncoder();
const DOMAIN = 'drive369/v3';

/** Fixed PRF input for this app. The PRF output is still unique per passkey. */
export const PASSKEY_PRF_SALT = te.encode(`${DOMAIN}/passkey-prf/v1`.padEnd(32, '.')).slice(0, 32);

export function generateVaultRoot(): Uint8Array {
  return randomBytes(ROOT_LENGTH);
}

export function rootToPhrase(root: Uint8Array): string {
  if (root.length !== ROOT_LENGTH) throw new CryptoError('vault root must be 32 bytes');
  return entropyToMnemonic(root, wordlist);
}

/** Accepts any spacing and letter case. Throws if a word is unknown or the checksum is wrong. */
export function phraseToRoot(phrase: string): Uint8Array {
  const normalized = phrase.trim().toLowerCase().split(/\s+/).join(' ');
  if (normalized.split(' ').length !== 24) throw new CryptoError('a recovery phrase has 24 words');
  if (!validateMnemonic(normalized, wordlist)) throw new CryptoError('recovery phrase is not valid (check each word)');
  return mnemonicToEntropy(normalized, wordlist);
}

/** The 2048 English BIP-39 words, for typing help (autocomplete, a word-by-word check). */
export const RECOVERY_WORDS: readonly string[] = wordlist;
const WORD_SET = new Set(wordlist);

/** True when `word` (any case, trimmed) is one of the 2048 words. */
export function isRecoveryWord(word: string): boolean {
  return WORD_SET.has(word.trim().toLowerCase());
}

export type PhraseCheck = 'ok' | 'count' | 'unknown' | 'checksum';

/**
 * Why a list of words does or does not open a vault, without throwing: the wrong count, a word not in the list, or
 * all words valid but a checksum that does not match (one word is wrong, or two are swapped).
 */
export function checkPhrase(words: readonly string[]): PhraseCheck {
  if (words.length !== 24) return 'count';
  const w = words.map((x) => x.trim().toLowerCase());
  if (!w.every((x) => WORD_SET.has(x))) return 'unknown';
  return validateMnemonic(w.join(' '), wordlist) ? 'ok' : 'checksum';
}

/** A vault root wrapped under one passkey. Safe to store unencrypted on the device: it is ciphertext. */
export interface WrappedRoot {
  readonly v: 1;
  /** base64url WebAuthn credential id. */
  readonly credentialId: string;
  /** Short, non-secret id of the key ring this root opens (to label the vault in the UI). */
  readonly keyId: string;
  /** base64url(iv ‖ AES-GCM(root)). */
  readonly sealed: string;
  readonly created: number;
}

async function wrapKey(prfOutput: Uint8Array, credentialId: string): Promise<{ key: CryptoKey; aad: Uint8Array }> {
  if (prfOutput.length < 32) throw new CryptoError('passkey PRF output too short');
  const material = await crypto.subtle.importKey('raw', prfOutput as BufferSource, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: te.encode(`${DOMAIN}/passkey-wrap-salt`) as BufferSource, info: te.encode(`${DOMAIN}/passkey-wrap`) as BufferSource },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
  return { key, aad: te.encode(`${DOMAIN}/passkey-wrap/${credentialId}`) };
}

export async function wrapRoot(root: Uint8Array, prfOutput: Uint8Array, credentialId: string, keyId: string): Promise<WrappedRoot> {
  if (root.length !== ROOT_LENGTH) throw new CryptoError('vault root must be 32 bytes');
  const { key, aad } = await wrapKey(prfOutput, credentialId);
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource }, key, root as BufferSource));
  const sealed = new Uint8Array(iv.length + ct.length);
  sealed.set(iv); sealed.set(ct, iv.length);
  return { v: 1, credentialId, keyId, sealed: base64urlEncode(sealed), created: Date.now() };
}

export async function unwrapRoot(wrapped: WrappedRoot, prfOutput: Uint8Array): Promise<Uint8Array> {
  if (wrapped?.v !== 1) throw new CryptoError(`unsupported wrapped root v${String(wrapped?.v)}`);
  const { key, aad } = await wrapKey(prfOutput, wrapped.credentialId);
  const bytes = base64urlDecode(wrapped.sealed);
  try {
    const root = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12) as BufferSource, additionalData: aad as BufferSource }, key, bytes.subarray(12) as BufferSource,
    ));
    if (root.length !== ROOT_LENGTH) throw new CryptoError('unwrapped root has wrong length');
    return root;
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError('this passkey does not open this vault');
  }
}
