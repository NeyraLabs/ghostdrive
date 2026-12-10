import { describe, expect, it } from 'vitest';
import { cidOf } from '../cid.js';
import { GatewayBlockstore, MAX_GATEWAY_BLOCK_BYTES } from '../gateway.js';

describe('GatewayBlockstore', () => {
  it('returns a verified block that fits the cap', async () => {
    const block = new TextEncoder().encode('hello gateway');
    const cid = await cidOf(block);
    const store = new GatewayBlockstore({
      gateways: ['https://gw.example'],
      fetchImpl: async () => new Response(block),
    });
    expect(await store.get(cid)).toEqual(block);
  });

  it('stops reading an oversized gateway answer at the cap and tries the next gateway', async () => {
    const block = new TextEncoder().encode('the real block');
    const cid = await cidOf(block);
    let pulled = 0;
    let cancelled = false;
    const flood = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() { cancelled = true; },
    });
    const seen: string[] = [];
    const store = new GatewayBlockstore({
      gateways: ['https://bad.example', 'https://good.example'],
      fetchImpl: async (input) => {
        seen.push(String(input));
        return String(input).startsWith('https://bad.example') ? new Response(flood) : new Response(block);
      },
    });
    expect(await store.get(cid)).toEqual(block);
    expect(seen).toHaveLength(2);
    expect(cancelled).toBe(true);
    // one chunk past the cap is enough to refuse; the flood is not buffered whole
    expect(pulled).toBeLessThanOrEqual(MAX_GATEWAY_BLOCK_BYTES + 2 * 64 * 1024);
  });
});
