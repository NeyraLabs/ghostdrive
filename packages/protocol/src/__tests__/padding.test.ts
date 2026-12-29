import { describe, expect, it } from 'vitest';
import {
  MAX_POW2_BUCKET,
  MIN_BUCKET,
  MIN_DOC_BUCKET,
  PAD_MAGIC,
  PaddedFormatError,
  bucketFor,
  isPadded,
  padPayload,
  unpadPayload,
} from '../padding.js';

const OVERHEAD = 28; // an IV and an AEAD tag, the shape padPayload is called with

describe('bucketFor', () => {
  it('grows to the smallest power of two from 1 KiB that holds the sealed length', () => {
    expect(bucketFor(0)).toBe(MIN_BUCKET);
    expect(bucketFor(1)).toBe(MIN_BUCKET);
    expect(bucketFor(MIN_BUCKET)).toBe(MIN_BUCKET);
    expect(bucketFor(MIN_BUCKET + 1)).toBe(2 * MIN_BUCKET);
    expect(bucketFor(3000)).toBe(4096);
    expect(bucketFor(MAX_POW2_BUCKET)).toBe(MAX_POW2_BUCKET);
  });

  it('uses Padmé size classes above 256 KiB', () => {
    // 262145 rounds up to the next multiple of 8192, not the next power of two
    expect(bucketFor(MAX_POW2_BUCKET + 1)).toBe(270336);
    expect(bucketFor(300000)).toBe(303104);
  });

  it('honours the smaller document-block minimum', () => {
    expect(bucketFor(0, Number.POSITIVE_INFINITY, MIN_DOC_BUCKET)).toBe(MIN_DOC_BUCKET);
    expect(bucketFor(MIN_DOC_BUCKET, Number.POSITIVE_INFINITY, MIN_DOC_BUCKET)).toBe(MIN_DOC_BUCKET);
    expect(bucketFor(MIN_DOC_BUCKET + 1, Number.POSITIVE_INFINITY, MIN_DOC_BUCKET)).toBe(512);
  });

  it('never exceeds max, and never shrinks below the sealed length', () => {
    expect(bucketFor(4000, 4096)).toBe(4096); // only fits at max: grown to exactly max
    expect(bucketFor(4096, 4096)).toBe(4096);
    expect(bucketFor(5000, 4096)).toBe(5000); // longer than max: left as it is
  });
});

describe('padPayload / unpadPayload', () => {
  it('pads an empty payload to one bucket and back', () => {
    const padded = padPayload(new Uint8Array(0), OVERHEAD);
    expect(padded.length + OVERHEAD).toBe(MIN_BUCKET);
    expect(isPadded(padded)).toBe(true);
    expect(unpadPayload(padded)).toEqual(new Uint8Array(0));
  });

  it('round-trips a payload, with the sealed length on a bucket boundary', () => {
    const payload = new Uint8Array(100).fill(0x41);
    const padded = padPayload(payload, OVERHEAD);
    expect(padded.length + OVERHEAD).toBe(MIN_BUCKET);
    expect(unpadPayload(padded)).toEqual(payload);
  });

  it('round-trips payloads ending in 0x00 or 0x80', () => {
    for (const tail of [0x00, 0x80]) {
      const payload = Uint8Array.of(1, 2, 3, tail, tail);
      expect(unpadPayload(padPayload(payload, OVERHEAD))).toEqual(payload);
    }
  });

  it('pads a payload above 256 KiB to a Padmé class', () => {
    const payload = new Uint8Array(300000).fill(0x42);
    const padded = padPayload(payload, OVERHEAD);
    expect(padded.length + OVERHEAD).toBe(303104);
    expect(unpadPayload(padded)).toEqual(payload);
  });

  it('respects max and min', () => {
    const payload = new Uint8Array(4000).fill(0x43);
    expect(padPayload(payload, OVERHEAD, 4096).length + OVERHEAD).toBe(4096);
    const small = new Uint8Array(10).fill(0x44);
    expect(padPayload(small, OVERHEAD, Number.POSITIVE_INFINITY, MIN_DOC_BUCKET).length + OVERHEAD).toBe(MIN_DOC_BUCKET);
  });
});

describe('unpadPayload on plaintext sealed before padding existed', () => {
  it('returns JSON and Automerge plaintext as it is', () => {
    const json = new TextEncoder().encode('{"hello":"world"}');
    expect(isPadded(json)).toBe(false);
    expect(unpadPayload(json)).toEqual(json);
    const automerge = Uint8Array.of(0x85, 0x01, 0x02);
    expect(unpadPayload(automerge)).toEqual(automerge);
  });

  it('does not mistake a wrong magic or a bare magic for padding', () => {
    const wrongVersion = Uint8Array.of(0x00, 0x47, 0x50, 0x02, 0x80);
    expect(isPadded(wrongVersion)).toBe(false);
    expect(unpadPayload(wrongVersion)).toEqual(wrongVersion);
    expect(isPadded(PAD_MAGIC)).toBe(false);
    expect(unpadPayload(PAD_MAGIC)).toEqual(PAD_MAGIC);
  });
});

describe('unpadPayload on damaged padding', () => {
  it('throws when the 0x80 marker is missing', () => {
    const noMarker = new Uint8Array(64);
    noMarker.set(PAD_MAGIC, 0);
    expect(() => unpadPayload(noMarker)).toThrow(PaddedFormatError);
  });

  it('throws when the last non-zero byte is not the marker', () => {
    const badTail = new Uint8Array(64);
    badTail.set(PAD_MAGIC, 0);
    badTail[10] = 0x41;
    expect(() => unpadPayload(badTail)).toThrow(PaddedFormatError);
  });

  it('accepts a marker with no payload and no trailing zeros', () => {
    const bare = Uint8Array.of(...PAD_MAGIC, 0x80);
    expect(unpadPayload(bare)).toEqual(new Uint8Array(0));
  });
});
