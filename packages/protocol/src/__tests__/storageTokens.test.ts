import { generateKeyPairSync, privateDecrypt, constants } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Identity } from '../identity.js';
import { StorageLedger, TESTNET_FREE_BYTES, storageRequestProblem } from '../storageQuota.js';
import {
  TOKEN_BYTES, b64uDecode, b64uEncode, blindTokens, finishTokens, signStorageIssue, signStorageRedeem, storageAccountSeed, tokenKeyId, verifyToken, type TokenKey,
} from '../storageTokens.js';

/** A broker's token key and its raw private operation (what storageBroker.ts does with privateDecrypt). */
function broker(): { key: TokenKey; sign: (blinded: string) => string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 65537 });
  const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
  const key = { n: jwk.n, e: jwk.e, tokenBytes: TOKEN_BYTES };
  return { key, sign: (b) => b64uEncode(new Uint8Array(privateDecrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, b64uDecode(b)))) };
}

const ids = async (n: number): Promise<Identity[]> => Promise.all(Array.from({ length: n }, () => Identity.fromSeed(crypto.getRandomValues(new Uint8Array(32)))));

describe('unlinkable storage tokens', () => {
  const b = broker();

  it('a blind-signed token verifies, and a forged or altered one does not', () => {
    const { blinded, state } = blindTokens(b.key, 3);
    const tokens = finishTokens(b.key, state, blinded.map(b.sign));
    expect(tokens).toHaveLength(3);
    for (const t of tokens) expect(verifyToken(b.key, t)).toBe(true);
    const other = broker();
    expect(verifyToken(other.key, tokens[0]!)).toBe(false);
    const flipped = b64uDecode(tokens[0]!.sig); flipped[10] = (flipped[10] ?? 0) ^ 1;
    expect(verifyToken(b.key, { nonce: tokens[0]!.nonce, sig: b64uEncode(flipped) })).toBe(false);
    expect(verifyToken(b.key, { nonce: tokens[1]!.nonce, sig: tokens[0]!.sig })).toBe(false);
  });

  it('the same token key respelled with leading zero bytes is the same key', () => {
    const respelled = {
      n: b64uEncode(new Uint8Array([0, 0, ...b64uDecode(b.key.n)])),
      e: b64uEncode(new Uint8Array([0, ...b64uDecode(b.key.e)])),
      tokenBytes: TOKEN_BYTES,
    };
    expect(tokenKeyId(respelled)).toBe(tokenKeyId(b.key));
    const { blinded, state } = blindTokens(respelled, 1);
    expect(b64uDecode(blinded[0]!)).toHaveLength(b64uDecode(b.key.n).length);
    const tokens = finishTokens(respelled, state, blinded.map(b.sign));
    expect(verifyToken(b.key, tokens[0]!)).toBe(true);
    expect(verifyToken(respelled, tokens[0]!)).toBe(true);
  });

  it('a wrong blind signature is caught by the client before it is kept', () => {
    const { blinded, state } = blindTokens(b.key, 2);
    const sigs = blinded.map(b.sign);
    expect(() => finishTokens(b.key, state, [sigs[1]!, sigs[0]!])).toThrow(/does not verify/);
  });

  it('the broker cannot tie a token to the issuance it signed (blinded messages and tokens share nothing it sees)', () => {
    // two people each have 4 tokens issued; the broker keeps everything it saw at issuance
    const a = blindTokens(b.key, 4); const c = blindTokens(b.key, 4);
    const seen = new Set([...a.blinded, ...c.blinded]);
    const tokens = [...finishTokens(b.key, a.state, a.blinded.map(b.sign)), ...finishTokens(b.key, c.state, c.blinded.map(b.sign))];
    for (const t of tokens) {
      expect(seen.has(t.sig)).toBe(false);
      expect([...seen].some((s) => s.includes(t.nonce) || t.sig.includes(s.slice(0, 16)))).toBe(false);
    }
    // what the broker signed is uniformly blinded: the same nonce blinded twice looks unrelated
    const once = blindTokens(b.key, 1); const twice = blindTokens(b.key, 1);
    expect(once.blinded[0]).not.toBe(twice.blinded[0]);
  });

  it('a storage account is the same on every device and unrelated to the Ghost ID', async () => {
    const [me] = await ids(1);
    const s1 = await storageAccountSeed(me!); const s2 = await storageAccountSeed(me!);
    expect(s1).toEqual(s2);
    const account = await Identity.fromSeed(s1);
    expect(account.ghostId).not.toBe(me!.ghostId);
  });

  it('issue and redeem requests pass the shape and signature checks', async () => {
    const [me, account] = await ids(2);
    const { blinded, state } = blindTokens(b.key, 2);
    const issue = await signStorageIssue(me!, b.key, blinded);
    expect(issue.body.key).toBe(tokenKeyId(b.key));
    expect(await storageRequestProblem(issue, 'storage_issue')).toBeNull();
    const tokens = finishTokens(b.key, state, blinded.map(b.sign));
    const redeem = await signStorageRedeem(account!, tokens);
    expect(await storageRequestProblem(redeem, 'storage_redeem')).toBeNull();
    expect(redeem.signer).toBe(account!.ghostId);
    expect(JSON.stringify(redeem)).not.toContain(me!.ghostId);
  });
});

describe('the ledger with tokens', () => {
  it('a Ghost ID gets tokens up to its free bytes, less what it keeps itself; an account spends only what it redeemed', () => {
    const l = new StorageLedger({ freeBytes: TESTNET_FREE_BYTES });
    expect(l.issuable('ghost')).toBe(10 * TOKEN_BYTES);
    l.issue('ghost', 7);
    expect(l.issuable('ghost')).toBe(3 * TOKEN_BYTES);
    expect(() => l.issue('ghost', 4)).toThrow(/more tokens/);
    // its own free bytes for signing puts itself shrink by what it took as tokens
    expect(l.usage('ghost').quotaBytes).toBe(3 * TOKEN_BYTES);
    // the account: zero until it redeems, then exactly what it redeemed
    for (let i = 0; i < 7; i++) l.grant('acct', TOKEN_BYTES, `tok:${i}`);
    expect(l.usage('acct').quotaBytes).toBe(7 * TOKEN_BYTES);
    expect(l.admit('acct', [{ cid: 'bafkreib6da7qri63naloax5vphz2sam5etyjwuqirogtzbxamuv4zxcx5m', size: 8 * TOKEN_BYTES }]).ok).toBe(false);
  });

  it('a spent token is remembered across a replay (no double spend after a restart)', () => {
    const l = new StorageLedger({ freeBytes: TESTNET_FREE_BYTES });
    l.issue('ghost', 1);
    l.grant('acct', TOKEN_BYTES, 'tok:x');
    const again = StorageLedger.replay(l.events(), { freeBytes: TESTNET_FREE_BYTES });
    expect(again.spent('tok:x')).toBe(true);
    expect(() => again.grant('acct2', TOKEN_BYTES, 'tok:x')).toThrow(/already counted/);
    expect(again.issuable('ghost')).toBe(9 * TOKEN_BYTES);
  });

  it('after the migration window a Ghost ID signing puts itself has no free bytes; tokens still work', () => {
    let now = 1_000;
    const l = new StorageLedger({ freeBytes: TESTNET_FREE_BYTES, legacyFreeUntil: 2_000, now: () => now });
    expect(l.usage('ghost').quotaBytes).toBe(TESTNET_FREE_BYTES);
    now = 3_000;
    expect(l.usage('ghost').quotaBytes).toBe(0);
    expect(l.issuable('ghost')).toBe(TESTNET_FREE_BYTES);
  });
});
