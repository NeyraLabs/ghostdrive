/** ghostdrive_inbox: one damaged inbox item must not hide every other message. */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KeyRing, generateVaultRoot, sealMessage } from '@ghostdrive/protocol';
import { createMcpServer, type NodeApi } from '../mcp.js';

describe('ghostdrive_inbox with a damaged item', () => {
  it('answers an error entry for an item with no envelope and still opens the rest', async () => {
    const anna = await KeyRing.fromRootMaterial(generateVaultRoot());
    const dana = await KeyRing.fromRootMaterial(generateVaultRoot());
    const [annaId, annaBox, danaId, danaBox] = await Promise.all([anna.identity(), anna.mailbox(), dana.identity(), dana.mailbox()]);
    const envelope = await sealMessage(danaId, danaBox, { ghostId: annaId.ghostId, boxKey: annaBox.boxKey }, { text: 'still here', at: 1 });
    const items = [{ id: 'damaged', receivedAt: 1 }, { id: envelope.id, envelope, receivedAt: 2 }];
    const api = { json: async () => items, call: async () => new Response('{}') } as unknown as NodeApi;
    const server = createMcpServer(api, { keys: anna });
    const client = new Client({ name: 'test', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = await client.callTool({ name: 'ghostdrive_inbox', arguments: {} });
      expect(res.isError).not.toBe(true);
      const view = JSON.parse((res.content as { text: string }[])[0]!.text) as { count: number; messages: Record<string, unknown>[] };
      expect(view.count).toBe(2);
      expect(view.messages[0]).toMatchObject({ id: 'damaged', error: 'could not open' });
      expect(view.messages[1]).toMatchObject({ id: envelope.id, from: danaId.ghostId, text: 'still here' });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
