import { describe, expect, it } from 'vitest';
import { bucketFor, padPayload } from '../padding.js';

describe('bucketFor frame limit', () => {
  it('throws instead of returning a bucket above max', () => {
    expect(() => bucketFor(2000, 1024)).toThrow(RangeError);
    expect(() => bucketFor(300000, 262144)).toThrow(RangeError);
  });

  it('throws when the smallest bucket itself is above max', () => {
    // a short payload under a limit below `min` used to come back as `min`, still over the limit
    expect(() => bucketFor(100, 512)).toThrow(RangeError);
    expect(() => bucketFor(100, 512, 256)).not.toThrow();
    expect(bucketFor(100, 512, 256)).toBe(256);
  });

  it('still grows a payload that fits to exactly max', () => {
    expect(bucketFor(1000, 1024)).toBe(1024);
    expect(bucketFor(1024, 1024)).toBe(1024);
    expect(bucketFor(1500, 2048)).toBe(2048);
    expect(bucketFor(2000)).toBe(2048);
  });

  it('padPayload rejects a payload that cannot fit under max', () => {
    expect(() => padPayload(new Uint8Array(2000), 28, 1024)).toThrow(RangeError);
    expect(padPayload(new Uint8Array(900), 28, 1024).length + 28).toBe(1024);
  });
});
