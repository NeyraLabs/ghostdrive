import { describe, expect, it } from 'vitest';
import { ManifestError, chunkRefSchema, decodeChunkList, encodeChunkList } from '../manifest.js';

const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

describe('manifest per-chunk key (manifest.ts)', () => {
  it('accepts the canonical base64url spelling of a 32-byte key', () => {
    expect(chunkRefSchema.safeParse({ cid, size: 28, k: 'A'.repeat(43) }).success).toBe(true);
  });

  it('refuses a spelling whose last character has non-zero pad bits', () => {
    // 'B' has pad bits set: base64urlDecode rejects this at read time, so the
    // manifest schema must refuse it too instead of storing an unreadable key.
    const k = `${'A'.repeat(42)}B`;
    expect(chunkRefSchema.safeParse({ cid, size: 28, k }).success).toBe(false);
    expect(() => encodeChunkList([{ cid, size: 28, k }])).toThrow(ManifestError);
    const bytes = new TextEncoder().encode(JSON.stringify([{ cid, size: 28, k }]));
    expect(() => decodeChunkList(bytes)).toThrow(ManifestError);
  });
});
