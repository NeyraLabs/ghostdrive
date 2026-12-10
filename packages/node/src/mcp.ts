/**
 * Ghostdrive as a tool server for agents (Model Context Protocol, stdio): `ghostdrive mcp`.
 *
 * An agent (Claude Code, a custom agent) gets encrypted memory and files on the person's own node: remember a
 * text, add a file, read one back by capability, list and search by name, see the node's status, and send or read
 * messages between Ghost IDs. Everything goes through the daemon's local HTTP API with the repository's token;
 * sealing and opening messages uses the node's own keys, which never leave this process. Logs go to stderr only:
 * stdout is the protocol channel.
 */
import { createHmac } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { KeyRing, openMessage, sealMessage, type Envelope, type VaultEntry } from '@ghostdrive/protocol';

export interface NodeApiOptions {
  readonly baseUrl: string;
  readonly token: string;
}

/** The daemon's HTTP API, as the MCP server uses it. */
export class NodeApi {
  constructor(private readonly opts: NodeApiOptions) {}

  async call(method: string, path: string, body?: unknown, raw?: Uint8Array): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.opts.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: raw !== undefined ? Buffer.from(raw) : body !== undefined ? JSON.stringify(body) : null,
      });
    } catch {
      throw new Error('cannot reach the Ghostdrive daemon; start it with `ghostdrive daemon`');
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `HTTP ${res.status}`);
    }
    return res;
  }

  json<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.call(method, path, body).then((r) => r.json() as Promise<T>);
  }
}

export interface McpOptions {
  /** The node's keys, for sending and reading messages. Without them those tools explain what is missing. */
  readonly keys?: KeyRing;
  readonly version?: string;
  /**
   * A connector link (ChatGPT, Claude on the web): file capabilities never leave the node (a capability is the file's
   * key, so one seen through a link would open that file for good); the reply carries an opaque handle instead, which
   * only this node resolves. The inbox stays off, since opened mail would cross the link in clear.
   */
  readonly remote?: { readonly handles: Map<string, string>; readonly secret: string };
  /** Tests only: send without an approval. Nothing in the node sets it. */
  readonly sendWithoutApproval?: boolean;
  /** Extra tools a product built on the node adds; each registers its own on the server, with the helpers every core tool uses. */
  readonly tools?: ReadonlyArray<(server: McpServer, helpers: McpToolHelpers) => void>;
  /**
   * A pause switch: while it answers a sentence, every tool refuses with that sentence, whoever calls (agent token or
   * connector link); null lets the call through.
   */
  readonly paused?: () => Promise<string | null>;
  /**
   * An approval provider for outgoing messages. With it, a message to a person becomes a card the owner allows and
   * the node sends it only then. Without it the tool refuses: an agent reads untrusted text, so nothing reaches a
   * person on its word alone (`ghostdrive mcp` bridges to the daemon's /v1/mcp, where a provider may be installed).
   */
  readonly outgoing?: (action: OutgoingAction) => Promise<{ verdict: string; why: string; card?: string; result?: string }>;
  /** What the send tool says when there is no `outgoing` provider (a product may word it for its own approvals). */
  readonly noOutgoingText?: string;
}

/** An outgoing action put to the approval provider. */
export interface OutgoingAction { kind: 'message.send' | 'file.share'; title: string; to: string; detail: string; via: 'ghostdrive'; target?: string }

/** What an extra tool uses to answer like the core tools do. */
export interface McpToolHelpers {
  /** Runs `fn` behind the pause switch; an error becomes a tool error. */
  readonly guard: <T>(fn: () => Promise<T>) => Promise<T | ReturnType<typeof fail>>;
  readonly text: typeof text;
  readonly fail: typeof fail;
}

const NO_OUTGOING = 'not sent: sending messages needs an approval provider, and none is installed on this node (send it from Ghostdrive yourself)';

const MAX_TEXT_CHARS = 200_000;
const MAX_READ_CHARS = 20_000;
const MAX_BINARY_BYTES = 256 * 1024;

function slug(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'memory';
}

const text = (v: unknown): { content: { type: 'text'; text: string }[] } => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (message: string): { content: { type: 'text'; text: string }[]; isError: true } => ({ content: [{ type: 'text', text: message }], isError: true });

/**
 * Read at most `capBytes` of a response body, cancelling the rest: a large file must never be buffered whole
 * just to be truncated afterwards. `truncated` says the body held more than the cap.
 * @internal exported for tests
 */
export async function readCapped(res: Response, capBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) {
    const all = new Uint8Array(await res.arrayBuffer());
    return { bytes: all.slice(0, capBytes), truncated: all.length > capBytes };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > capBytes) {
      chunks.push(value.slice(0, capBytes - total));
      await reader.cancel().catch(() => undefined);
      const bytes = new Uint8Array(capBytes);
      let at = 0;
      for (const c of chunks) { bytes.set(c, at); at += c.length; }
      return { bytes, truncated: true };
    }
    chunks.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return { bytes, truncated: false };
}

function isTextual(mime: string, bytes: Uint8Array): boolean {
  if (/^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-ndjson|javascript))/i.test(mime)) return true;
  const head = bytes.subarray(0, 4096);
  return !head.includes(0);
}

export function createMcpServer(api: NodeApi, opts: McpOptions = {}): McpServer {
  const server = new McpServer({ name: 'ghostdrive', version: opts.version ?? '0.1.0' });
  // remote: a capability goes out as `h:<hmac>` and comes back in as itself; local agents see capabilities as before
  const out = (cap: string): string => {
    if (!opts.remote) return cap;
    const h = `h:${createHmac('sha256', opts.remote.secret).update(cap).digest('hex').slice(0, 24)}`;
    if (opts.remote.handles.size > 20_000) opts.remote.handles.clear();
    opts.remote.handles.set(h, cap);
    return h;
  };
  const inp = (capOrHandle: string): string => {
    if (!opts.remote) return capOrHandle;
    const cap = opts.remote.handles.get(capOrHandle);
    if (!cap) throw new Error('unknown file handle: list or search again to get a fresh one');
    return cap;
  };
  const hideCaps = (o: Record<string, unknown>): Record<string, unknown> => (opts.remote && typeof o.cap === 'string' ? { ...o, cap: out(o.cap) } : o);
  const guard = async <T>(fn: () => Promise<T>): Promise<T | ReturnType<typeof fail>> => {
    try {
      const why = await opts.paused?.();
      if (why) return fail(why);
      return await fn();
    } catch (err) { return fail(err instanceof Error ? err.message : String(err)); }
  };

  server.registerTool('ghostdrive_status', {
    title: 'Node status',
    description: 'The Ghostdrive node this agent stores memory on: peer id, addresses, connected peers, block exchange counters.',
    inputSchema: {},
  }, () => guard(async () => text(await api.json('GET', '/v1/status'))));

  for (const add of opts.tools ?? []) add(server, { guard, text, fail });

  server.registerTool('ghostdrive_remember', {
    title: 'Remember a text',
    description: 'Store a text as an encrypted Markdown file on this node (memory that outlives this session); when the node is the person\'s backup device it also joins their vault, seen on every device ("inVault" in the reply). Returns the read capability: keep it to read the text back, or share it with another agent so it can read exactly this.',
    inputSchema: {
      title: z.string().min(1).max(120).describe('Short title; becomes the file name'),
      text: z.string().min(1).max(MAX_TEXT_CHARS).describe('The text to keep'),
      tags: z.array(z.string().max(40)).max(20).optional().describe('Optional tags, kept in the file header'),
    },
  }, ({ title, text: body, tags }) => guard(async () => {
    const name = `memory/${slug(title)}-${Date.now().toString(36)}.md`;
    const content = `# ${title}\n${tags?.length ? `tags: ${tags.join(', ')}\n` : ''}\n${body}\n`;
    const res = await api.call('POST', `/v1/add?name=${encodeURIComponent(name)}&mime=${encodeURIComponent('text/markdown')}`, undefined, new TextEncoder().encode(content));
    return text({ name, ...hideCaps(await res.json() as Record<string, unknown>) });
  }));

  server.registerTool('ghostdrive_add', {
    title: 'Add a file',
    description: 'Store a file on this node from text or base64 bytes; when the node is the person\'s backup device it also joins their vault ("inVault" in the reply). Never replaces a file that is already there: under a taken name it is kept beside it with the source in the name ("renamed" in the reply). Returns its read capability and content id.',
    inputSchema: {
      name: z.string().min(1).max(200).describe('File name, may include folders like notes/today.md'),
      mime: z.string().max(100).optional().describe('MIME type; guessed as text/plain or application/octet-stream'),
      text: z.string().max(MAX_TEXT_CHARS).optional().describe('UTF-8 text content'),
      base64: z.string().max(2_000_000).optional().describe('Binary content, base64'),
    },
  }, ({ name, mime, text: body, base64 }) => guard(async () => {
    if (body === undefined && base64 === undefined) return fail('give "text" or "base64"');
    const bytes = body !== undefined ? new TextEncoder().encode(body) : new Uint8Array(Buffer.from(base64 ?? '', 'base64'));
    const type = mime ?? (body !== undefined ? 'text/plain' : 'application/octet-stream');
    // a file with this name is newer-version-wins in the vault and on disk (client sync), and no card was shown for this
    // write: it never takes the name of a file that is already there, it gets a marked name next to it
    // the node decides the name against everything there (its index and the vault's files:v1, as clients place names)
    const by = opts.remote ? 'connector' : 'agent';
    const res = await api.call('POST', `/v1/add?name=${encodeURIComponent(name)}&mime=${encodeURIComponent(type)}&keep=new&by=${by}`, undefined, bytes);
    const out = await res.json() as Record<string, unknown> & { name?: string; renamed?: boolean };
    const put = typeof out.name === 'string' ? out.name : name;
    return text({ ...hideCaps(out), name: put, ...(out.renamed ? { renamed: true, requestedName: name, note: `A file called “${name}” already exists, so this one was kept beside it and the original is untouched.` } : {}), source: by === 'agent' ? 'an agent (agent token)' : 'a connector link' });
  }));

  server.registerTool('ghostdrive_read', {
    title: 'Read a file',
    description: 'Read a file back by its read capability (text files as text, up to maxChars; small binaries as base64).',
    inputSchema: {
      cap: z.string().min(10).describe('The read capability from remember, add or list'),
      maxChars: z.number().int().min(100).max(MAX_TEXT_CHARS).optional().describe(`Characters of text to return (default ${MAX_READ_CHARS})`),
    },
  }, ({ cap, maxChars }) => guard(async () => {
    const res = await api.call('POST', '/v1/cat', { cap: inp(cap) });
    const mime = res.headers.get('content-type') ?? 'application/octet-stream';
    const limit = maxChars ?? MAX_READ_CHARS;
    // never buffer the whole file to truncate it afterwards: cap the download at what the reply can hold
    // (limit characters are at most 4 bytes each in UTF-8; a binary reply holds at most MAX_BINARY_BYTES)
    const declared = Number(res.headers.get('content-length'));
    const { bytes, truncated } = await readCapped(res, Math.max(MAX_BINARY_BYTES, limit * 4));
    if (isTextual(mime, bytes)) {
      const full = new TextDecoder().decode(bytes);
      if (full.length > limit) return text(`${full.slice(0, limit)}\n\n[truncated: ${truncated ? `more than ${limit}` : full.length} characters in all]`);
      return text(truncated ? `${full}\n\n[truncated]` : full);
    }
    if (truncated || bytes.length > MAX_BINARY_BYTES) {
      const size = truncated && declared > bytes.length ? declared : bytes.length;
      return text({ mime, size, note: 'binary file larger than 256 KB; use `ghostdrive get <cap>` on the node to fetch it' });
    }
    return text({ mime, size: bytes.length, base64: Buffer.from(bytes).toString('base64') });
  }));

  server.registerTool('ghostdrive_list', {
    title: 'List files',
    description: 'Files stored on this node (with backup on: everything added here, in the vault too), newest first, with their read capabilities. "query" filters by name (case-insensitive substring).',
    inputSchema: {
      query: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Default 50'),
    },
  }, ({ query, limit }) => guard(async () => {
    const all = await api.json<VaultEntry[]>('GET', '/v1/ls');
    const q = (query ?? '').trim().toLowerCase();
    const rows = all.filter((e) => !q || e.name.toLowerCase().includes(q)).sort((a, b) => b.created - a.created).slice(0, limit ?? 50)
      .map((e) => ({ name: e.name, cap: out(e.capString), cid: e.cid, mime: e.mime, size: e.size, created: new Date(e.created).toISOString() }));
    return text({ count: rows.length, total: all.length, files: rows });
  }));

  server.registerTool('ghostdrive_search', {
    title: 'Search memory',
    description: 'Semantic search over the person\'s notes, chat threads and text files (the vault\'s memory index on this node). Returns passages with scores and where they came from. Needs the node to be a backup device with memory on.',
    inputSchema: {
      query: z.string().min(1).max(2000),
      k: z.number().int().min(1).max(50).optional().describe('How many passages (default 8)'),
    },
  }, ({ query, k }) => guard(async () => text(await api.json('POST', '/v1/search', { query, ...(k ? { k } : {}), ...(opts.remote ? { noMail: true } : {}) }))));

  server.registerTool('ghostdrive_stat', {
    title: 'File details',
    description: 'Name, type, size and block count of a file, from its capability, without reading it.',
    inputSchema: { cap: z.string().min(10) },
  }, ({ cap }) => guard(async () => text(await api.json('POST', '/v1/stat', { cap: inp(cap) }))));

  server.registerTool('ghostdrive_identity', {
    title: 'Who this node is',
    description: 'The Ghost ID (the owner\'s address on the network) and mailbox key this node receives for.',
    inputSchema: {},
  }, () => guard(async () => text(await api.json('GET', '/v1/identity'))));

  server.registerTool('ghostdrive_send', {
    title: 'Send a message',
    description: 'Seal a text to another Ghost ID with this node\'s keys and deliver it (queued with retries while they are offline). Only with the owner\'s go-ahead: it reaches a real person. Sharing a file (a "cap", or a capability or share link in the text) asks the owner every time.',
    inputSchema: {
      to: z.string().min(20).max(64).describe('The recipient\'s Ghost ID'),
      text: z.string().min(1).max(60_000),
      boxKey: z.string().optional().describe('Their mailbox key, when the network lookup cannot find it'),
      cap: z.string().optional().describe('A read capability of a file in this vault to share with the message'),
    },
  }, ({ to, text: body, boxKey, cap: given }) => guard(async () => {
    const cap = given ? inp(given) : undefined;
    if (opts.outgoing) {
      // a capability is the file's key for good: sending one is its own kind, which no "always allow" covers
      const kind = cap ? 'file.share' : 'message.send';
      const r = await opts.outgoing({ kind, title: `${cap ? 'Share a file with' : 'Message to'} ${to.slice(0, 8)}…: ${body.replace(/\s+/g, ' ').slice(0, 80)}`, to, detail: body, via: 'ghostdrive', ...(cap ? { target: `cap:${cap}` } : {}) });
      if (r.verdict === 'deny') return fail(`not sent: ${r.why}`);
      if (r.verdict === 'ask') return text(`Waiting for the owner: card ${r.card ?? ''} in the owner's client (${r.why}). The node sends it once they allow it.`);
      return text(r.result ?? 'sent');
    }
    if (!opts.sendWithoutApproval) return fail(opts.noOutgoingText ?? NO_OUTGOING);
    if (!opts.keys) return fail('this MCP server has no vault keys (run it with `ghostdrive mcp` on the node)');
    const [identity, mailbox] = await Promise.all([opts.keys.identity(), opts.keys.mailbox()]);
    let key = boxKey;
    if (!key) {
      const found = await api.json<{ record?: { boxKey: string } }>('POST', '/v1/lookup', { ghostId: to }).catch(() => null);
      key = found?.record?.boxKey;
      if (!key) return fail('nobody is receiving for that Ghost ID right now; pass their mailbox key as "boxKey"');
    }
    const env = await sealMessage(identity, mailbox, { ghostId: to, boxKey: key }, { text: body, at: Date.now(), ...(cap ? { cap } : {}) });
    return text(await api.json('POST', '/v1/send', { envelope: env, at: Date.now() }));
  }));

  server.registerTool('ghostdrive_inbox', {
    title: 'Read messages',
    description: 'Messages received for this node\'s Ghost ID, opened with its keys. Pass "remove" ids to delete the ones you have handled.',
    inputSchema: { remove: z.array(z.string().max(80)).max(100).optional() },
  }, ({ remove }) => guard(async () => {
    if (opts.remote) return fail('the inbox is not read through a connector link: opened mail would cross it in clear. Read it in a local client.');
    if (!opts.keys) return fail('this MCP server has no vault keys (run it with `ghostdrive mcp` on the node)');
    for (const id of remove ?? []) await api.call('DELETE', `/v1/inbox/${encodeURIComponent(id)}`).catch(() => undefined);
    const [identity, mailbox] = await Promise.all([opts.keys.identity(), opts.keys.mailbox()]);
    const items = await api.json<{ id: string; envelope: Envelope; receivedAt?: number }[]>('GET', '/v1/inbox');
    const out = [];
    for (const it of items) {
      try {
        const opened = await openMessage(it.envelope, { ghostId: identity.ghostId, mailbox });
        out.push({ id: it.id, from: it.envelope.from, ...opened.body, receivedAt: it.receivedAt });
      } catch {
        out.push({ id: it.id, from: it.envelope.from, error: 'could not open' });
      }
    }
    return text({ count: out.length, messages: out });
  }));

  return server;
}
