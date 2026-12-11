/**
 * On-disk node repository (default ~/.ghostdrive):
 *   secret.sealed  64 random bytes — [0..32) libp2p identity seed, [32..64) vault key-ring root — sealed under a key
 *                  in the OS secret store (secretStore.ts); `secret.key` (plaintext, 0600) only where there is none
 *   api.token    random bearer token for the local HTTP API (stops other websites/processes from using it)
 *   config.json  listen addresses, API port, bootstrap peers
 *   blocks/      FsBlockstore
 *   index/       sealed vault index (one file per entry)
 */

import { mkdir, readFile, writeFile, chmod, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { VaultKV } from '@ghostdrive/protocol';
import { aiConfigSchema } from './ai.js';
import { configSchemaVersion, configShapesRegistered } from './extensions.js';
import { hasSecret, readSecret, writeSecret, type StoreKind } from './secretStore.js';

export const DEFAULT_REPO = process.env.GHOSTDRIVE_REPO ?? join(homedir(), '.ghostdrive');

/**
 * A list of multiaddrs whose tcp/udp ports, where named, are real ports (0 = ephemeral, as the tests listen).
 * Without this `init --port abc` wrote listen addresses ending /tcp/NaN (and --port 65535 a WebSocket port of
 * 65536) into config.json, and the daemon only failed on them later, with the repository already created.
 */
const addressList = z.array(z.string().refine((a) => {
  for (const m of a.matchAll(/\/(?:tcp|udp)\/([^/]+)/g)) if (!/^\d+$/.test(m[1]!) || Number(m[1]) > 65_535) return false;
  return true;
}, 'an address port must be a whole number in 0-65535'));

const coreConfigSchema = z.object({
  // TCP for nodes, WebSockets for browsers (they cannot open raw TCP).
  listen: addressList.default(['/ip4/0.0.0.0/tcp/4369', '/ip4/0.0.0.0/tcp/4370/ws']),
  apiHost: z.string().default('127.0.0.1'),
  apiPort: z.number().int().min(0).max(65535).default(5369),
  bootstrap: addressList.default([]),
  /**
   * Public addresses other peers can reach this node at, added to what libp2p detects (e.g. a relay behind a TLS
   * proxy: `/dns4/relay.example.com/tcp/443/tls/ws`). Browsers get these in their relay reservation, so the
   * addresses they advertise for WebRTC signalling are dialable. Set by `ghostdrive init --public <host>`.
   */
  announce: addressList.default([]),
  mdns: z.boolean().default(true),
  /**
   * A public relay behind a local cloudflared: WebSocket clients are counted by the
   * CF-Connecting-IP of their upgrade request when it comes from loopback (clientIp.ts). Off everywhere else.
   */
  behindCloudflared: z.boolean().default(false),
  /** Act as a backup device for the vault root in secret.key (see backup.ts). Off unless the owner turns it on. */
  backup: z.boolean().default(false),
  /**
   * A storage node that never holds the owner's vault (`ghostdrive init --storage-only`): it keeps its own random
   * vault, refuses `--restore`/`--replace` and backup, and serves blocks and mail as ciphertext only.
   */
  storageOnly: z.boolean().default(false),
  /** With backup on: keep a memory index of the vault's notes, threads and text files on this node (memory.ts). */
  memory: z.boolean().default(true),
  /** Model host for the user's devices (see ai.ts): Ollama on this machine by default. */
  ai: aiConfigSchema.prefault({}),
  /** Browser origins allowed to call the API with the token (localhost is always allowed). */
  corsOrigins: z.array(z.string()).default([]),
  /** The owner's alias claim (the at-name), answered in the identity record. */
  alias: z.string().default(''),
  /**
   * The public pulse on a relay (pulse.ts): online devices, nodes and anonymous member tickets, served over HTTP on
   * 127.0.0.1 at this port for the TLS proxy or tunnel to expose under /pulse/. 0 = off (every node but the relay).
   */
  pulsePort: z.number().int().min(0).max(65535).default(0),
  /** The one-click testnet faucet relay (faucet.ts): loopback port, the TestDriveFaucetV2 address, claims per UTC day. */
  faucetPort: z.number().int().min(0).max(65535).default(0),
  faucetAddress: z.string().default(''),
  faucetDailyCap: z.number().int().min(1).max(100_000).default(369),
  /**
   * The storage broker (storageBroker.ts): loopback port (0 = off), the Filecoin network for its cold tier, free bytes
   * per Ghost ID. The wallet key comes from GHOSTDRIVE_FILECOIN_KEY in the unit's EnvironmentFile.
   */
  storagePort: z.number().int().min(0).max(65535).default(0),
  storageNetwork: z.enum(['calibration', 'mainnet']).default('calibration'),
  storageFreeBytes: z.number().int().min(0).default(10_000_000),
  /** Until when (ms) a Ghost ID may still sign puts itself with its free bytes (older clients); 0 = no end. */
  storageLegacyUntil: z.number().int().min(0).default(0),
  /** Where bought space is paid (the storage pool on Base Sepolia); '' = buying closed. */
  storagePool: z.string().default(''),
  /**
   * The connector link for ChatGPT and Claude on the web (`ghostdrive connector on`): POST /mcp/<secret> serves the
   * same MCP tools as /v1/mcp, under the same approvals. Off by default; bumping `connectorEpoch` revokes every link.
   */
  connector: z.boolean().default(false),
  connectorEpoch: z.number().int().min(0).default(0),
  /** Local services the owner's own devices may open a mesh tunnel to: name → TCP port on 127.0.0.1 (mesh.ts). */
  meshServices: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), z.number().int().min(1).max(65535)).default({}),
  /** Tunnels this node opens to the owner's other devices: a local port per remote service (mesh.ts). */
  meshTunnels: z.array(z.object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    remote: z.string().min(1).max(500),
    local: z.number().int().min(1).max(65535),
  })).default([]),
}).loose();

/**
 * Settings a product built on the node adds (declared with `declare module`, and registered with
 * `registerConfigSchema`). Empty in the core.
 */
export interface ProductConfig {}
/** The core's settings, the product's where it registered some, and every other key of config.json untouched. */
export type NodeConfig = z.infer<typeof coreConfigSchema> & ProductConfig;

let parser: { readonly version: number; readonly schema: z.ZodType<NodeConfig> } | undefined;
/** Reads a config.json value: core keys and registered keys are checked and defaulted, any other key passes through and is kept on rewrite. */
export function parseConfig(raw: unknown): NodeConfig {
  const version = configSchemaVersion();
  if (parser?.version !== version) parser = { version, schema: z.object({ ...coreConfigSchema.shape, ...configShapesRegistered() }).loose() as unknown as z.ZodType<NodeConfig> };
  return parser.schema.parse(raw);
}

/** The addresses a public node announces: TLS WebSockets through the proxy on 443 (browsers), raw TCP for nodes. */
export function publicAnnounce(host: string, tcpPort: number): string[] {
  const h = host.trim().toLowerCase();
  // Labels of letters, digits and hyphens, a dot between them, and a top-level label of letters: a name, not an IP.
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(h)) throw new Error(`--public needs a DNS name, e.g. relay.example.com (got "${host}")`);
  return [`/dns4/${h}/tcp/443/tls/ws`, `/dns4/${h}/tcp/${tcpPort}`];
}

export interface Repo {
  readonly path: string;
  readonly config: NodeConfig;
  readonly identitySeed: Uint8Array;
  readonly vaultRoot: Uint8Array;
  readonly apiToken: string;
  /** Where the node secret is kept (secretStore.ts); 'file' means unsealed. */
  readonly secretStore: StoreKind;
}

/** config.json can hold API keys and tokens: owner-only, like the secret. */
async function writeConfig(path: string, config: NodeConfig): Promise<void> {
  await writeFile(join(path, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await chmod(join(path, 'config.json'), 0o600).catch(() => undefined);
}

export function isInitialized(path: string = DEFAULT_REPO): boolean {
  return hasSecret(path);
}

/**
 * Creates a repository. `vaultRoot` (32 bytes, e.g. from a recovery phrase) makes this node open the same vault as
 * the user's browser; without it the node gets its own random vault.
 */
export async function initRepo(path: string = DEFAULT_REPO, overrides: Partial<NodeConfig> = {}, vaultRoot?: Uint8Array): Promise<Repo> {
  if (isInitialized(path)) throw new Error(`repository already initialized at ${path}`);
  if (vaultRoot && vaultRoot.length !== 32) throw new Error('vault root must be 32 bytes');
  if (vaultRoot && overrides.storageOnly) throw new Error('a storage-only node never holds your vault: drop --restore');
  await mkdir(path, { recursive: true, mode: 0o700 });
  await mkdir(join(path, 'blocks'), { recursive: true, mode: 0o700 });
  await mkdir(join(path, 'index'), { recursive: true, mode: 0o700 });
  const secret = new Uint8Array(randomBytes(64));
  if (vaultRoot) secret.set(vaultRoot, 32);
  await writeSecret(path, secret, { storageOnly: overrides.storageOnly === true });
  secret.fill(0);
  await writeFile(join(path, 'api.token'), randomBytes(24).toString('base64url'), { mode: 0o600 });
  const config = parseConfig(overrides);
  await writeConfig(path, config);
  return openRepo(path);
}

/**
 * Points an existing node at a vault's new recovery words (after a move): only the vault root in secret.key changes.
 * The node's own key (its peer id), ports, API token and config stay, so the browser and the CLI keep reaching it.
 * What it stored under the old root stays on disk but is no longer opened.
 */
export async function replaceVaultRoot(path: string, vaultRoot: Uint8Array): Promise<void> {
  if (!isInitialized(path)) throw new Error(`no repository at ${path} — run \`ghostdrive init --restore\``);
  if (vaultRoot.length !== 32) throw new Error('vault root must be 32 bytes');
  const config = parseConfig(JSON.parse(await readFile(join(path, 'config.json'), 'utf8')) as unknown);
  if (config.storageOnly) throw new Error('this is a storage-only node: it never holds your vault');
  const { secret } = await readSecret(path);
  secret.set(vaultRoot, 32);
  await writeSecret(path, secret);
  secret.fill(0);
}

export async function openRepo(path: string = DEFAULT_REPO): Promise<Repo> {
  if (!isInitialized(path)) throw new Error(`no repository at ${path} — run \`ghostdrive init\``);
  await chmod(join(path, 'secret.key'), 0o600).catch(() => undefined);
  await chmod(join(path, 'config.json'), 0o600).catch(() => undefined);
  const raw = JSON.parse(await readFile(join(path, 'config.json'), 'utf8')) as unknown;
  const config = parseConfig(raw);
  const { secret, store } = await readSecret(path, { storageOnly: config.storageOnly });
  const repo: Repo = {
    path,
    config,
    identitySeed: secret.slice(0, 32),
    vaultRoot: secret.slice(32, 64),
    apiToken: (await readFile(join(path, 'api.token'), 'utf8')).trim(),
    secretStore: store,
  };
  secret.fill(0);
  return repo;
}

/** Updates config.json, keeping every other setting. */
export async function setConfig(path: string, patch: Partial<NodeConfig>): Promise<NodeConfig> {
  if (!isInitialized(path)) throw new Error(`no repository at ${path} — run \`ghostdrive init\``);
  const current = parseConfig(JSON.parse(await readFile(join(path, 'config.json'), 'utf8')) as unknown);
  const next = parseConfig({ ...current, ...patch });
  if (next.storageOnly && next.backup) throw new Error('a storage-only node does not keep a backup of your vault');
  await writeConfig(path, next);
  return next;
}

/** Vault index stored as one sealed JSON file per entry. */
export class FsVaultKV implements VaultKV {
  constructor(private readonly dir: string) {}
  private file(key: string): string { return join(this.dir, `${Buffer.from(key).toString('base64url')}.json`); }
  async get(key: string) {
    try { return JSON.parse(await readFile(this.file(key), 'utf8')) as { keyId: string; sealed: string }; } catch { return undefined; }
  }
  async put(key: string, value: { keyId: string; sealed: string }): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(key), JSON.stringify(value), { mode: 0o600 });
  }
  async delete(key: string): Promise<void> { await rm(this.file(key), { force: true }); }
  async values() {
    let files: string[] = [];
    try { files = await readdir(this.dir); } catch { return []; }
    const out: { keyId: string; sealed: string }[] = [];
    for (const f of files) {
      try { out.push(JSON.parse(await readFile(join(this.dir, f), 'utf8')) as { keyId: string; sealed: string }); } catch { /* skip */ }
    }
    return out;
  }
}
