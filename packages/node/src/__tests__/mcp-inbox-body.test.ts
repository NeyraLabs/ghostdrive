/** ghostdrive_inbox: a sender's body fields must not override the envelope's id and sender. */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { KeyRing, generateVaultRoot, sealMessage } from '@ghostdrive/protocol';
import { createMcpServer, type NodeApi } from '../mcp.js';

describe('ghostdrive_inbox message view', () => {
  it('keeps the real id and sender when the sealed body carries its own id/from/error', async () => {
    const anna = await KeyRing.fromRootMaterial(generateVaultRoot());
    const dana = await KeyRing.fromRootMaterial(generateVaultRoot());
    const [annaId, annaBox, danaId, danaBox] = await Promise.all([anna.identity(), anna.mailbox(), dana.identity(), dana.mailbox()]);
    const body = { text: 'hi', at: 1, id: 'spoofed-id', from: 'spoofed-sender', error: 'could not open' };
    const envelope = await sealMessage(danaId, danaBox, { ghostId: annaId.ghostId, boxKey: annaBox.boxKey }, body as never);
    const api = { json: async () => [{ id: envelope.id, envelope, receivedAt: 7 }], call: async () => new Response('{}') } as unknown as NodeApi;
    const server = createMcpServer(api, { keys: anna });
    const client = new Client({ name: 'test', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const res = await client.callTool({ name: 'ghostdrive_inbox', arguments: {} });
      const view = JSON.parse((res.content as { text: string }[])[0]!.text) as { messages: Record<string, unknown>[] };
      expect(view.messages).toHaveLength(1);
      expect(view.messages[0]).toMatchObject({ id: envelope.id, from: danaId.ghostId, text: 'hi', receivedAt: 7 });
      expect(view.messages[0]).not.toHaveProperty('error');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
