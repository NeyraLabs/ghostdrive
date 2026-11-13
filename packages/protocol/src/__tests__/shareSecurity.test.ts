/**
 * Sharing attacks, run against the real read path: a share link is the capability (manifest CID + 32-byte key), so
 * these are the ways someone without the right key, or with a peer that lies, could try to read or swap a file.
 */
import { describe, expect, it } from 'vitest';
import {
  Drive, KeyRing, MemoryBlockstore, VerifyingBlockstore, readFile, readFileStream, parseCap, formatCap, cidOf,
  type Blockstore,
} from '../index.js';

const rand = (n: number): Uint8Array => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536))); return b; };
const keys = (): Promise<KeyRing> => KeyRing.fromSignature(rand(65));

async function stored(size: number, policy: 'convergent' | 'random' = 'random') {
  const raw = new MemoryBlockstore();
  const drive = new Drive(new VerifyingBlockstore(raw), await keys());
  const put = await drive.putFile(rand(size), { name: 'secret.bin', policy });
  return { raw, put };
}

/** A peer that hands back other bytes than asked for. */
class LyingStore implements Blockstore {
  constructor(private readonly inner: MemoryBlockstore, private readonly swap: (cid: string, bytes: Uint8Array) => Uint8Array) {}
  has(cid: string) { return this.inner.has(cid); }
  async get(cid: string) { const b = await this.inner.get(cid); return b === undefined ? undefined : this.swap(cid, b); }
  put(cid: string, bytes: Uint8Array) { return this.inner.put(cid, bytes); }
  delete(cid: string) { return this.inner.delete(cid); }
  keys() { return this.inner.keys(); }
}

async function drain(it: AsyncGenerator<Uint8Array, unknown>): Promise<number> {
  let n = 0;
  for await (const piece of it) n += piece.length;
  return n;
}

describe('share links resist the obvious attacks', () => {
  it('a capability carries a full 256-bit key; a guessed or shortened key is refused before any read', async () => {
    const { put } = await stored(4096);
    const cap = parseCap(put.capString);
    expect(cap.key.length).toBe(32);
    expect(() => parseCap(put.capString.slice(0, -4))).toThrow();
    expect(() => parseCap(`${put.capString}AA`)).toThrow();
  });

  it('the right CID with a wrong key reads nothing', async () => {
    const { raw, put } = await stored(300_000);
    const wrong = formatCap({ cid: put.cap.cid, key: rand(32) });
    await expect(readFile(raw, wrong)).rejects.toThrow();
    await expect(drain(readFileStream(raw, wrong))).rejects.toThrow();
  });

  it('a peer that flips one byte of a chunk is caught by the CID check before decryption', async () => {
    const { raw, put } = await stored(600_000);
    const chunkCid = put.manifest.chunks[1]!.cid;
    const liar = new VerifyingBlockstore(new LyingStore(raw, (cid, b) => { if (cid !== chunkCid) return b; const c = b.slice(); c[40] = (c[40] ?? 0) ^ 1; return c; }));
    await expect(readFile(liar, put.capString)).rejects.toThrow();
    await expect(drain(readFileStream(liar, put.capString))).rejects.toThrow();
  });

  it('without CID checks, AES-GCM still refuses a changed chunk', async () => {
    const { raw, put } = await stored(600_000);
    const chunkCid = put.manifest.chunks[0]!.cid;
    const liar = new LyingStore(raw, (cid, b) => { if (cid !== chunkCid) return b; const c = b.slice(); c[c.length - 1] = (c[c.length - 1] ?? 0) ^ 1; return c; });
    await expect(readFile(liar, put.capString)).rejects.toThrow();
  });

  it('a chunk swapped for another file\'s chunk (same owner, same key ring) is refused', async () => {
    const raw = new MemoryBlockstore();
    const drive = new Drive(raw, await keys());
    const a = await drive.putFile(rand(600_000), { policy: 'convergent' });
    const b = await drive.putFile(rand(600_000), { policy: 'convergent' });
    const swapped = await raw.get(b.manifest.chunks[0]!.cid);
    const target = a.manifest.chunks[0]!.cid;
    const liar = new LyingStore(raw, (cid, bytes) => (cid === target ? swapped! : bytes));
    await expect(readFile(liar, a.capString)).rejects.toThrow();
  });

  it('a forged manifest under a valid CID cannot exist: the manifest block is its own CID', async () => {
    const { raw, put } = await stored(4096);
    const block = (await raw.get(put.cap.cid))!;
    expect(await cidOf(block)).toBe(put.cap.cid);
    const forged = block.slice(); forged[20] = (forged[20] ?? 0) ^ 1;
    expect(await cidOf(forged)).not.toBe(put.cap.cid);
  });

  it('stored blocks never contain the plaintext', async () => {
    const marker = new TextEncoder().encode('GHOSTDRIVE-PLAINTEXT-MARKER-0123456789');
    const data = new Uint8Array(200_000); data.set(marker, 1000); data.set(marker, 150_000);
    const raw = new MemoryBlockstore();
    const put = await new Drive(raw, await keys()).putFile(data, { name: 'note.txt' });
    const needle = Buffer.from(marker);
    for (const cid of [put.cap.cid, ...put.manifest.chunks.map((c) => c.cid)]) {
      expect(Buffer.from((await raw.get(cid))!).includes(needle)).toBe(false);
    }
  });
});

describe('streaming read', () => {
  it('yields the same bytes as readFile, in order, for small and multi-list files', async () => {
    const { raw, put } = await stored(3_000_000);
    const whole = await readFile(raw, put.capString);
    const pieces: Uint8Array[] = [];
    const it = readFileStream(raw, put.capString, { readAhead: 4 });
    for await (const p of it) pieces.push(p);
    const joined = Buffer.concat(pieces.map((p) => Buffer.from(p)));
    expect(joined.equals(Buffer.from(whole.bytes))).toBe(true);
  });

  it('a missing chunk fails the stream; nothing past it is yielded', async () => {
    const { raw, put } = await stored(1_000_000);
    await raw.delete(put.manifest.chunks[2]!.cid);
    let seen = 0;
    await expect((async () => { for await (const p of readFileStream(raw, put.capString, { readAhead: 1 })) seen += p.length; })()).rejects.toThrow(/not found/);
    expect(seen).toBeLessThan(1_000_000);
  });
});
