import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { MemoryBlockstore, loopbackTarget, proveLoopbackNode } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { registerMcpProvider } from '../extensions.js';
import { agentToken, connectorSecret, createApiServer, nodeProof, originAllowed, selfBaseUrl } from '../api.js';
import { AiUpstream, aiConfigSchema } from '../ai.js';

let node: GhostNode;
let fakeOllama: Server;
let api: Server;
let apiUrl = '';
const TOKEN = 'test-token';
const seen: unknown[] = [];

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
}

beforeAll(async () => {
  // A stand-in for Ollama: lists one model and echoes the last user message back.
  fakeOllama = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b' }] })); return; }
      const parsed = JSON.parse(body) as { messages: { role: string; content: string }[]; format?: string };
      seen.push(parsed);
      const last = parsed.messages[parsed.messages.length - 1]?.content ?? '';
      res.end(JSON.stringify({ model: 'qwen3.5:4b', message: { content: parsed.format === 'json' ? `{"echo":"${last}"}` : `echo: ${last}` }, prompt_eval_count: 7, eval_count: 3 }));
    });
  });
  const ollamaPort = await listen(fakeOllama);
  node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
  });
  const ai = new AiUpstream(aiConfigSchema.parse({ baseUrl: `http://127.0.0.1:${ollamaPort}`, model: 'qwen3.5:4b' }));
  api = createApiServer(node, TOKEN, { ai, corsOrigins: ['https://app.example.com'] });
  apiUrl = `http://127.0.0.1:${await listen(api)}`;
});

afterAll(async () => {
  api.close();
  fakeOllama.close();
  await node.stop();
});

describe('node API as a model host', () => {
  it('answers chat requests through the configured upstream, with the API token', async () => {
    const res = await fetch(`${apiUrl}/v1/ai/chat`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }], max_tokens: 50, temperature: 0.2 }),
    });
    const data = (await res.json()) as { ok: boolean; content: string; model: string; usage: { prompt: number; completion: number } };
    expect(res.status).toBe(200);
    expect(data.content).toBe('echo: ping');
    expect(data.usage).toEqual({ prompt: 7, completion: 3 });
    const status = (await (await fetch(`${apiUrl}/v1/ai/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { ok: boolean; model: string };
    expect(status).toMatchObject({ ok: true, model: 'qwen3.5:4b' });
  });

  it('passes JSON mode through and rejects bad requests', async () => {
    const res = await fetch(`${apiUrl}/v1/ai/chat`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }], json: true }),
    });
    expect(((await res.json()) as { content: string }).content).toBe('{"echo":"x"}');
    const bad = await fetch(`${apiUrl}/v1/ai/chat`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ messages: [] }) });
    expect(bad.status).toBe(400);
  });

  it('proves it knows the token without sending it, so a client can tell the node from a squatter on the port', async () => {
    const nonce = randomBytes(32).toString('hex');
    const res = await fetch(`${apiUrl}/v1/proof?nonce=${nonce}`); // no Authorization header: this is the one open route
    expect(res.status).toBe(200);
    const expected = createHmac('sha256', TOKEN).update(`ghostdrive-node-proof/v1\n${nonce}`).digest('hex');
    expect(((await res.json()) as { proof: string }).proof).toBe(expected);
    expect(expected).toBe(nodeProof(TOKEN, nonce));
    // a proof of one nonce is no proof of another; a missing or short nonce is refused, and nothing else opened up
    expect(((await (await fetch(`${apiUrl}/v1/proof?nonce=${randomBytes(32).toString('hex')}`)).json()) as { proof: string }).proof).not.toBe(expected);
    expect((await fetch(`${apiUrl}/v1/proof`)).status).toBe(400);
    expect((await fetch(`${apiUrl}/v1/proof?nonce=abcd`)).status).toBe(400);
    expect((await fetch(`${apiUrl}/v1/proof?nonce=${'zz'.repeat(32)}`)).status).toBe(400);
    expect((await fetch(`${apiUrl}/v1/status`)).status).toBe(401);
  });

  // a program on another loopback address could relay a v1 nonce to the node and pass its answer on
  it('binds the proof to the address the request arrived on, so a relayed answer names the wrong one', async () => {
    const nonce = randomBytes(32).toString('hex');
    const port = new URL(apiUrl).port;
    const body = (await (await fetch(`${apiUrl}/v1/proof?nonce=${nonce}`)).json()) as { proofAt: string };
    expect(body.proofAt).toBe(createHmac('sha256', TOKEN).update(`ghostdrive-node-proof/v2\n127.0.0.1:${port}\n${nonce}`).digest('hex'));
    // the client's own check, end to end: localhost is dialled as 127.0.0.1 and passes
    expect(await proveLoopbackNode(loopbackTarget(`http://localhost:${port}`)!, TOKEN)).toBe('ok');
    expect(await proveLoopbackNode(loopbackTarget(apiUrl)!, 'another token')).toBe('mismatch');
    // a relay on another address hands over the node's answer for 127.0.0.1: the client that dialled [::1] refuses it
    const relayed = (async (input: string | URL | Request) => fetch(String(input).replace('[::1]', '127.0.0.1'))) as typeof fetch;
    expect(await proveLoopbackNode(loopbackTarget(`http://[::1]:${port}`)!, TOKEN, relayed)).toBe('mismatch');
    expect(await proveLoopbackNode(loopbackTarget(`http://127.0.0.1:${Number(port) === 1 ? 2 : 1}`)!, TOKEN)).toBe('down');
  });

  it('refuses without the token, and answers CORS only for allowed origins', async () => {
    expect((await fetch(`${apiUrl}/v1/ai/status`)).status).toBe(401);
    const pre = await fetch(`${apiUrl}/v1/ai/chat`, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'POST' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    expect(pre.headers.get('access-control-allow-headers')).toContain('Authorization');
    const other = await fetch(`${apiUrl}/v1/ai/chat`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    expect(originAllowed('http://localhost:5173', [])).toBe(true);
    expect(originAllowed('http://127.0.0.1:4173', [])).toBe(true);
    // another local page (any dev server or tool on this machine) gets no CORS unless allowed by name
    expect(originAllowed('http://localhost:3000', [])).toBe(false);
    expect(originAllowed('http://localhost', [])).toBe(false);
    expect(originAllowed('http://localhost:3000', ['http://localhost:3000'])).toBe(true);
    expect(originAllowed('https://evil.example', ['https://app.example.com'])).toBe(false);
    expect(originAllowed(undefined, [])).toBe(false);
  });

  it('stores a block a browser pins to it, and rejects bytes that do not match the CID', async () => {
    const data = new Uint8Array(randomBytes(1000));
    const { cap } = await node.drive.putFile(data, { name: 'x' });
    const block = await node.local.get(cap.cid);
    expect(block).toBeTruthy();
    const ok = await fetch(`${apiUrl}/v1/pin?cid=${cap.cid}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: block as Uint8Array });
    expect(ok.status).toBe(200);
    const wrong = await fetch(`${apiUrl}/v1/pin?cid=${cap.cid}`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: new Uint8Array([1, 2, 3]) });
    expect(wrong.status).toBe(400);
  });

  it('streams a file back byte for byte, as an attachment that is never sniffed; a missing block fails before headers', async () => {
    const data = new Uint8Array(randomBytes(3_000_000));
    const { capString, manifest } = await node.drive.putFile(data, { name: 'page.html', mime: 'text/html' });
    const res = await fetch(`${apiUrl}/v1/cat`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cap: capString }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(data))).toBe(true);
    await node.local.delete(manifest.chunks[0]!.cid);
    const broken = await fetch(`${apiUrl}/v1/cat`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ cap: capString }) });
    expect(broken.status).not.toBe(200);
  });
});

describe('node API as a tool server for an agent on this machine', () => {
  it('keeps Unicode characters intact at the MCP memory name and read limits', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${apiUrl}/v1/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    try {
      const prefix = 'a'.repeat(59);
      const saved = await client.callTool({ name: 'ghostdrive_remember', arguments: { title: prefix + '𠮷', text: 'note' } });
      expect(saved.isError).not.toBe(true);
      expect(saved.content).toMatchObject([{ text: expect.stringContaining(`memory/${prefix}-`) }]);

      const start = 'b'.repeat(99);
      const { capString } = await node.drive.putFile(new TextEncoder().encode(start + '🌍end'), { name: 'planet.txt', mime: 'text/plain' });
      const read = (maxChars: number) => client.callTool({ name: 'ghostdrive_read', arguments: { cap: capString, maxChars } });
      expect((await read(100)).content).toMatchObject([{ text: expect.stringContaining(start + '\n\n[truncated') }]);
      expect((await read(101)).content).toMatchObject([{ text: expect.stringContaining(start + '🌍\n\n[truncated') }]);
    } finally { await client.close(); }
  });

  it('serves the Ghostdrive tools over MCP with the token, and a message to a person waits for the owner', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const refused = await fetch(`${apiUrl}/v1/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(refused.status).toBe(401);

    const proposed: unknown[] = [];
    let stopped = false;
    const runner = { stopped: async () => stopped, propose: async (a: unknown) => { proposed.push(a); return { verdict: 'ask', why: 'It sends to someone not written to before', card: 'c1' }; } };
    // a product registers its approvals with the MCP server; this core test stands in for it
    const PAUSED = 'Outgoing actions are paused. Resume them first.';
    let runnerOn = true;
    registerMcpProvider({ name: 'test-approvals', options: () => (runnerOn ? { outgoing: runner.propose as never, paused: async () => ((await runner.stopped()) ? PAUSED : null) } : {}) });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${apiUrl}/v1/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['ghostdrive_status', 'ghostdrive_search', 'ghostdrive_send']));
    const to = 'b'.repeat(52);
    const r = await client.callTool({ name: 'ghostdrive_send', arguments: { to, text: 'Running late, start without me' } }) as { content: { text: string }[] };
    expect(r.content[0]?.text).toMatch(/Waiting for the owner: card c1/);
    expect(proposed).toEqual([expect.objectContaining({ kind: 'message.send', to, via: 'ghostdrive', detail: 'Running late, start without me' })]);
    // a pause switch on the node refuses every tool over the same endpoint
    stopped = true;
    const halted = await client.callTool({ name: 'ghostdrive_send', arguments: { to, text: 'again' } }) as { isError?: boolean; content: { text: string }[] };
    expect(halted.isError).toBe(true);
    expect(halted.content[0]?.text).toMatch(/paused/);
    expect(proposed).toHaveLength(1);
    await client.close();
    runnerOn = false;
  });
});

describe('the agent token', () => {
  it('opens the MCP tools and nothing else, so an agent cannot walk around the approvals', async () => {
    const auth = { Authorization: `Bearer ${agentToken(TOKEN)}`, 'Content-Type': 'application/json' };
    // the routes a prompt-injected agent would reach for with the full token
    for (const [method, path, body] of [
      ['POST', '/v1/deliver/example', { chat_id: '1', text: 'x' }],
      ['POST', '/v1/send', {}],
      ['POST', '/v1/example/allow', { name: 'x' }],
      ['GET', '/v1/inbox', undefined],
      ['GET', '/v1/status', undefined],
    ] as const) {
      const r = await fetch(`${apiUrl}${path}`, { method, headers: auth, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect(r.status, path).toBe(403);
    }
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'agent', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${apiUrl}/v1/mcp`), { requestInit: { headers: { Authorization: `Bearer ${agentToken(TOKEN)}` } } }));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('ghostdrive_status');
    await client.close();
    // a token derived from another API token is just wrong
    const other = await fetch(`${apiUrl}/v1/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${agentToken('other')}` }, body: '{}' });
    expect(other.status).toBe(401);
  });
});

describe('the connector link (ChatGPT, Claude on the web)', () => {
  it('off by default; on, the secret path serves the MCP tools without a header; a rotated or wrong secret gets nothing', async () => {
    const path = `/mcp/${connectorSecret(TOKEN, 0)}`;
    expect((await fetch(`${apiUrl}${path}`, { method: 'POST', body: '{}' })).status).toBe(404);
    const on = createApiServer(node, TOKEN, { connectorEpoch: 0 });
    const base = `http://127.0.0.1:${await listen(on)}`;
    try {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const client = new Client({ name: 'chatgpt', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}`)));
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('ghostdrive_remember');
      // file capabilities never cross the link: an opaque handle goes out and reads back on this node only
      const saved = JSON.parse((await client.callTool({ name: 'ghostdrive_remember', arguments: { title: 'link test', text: 'kept on the node' } }) as { content: { text: string }[] }).content[0]!.text) as { cap: string };
      expect(saved.cap).toMatch(/^h:[0-9a-f]{24}$/);
      const listed = (await client.callTool({ name: 'ghostdrive_list', arguments: {} }) as { content: { text: string }[] }).content[0]!.text;
      expect(listed).not.toContain('drive369:');
      const back = (await client.callTool({ name: 'ghostdrive_read', arguments: { cap: saved.cap } }) as { content: { text: string }[] }).content[0]!.text;
      expect(back).toContain('kept on the node');
      const inbox = await client.callTool({ name: 'ghostdrive_inbox', arguments: {} }) as { isError?: boolean };
      expect(inbox.isError).toBe(true);
      await client.close();
      // the link opens the MCP tools only: no other route, no other secret, not the next epoch's
      expect((await fetch(`${base}/v1/status`)).status).toBe(401);
      expect((await fetch(`${base}/mcp/${connectorSecret(TOKEN, 1)}`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect((await fetch(`${base}/mcp/${connectorSecret('other', 0)}`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect((await fetch(`${base}${path}/../../v1/inbox`)).status).toBe(401);
    } finally { on.close(); }
  });
});

describe('the connector switch in a client', () => {
  it('a client turns the link on, gets its path, rotates it (the old one stops), turns it off; the agent token cannot', async () => {
    let state = { on: false, epoch: 0 };
    const srv = createApiServer(node, TOKEN, { connectorControl: { get: () => state, set: async (p) => { state = { on: p.on ?? state.on, epoch: state.epoch + (p.rotate ? 1 : 0) }; return state; } } });
    const base = `http://127.0.0.1:${await listen(srv)}`;
    const call = async (body?: unknown, token = TOKEN) => fetch(`${base}/v1/connector`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const mcpStatus = async (path: string) => (await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status;
    try {
      expect(await (await call()).json()).toEqual({ on: false, path: null });
      const { path } = (await (await call({ on: true })).json()) as { path: string };
      expect(path).toBe(`/mcp/${connectorSecret(TOKEN, 0)}`);
      expect(await mcpStatus(path)).toBe(200);
      const next = ((await (await call({ rotate: true })).json()) as { path: string }).path;
      expect(next).not.toBe(path);
      expect(await mcpStatus(path)).toBe(404);
      expect(await mcpStatus(next)).toBe(200);
      expect((await call({ on: true }, agentToken(TOKEN))).status).toBe(403);
      await call({ on: false });
      expect(await mcpStatus(next)).toBe(404);
    } finally { srv.close(); }
  });
});

describe('Ghost Mesh tunnels through a client', () => {
  it('validates, opens a tunnel through the node and lists it; the agent token cannot', async () => {
    const opened: { name: string; remote: string; local: number }[] = [];
    const fakeMesh = { peers: () => [], listen: async () => undefined } as unknown as NonNullable<typeof node.mesh>;
    const saved = node.mesh;
    node.mesh = fakeMesh;
    const tunnelApi = createApiServer(node, TOKEN, { meshTunnels: { list: () => opened, add: async (t) => { opened.push(t); } } });
    const url = `http://127.0.0.1:${await listen(tunnelApi)}`;
    const post = (body: unknown, token = TOKEN): Promise<Response> => fetch(`${url}/v1/mesh/tunnel`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      expect((await post({ name: 'Ollama!', remote: node.peerId, local: 21434 })).status).toBe(400);
      expect((await post({ name: 'ollama', remote: 'not a peer', local: 21434 })).status).toBe(400);
      expect((await post({ name: 'ollama', remote: node.peerId, local: 80 })).status).toBe(400);
      const ok = await post({ name: 'ollama', remote: node.peerId, local: 21434 });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, url: 'http://127.0.0.1:21434' });
      // Claude in the terminal holds the agent token: it reaches /v1/mcp only, never a tunnel
      expect((await post({ name: 'x', remote: node.peerId, local: 21435 }, agentToken(TOKEN))).status).toBe(403);
      const list = (await (await fetch(`${url}/v1/mesh`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { tunnels: unknown[] };
      expect(list.tunnels).toEqual([{ name: 'ollama', remote: node.peerId, local: 21434 }]);
    } finally {
      node.mesh = saved;
      tunnelApi.close();
    }
  });
});

// The MCP self-call went to a fixed
// 127.0.0.1 with the full token even when the API listened on another address only.
describe('selfBaseUrl', () => {
  it('calls back on the address the request arrived on', () => {
    expect(selfBaseUrl({ localAddress: '127.0.0.1', localPort: 5369 })).toBe('http://127.0.0.1:5369');
    expect(selfBaseUrl({ localAddress: '100.64.0.13', localPort: 5369 })).toBe('http://100.64.0.13:5369');
    expect(selfBaseUrl({ localAddress: '::ffff:192.168.1.4', localPort: 7000 })).toBe('http://192.168.1.4:7000');
    expect(selfBaseUrl({ localAddress: '::1', localPort: 5369 })).toBe('http://[::1]:5369');
    expect(selfBaseUrl({ localAddress: 'fe80::1%en0', localPort: 1 })).toBe('http://[fe80::1]:1');
    expect(selfBaseUrl({})).toBe('http://127.0.0.1:5369');
  });
});

