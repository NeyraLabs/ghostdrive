/**
 * Local HTTP API (default http://127.0.0.1:5369). Every request needs `Authorization: Bearer <api.token>`,
 * so other local processes and websites cannot drive the node. Capabilities travel in request bodies,
 * never in URLs, so they do not end up in logs or browser history.
 *
 * Browsers: a web client calls this API from its own origin with the token, so CORS is answered for
 * the client's local dev and preview origins and for the origins listed in `corsOrigins` (`ghostdrive api allow <origin>`), with the token still required.
 */

import { currentGasStatus } from './providerGas.js';
import { keeperRunning } from './replacement.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileStream, isCID, parseCap, selfAudit, verifyFile, readManifest, shortCID, chunkCount, blockCount, verifyEnvelope, FILES_DOC, freeFileName, liveFileNames, type Envelope, type FilesDoc } from '@ghostdrive/protocol';
import type { GhostNode } from './host.js';
import { AiUpstreamError, chatRequestSchema, type AiUpstream } from './ai.js';
import { apiRegistered, mcpOptionsFor, memoryStatsFor } from './extensions.js';
import { createMcpServer, NodeApi, type McpOptions } from './mcp.js';
import { MeshError, meshTarget } from './mesh.js';
import { meshState, type MeshIdentityDoc } from '@ghostdrive/protocol';

/** Epoch and revoked devices for `GET /v1/mesh` (peer ids only, no records). */
function meshSummary(d: Partial<MeshIdentityDoc> | null): { epoch: number; revoked: number } {
  const s = meshState(d);
  return { epoch: s.epoch, revoked: s.revokedDevices.size };
}
import { UploadError, UploadSessions } from './uploads.js';

export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // one-shot /v1/add; larger files go through /v1/uploads (resumable)
const MAX_JSON_BYTES = 64 * 1024;
export const MAX_CHAT_BYTES = 2 * 1024 * 1024;

export interface ApiOptions {
  /** Model host; without it the AI routes report "not configured". */
  readonly ai?: AiUpstream;
  readonly corsOrigins?: readonly string[];
  /** The connector link's epoch when it is on (`/mcp/<connectorSecret>`); undefined = off. */
  readonly connectorEpoch?: number;
  /** Turning the connector link on, off or to a new epoch from a client (GET/POST /v1/connector, full token only). */
  readonly connectorControl?: {
    readonly get: () => { readonly on: boolean; readonly epoch: number };
    readonly set: (patch: { readonly on?: boolean; readonly rotate?: boolean }) => Promise<{ readonly on: boolean; readonly epoch: number }>;
  };
  /** Directory of mirrored static files that a product serves read-only without a token. */
  readonly weightsDir?: string;
  /** Where resumable upload sessions live (<repo>/uploads); without it the /v1/uploads routes answer 404. */
  readonly uploadsDir?: string;
  /** The repo directory: owner.json for pins (/v1/pins); without it the pin routes answer 404. */
  readonly repoPath?: string;
  /** Retrieval probe scores and proposed hot ratings (dev view, GET /v1/probes); absent when the node keeps no pins. */
  readonly probes?: () => Promise<unknown>;
  /** Ghost Mesh tunnels this node keeps (`ghostdrive mesh tunnel add`): list them, and open and keep a new one. */
  readonly meshTunnels?: {
    readonly list: () => readonly { readonly name: string; readonly remote: string; readonly local: number }[];
    readonly add: (t: { readonly name: string; readonly remote: string; readonly local: number }) => Promise<void>;
  };
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/**
 * Writes one chunk of a streamed answer, waiting for room when the socket's buffer is full.
 * False when the client went away: it will never drain, so waiting only for 'drain' would hang
 * the answer (and hold the file stream behind it) for good.
 */
export async function writeChunk(res: ServerResponse, chunk: Buffer): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(chunk)) return true;
  await new Promise<void>((resolve) => {
    const done = (): void => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
  return !res.destroyed && !res.writableEnded;
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(json);
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > limit) throw new HttpError(413, `body exceeds ${limit} bytes`);
    chunks.push(buf);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function readJson(req: IncomingMessage, limit = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const bytes = await readBody(req, limit);
  try { return JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>; } catch { throw new HttpError(400, 'invalid JSON'); }
}

function capFrom(body: Record<string, unknown>): string {
  const cap = typeof body.cap === 'string' ? body.cap : '';
  try { parseCap(cap); } catch { throw new HttpError(400, 'valid "cap" required'); }
  return cap;
}

/**
 * The token an agent on this machine gets (a coding agent run next to the node): derived from the API token, accepted
 * on `POST /v1/mcp` and nowhere else. An agent reads untrusted text all day; with the full token a prompt injection
 * could call /v1/send or an approval route directly and walk around the approvals. With
 * this one it can only use the MCP tools, whose side effects go through approvals (refused when no approval provider is installed).
 */
export function agentToken(apiToken: string): string {
  return createHmac('sha256', apiToken).update('ghostdrive-agent/v1').digest('hex');
}

/**
 * Proof that a server knows the API token, without sending it: HMAC(token, "ghostdrive-node-proof/v1\n" + nonce).
 * A client that is about to send the bearer token to a fixed local port (5369) asks for this first with a nonce of
 * its own: whoever else holds that port cannot answer it, so the token never reaches them. Served without a token on `GET /v1/proof?nonce=<hex>`; it reveals nothing about the token.
 */
export function nodeProof(apiToken: string, nonce: string): string {
  return createHmac('sha256', apiToken).update(`ghostdrive-node-proof/v1\n${nonce}`).digest('hex');
}

/**
 * The same proof bound to the address the request arrived on (`<ip>:<port>`, IPv4-mapped IPv6 written as IPv4).
 * A program holding another address (::1 beside the node's 127.0.0.1, or 127.0.0.1 beside a node on 0.0.0.0) could
 * relay a v1 nonce to the true node and pass its answer on; the client checks this one against the address it dialled,
 * so a relayed answer names the wrong address.
 */
export function nodeProofAt(apiToken: string, nonce: string, address: string): string {
  return createHmac('sha256', apiToken).update(`ghostdrive-node-proof/v2\n${address}\n${nonce}`).digest('hex');
}

/** `<ip>:<port>` of the socket's local end, as a client that dialled it writes it. */
export function localAddressOf(req: IncomingMessage): string {
  const ip = (req.socket.localAddress ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').replace(/%.*$/, '').toLowerCase();
  return `${ip.includes(':') ? `[${ip}]` : ip}:${req.socket.localPort ?? 0}`;
}

/**
 * The secret in a connector link, `/mcp/<secret>`: ChatGPT and Claude on the web cannot send a bearer header to a
 * custom MCP server, so the link itself is the key. It opens the MCP tools only, like the agent token, and every side
 * effect still waits for the person's approval. A new epoch makes a new secret and revokes the old links.
 */
export function connectorSecret(apiToken: string, epoch: number): string {
  return createHmac('sha256', apiToken).update(`ghostdrive-connector/v1/${epoch}`).digest('hex').slice(0, 48);
}

/**
 * A client's own local origins: a dev server (5173) and a preview (4173). Any other page on this machine (another dev
 * server, a local tool) gets no CORS answer, so it cannot even try the token; more origins: `ghostdrive api allow`.
 */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):(5173|4173)$/i;

export function originAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  if (!origin) return false;
  if (LOCAL_ORIGIN.test(origin)) return true;
  return allowed.some((a) => a.replace(/\/+$/, '').toLowerCase() === origin.toLowerCase());
}

/**
 * Where this server's own MCP tools call back into it: the address and port the request arrived on, which this server
 * holds. Not a fixed 127.0.0.1: with `apiHost` set to one non-loopback address the loopback port belongs to whoever
 * binds it, and the self-call carries the full token.
 */
export function selfBaseUrl(socket: { localAddress?: string | undefined; localPort?: number | undefined }): string {
  let host = socket.localAddress || '127.0.0.1';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
  if (mapped) host = mapped[1]!;
  if (host.includes(':')) host = `[${host.replace(/%.*$/, '')}]`;
  return `http://${host}:${socket.localPort ?? 5369}`;
}

export function createApiServer(node: GhostNode, token: string, options: ApiOptions = {}): Server {
  const expected = Buffer.from(`Bearer ${token}`);
  const expectedAgent = Buffer.from(`Bearer ${agentToken(token)}`);
  const corsOrigins = options.corsOrigins ?? [];
  const uploads = options.uploadsDir ? new UploadSessions(options.uploadsDir) : null;

  const connectorState = (): { on: boolean; epoch: number } =>
    options.connectorControl?.get() ?? { on: options.connectorEpoch !== undefined, epoch: options.connectorEpoch ?? 0 };
  const viaConnector = (pathname: string): boolean => {
    const c = connectorState();
    if (!c.on) return false;
    const want = Buffer.from(`/mcp/${connectorSecret(token, c.epoch)}`);
    const got = Buffer.from(pathname);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const authorized = (req: IncomingMessage): boolean => {
    const got = Buffer.from(req.headers.authorization ?? '');
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const agent = (req: IncomingMessage): boolean => {
    const got = Buffer.from(req.headers.authorization ?? '');
    return got.length === expectedAgent.length && timingSafeEqual(got, expectedAgent);
  };

  // Ghostdrive's tools over Streamable HTTP (a local agent, `ghostdrive mcp`, a connector link):
  // stateless, one server per request, side effects through approvals.
  // file handles given out through connector links (mcp.ts `remote`): only this node resolves them
  const handles = new Map<string, string>();
  const handleSecret = createHmac('sha256', token).update('ghostdrive-connector-handles/v1').digest('hex');
  const serveMcp = async (req: IncomingMessage, res: ServerResponse, remote = false): Promise<void> => {
    if (req.method !== 'POST') throw new HttpError(405, 'POST only (stateless MCP)');
    const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
    const body = JSON.parse(Buffer.from(await readBody(req, MAX_CHAT_BYTES)).toString('utf8') || 'null') as unknown;
    const self = new NodeApi({ baseUrl: selfBaseUrl(req.socket), token });
    const server = createMcpServer(self, {
      keys: node.keys, ...(mcpOptionsFor(node, { remote }) as Partial<McpOptions>), ...(remote ? { remote: { handles, secret: handleSecret } } : {}),
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  return createServer((req, res) => {
    void (async () => {
      try {
        const origin = req.headers.origin;
        if (originAllowed(origin, corsOrigins)) {
          res.setHeader('Access-Control-Allow-Origin', origin as string);
          res.setHeader('Vary', 'Origin');
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, Upload-Offset');
          res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PATCH, DELETE, OPTIONS');
          res.setHeader('Access-Control-Expose-Headers', 'Upload-Offset');
          res.setHeader('Access-Control-Max-Age', '600');
        }
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
        // routes a product registers that need no token (static files, a product's public card), where they ran before
        for (const r of apiRegistered()) if (r.preAuth && await r.preAuth(req, res, { node, options, token })) return;
        const url = new URL(req.url ?? '/', 'http://localhost');
        // a connector link (ChatGPT, Claude on the web): the MCP tools and nothing else, without a header
        if (url.pathname.startsWith('/mcp/')) {
          if (!viaConnector(url.pathname)) throw new HttpError(404, 'no such connector link');
          return await serveMcp(req, res, true);
        }
        // the one open route besides the registered ones and the connector link: the node proves it knows the token (nodeProof)
        if (req.method === 'GET' && url.pathname === '/v1/proof') {
          const nonce = url.searchParams.get('nonce') ?? '';
          if (!/^[0-9a-f]{32,128}$/i.test(nonce)) throw new HttpError(400, 'nonce must be 16 to 64 bytes of hex');
          return send(res, 200, { proof: nodeProof(token, nonce), proofAt: nodeProofAt(token, nonce, localAddressOf(req)) });
        }
        const viaAgent = !authorized(req) && agent(req);
        if (!viaAgent && !authorized(req)) throw new HttpError(401, 'missing or wrong API token');
        if (viaAgent && url.pathname !== '/v1/mcp') throw new HttpError(403, 'the agent token opens the MCP tools only');
        const route = `${req.method ?? 'GET'} ${url.pathname}`;

        const up = /^\/v1\/uploads(?:\/([^/]+)(\/complete)?)?$/.exec(url.pathname);
        if (up && uploads) {
          const [, id, complete] = up;
          try {
            if (!id && req.method === 'POST') {
              const s = await uploads.create(await readJson(req));
              return send(res, 201, { id: s.id, offset: s.offset, size: s.size });
            }
            if (id && !complete && req.method === 'GET') {
              const s = await uploads.status(id);
              res.setHeader('Upload-Offset', String(s.offset));
              return send(res, 200, {
                id: s.id, offset: s.offset, size: s.size, name: s.name,
                ...(s.result ? { done: true, cap: s.result.cap, cid: s.result.cid } : {}),
              });
            }
            if (id && !complete && req.method === 'PATCH') {
              const length = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : undefined;
              const offset = await uploads.append(id, Number(req.headers['upload-offset'] ?? NaN), req, length);
              res.setHeader('Upload-Offset', String(offset));
              return send(res, 200, { offset });
            }
            if (id && complete && req.method === 'POST') {
              const { meta, result, fresh } = await uploads.complete(id, node.drive);
              // inVault: whether the file also joined the vault's file list (this node is a backup device) or stays here
              const listed = fresh ? await node.addFile({
                cid: result.cid, capString: result.cap, name: meta.name, mime: meta.mime, size: meta.size,
                chunks: result.stats.chunks, created: Date.now(),
              }) : { inVault: node.vaultDocs !== null };
              return send(res, 200, { cap: result.cap, cid: result.cid, size: meta.size, ...result.stats, ...listed });
            }
            if (id && !complete && req.method === 'DELETE') {
              await uploads.status(id);
              await uploads.remove(id);
              return send(res, 200, { ok: true });
            }
          } catch (err) {
            if (!(err instanceof UploadError)) throw err;
            if (err.offset !== undefined) res.setHeader('Upload-Offset', String(err.offset));
            return send(res, err.status, { error: err.message, ...(err.offset !== undefined ? { offset: err.offset } : {}) });
          }
          throw new HttpError(405, 'method not allowed');
        }

        if (route === 'GET /v1/status') {
          return send(res, 200, {
            peerId: node.peerId,
            addresses: node.addresses,
            peers: node.libp2p.getPeers().length,
            keyId: node.keys.keyId,
            exchange: node.exchange.stats,
            // multipath retrieval: hedges, cancellations, banned sources, and what each source delivered
            retrieval: { ...node.network.multipath, sources: node.network.sources() },
            // the provider wallet's gas runway (providerGas.ts); null when this node proves no deals
            providerGas: currentGasStatus(),
            // whether this node keeps an owner's pins (GHOSTDRIVE_OWNER_KEY set): `ghostdrive owner retry` needs one
            keeper: { running: keeperRunning() },
          });
        }
        if (route === 'GET /v1/identity') {
          return send(res, 200, { ghostId: node.identity.ghostId, boxKey: node.mailbox.boxKey, record: await node.identityRecord() });
        }
        if (route === 'POST /v1/lookup') {
          const body = await readJson(req);
          if (typeof body.ghostId !== 'string') throw new HttpError(400, '"ghostId" required');
          const record = await node.messenger.lookup(body.ghostId);
          return send(res, record ? 200 : 404, record ? { ok: true, record } : { ok: false, error: 'nobody is receiving for this Ghost ID right now' });
        }
        if (route === 'GET /v1/inbox') {
          return send(res, 200, await node.inbox.list());
        }
        if (req.method === 'DELETE' && url.pathname.startsWith('/v1/inbox/')) {
          return send(res, 200, { ok: await node.inbox.remove(url.pathname.slice('/v1/inbox/'.length)) });
        }
        if (url.pathname === '/v1/mcp') return await serveMcp(req, res);
        if (url.pathname === '/v1/connector' && !viaAgent && options.connectorControl) {
          const c = req.method === 'POST' ? await options.connectorControl.set(await readJson(req) as { on?: boolean; rotate?: boolean }) : connectorState();
          return send(res, 200, { on: c.on, path: c.on ? `/mcp/${connectorSecret(token, c.epoch)}` : null });
        }
        if (route === 'POST /v1/send') {
          // The client seals the envelope; the node only queues and delivers it (now, or at `at`).
          const body = await readJson(req, MAX_CHAT_BYTES);
          const env = body.envelope as Envelope | undefined;
          if (!env || !(await verifyEnvelope(env)) || env.from !== node.identity.ghostId) throw new HttpError(400, 'a valid envelope signed by this node\'s Ghost ID is required');
          const at = typeof body.at === 'number' ? body.at : Date.now();
          const item = await node.outbox.enqueue(env, at);
          const result = at <= Date.now() ? (await node.outbox.tick())[env.id] : undefined;
          return send(res, 200, { ok: true, id: item.id, state: result?.ok ? 'delivered' : item.state, ...(result && !result.ok ? { detail: result.detail ?? result.reason } : {}) });
        }
        if (route === 'GET /v1/outbox') {
          return send(res, 200, await node.outbox.list());
        }
        if (req.method === 'DELETE' && url.pathname.startsWith('/v1/outbox/')) {
          return send(res, 200, { ok: await node.outbox.cancel(url.pathname.slice('/v1/outbox/'.length)) });
        }
        if (route === 'GET /v1/peers') {
          return send(res, 200, node.libp2p.getConnections().map((c) => ({ peer: c.remotePeer.toString(), addr: c.remoteAddr.toString() })));
        }
        if (route === 'POST /v1/connect') {
          const body = await readJson(req);
          if (typeof body.addr !== 'string') throw new HttpError(400, '"addr" multiaddr required');
          await node.dial(body.addr);
          return send(res, 200, { ok: true });
        }
        if (route === 'POST /v1/add') {
          const asked = url.searchParams.get('name') ?? 'untitled';
          // keep=new (agent and connector writes, no card): never the place of a file already there, in this node's index
          // or in the vault's files:v1 that clients plan from; compared as clients place names
          const by = url.searchParams.get('by') === 'connector' ? 'a connector' : 'an agent';
          const keepNew = url.searchParams.get('keep') === 'new';
          const mime = url.searchParams.get('mime') ?? 'application/octet-stream';
          const policy = url.searchParams.get('policy') === 'convergent' ? 'convergent' : 'random';
          const data = await readBody(req, MAX_UPLOAD_BYTES);
          // the name is chosen after the body arrived, right before the write, so the window for a racing write is short
          const name = keepNew ? freeFileName(asked, [
            ...((await node.index?.list()) ?? []).map((e) => e.name),
            ...(node.vaultDocs ? liveFileNames(await node.vaultDocs.get<FilesDoc>(FILES_DOC)) : []),
          ], by) : asked;
          const result = await node.drive.putFile(data, { name, mime, policy });
          const listed = await node.addFile({
            cid: result.cap.cid, capString: result.capString, name, mime, size: data.length,
            chunks: result.stats.chunks, created: Date.now(),
          });
          return send(res, 200, { cap: result.capString, cid: result.cap.cid, size: data.length, ...result.stats, ...listed, name, ...(name !== asked ? { renamed: true, requestedName: asked } : {}) });
        }
        if (route === 'POST /v1/cat') {
          // Streamed: the first bytes leave after one chunk and memory stays flat for any size. Each piece is already
          // authenticated; if the whole-file hash fails after the last piece, the connection is cut short so the
          // client never mistakes a corrupt file for a complete one.
          const cap = capFrom(await readJson(req));
          const manifest = await readManifest(node.reader, cap);
          const stream = readFileStream(node.reader, cap);
          const first = await stream.next(); // a missing block fails here, before any header is sent
          res.writeHead(200, {
            'Content-Type': manifest.mime,
            'Content-Length': String(manifest.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(manifest.name)}`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          try {
            let open = true;
            for (let r = first; open && !r.done; r = await stream.next()) {
              open = await writeChunk(res, Buffer.from(r.value));
            }
            if (open) res.end();
          } catch {
            res.destroy();
          } finally {
            await stream.return(undefined).catch(() => undefined);
          }
          return;
        }
        if (route === 'POST /v1/stat') {
          const manifest = await readManifest(node.reader, capFrom(await readJson(req)));
          return send(res, 200, { name: manifest.name, mime: manifest.mime, size: manifest.size, chunks: chunkCount(manifest), blocks: blockCount(manifest) });
        }
        if (route === 'POST /v1/verify') {
          return send(res, 200, await verifyFile(node.local, capFrom(await readJson(req))));
        }
        if (route === 'GET /v1/ls') {
          return send(res, 200, (await node.index?.list()) ?? []);
        }
        if (route === 'POST /v1/import') {
          const cap = capFrom(await readJson(req));
          const manifest = await readManifest(node.reader, cap);
          const listed = await node.addFile({
            cid: parseCap(cap).cid, capString: cap, name: manifest.name, mime: manifest.mime,
            size: manifest.size, chunks: chunkCount(manifest), created: Date.now(),
          });
          return send(res, 200, { ok: true, name: manifest.name, ...listed });
        }
        if (route === 'POST /v1/audit') {
          // { full: true } reads every block (a sample of 64 can miss the one corrupt block); { repair: true } fetches
          // each failed block again from peers or the backup (the verifying store has already set the bad copy aside).
          const body = req.headers['content-length'] && req.headers['content-length'] !== '0' ? await readJson(req) : {};
          const result = await selfAudit(node.local, body.full === true ? Number.POSITIVE_INFINITY : 64);
          if (body.repair !== true || result.failed.length === 0) return send(res, 200, result);
          const repaired: string[] = [];
          const unrepaired: string[] = [];
          for (const cid of result.failed) {
            const block = await node.reader.get(cid).catch(() => undefined);
            (block ? repaired : unrepaired).push(cid);
          }
          return send(res, 200, { ...result, repaired, unrepaired });
        }
        if (route === 'GET /v1/probes') {
          if (!options.probes) throw new HttpError(404, 'this node keeps no pins to probe');
          return send(res, 200, await options.probes());
        }
        if (route.endsWith('/v1/pins') || route.startsWith('POST /v1/pins/')) {
          if (!options.repoPath) throw new HttpError(404, 'pins are not available on this node');
          const pins = await import('./pins.js');
          // read through the network (the file's blocks may sit on other devices); parity blocks are kept here
          const store = { get: (cid: string) => node.reader.get(cid), put: (cid: string, b: Uint8Array) => node.local.put(cid, b) };
          try {
            if (route === 'GET /v1/pins') return send(res, 200, { pins: await pins.listPins(options.repoPath) });
            if (route === 'POST /v1/pins/quote' || route === 'POST /v1/pins') {
              const body = await readJson(req);
              const cap = capFrom(body);
              const tier = body.tier === 'hot' ? 'hot' : body.tier === 'cold' ? 'cold' : null;
              if (!tier) throw new HttpError(400, '"tier" must be "hot" or "cold"');
              const months = Number(body.months ?? 12);
              if (route === 'POST /v1/pins/quote') {
                const q = await pins.quoteForCap(options.repoPath, store, { cap, tier, months });
                return send(res, 200, { ...q, pricePerGiBEpoch: String(q.pricePerGiBEpoch), totalTokens: String(q.totalTokens) });
              }
              const name = typeof body.name === 'string' ? body.name : '';
              if (body.replicas !== undefined && body.replicas !== 'unique' && body.replicas !== 'plain') throw new HttpError(400, '"replicas" must be "unique" or "plain"');
              const made = await pins.createPin(options.repoPath, store, { cap, tier, months, name, ...(body.replicas ? { uniqueReplicas: body.replicas === 'unique' } : {}) });
              return send(res, made.already ? 200 : 201, {
                id: made.id, already: made.already,
                quote: { ...made.quote, pricePerGiBEpoch: String(made.quote.pricePerGiBEpoch), totalTokens: String(made.quote.totalTokens) },
              });
            }
            if (route === 'POST /v1/pins/unpin') {
              const body = await readJson(req);
              if (typeof body.id !== 'string' || !/^[0-9a-f]{16}$/.test(body.id)) throw new HttpError(400, '"id" required');
              return send(res, 200, await pins.unpin(options.repoPath, body.id));
            }
          } catch (err) {
            if (err instanceof pins.PinRequestError) throw new HttpError(err.status, err.message);
            throw err;
          }
        }
        if (route === 'POST /v1/pin') {
          // Keep a block this node received from a browser: verified by CID, then stored like any other block.
          const cid = url.searchParams.get('cid') ?? '';
          if (!isCID(cid)) throw new HttpError(400, 'valid "cid" query parameter required');
          const bytes = await readBody(req, 256 * 1024 + 16);
          try { await node.local.put(cid, bytes); } catch (err) { throw new HttpError(400, err instanceof Error ? err.message : 'block does not match its CID'); }
          return send(res, 200, { ok: true, cid, size: bytes.length });
        }
        if (route === 'GET /v1/memory') {
          return send(res, 200, node.memory
            ? { on: true, model: 'Xenova/multilingual-e5-small', ...node.memory.stats, ...memoryStatsFor(node) }
            : { on: false, reason: 'memory needs this node to be a backup device: `ghostdrive backup on`' });
        }
        if (route === 'POST /v1/search') {
          if (!node.memory) throw new HttpError(503, 'memory is off on this node: run `ghostdrive backup on` and restart the daemon');
          const body = await readJson(req);
          if (typeof body.query !== 'string' || !body.query.trim()) throw new HttpError(400, '"query" required');
          const k = Math.min(50, Math.max(1, Number(body.k) || 8));
          const minScore = typeof body.minScore === 'number' ? body.minScore : 0.78;
          // `noMail`: a remote MCP connector (mcp.ts) never gets `mail` chunks back, as it never reads the inbox
          const hits = await node.memory.search(body.query.slice(0, 2000), k, minScore, body.noMail === true ? (c) => c.kind !== 'mail' : undefined);
          return send(res, 200, { hits: hits.map((h) => ({ score: Math.round(h.score * 1000) / 1000, kind: h.chunk.kind, ref: h.chunk.ref, title: h.chunk.title, text: h.chunk.text, updated: h.chunk.updated, ...(h.chunk.group ? { group: h.chunk.group } : {}) })) });
        }
        if (route === 'GET /v1/ai/status') {
          if (!options.ai) return send(res, 200, { ok: false, error: 'no model configured on this node (ghostdrive ai set …)' });
          return send(res, 200, await options.ai.status());
        }
        if (route === 'POST /v1/ai/chat') {
          if (!options.ai) throw new HttpError(503, 'no model configured on this node (ghostdrive ai set …)');
          const parsed = chatRequestSchema.safeParse(await readJson(req, MAX_CHAT_BYTES));
          if (!parsed.success) throw new HttpError(400, 'messages[] required');
          const { messages, max_tokens, temperature, json, model } = parsed.data;
          const reply = await options.ai.chat(messages, {
            ...(model !== undefined ? { model } : {}),
            ...(max_tokens !== undefined ? { maxTokens: max_tokens } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
            ...(json !== undefined ? { json } : {}),
          });
          return send(res, 200, { ok: true, ...reply });
        }
        // routes a product registers (extensions.ts), after the same token and origin checks
        for (const r of apiRegistered()) if (r.routes && await r.routes(req, res, { node, options, token, url, route })) return;
        if (route === 'GET /v1/mesh' || route === 'POST /v1/mesh/join' || route === 'POST /v1/mesh/tunnel') {
          const mesh = node.mesh;
          if (!mesh) throw new HttpError(503, 'the mesh is not running on this node');
          if (route === 'GET /v1/mesh') {
            const identity = node.meshIdentity ? await node.meshIdentity() : null;
            return send(res, 200, { peerId: node.peerId, ...meshSummary(identity), peers: mesh.peers(), tunnels: options.meshTunnels?.list() ?? [] });
          }
          if (route === 'POST /v1/mesh/tunnel') {
            // a local port on this machine that reaches a service (e.g. a model) on another of your devices
            if (!options.meshTunnels) throw new HttpError(503, 'this node cannot open tunnels');
            const body = await readJson(req);
            const name = typeof body.name === 'string' ? body.name.trim() : '';
            const remote = typeof body.remote === 'string' ? body.remote.trim() : '';
            const local = Number(body.local);
            if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new HttpError(400, 'a service name is lower-case letters, digits and dashes');
            if (!remote || remote.length > 300) throw new HttpError(400, '"remote" required: the device\'s peer id or multiaddr');
            if (!Number.isInteger(local) || local < 1024 || local > 65535) throw new HttpError(400, '"local" must be a port 1024–65535');
            try { meshTarget(remote); } catch (err) { throw new HttpError(400, err instanceof Error ? err.message : 'not a peer id or multiaddr'); }
            try {
              await options.meshTunnels.add({ name, remote, local });
            } catch (err) {
              throw new HttpError(409, err instanceof Error ? err.message : String(err));
            }
            return send(res, 200, { ok: true, name, local, url: `http://127.0.0.1:${local}` });
          }
          const body = await readJson(req);
          if (typeof body.addr !== 'string' || !body.addr.trim()) throw new HttpError(400, '"addr" required (a multiaddr or peer id)');
          try {
            const conn = await mesh.join(meshTarget(body.addr.trim()));
            return send(res, 200, { ok: true, peer: conn.remotePeer.toString() });
          } catch (err) {
            throw new HttpError(err instanceof MeshError ? 403 : 502, err instanceof Error ? err.message : String(err));
          }
        }
        if (req.method === 'GET' && url.pathname.startsWith('/v1/block/')) {
          const cid = url.pathname.slice('/v1/block/'.length);
          if (!isCID(cid)) throw new HttpError(400, 'invalid CID');
          const block = await node.reader.get(cid);
          if (!block) throw new HttpError(404, `block ${shortCID(cid)} not found locally or in the swarm`);
          res.writeHead(200, { 'Content-Type': 'application/vnd.ipld.raw', 'Content-Length': String(block.length) });
          res.end(Buffer.from(block));
          return;
        }
        throw new HttpError(404, `no route ${route}`);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : err instanceof AiUpstreamError ? err.status : 500;
        send(res, status, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
}
