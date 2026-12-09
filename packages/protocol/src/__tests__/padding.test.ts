import { describe, expect, it } from 'vitest';
import { bucketFor, padPayload } from '../padding.js';

describe('bucketFor frame limit', () => {
  it('throws instead of returning a bucket above max', () => {
    expect(() => bucketFor(2000, 1024)).toThrow(RangeError);
    expect(() => bucketFor(300000, 262144)).toThrow(RangeError);
  });

  it('still grows a payload that fits to exactly max', () => {
    expect(bucketFor(1000, 1024)).toBe(1024);
    expect(bucketFor(1024, 1024)).toBe(1024);
    expect(bucketFor(1500, 2048)).toBe(2048);
  });

  it('padPayload rejects a payload that cannot fit under max', () => {
    expect(() => padPayload(new Uint8Array(2000), 28, 1024)).toThrow(RangeError);
  });
});
