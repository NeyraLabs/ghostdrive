import { describe, expect, it, vi } from 'vitest';
import type { ConnectionGater } from '@libp2p/interface';
import { combineGaters } from './hardening.js';

const gater = (fn: () => boolean | Promise<boolean>): Partial<ConnectionGater> =>
  ({ denyInboundConnection: fn }) as unknown as Partial<ConnectionGater>;
const boom = (): never => { throw new Error('gater boom'); };

describe('combineGaters', () => {
  it('still asks the other gaters when one throws', async () => {
    const deny = vi.fn(() => true);
    const combined = combineGaters(gater(boom), gater(deny));
    await expect(combined.denyInboundConnection?.({} as never)).resolves.toBe(true);
    expect(deny).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a gater throws and none denies', async () => {
    const combined = combineGaters(gater(boom), gater(() => false));
    await expect(combined.denyInboundConnection?.({} as never)).resolves.toBe(true);
  });

  it('allows only when every gater allows, and denies when any denies', async () => {
    await expect(combineGaters(gater(() => false), gater(async () => false)).denyInboundConnection?.({} as never)).resolves.toBe(false);
    await expect(combineGaters(gater(() => false), gater(() => true)).denyInboundConnection?.({} as never)).resolves.toBe(true);
  });
});
