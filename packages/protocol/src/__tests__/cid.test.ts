import { describe, expect, it } from 'vitest';
import {
  base32Decode, base32Encode, cidOf, decodeVarint, encodeVarint, parseCID, verifyBlock, CODEC_RAW, isCID, toHex, fromHex,
} from '../cid.js';

// Known vector: `ipfs add --cid-version 1 --raw-leaves` of an empty file.
const EMPTY_RAW_CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
// sha256("hello world") raw block, produced by kubo: ipfs add --cid-version 1 --raw-leaves <<< -n "hello world"
const HELLO_RAW_CID = 'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e';

describe('varint', () => {
  it('round-trips values', () => {
    for (const n of [0, 1, 127, 128, 255, 300, 0x55, 0x0129, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      const enc = encodeVarint(n);
      expect(decodeVarint(enc)).toEqual({ value: n, length: enc.length });
    }
  });
  it('encodes dag-json codec as two bytes', () => {
    expect([...encodeVarint(0x0129)]).toEqual([0xa9, 0x02]);
  });
});

describe('base32', () => {
  it('round-trips random bytes', () => {
    for (let len = 0; len < 40; len++) {
      const bytes = crypto.getRandomValues(new Uint8Array(len));
      expect([...base32Decode(base32Encode(bytes))]).toEqual([...bytes]);
    }
  });
});

describe('CIDv1 raw', () => {
  it('matches the IPFS vector for the empty block', async () => {
    expect(await cidOf(new Uint8Array(0))).toBe(EMPTY_RAW_CID);
  });
  it('matches the IPFS vector for "hello world"', async () => {
    expect(await cidOf(new TextEncoder().encode('hello world'))).toBe(HELLO_RAW_CID);
  });
  it('parses back to codec raw + sha2-256 digest', async () => {
    const parsed = parseCID(EMPTY_RAW_CID);
    expect(parsed.version).toBe(1);
    expect(parsed.codec).toBe(CODEC_RAW);
    expect(toHex(parsed.digest)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
  it('verifies blocks and rejects tampering', async () => {
    const data = crypto.getRandomValues(new Uint8Array(1000));
    const cid = await cidOf(data);
    expect(await verifyBlock(data, cid)).toBe(true);
    const bad = data.slice(); bad[500] = (bad[500] as number) ^ 1;
    expect(await verifyBlock(bad, cid)).toBe(false);
  });
  it('rejects malformed CIDs', () => {
    expect(isCID('Qm' + 'a'.repeat(44))).toBe(false);
    expect(isCID('bafy')).toBe(false);
    expect(isCID(EMPTY_RAW_CID)).toBe(true);
  });
  it('rejects non-canonical spellings of the same block', () => {
    const bytes = base32Decode(EMPTY_RAW_CID.slice(1));
    // trailing byte after the multihash
    const trailing = 'b' + base32Encode(Uint8Array.from([...bytes, 0]));
    expect(isCID(trailing)).toBe(false);
    // overlong varint for version 1 (0x81 0x00 instead of 0x01)
    const overlong = 'b' + base32Encode(Uint8Array.from([0x81, 0x00, ...bytes.slice(1)]));
    expect(isCID(overlong)).toBe(false);
    // uppercase base32 and padded base32
    expect(isCID('b' + EMPTY_RAW_CID.slice(1).toUpperCase())).toBe(false);
    expect(isCID(EMPTY_RAW_CID + '=')).toBe(false);
    // canonical spelling still parses
    expect(isCID(EMPTY_RAW_CID)).toBe(true);
  });
  it('hex helpers round-trip', () => {
    const b = crypto.getRandomValues(new Uint8Array(33));
    expect([...fromHex(toHex(b))]).toEqual([...b]);
  });
});
