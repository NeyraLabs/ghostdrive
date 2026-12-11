/** ghostdrive_inbox: one reply carries a page of the inbox, not every waiting envelope. */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KeyRing, generateVaultRoot } from '@ghostdrive/protocol';
import { createMcpServer, type NodeApi } from '../mcp.js';

describe('ghostdrive_inbox page size', () => {
  it('returns the oldest 50 by default, reports the total, and honours limit', async () => {
    const anna = await KeyRing.fromRootMaterial(generateVaultRoot());
    const items = Array.from({ length: 60 }, (_, i) => ({ id: `item-${i}`, envelope: { from: 'someone' }, receivedAt: i }));
    const api = { json: async () => items, call: async () => new Response('{}') } as unknown as NodeApi;
    const server = createMcpServer(api, { keys: anna });
    const client = new Client({ name: 'test', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const page = async (args: Record<string, unknown>) => {
        const res = await client.callTool({ name: 'ghostdrive_inbox', arguments: args });
        return JSON.parse((res.content as { text: string }[])[0]!.text) as { count: number; total: number; messages: { id: string }[] };
      };
      const first = await page({});
      expect(first.count).toBe(50);
      expect(first.total).toBe(60);
      expect(first.messages[0]!.id).toBe('item-0');
      expect(first.messages[49]!.id).toBe('item-49');
      const small = await page({ limit: 5 });
      expect(small.count).toBe(5);
      expect(small.total).toBe(60);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
