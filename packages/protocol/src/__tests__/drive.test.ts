import { describe, expect, it } from 'vitest';
import { Drive, readFile, readFileStream, verifyFile, blocksOf, randomOrder } from '../drive.js';
import { KeyRing, randomBytes } from '../crypto.js';
import { MemoryBlockstore, VerifyingBlockstore, TieredBlockstore, BlockVerificationError } from '../blockstore.js';
import { formatCap, parseCap } from '../manifest.js';
import { answerChallenge, createChallenge, selfAudit, verifyProof } from '../proof.js';
import { VaultIndex, MemoryVaultKV } from '../vault.js';
import { cidOf, IPFS_LEAF_MAX, bytesEqual } from '../index.js';

async function setup() {
  const keys = await KeyRing.fromSignature(randomBytes(65));
  const inner = new MemoryBlockstore();
  const store = new VerifyingBlockstore(inner);
  return { keys, inner, store, drive: new Drive(store, keys) };
}

describe('Drive end-to-end', () => {
  it('reads a file’s chunks in random order, so a source never sees them in sequence', async () => {
    const { drive, store } = await setup();
    const data = randomBytes(3_000_000);
    const res = await drive.putFile(data, { name: 'big.bin', mime: 'application/octet-stream' });
    const chunks = res.manifest.chunks.map((c) => c.cid);
    expect(chunks.length).toBeGreaterThan(8);
    const asked: string[] = [];
    const watching = { ...store, get: (cid: string) => { asked.push(cid); return store.get(cid); } } as typeof store;
    const back = await readFile(watching, res.capString, { concurrency: 4 });
    expect(bytesEqual(back.bytes, data)).toBe(true);
    const order = asked.filter((c) => chunks.includes(c));
    expect([...order].sort()).toEqual([...chunks].sort());
    expect(order).not.toEqual(chunks);
  });

  it('randomOrder is a permutation, also past 16,384 items', () => {
    const o = randomOrder(40_000);
    expect(new Set(o).size).toBe(40_000);
    expect(Math.min(...o.slice(0, 1000))).toBeGreaterThanOrEqual(0);
  });

  it('puts and gets a multi-chunk file with a read cap', async () => {
    const { drive, store } = await setup();
    const data = randomBytes(1_200_000);
    const res = await drive.putFile(data, { name: 'movie.bin', mime: 'application/octet-stream' });
    expect(res.manifest.chunks.length).toBeGreaterThan(3);
    for (const ref of res.manifest.chunks) expect(ref.size).toBeLessThanOrEqual(IPFS_LEAF_MAX);
    expect(res.stats.bytesStored).toBeGreaterThan(data.length);
    const back = await readFile(store, res.capString);
    expect(bytesEqual(back.bytes, data)).toBe(true);
    expect(back.manifest.name).toBe('movie.bin');
    expect(parseCap(formatCap(res.cap))).toEqual(res.cap);
  });

  it('dedups the same file for the same user (convergent, opt-in) and not for another user', async () => {
    const { drive, inner, keys } = await setup();
    const data = randomBytes(600_000);
    const first = await drive.putFile(data, { name: 'a', policy: 'convergent' });
    const second = await drive.putFile(data, { name: 'a', policy: 'convergent' });
    expect(second.stats.bytesStored).toBe(0);
    expect(second.stats.bytesDeduped).toBe(first.stats.bytesStored);
    expect(second.cap.cid).toBe(first.cap.cid);
    // different name → different manifest block, identical chunk blocks
    const renamed = await drive.putFile(data, { name: 'b', policy: 'convergent' });
    expect(renamed.manifest.chunks).toEqual(first.manifest.chunks);
    expect(renamed.cap.cid).not.toBe(first.cap.cid);
    // another user cannot see dedup
    const other = new Drive(new VerifyingBlockstore(inner), await KeyRing.fromSignature(randomBytes(65)));
    const theirs = await other.putFile(data, { name: 'a', policy: 'convergent' });
    expect(theirs.stats.bytesDeduped).toBe(0);
    expect(theirs.manifest.chunks[0]?.cid).not.toBe(first.manifest.chunks[0]?.cid);
    expect(keys.keyId).not.toBe('');
  });

  it('the default is a random key: the same bytes stored twice share no CID', async () => {
    const { drive } = await setup();
    const data = randomBytes(100_000);
    const a = await drive.putFile(data);
    const b = await drive.putFile(data);
    expect(b.stats.bytesDeduped).toBe(0);
    expect(a.cap.cid).not.toBe(b.cap.cid);
  });

  it('refuses tampered blocks before decryption', async () => {
    const { drive, inner, store } = await setup();
    const res = await drive.putFile(randomBytes(300_000));
    const victim = res.manifest.chunks[0]?.cid as string;
    const bytes = (await inner.get(victim)) as Uint8Array;
    bytes[20] = (bytes[20] as number) ^ 1;
    await inner.put(victim, bytes);
    await expect(readFile(store, res.cap)).rejects.toBeInstanceOf(BlockVerificationError);
    // the corrupt copy is set aside on that read, so the block reads as missing and is fetched again from a peer
    expect(await inner.has(victim)).toBe(false);
    await inner.put(victim, bytes);
    const v = await verifyFile(store, res.cap);
    expect(v.ok).toBe(false);
    expect(v.corrupt).toEqual([victim]);
  });

  it('a substituted chunk is refused before any of it is streamed', async () => {
    const { drive, inner } = await setup();
    const res = await drive.putFile(randomBytes(300_000));
    const [first, second] = res.manifest.chunks.map((c) => c.cid) as [string, string];
    // a plain store that answers the first chunk with the second chunk's block: same key, valid ciphertext, wrong CID
    const substituting = {
      put: (cid: string, bytes: Uint8Array) => inner.put(cid, bytes),
      get: (cid: string) => inner.get(cid === first ? second : cid),
      has: (cid: string) => inner.has(cid),
      delete: (cid: string) => inner.delete(cid),
      keys: () => inner.keys(),
    };
    const yielded: Uint8Array[] = [];
    await expect(async () => { for await (const piece of readFileStream(substituting, res.cap)) yielded.push(piece); })
      .rejects.toThrow(/does not match its CID/);
    expect(yielded).toEqual([]);
    await expect(readFile(substituting, res.cap)).rejects.toThrow(/does not match its CID/);
  });

  it('reports missing blocks and enumerates blocks', async () => {
    const { drive, inner, store } = await setup();
    const res = await drive.putFile(randomBytes(300_000));
    const blocks = await blocksOf(store, res.cap);
    expect(blocks[0]).toBe(res.cap.cid);
    expect(blocks.length).toBe(res.manifest.chunks.length + 1);
    await inner.delete(blocks[1] as string);
    const v = await verifyFile(store, res.cap);
    expect(v.missing).toEqual([blocks[1]]);
    await expect(readFile(store, res.cap)).rejects.toThrow(/not found/);
  });

  it('wrong key cannot open the manifest', async () => {
    const { drive, store } = await setup();
    const res = await drive.putFile(randomBytes(1000));
    await expect(readFile(store, { cid: res.cap.cid, key: randomBytes(32) })).rejects.toThrow(/authentication failed/);
  });

  it('empty file is representable', async () => {
    const { drive, store } = await setup();
    const res = await drive.putFile(new Uint8Array(0), { name: 'empty' });
    expect(res.manifest.chunks.length).toBe(1);
    expect((await readFile(store, res.cap)).bytes.length).toBe(0);
  });

  it('verifying store rejects a put under the wrong CID', async () => {
    const store = new VerifyingBlockstore(new MemoryBlockstore());
    const good = await cidOf(new Uint8Array([1, 2, 3]));
    await expect(store.put(good, new Uint8Array([9]))).rejects.toBeInstanceOf(BlockVerificationError);
    await expect(store.put(good, new Uint8Array([1, 2, 3]))).resolves.toBeUndefined();
  });

  it('tiered store reads through and caches into the first tier', async () => {
    const hot = new MemoryBlockstore();
    const cold = new MemoryBlockstore();
    const data = new Uint8Array([7, 7, 7]);
    const cid = await cidOf(data);
    await cold.put(cid, data);
    const tiered = new TieredBlockstore([hot, cold]);
    expect(await tiered.get(cid)).toEqual(data);
    expect(await hot.has(cid)).toBe(true);
  });
});

describe('proof of storage on ciphertext', () => {
  it('any holder can prove, any holder can verify, non-holders fail', async () => {
    const { drive, store, inner } = await setup();
    const res = await drive.putFile(randomBytes(200_000));
    const cid = res.manifest.chunks[0]?.cid as string;
    const size = res.manifest.chunks[0]?.size as number;
    const stranger = new MemoryBlockstore();
    await stranger.put(cid, (await inner.get(cid)) as Uint8Array);
    const challenge = createChallenge(cid, size);
    const proof = await answerChallenge(stranger, challenge);
    expect(proof).toBeDefined();
    expect(await verifyProof(store, challenge, proof!)).toBe(true);
    expect(await answerChallenge(new MemoryBlockstore(), challenge)).toBeUndefined();
    const forged = { ...proof!, digest: proof!.digest.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) };
    expect(await verifyProof(store, challenge, forged)).toBe(false);
  });

  it('self-audit passes on a healthy store and flags corruption', async () => {
    const { drive, inner, store } = await setup();
    const res = await drive.putFile(randomBytes(500_000));
    expect((await selfAudit(store, 100)).failed).toEqual([]);
    const victim = res.manifest.chunks[1]?.cid as string;
    const b = (await inner.get(victim)) as Uint8Array; b[0] = (b[0] as number) ^ 1; await inner.put(victim, b);
    const audit = await selfAudit(store, 100);
    expect(audit.failed).toEqual([victim]);
  });
});

describe('VaultIndex', () => {
  it('lists only entries sealed by the same key ring', async () => {
    const { drive, keys } = await setup();
    const res = await drive.putFile(randomBytes(10), { name: 'notes.txt', mime: 'text/plain' });
    const kv = new MemoryVaultKV();
    const mine = new VaultIndex(kv, keys);
    await mine.add({ cid: res.cap.cid, capString: res.capString, name: 'notes.txt', mime: 'text/plain', size: 10, chunks: 1, created: 1 });
    expect((await mine.list()).map((e) => e.name)).toEqual(['notes.txt']);
    const theirs = new VaultIndex(kv, await KeyRing.fromSignature(randomBytes(65)));
    expect(await theirs.list()).toEqual([]);
    expect((await mine.get(res.cap.cid))?.capString).toBe(res.capString);
    await mine.remove(res.cap.cid);
    expect(await mine.list()).toEqual([]);
  });
});

describe('block size limits (regression: an end-to-end run produced 262 172-byte blocks)', () => {
  it('a maximum-size plaintext chunk still encrypts into one IPFS leaf', async () => {
    const { ContentCipher } = await import('../crypto.js');
    const { DEFAULT_CHUNKING, MAX_PLAINTEXT_CHUNK } = await import('../chunker.js');
    expect(DEFAULT_CHUNKING.max).toBe(MAX_PLAINTEXT_CHUNK);
    const cipher = await ContentCipher.fromKey(randomBytes(32));
    const block = await cipher.encryptChunk(randomBytes(MAX_PLAINTEXT_CHUNK));
    expect(block.length).toBe(IPFS_LEAF_MAX);
  });

  it('every block of a large random file fits in an IPFS leaf', async () => {
    const { drive, inner } = await setup();
    const res = await drive.putFile(randomBytes(6_000_000));
    for await (const cid of inner.keys()) {
      expect(((await inner.get(cid)) as Uint8Array).length).toBeLessThanOrEqual(IPFS_LEAF_MAX);
    }
    expect(res.manifest.chunks.length).toBeGreaterThan(10);
  });
});

describe('two-level manifests for large files', () => {
  it('moves chunk refs into encrypted list blocks and reads them back', async () => {
    const { drive, store, inner } = await setup();
    const { chunkCount, blockCount } = await import('../manifest.js');
    const data = randomBytes(400_000);
    const small = { min: 1024, avg: 2048, max: 4096 };
    const res = await drive.putFile(data, { chunking: small, maxRefsPerBlock: 50 });
    expect(res.manifest.chunks).toEqual([]);
    expect(res.manifest.lists?.length).toBeGreaterThan(1);
    expect(chunkCount(res.manifest)).toBe(res.stats.chunks);
    const back = await readFile(store, res.cap);
    expect(bytesEqual(back.bytes, data)).toBe(true);
    const blocks = await blocksOf(store, res.cap);
    expect(blocks.length).toBe(blockCount(res.manifest));
    expect(new Set(blocks).size).toBeLessThanOrEqual(inner.size);
    expect((await verifyFile(store, res.cap)).ok).toBe(true);
    // losing a list block is reported, not crashed on
    await inner.delete(res.manifest.lists?.[0]?.cid as string);
    const v = await verifyFile(store, res.cap);
    expect(v.ok).toBe(false);
    expect(v.missing).toEqual([res.manifest.lists?.[0]?.cid]);
  });

  it('rejects manifests that mix inline chunks and lists', async () => {
    const { encodeManifest } = await import('../manifest.js');
    const { drive } = await setup();
    const res = await drive.putFile(randomBytes(10));
    expect(() => encodeManifest({ ...res.manifest, lists: [{ cid: res.cap.cid, count: 1 }] })).toThrow(/either inline chunks or chunk lists/);
  });
});

describe('deduplication across versions (protocol v3.1 per-chunk keys)', () => {
  function edited(base: Uint8Array, at: number, insert: Uint8Array): Uint8Array {
    const out = new Uint8Array(base.length + insert.length);
    out.set(base.subarray(0, at)); out.set(insert, at); out.set(base.subarray(at), at + insert.length);
    return out;
  }

  it('a new version stores only the chunks around the edit', async () => {
    const { drive, store } = await setup();
    const v1 = randomBytes(3_000_000);
    const first = await drive.putFile(v1, { name: 'report.docx', policy: 'convergent' });
    const v2 = edited(v1, 1_500_000, randomBytes(500));
    const second = await drive.putFile(v2, { name: 'report.docx', policy: 'convergent' });
    expect(second.stats.bytesDeduped).toBeGreaterThan(v1.length * 0.8);
    expect(second.stats.bytesStored).toBeLessThan(v1.length * 0.2);
    expect(bytesEqual((await readFile(store, second.cap)).bytes, v2)).toBe(true);
    expect(bytesEqual((await readFile(store, first.cap)).bytes, v1)).toBe(true);
  });

  it('per-chunk keys are per user: another user shares no blocks', async () => {
    const { drive, inner } = await setup();
    const data = randomBytes(400_000);
    const mine = await drive.putFile(data);
    const other = new Drive(new VerifyingBlockstore(inner), await KeyRing.fromSignature(randomBytes(65)));
    const theirs = await other.putFile(data);
    expect(theirs.stats.bytesDeduped).toBe(0);
    expect(theirs.manifest.chunks.map((c) => c.cid)).not.toEqual(mine.manifest.chunks.map((c) => c.cid));
  });

  it('still reads manifests written without per-chunk keys (v3.0)', async () => {
    const { drive, store } = await setup();
    const data = randomBytes(300_000);
    const res = await drive.putFile(data, { policy: 'random' });
    expect(res.manifest.chunks.every((c) => c.k === undefined)).toBe(true);
    expect(bytesEqual((await readFile(store, res.cap)).bytes, data)).toBe(true);
  });
});
