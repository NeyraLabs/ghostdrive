/**
 * What the node's core offers to code that adds to it. The direction is one way: product files import core files and
 * register what they add here; no core file imports a product file. A build that includes an extension entry loads it
 * before the CLI parses its arguments; a tree without it runs with the core commands, routes and daemon
 * steps only.
 *
 * Every registration carries a `name`; a second registration under the same name is ignored, so loading the product
 * entry twice changes nothing.
 */
import type { Command } from 'commander';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiOptions } from './api.js';
import type { BackupMirror } from './backup.js';
import type { GhostNode, GhostNodeOptions } from './host.js';
import type { GroupSource } from './memory.js';
import type { Repo } from './repo.js';
import type { SourceDoc } from '@ghostdrive/protocol';
import type { ZodType } from 'zod';

interface Named { readonly name: string }

function addOnce<T extends Named>(list: T[], item: T): void {
  if (!list.some((x) => x.name === item.name)) list.push(item);
}

// ── CLI commands ────────────────────────────────────────────────────────────────────────────────────────────────
//
// The product entry is loaded before the arguments are parsed but after cli.ts has built its own commands (a CommonJS
// bundle cannot hold a top-level await), so core marks each place where product commands stood with `cliPoint`, and
// `applyCliPoints` then registers them and moves them to that place. Commander prints help in the order of its
// `commands` list, so the list is the one the file had before the cut.

/** The places in cli.ts where product commands register, named for what precedes them. */
export type CliPoint =
  | 'after-behind-cloudflared' | 'after-pulse' | 'after-faucet' // top level (the program)
  | 'ai-after-set'                                              // the `ai` command
  | 'after-ai' | 'after-mesh';                                  // top level (the program)

/** What the product commands use from the CLI's own scope. */
export interface CliContext {
  /** The repository path given by `--repo` (or the default). */
  readonly repoPath: () => string;
  /** A request to the running daemon's local API, after the node proved it holds the token. */
  readonly api: (repo: Repo, method: string, path: string, body?: unknown, raw?: Uint8Array, extra?: Record<string, string>) => Promise<Response>;
  /** Prints a string as is and anything else as indented JSON. */
  readonly print: (v: unknown) => void;
}

export interface CliRegistration extends Named {
  readonly at: CliPoint;
  /** Adds commands to `parent`: the program, or for `ai-after-set` the `ai` command. */
  readonly register: (parent: Command, ctx: CliContext) => void;
}

const cliRegistrations: CliRegistration[] = [];
export function registerCli(reg: CliRegistration): void { addOnce(cliRegistrations, reg); }
export function cliRegistrationsAt(at: CliPoint): readonly CliRegistration[] { return cliRegistrations.filter((r) => r.at === at); }

interface CliMark { readonly at: CliPoint; readonly parent: Command; readonly index: number; readonly ctx: CliContext }
const cliMarks: CliMark[] = [];

/** Marks, in cli.ts, the place in `parent`'s command list where the product commands of `at` belong. */
export function cliPoint(at: CliPoint, parent: Command, ctx: CliContext): void {
  cliMarks.push({ at, parent, index: parent.commands.length, ctx });
}

/** Registers the product commands and moves each group to its mark. Later marks first, so earlier indexes stay valid. */
export function applyCliPoints(): void {
  for (const m of [...cliMarks].reverse()) {
    const list = m.parent.commands as Command[];
    const before = list.length;
    for (const r of cliRegistrationsAt(m.at)) r.register(m.parent, m.ctx);
    const added = list.splice(before);
    list.splice(m.index, 0, ...added);
  }
  cliMarks.length = 0;
}

// ── Daemon steps ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The places in the `daemon` action where product steps run, in this order, named for what precedes them:
 * `backup-mail` and `backup-services` only on a backup device (inside `if (repo.config.backup)`, around the memory
 * index), `after-peer-events` once the API listens and the peer events print, `services` after the pulse, `late-services`
 * after the faucet and the storage broker.
 */
export type DaemonPoint = 'backup-mail' | 'backup-services' | 'after-peer-events' | 'services' | 'late-services';

export interface DaemonContext {
  readonly repo: Repo;
  readonly node: GhostNode;
  readonly print: (v: unknown) => void;
  /** Set at the two backup points. */
  readonly backup?: BackupMirror;
}

/** Returned by a hook to stop what it started, at the place in the shutdown where the hook's point sits. */
export type DaemonStop = () => Promise<void> | void;

export interface DaemonHook extends Named {
  readonly at: DaemonPoint;
  readonly run: (ctx: DaemonContext) => Promise<DaemonStop | void>;
}

const daemonHooks: DaemonHook[] = [];
export function registerDaemonHook(hook: DaemonHook): void { addOnce(daemonHooks, hook); }
export function daemonHooksAt(at: DaemonPoint): readonly DaemonHook[] { return daemonHooks.filter((h) => h.at === at); }
/** Runs the hooks of `at` in registration order; returns what they asked to be stopped, in the same order. */
export async function runDaemonHooks(at: DaemonPoint, ctx: DaemonContext): Promise<DaemonStop[]> {
  const stops: DaemonStop[] = [];
  for (const h of daemonHooksAt(at)) {
    const stop = await h.run(ctx);
    if (stop) stops.push(stop);
  }
  return stops;
}

/**
 * Stops the backup device's own pieces at daemon shutdown: the memory index first (its stop waits for a
 * pass in flight and persists the sealed snapshot, and a pass reads the backup's documents), then the
 * backup mirror's sync. Either failing must not skip the other, or the node stop after them, so this
 * never rejects.
 */
export async function stopDaemonBackup(
  memory: { stop(): Promise<void> } | null,
  backup: { stop(): Promise<void> } | null,
): Promise<void> {
  await memory?.stop().catch(() => undefined);
  await backup?.stop().catch(() => undefined);
}

// ── Local API ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface ApiContext {
  readonly node: GhostNode;
  readonly options: ApiOptions;
  readonly token: string;
}
/** After the token and origin checks: the parsed URL and the `<METHOD> <path>` key core routes match on. */
export interface ApiRouteContext extends ApiContext {
  readonly url: URL;
  readonly route: string;
}
/** Returns true when it answered the request; throws `HttpError` (api.ts) to answer with an error. */
export type ApiHandler<C> = (req: IncomingMessage, res: ServerResponse, ctx: C) => Promise<boolean>;

export interface ApiRegistration extends Named {
  /** Runs where the routes that need no token run (static files, a product's public card), before the token check. */
  readonly preAuth?: ApiHandler<ApiContext>;
  /** Runs after the same token and origin checks as the core routes. */
  readonly routes?: ApiHandler<ApiRouteContext>;
}

const apiRegistrations: ApiRegistration[] = [];
export function registerApi(reg: ApiRegistration): void { addOnce(apiRegistrations, reg); }
export function apiRegistered(): readonly ApiRegistration[] { return apiRegistrations; }

/** Options a product adds to the MCP server; api.ts reads them as part of McpOptions. Kept opaque here so that importing the registry
 * (host.ts does) never pulls mcp.ts and the MCP SDK into a program that only wants the node's types. */
export type McpExtra = Readonly<Record<string, unknown>>;

/** What a product adds to the node's own MCP server (approvals for outgoing messages, extra tools), per request. */
export interface McpProvider extends Named {
  readonly options: (node: GhostNode, request: { readonly remote: boolean }) => McpExtra;
}
const mcpProviders: McpProvider[] = [];
export function registerMcpProvider(p: McpProvider): void { addOnce(mcpProviders, p); }
export function mcpOptionsFor(node: GhostNode, request: { readonly remote: boolean }): McpExtra {
  return Object.assign({}, ...mcpProviders.map((p) => p.options(node, request))) as McpExtra;
}

/** Extra fields on `GET /v1/memory` (a product source reports its own counters). */
export interface MemoryStatsProvider extends Named {
  readonly stats: (node: GhostNode) => Record<string, unknown>;
}
const memoryStatsProviders: MemoryStatsProvider[] = [];
export function registerMemoryStats(p: MemoryStatsProvider): void { addOnce(memoryStatsProviders, p); }
export function memoryStatsFor(node: GhostNode): Record<string, unknown> {
  return Object.assign({}, ...memoryStatsProviders.map((p) => p.stats(node))) as Record<string, unknown>;
}

// ── Memory sources ──────────────────────────────────────────────────────────────────────────────────────────────

/** Sources the memory index reads besides notes, threads and files: shared groups and other sources an extension adds. */
export interface MemorySourceProvider extends Named {
  readonly groups?: (node: GhostNode) => readonly GroupSource[];
  readonly extra?: (node: GhostNode) => Promise<readonly SourceDoc[]>;
}
const memorySourceProviders: MemorySourceProvider[] = [];
export function registerMemorySources(p: MemorySourceProvider): void { addOnce(memorySourceProviders, p); }
export function memoryGroupsOf(node: GhostNode): readonly GroupSource[] {
  return memorySourceProviders.flatMap((p) => p.groups?.(node) ?? []);
}
export async function memoryExtraSourcesOf(node: GhostNode): Promise<readonly SourceDoc[]> {
  return (await Promise.all(memorySourceProviders.map((p) => p.extra?.(node) ?? []))).flat();
}

// ── Rendezvous keys ─────────────────────────────────────────────────────────────────────────────────────────────

/** Verdict of a key policy's check: the owner and time to file the entry under, or a refusal. */
export type KeyVerdict = { readonly ok: true; readonly owner?: string; readonly at?: number } | { readonly ok: false };

/**
 * A namespace of rendezvous keys with a content rule: `parse` says whether a key is one of its keys, `maxBlobChars` is
 * the largest blob such a key takes, `check` looks inside the blob (and may name its owner, who then holds one slot
 * per key). The server counts a refusal by `check` under the policy's `name`.
 */
export interface KeyPolicy extends Named {
  readonly parse: (key: string) => boolean;
  readonly maxBlobChars: number;
  readonly check: (key: string, blob: string, now: number) => Promise<KeyVerdict>;
}
const keyPolicies: KeyPolicy[] = [];
export function registerKeyPolicy(p: KeyPolicy): void { addOnce(keyPolicies, p); }
export function keyPolicyFor(key: string): KeyPolicy | undefined { return keyPolicies.find((p) => p.parse(key)); }

// ── Host start ──────────────────────────────────────────────────────────────────────────────────────────────────

/** What `GhostNode.create` offers a start hook: the finished node and the options it was built with. */
export interface HostStartContext {
  readonly node: GhostNode;
  readonly options: GhostNodeOptions;
}
export interface HostStart extends Named {
  /** Runs after libp2p started and the node exists; may return what to stop with the node. */
  readonly run: (ctx: HostStartContext) => Promise<DaemonStop | void>;
}
const hostStarts: HostStart[] = [];
export function registerHostStart(h: HostStart): void { addOnce(hostStarts, h); }
export function hostStartsRegistered(): readonly HostStart[] { return hostStarts; }

/** Options a product adds to the local API server when the daemon starts it (the directory of mirrored static files). */
export interface ApiOptionsProvider extends Named {
  readonly options: (repo: Repo) => Partial<ApiOptions>;
}
const apiOptionsProviders: ApiOptionsProvider[] = [];
export function registerApiOptions(p: ApiOptionsProvider): void { addOnce(apiOptionsProviders, p); }
export function apiOptionsFor(repo: Repo): Partial<ApiOptions> {
  return Object.assign({}, ...apiOptionsProviders.map((p) => p.options(repo))) as Partial<ApiOptions>;
}

/** Options a product adds to the node `GhostNode.fromRepo` builds, read from its own config keys. */
export interface HostOptionsProvider extends Named {
  readonly options: (repo: Repo) => Partial<GhostNodeOptions>;
}
const hostOptionsProviders: HostOptionsProvider[] = [];
export function registerHostOptions(p: HostOptionsProvider): void { addOnce(hostOptionsProviders, p); }
export function hostOptionsFor(repo: Repo): Partial<GhostNodeOptions> {
  return Object.assign({}, ...hostOptionsProviders.map((p) => p.options(repo))) as Partial<GhostNodeOptions>;
}

// ── Config keys ─────────────────────────────────────────────────────────────────────────────────────────────────

/** zod types of the keys a product adds to config.json; the core's schema knows its own keys only. */
const configShapes = new Map<string, Readonly<Record<string, ZodType>>>();
/** Registers keys for config.json with their validation and defaults; the product also augments `ProductConfig` (repo.ts) for their types. */
export function registerConfigSchema(name: string, shape: Readonly<Record<string, ZodType>>): void {
  if (!configShapes.has(name)) configShapes.set(name, shape);
}
export function configShapesRegistered(): Record<string, ZodType> {
  return Object.assign({}, ...configShapes.values()) as Record<string, ZodType>;
}
/** Changes when a registration is added, so repo.ts rebuilds its parser. */
export function configSchemaVersion(): number { return configShapes.size; }

// ── The product entry ───────────────────────────────────────────────────────────────────────────────────────────

let productLoaded = false;
/** Called by the extension entry when it has run: the bundle imports it statically, so the guarded load has nothing to do. */
export function markProductLoaded(): void { productLoaded = true; }
export function isProductLoaded(): boolean { return productLoaded; }
