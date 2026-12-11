import { describe, expect, it } from 'vitest';
import { padPayload, unpadPayload } from '../padding.js';

const te = new TextEncoder();
const td = new TextDecoder();

describe('unpadPayload', () => {
  it('hands out a copy of a padded payload, not a live view of the plaintext', () => {
    const plain = padPayload(te.encode('hello'), 16);
    const out = unpadPayload(plain);
    expect(td.decode(out)).toBe('hello');
    out[0] = 'H'.charCodeAt(0);
    expect(td.decode(unpadPayload(plain))).toBe('hello');
    plain.fill(0);
    expect(td.decode(out)).toBe('Hello');
  });

  it('hands out a copy of an unpadded payload, not the caller buffer itself', () => {
    const raw = te.encode('{"a":1}');
    const out = unpadPayload(raw);
    out[0] = '['.charCodeAt(0);
    expect(td.decode(raw)).toBe('{"a":1}');
  });
});
