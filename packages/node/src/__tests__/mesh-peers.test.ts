import { describe, expect, it } from 'vitest';
import { Mesh } from '../mesh.js';

describe('Mesh.peers', () => {
  it('lists a device once, however many connections it proved itself on', () => {
    const mesh = new Mesh({ libp2p: {} as never, keys: {} as never, identity: async () => null });
    // Two proved connections to one device (direct and relayed, say) and one to another:
    // `trusted` is keyed by connection, so peers() used to list the first device twice.
    const trusted = (mesh as unknown as { trusted: Map<string, { peer: string; epoch: number; at: number }> }).trusted;
    trusted.set('conn-2', { peer: 'device-a', epoch: 2, at: 200 });
    trusted.set('conn-1', { peer: 'device-a', epoch: 1, at: 100 });
    trusted.set('conn-3', { peer: 'device-b', epoch: 2, at: 150 });

    // One entry per device: connected since its first proof, at the epoch of its latest.
    expect(mesh.peers()).toEqual([
      { peer: 'device-a', epoch: 2, since: 100 },
      { peer: 'device-b', epoch: 2, since: 150 },
    ]);

    // One of its connections closing leaves the device listed on the other.
    trusted.delete('conn-1');
    expect(mesh.peers()).toEqual([
      { peer: 'device-a', epoch: 2, since: 200 },
      { peer: 'device-b', epoch: 2, since: 150 },
    ]);
  });
});
