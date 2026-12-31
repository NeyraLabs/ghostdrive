import { describe, expect, it } from 'vitest';
import { DEFAULT_GATEWAYS, GatewayBlockstore } from '../gateway.js';
import { cidOf } from '../cid.js';

describe('GatewayBlockstore defaults', () => {
  it('does not request the retired cloudflare-ipfs.com gateway when the others fail', async () => {
    const cid = await cidOf(new TextEncoder().encode('gateway test block'));
    const hosts: string[] = [];
    const store = new GatewayBlockstore({
      fetchImpl: async (input) => {
        hosts.push(new URL(String(input)).hostname);
        return new Response(null, { status: 504 });
      },
    });

    expect(await store.get(cid)).toBeUndefined();
    expect(hosts).toEqual(DEFAULT_GATEWAYS.map((gw) => new URL(gw).hostname));
    expect(hosts).not.toContain('cloudflare-ipfs.com');
  });
});
