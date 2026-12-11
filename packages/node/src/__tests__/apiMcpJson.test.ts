import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { createApiServer } from '../api.js';
import type { GhostNode } from '../host.js';

let api: Server;
let apiUrl = '';
const TOKEN = 'test-token';

beforeAll(async () => {
  // the malformed body is refused before the node is touched, so no real node is needed here
  api = createApiServer({} as unknown as GhostNode, TOKEN);
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

afterAll(() => { api.close(); });

describe('the MCP route', () => {
  it('answers 400, not 500, when the JSON body is malformed', async () => {
    const res = await fetch(`${apiUrl}/v1/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{nope',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid JSON');
  });
});
