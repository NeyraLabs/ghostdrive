import { describe, expect, it } from 'vitest';
import { ReceiptError, canonicalJson, type Json } from '../signed.js';

describe('canonical JSON', () => {
  it('refuses non-JSON values instead of spelling them as {}', () => {
    expect(() => canonicalJson({ amount: 5n } as unknown as Json)).toThrow(ReceiptError);
    expect(() => canonicalJson({ f: () => 1 } as unknown as Json)).toThrow(ReceiptError);
    expect(() => canonicalJson({ at: new Date(0) } as unknown as Json)).toThrow(ReceiptError);
    expect(() => canonicalJson([, ,] as unknown as Json)).toThrow(ReceiptError);
  });

  it('canonicalises ordinary JSON exactly as before', () => {
    expect(canonicalJson({ b: [1, 'x', null, true], a: {} })).toBe('{"a":{},"b":[1,"x",null,true]}');
    const bare = Object.create(null) as Record<string, Json>;
    bare.a = 1;
    expect(canonicalJson(bare)).toBe('{"a":1}');
  });
});
