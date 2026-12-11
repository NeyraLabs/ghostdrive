import { describe, expect, it } from 'vitest';
import { cidOf } from '../cid.js';
import { GatewayBlockstore } from '../gateway.js';

describe('GatewayBlockstore gateway list', () => {
  it('snapshots the caller\u2019s array, so mutating it later cannot redirect fetches', async () => {
    const gateways = ['https://good.example'];
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return { ok: false } as Response;
    }) as typeof fetch;
    const store = new GatewayBlockstore({ gateways, fetchImpl });

    gateways[0] = 'https://evil.example';
    gateways.push('https://also-evil.example');

    expect(await store.get(await cidOf(new Uint8Array([1, 2, 3])))).toBeUndefined();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^https:\/\/good\.example\/ipfs\//);
  });
});
