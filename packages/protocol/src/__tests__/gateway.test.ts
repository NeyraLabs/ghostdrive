import { describe, expect, it } from 'vitest';
import { GatewayBlockstore } from '../gateway.js';

describe('GatewayBlockstore', () => {
  it('refuses a timeout AbortSignal.timeout would reject on every get', () => {
    for (const timeoutMs of [-1, Number.NaN, 1.5, 4_294_967_296]) {
      expect(() => new GatewayBlockstore({ timeoutMs })).toThrow(RangeError);
    }
    expect(() => new GatewayBlockstore({ timeoutMs: 0 })).not.toThrow();
    expect(() => new GatewayBlockstore({ timeoutMs: 15_000 })).not.toThrow();
  });
});
