#!/usr/bin/env node
/**
 * ghostdrive — command-line interface for a local Ghostdrive node.
 *   ghostdrive init                    create ~/.ghostdrive (identity, vault key, API token)
 *   ghostdrive init --restore          same, but read a 24-word recovery phrase from stdin (your browser vault)
 *   ghostdrive phrase                  print the recovery phrase of this node's vault
 *   ghostdrive backup on|off           act as an always-on backup device for that vault
 *   ghostdrive init --public <host>    same, as a public relay and bootstrap node (behind a TLS proxy)
 *   ghostdrive daemon                  run the node (P2P + local API)
 *   ghostdrive addr                    this node's addresses with its peer id (the bootstrap address)
 *   ghostdrive check <multiaddr>       dial a node and report what it offers (relay, DHT, blocks)
 *   ghostdrive add <file>              encrypt + store a file, print its read capability
 *   ghostdrive get <cap> [-o out]      fetch (local or swarm), verify, decrypt
 *   ghostdrive store <cap>             keep a file with k+m independent providers (erasure-coded deals, kept by the daemon)
 *   ghostdrive stores | release <id>   stored files and their deals; free the local copy once every shard is proven
 *   ghostdrive ls | stat <cap> | verify <cap> | import <cap> | peers | connect <multiaddr> | status | audit
 */

import { Command } from 'commander';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { leaveRetryMark, retryProblem, takeRetryMark } from './retryMark.js';
import { DEFAULT_REPO, initRepo, openRepo, publicAnnounce, replaceVaultRoot, setConfig, type Repo } from './repo.js';
import { GhostNode } from './host.js';
import { createApiServer } from './api.js';
import { KeyRing, PUBLIC_RELAYS, aliasError, localNodeTarget, nodeBindHost, normalizeAlias, proveLoopbackNode, sealMessage } from '@ghostdrive/protocol';
import { BackupMirror } from './backup.js';
import { RendezvousClient, decodeBlob } from '@ghostdrive/swarm';
import { loadProductEntry } from './entryLoader.js';
import { apiOptionsFor, applyCliPoints, cliPoint, memoryExtraSourcesOf, memoryGroupsOf, runDaemonHooks, type CliContext, type DaemonStop } from './extensions.js';
import type { ErasureLayout } from '@ghostdrive/protocol';
import { AiUpstream } from './ai.js';

const program = new Command();
program.name('ghostdrive').description('Ghostdrive node — encrypted, peer-to-peer, IPFS-compatible storage · ghostdrive.com · DRIVE 369 DAO').version('0.1.0')
  .option('-r, --repo <path>', 'repository path', DEFAULT_REPO);

const repoPath = (): string => (program.opts<{ repo: string }>().repo);

/** Base URLs whose listener proved it holds this repository's token, for this command's run (nodeProofAt in api.ts). */
const provedApi = new Set<string>();

/** Where this repository's daemon listens, as the one address its proof names (protocol `localNodeTarget`). */
const apiTarget = (repo: Repo): { readonly base: string; readonly address: string } => localNodeTarget(repo.config.apiHost, repo.config.apiPort);

/**
 * Does the listener at `target` know `token` on exactly that address? Asked with a nonce before the token is sent,
 * because another account or a sandboxed app could hold the fixed port while the daemon is down, or sit on another
 * loopback address and relay the nonce.
 */
async function proveApi(target: { readonly base: string; readonly address: string }, token: string, cache = true): Promise<'ok' | 'down' | 'foreign'> {
  if (cache && provedApi.has(target.base)) return 'ok';
  const proof = await proveLoopbackNode(target, token);
  if (proof === 'down') return 'down';
  if (proof === 'mismatch') return 'foreign';
  provedApi.add(target.base);
  return 'ok';
}

async function api(repo: Repo, method: string, path: string, body?: unknown, raw?: Uint8Array, extra: Record<string, string> = {}): Promise<Response> {
  const target = apiTarget(repo);
  const base = target.base;
  const proof = await proveApi(target, repo.apiToken);
  if (proof === 'down') throw new Error('cannot reach the daemon — start it with `ghostdrive daemon`');
  if (proof === 'foreign') {
    throw new Error(`the program on ${target.address} is not this repository's daemon (it did not prove it holds the token), so the token was not sent — start the daemon with \`ghostdrive daemon\`, or check what holds the port`);
  }
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${repo.apiToken}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
      body: raw !== undefined ? Buffer.from(raw) : body !== undefined ? JSON.stringify(body) : null,
    });
  } catch {
    throw new Error('cannot reach the daemon — start it with `ghostdrive daemon`');
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `HTTP ${res.status}`);
  }
  return res;
}

const print = (v: unknown): void => { console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2)); };

/** What extension commands use from this file. */
const cliCtx: CliContext = { repoPath, api, print };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

program.command('init').description('create a new node repository')
  .option('--port <n>', 'P2P TCP port; WebSockets (browsers) listen on the next port, n+1', '4369')
  .option('--api-port <n>', 'local API port', '5369')
  .option('--restore', 'read a 24-word recovery phrase from stdin and open that vault (e.g. the one in your browser)')
  .option('--replace', 'with --restore on an existing node: switch it to new recovery words (after a re-key); keeps its peer id, ports and token')
  .option('--public <host>', 'a public relay and bootstrap node at this DNS name: announce wss on 443 (behind a TLS proxy), no mDNS')
  .option('--storage-only', 'a storage node that never holds your vault (servers, backup machines): blocks and mail as ciphertext only')
  .action(async (o: { port: string; apiPort: string; restore?: boolean; replace?: boolean; public?: string; storageOnly?: boolean }) => {
    const port = Number(o.port);
    let root: Uint8Array | undefined;
    if (o.replace && !o.restore) throw new Error('--replace goes with --restore');
    if (o.storageOnly && o.restore) throw new Error('--storage-only never holds your vault: drop --restore');
    if (o.restore) {
      const { phraseToRoot } = await import('@ghostdrive/protocol');
      if (process.stdin.isTTY) console.error('Type or paste your 24-word recovery phrase, then press Ctrl-D:');
      root = phraseToRoot(await readStdin());
    }
    if (o.replace && root) {
      const existing = await openRepo(repoPath());
      const running = await api(existing, 'GET', '/v1/status').then(() => true, () => false);
      if (running) { root.fill(0); throw new Error('stop the daemon first (it holds the old words in memory), then run this again'); }
      const { KeyRing } = await import('@ghostdrive/protocol');
      const keyId = (await KeyRing.fromRootMaterial(root)).keyId;
      await replaceVaultRoot(existing.path, root);
      root.fill(0);
      print(`${existing.path} now opens the vault with the new words (key ${keyId}); start it with \`ghostdrive daemon\`. What it held under the old words stays on disk, unopened.`);
      return;
    }
    const announce = o.public ? publicAnnounce(o.public, port) : [];
    const repo = await initRepo(repoPath(), {
      listen: [`/ip4/0.0.0.0/tcp/${port}`, `/ip4/0.0.0.0/tcp/${port + 1}/ws`], apiPort: Number(o.apiPort),
      // A private node starts from the public relays; a public relay is its own bootstrap.
      ...(o.public ? { announce, mdns: false } : { bootstrap: [...PUBLIC_RELAYS] }),
      ...(o.storageOnly ? { storageOnly: true } : {}),
    }, root);
    root?.fill(0);
    const kept = repo.secretStore === 'keychain' ? 'sealed with the macOS keychain' : repo.secretStore === 'libsecret' ? 'sealed with the Secret Service'
      : repo.secretStore === 'env' ? 'sealed with GHOSTDRIVE_NODE_KEK' : `in ${repo.path}/secret.key, unsealed (no keychain here)`;
    print(`initialized ${repo.path}${o.restore ? ' with your vault' : o.storageOnly ? ' as a storage-only node' : ''}\nports: p2p tcp ${port}, websockets ${port + 1}, api ${o.apiPort}\nthe node key is ${kept}${o.restore ? '; your 24 words remain the way back' : ''}`);
    if (o.restore) print('run `ghostdrive backup on` to keep a copy of everything for your other devices');
    if (o.public) {
      print(`public node at ${o.public}: announces ${announce.join(' and ')}; mDNS off`);
      print('put a TLS proxy on 443 in front of 127.0.0.1:' + (port + 1) + ', then run `ghostdrive addr` for the bootstrap address');
    }
  });

program.command('join').description('one step: make this machine a node of your vault (reads your 24 words from stdin, keeps a backup for your other devices)')
  .option('--port <n>', 'P2P TCP port; WebSockets listen on the next port, n+1', '4369')
  .option('--api-port <n>', 'local API port', '5369')
  .option('--no-backup', 'join without keeping a copy of the vault for your other devices')
  .action(async (o: { port: string; apiPort: string; backup: boolean }) => {
    const path = repoPath();
    const { isInitialized } = await import('./repo.js');
    if (isInitialized(path)) throw new Error(`${path} is already a node: use \`ghostdrive init --restore --replace\` to point it at other words`);
    const { phraseToRoot, KeyRing } = await import('@ghostdrive/protocol');
    if (process.stdin.isTTY) console.error('Type or paste your 24-word recovery phrase, then press Ctrl-D:');
    const root = phraseToRoot(await readStdin());
    const port = Number(o.port);
    const keyId = (await KeyRing.fromRootMaterial(root)).keyId;
    const repo = await initRepo(path, {
      listen: [`/ip4/0.0.0.0/tcp/${port}`, `/ip4/0.0.0.0/tcp/${port + 1}/ws`], apiPort: Number(o.apiPort),
      bootstrap: [...PUBLIC_RELAYS], backup: o.backup,
    }, root);
    root.fill(0);
    print(`joined vault ${keyId} at ${repo.path}${o.backup ? ' as a backup device' : ''}; start it with \`ghostdrive daemon\` (or install it as a service)`);
    print('your other devices list it among the devices of the vault once it is online; revoke it there if this machine is ever lost');
  });

program.command('addr').description("this node's dialable addresses with its peer id: paste one into a client's bootstrap list or `ghostdrive check`")
  .action(async () => {
    const repo = await openRepo(repoPath());
    const { generateKeyPairFromSeed } = await import('@libp2p/crypto/keys');
    const { peerIdFromPrivateKey } = await import('@libp2p/peer-id');
    const id = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', repo.identitySeed)).toString();
    const base = repo.config.announce.length > 0 ? repo.config.announce : repo.config.listen;
    for (const a of base) print(`${a}/p2p/${id}`);
    if (repo.config.announce.length === 0) console.error('(listen addresses: set `announce` in config.json, or `init --public <host>`, for addresses other machines can use)');
  });

program.command('check <multiaddr>').description('dial a node from here and report whether browsers can use it as a relay and bootstrap peer (no repository needed)')
  .option('--timeout <ms>', 'give up after this many milliseconds', '15000')
  .action(async (addr: string, o: { timeout: string }) => {
    const { probePeer, formatProbe } = await import('./probe.js');
    const report = await probePeer(addr, { timeoutMs: Number(o.timeout) });
    print(formatProbe(report));
    if (!report.ok) process.exitCode = 1;
  });

program.command('phrase').description("print this node's vault recovery phrase (anyone with it can read the vault)")
  .action(async () => {
    const { rootToPhrase } = await import('@ghostdrive/protocol');
    const repo = await openRepo(repoPath());
    print(rootToPhrase(repo.vaultRoot));
  });

program.command('backup <state>').description('on: act as a backup device for this vault; off: stop')
  .action(async (state: string) => {
    if (state !== 'on' && state !== 'off') throw new Error('use `ghostdrive backup on` or `ghostdrive backup off`');
    const { setConfig } = await import('./repo.js');
    // setConfig refuses backup on a storage-only node
    await setConfig(repoPath(), { backup: state === 'on' });
    print(`backup ${state}; restart the daemon to apply`);
  });

program.command('behind-cloudflared').argument('<on|off>', 'on for a public relay that cloudflared reaches on 127.0.0.1')
  .description('on a public relay behind a Cloudflare tunnel: count WebSocket clients by CF-Connecting-IP (trusted only from loopback) for the per-IP and subnet limits')
  .action(async (state: string) => {
    if (state !== 'on' && state !== 'off') throw new Error('give on or off');
    const repo = await openRepo(repoPath());
    await setConfig(repo.path, { behindCloudflared: state === 'on' });
    print(`behind-cloudflared ${state}; restart the daemon to apply`);
  });

cliPoint('after-behind-cloudflared', program, cliCtx);

program.command('pulse').argument('<port|off>', 'a loopback port for the pulse (e.g. 4371), or off')
  .description('on a public relay: serve the network pulse (online devices, nodes, anonymous member count) on 127.0.0.1 for the tunnel to expose at /pulse/')
  .action(async (arg: string) => {
    const repo = await openRepo(repoPath());
    const port = arg === 'off' ? 0 : Number(arg);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('give a port (e.g. 4371) or off');
    await setConfig(repo.path, { pulsePort: port });
    print(port ? `pulse on 127.0.0.1:${port}; route https://<relay>/pulse/ to it in the tunnel, then restart the daemon` : 'pulse off; restart the daemon');
  });

cliPoint('after-pulse', program, cliCtx);

program.command('faucet').argument('<port|off>', 'a loopback port for the one-click testnet faucet relay (e.g. 4374), or off')
  .description('on a public relay: submit signed test-DRIVE claims for wallets and pay their gas on Base Sepolia, on 127.0.0.1, for the tunnel to expose at /faucet/; the relayer key is read from GHOSTDRIVE_FAUCET_KEY')
  .option('--address <faucet>', 'the TestDriveFaucetV2 address on Base Sepolia')
  .option('--daily-cap <n>', 'claims per UTC day across everyone (default 369)')
  .action(async (arg: string, o: { address?: string; dailyCap?: string }) => {
    const repo = await openRepo(repoPath());
    const port = arg === 'off' ? 0 : Number(arg);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('give a port (e.g. 4374) or off');
    const address = (o.address ?? repo.config.faucetAddress).trim();
    if (port && !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('give --address <the TestDriveFaucetV2 address>');
    const cap = o.dailyCap === undefined ? repo.config.faucetDailyCap : Number(o.dailyCap);
    if (!Number.isInteger(cap) || cap < 1) throw new Error('--daily-cap is a whole number of claims');
    await setConfig(repo.path, { faucetPort: port, faucetAddress: address, faucetDailyCap: cap });
    print(port ? `faucet on 127.0.0.1:${port} for ${address}, ${cap} claims a day; route https://<relay>/faucet/ to it in the tunnel, then restart the daemon` : 'faucet off; restart the daemon');
  });

cliPoint('after-faucet', program, cliCtx);

program.command('storage-broker').argument('<port|off>', 'a loopback port for the storage broker (e.g. 4376), or off')
  .description('on an operator server: keep sealed blocks for Ghost IDs without a node (hot cache on this disk, two copies on Filecoin), on 127.0.0.1, for the tunnel to expose at /storage/; the Filecoin wallet key is read from GHOSTDRIVE_FILECOIN_KEY')
  .option('--network <calibration|mainnet>', 'the Filecoin network of the cold tier (default calibration)')
  .option('--free-bytes <n>', 'free bytes per Ghost ID (default 10000000, the testnet 10 MB)')
  .option('--pool <address>', 'the storage pool on Base Sepolia that bought space is paid to (test DRIVE over x402); off to close buying')
  .option('--legacy-until <date|never>', 'until when a Ghost ID may still sign puts itself with its free bytes (older apps); after it, quota comes only as unlinkable tokens (YYYY-MM-DD, or never)')
  .action(async (arg: string, o: { network?: string; freeBytes?: string; pool?: string; legacyUntil?: string }) => {
    const repo = await openRepo(repoPath());
    const port = arg === 'off' ? 0 : Number(arg);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('give a port (e.g. 4376) or off');
    const network = o.network ?? repo.config.storageNetwork;
    if (network !== 'calibration' && network !== 'mainnet') throw new Error('--network is calibration or mainnet');
    const free = o.freeBytes === undefined ? repo.config.storageFreeBytes : Number(o.freeBytes);
    if (!Number.isSafeInteger(free) || free < 0) throw new Error('--free-bytes is a whole number of bytes');
    const pool = o.pool === undefined ? repo.config.storagePool : o.pool === 'off' ? '' : o.pool.trim();
    if (pool && !/^0x[0-9a-fA-F]{40}$/.test(pool)) throw new Error('--pool is a 0x address, or off');
    const legacy = o.legacyUntil === undefined ? repo.config.storageLegacyUntil : o.legacyUntil === 'never' ? 0 : Date.parse(o.legacyUntil);
    if (!Number.isSafeInteger(legacy) || legacy < 0) throw new Error('--legacy-until is a date (YYYY-MM-DD) or never');
    await setConfig(repo.path, { storagePort: port, storageNetwork: network, storageFreeBytes: free, storagePool: pool, storageLegacyUntil: legacy });
    print(port ? `storage broker on 127.0.0.1:${port}, Filecoin ${network}, ${free} free bytes per Ghost ID; route https://<relay>/storage/ to it in the tunnel, set GHOSTDRIVE_FILECOIN_KEY in the unit's EnvironmentFile, then restart the daemon` : 'storage broker off; restart the daemon');
  });

program.command('faucet-key').argument('<file>', 'the environment file the relay unit reads (e.g. /etc/ghostdrive/faucet.env)')
  .description('make the faucet relayer key once (kept in that file, owner-only); prints only its address, to fund with Base Sepolia ETH')
  .action(async (file: string) => {
    const { makeFaucetKey } = await import('./faucet.js');
    const r = await makeFaucetKey(file);
    print(`${r.created ? 'made' : 'kept'} the faucet relayer key in ${file}; fund this address with Base Sepolia ETH: ${r.address}`);
  });

program.command('daemon').description('run the node')
  .option('--exit-with-parent', 'stop when the process that started this one is gone (a desktop shell can run the node this way)')
  .action(async (opts: { exitWithParent?: boolean }) => {
    const repo = await openRepo(repoPath());
    const node = await GhostNode.fromRepo(repo);
    node.startReprovide();
    await maybeStartProvider(repo, node);
    await maybeStartRepairDelegate(repo, node);
    const prober = await maybeStartKeeper(repo, node);
    // what product hooks of the backup points asked to stop with the daemon (extensions.ts)
    const stops: DaemonStop[] = [];
    let vaultDocs: BackupMirror['docs'] | null = null;
    if (repo.config.backup) {
      const backup = BackupMirror.forRepo(node, repo.path);
      await backup.start();
      vaultDocs = backup.docs;
      node.vaultDocs = backup.docs;
      print('backup device on: syncing documents and keeping a copy of every file in your vault');
      const hookCtx = { repo, node, print, backup };
      stops.push(...await runDaemonHooks('backup-mail', hookCtx));
      if (repo.config.memory) {
        const { NodeMemory, TransformersEmbedder, memoryDirs } = await import('./memory.js');
        const { FsSnapshotStore } = await import('./backup.js');
        const dirs = memoryDirs(repo.path);
        const memory = new NodeMemory({
          keys: node.keys, docs: backup.docs, reader: node.reader, listFiles: async () => (await node.index?.list()) ?? [],
          groups: () => memoryGroupsOf(node), extraSources: () => memoryExtraSourcesOf(node),
          store: new FsSnapshotStore(dirs.snapshots), embedder: new TransformersEmbedder(dirs.models, print), log: print,
        });
        node.memory = memory;
        await memory.start();
        print('memory on: notes, threads and text files are indexed on this node (`ghostdrive memory`, MCP ghostdrive_search)');
      }
      stops.push(...await runDaemonHooks('backup-services', hookCtx));
    }
    // Ghost Mesh: the owner's devices prove to each other that they hold this vault; tunnels to their local
    // services (mesh.ts). Without the vault's documents the mesh runs at epoch 0 with no revoked devices.
    const { Mesh, keepNodeDevice, meshTarget, registerNodeDevice } = await import('./mesh.js');
    const mesh = new Mesh({
      libp2p: node.libp2p, keys: node.keys, log: print,
      identity: async () => (vaultDocs ? vaultDocs.get<Record<string, unknown>>('identity:v1') : null),
      services: () => repo.config.meshServices,
      moved: async () => (vaultDocs ? (await import('@ghostdrive/protocol')).moveStatus(await vaultDocs.get('move:v1')).kind === 'moved' : false),
    });
    await mesh.start();
    node.mesh = mesh;
    node.meshIdentity = async () => (vaultDocs ? vaultDocs.get<Record<string, unknown>>('identity:v1') : null);
    if (vaultDocs) keepNodeDevice(vaultDocs, node, registerNodeDevice, print);
    for (const t of repo.config.meshTunnels) {
      await mesh.listen(t, meshTarget(t.remote))
        .then(() => print(`mesh: tunnel ${t.name} on 127.0.0.1:${t.local} → ${t.remote}`))
        .catch((err: unknown) => print(`mesh: tunnel ${t.name}: ${err instanceof Error ? err.message : String(err)}`));
    }
    const ai = new AiUpstream(repo.config.ai);
    let tunnels = [...repo.config.meshTunnels];
    let connectorOn = repo.config.connector;
    let connectorEpoch = repo.config.connectorEpoch;
    const server = createApiServer(node, repo.apiToken, {
      ai, corsOrigins: repo.config.corsOrigins, ...apiOptionsFor(repo),
      connectorControl: {
        get: () => ({ on: connectorOn, epoch: connectorEpoch }),
        set: async (patch) => {
          if (patch.on !== undefined) connectorOn = patch.on === true;
          if (patch.rotate) connectorEpoch += 1;
          await setConfig(repo.path, { connector: connectorOn, connectorEpoch });
          print(`connector: ${connectorOn ? 'on' : 'off'}${patch.rotate ? ' (new link; old links revoked)' : ''}`);
          return { on: connectorOn, epoch: connectorEpoch };
        },
      },
      uploadsDir: join(repo.path, 'uploads'), repoPath: repo.path,
      ...(prober ? { probes: () => prober.scores() } : {}),
      meshTunnels: {
        list: () => tunnels,
        add: async (t) => {
          const mesh = node.mesh;
          if (!mesh) throw new Error('the mesh is not running on this node');
          if (tunnels.some((x) => x.local === t.local && x.name !== t.name)) throw new Error(`port ${t.local} is already a tunnel`);
          await mesh.listen(t, meshTarget(t.remote));
          tunnels = [...tunnels.filter((x) => x.name !== t.name), t];
          await setConfig(repo.path, { meshTunnels: tunnels });
          print(`mesh: tunnel ${t.name} on 127.0.0.1:${t.local} → ${t.remote}`);
        },
      },
    });
    // the port is taken (another daemon, or another program): say so and stop, instead of an unhandled crash
    server.once('error', (err: NodeJS.ErrnoException) => {
      print(err.code === 'EADDRINUSE' ? `api: ${repo.config.apiHost}:${repo.config.apiPort} is already in use by another program; not starting` : `api: ${err.message}`);
      process.exit(1);
    });
    server.listen(repo.config.apiPort, nodeBindHost(repo.config.apiHost));
    print(`peer ${node.peerId}`);
    for (const a of node.addresses) print(`  listening ${a}`);
    print(`api http://${repo.config.apiHost}:${repo.config.apiPort} (token in ${repo.path}/api.token)`);
    const aiStatus = await ai.status();
    print(aiStatus.ok ? `ai ${aiStatus.model} via ${aiStatus.kind}` : `ai off: ${aiStatus.error ?? 'not configured'}`);
    node.libp2p.addEventListener('peer:connect', (e) => print(`+ peer ${e.detail.toString()}`));
    node.libp2p.addEventListener('peer:disconnect', (e) => print(`- peer ${e.detail.toString()}`));
    const peerEventStops = await runDaemonHooks('after-peer-events', { repo, node, print });
    // The public relay's pulse: online devices, nodes, anonymous member tickets (pulse.ts). Off on every other node.
    let pulse: { stop(): Promise<void> } | null = null;
    if (repo.config.pulsePort > 0) {
      const { Pulse } = await import('./pulse.js');
      const { DHT_PROTOCOL } = await import('./host.js');
      const p = new Pulse({ libp2p: node.libp2p, dir: join(repo.path, 'pulse'), port: repo.config.pulsePort, nodeProtocol: DHT_PROTOCOL, log: print });
      await p.start();
      pulse = p;
    }
    const serviceStops = await runDaemonHooks('services', { repo, node, print });
    // The relay's one-click testnet faucet (faucet.ts): signed claims submitted with the relayer's gas.
    let faucet: { stop(): Promise<void> } | null = null;
    if (repo.config.faucetPort > 0 && /^0x[0-9a-fA-F]{40}$/.test(repo.config.faucetAddress)) {
      const key = process.env.GHOSTDRIVE_FAUCET_KEY ?? '';
      if (!/^0x[0-9a-fA-F]{64}$/.test(key)) print('faucet off: GHOSTDRIVE_FAUCET_KEY is not set (ghostdrive faucet-key <file>, then the unit\u2019s EnvironmentFile)');
      else {
        try {
          const { FaucetRelay, viemFaucetChain } = await import('./faucet.js');
          const address = repo.config.faucetAddress as `0x${string}`;
          const chain = await viemFaucetChain({ faucet: address, key: key as `0x${string}`, ...(process.env.GHOSTDRIVE_FAUCET_RPC ? { rpc: process.env.GHOSTDRIVE_FAUCET_RPC } : {}) });
          const f = new FaucetRelay({
            dir: join(repo.path, 'faucet'), port: repo.config.faucetPort, faucet: address, chain, dailyCap: repo.config.faucetDailyCap,
            ...(process.env.GHOSTDRIVE_FAUCET_TURNSTILE_SECRET ? { turnstileSecret: process.env.GHOSTDRIVE_FAUCET_TURNSTILE_SECRET } : {}), log: print,
          });
          await f.start();
          faucet = f;
        } catch (err) { print(`faucet off: ${err instanceof Error ? err.message : String(err)}`); }
      }
    }
    // The storage broker (storageBroker.ts): hot cache on this disk, two copies on Filecoin.
    let storage: { stop(): Promise<void> } | null = null;
    if (repo.config.storagePort > 0) {
      const key = process.env.GHOSTDRIVE_FILECOIN_KEY ?? '';
      if (!/^0x[0-9a-fA-F]{64}$/.test(key)) print('storage broker off: GHOSTDRIVE_FILECOIN_KEY is not set (the unit\u2019s EnvironmentFile)');
      else {
        try {
          const [{ StorageBroker, facilitatorSettle }, { filecoinCold }] = await Promise.all([import('./storageBroker.js'), import('./filecoinCold.js')]);
          // bought space is paid in Test DRIVE (suite v6) through an x402 facilitator, which also takes the fee
          const storagePayments = async (pool: string) => {
            const url = process.env.GHOSTDRIVE_X402_URL ?? 'http://127.0.0.1:4402';
            try {
              const kinds = ((await (await fetch(`${url}/supported`, { signal: AbortSignal.timeout(5000) })).json()) as { kinds?: { extra?: { facilitator?: string; asset?: string } }[] }).kinds ?? [];
              const facilitator = kinds[0]?.extra?.facilitator;
              const asset = '0x369A87AFe11f6c7bfb36f778528914DFCDD6c369';
              if (!facilitator) return undefined;
              if (kinds[0]?.extra?.asset && kinds[0].extra.asset.toLowerCase() !== asset.toLowerCase()) print(`storage broker: the x402 facilitator settles ${kinds[0].extra.asset}, not Test DRIVE v6 ${asset}: payments will be refused until it is updated`);
              return { payTo: pool, facilitator, asset: { network: 'base-sepolia', chainId: 84532, address: asset, name: 'Test DRIVE (testnet only, no value)', version: '1' }, settle: facilitatorSettle(url) };
            } catch { return undefined; }
          };
          const dir = join(repo.path, 'storage');
          // segments leave at 256 MiB or after this long (GHOSTDRIVE_STORAGE_FLUSH_MINUTES, default 6 hours)
          const flushMinutes = Math.max(1, Number(process.env.GHOSTDRIVE_STORAGE_FLUSH_MINUTES) || 360);
          const cold = await filecoinCold({ key: key as `0x${string}`, network: repo.config.storageNetwork, stateFile: join(dir, 'filecoin.json'), log: print });
          const payments = repo.config.storagePool ? await storagePayments(repo.config.storagePool) : undefined;
          if (!payments) print('storage broker: buying space is closed (no --pool, or the x402 facilitator does not answer)');
          const sb = new StorageBroker({ dir, port: repo.config.storagePort, cold, freeBytes: repo.config.storageFreeBytes, segmentBytes: 256 * 1024 * 1024, flushAfterMs: flushMinutes * 60_000, log: print, ...(payments ? { payments } : {}), ...(repo.config.storageLegacyUntil ? { legacyFreeUntil: repo.config.storageLegacyUntil } : {}) });
          await sb.start();
          storage = sb;
        } catch (err) { print(`storage broker off: ${err instanceof Error ? err.message : String(err)}`); }
      }
    }
    const lateStops = await runDaemonHooks('late-services', { repo, node, print });
    const shutdown = async () => {
      server.close();
      for (const stop of peerEventStops) await stop();
      await pulse?.stop();
      for (const stop of serviceStops) await stop();
      await faucet?.stop(); await storage?.stop();
      for (const stop of lateStops) await stop();
      for (const stop of stops) await stop();
      await node.stop(); process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    if (opts.exitWithParent) {
      // When the parent dies the node is re-parented (to launchd or init); stop instead of running on as an orphan.
      const parent = process.ppid;
      setInterval(() => { if (process.ppid !== parent) void shutdown(); }, 2000).unref();
    }
  });

program.command('add <file>').description('encrypt and store a file (any size; an interrupted add resumes when run again)')
  .option('--name <name>').option('--mime <type>', 'MIME type', 'application/octet-stream')
  .option('--convergent', 'derive the key from the content (deduplicates across your own copies; the default is a random key)')
  .action(async (file: string, o: { name?: string; mime: string; convergent?: boolean }) => {
    const { createHash } = await import('node:crypto');
    const { open, mkdir, rm, stat: fstat } = await import('node:fs/promises');
    const { resolve } = await import('node:path');
    const repo = await openRepo(repoPath());
    const path = resolve(file);
    const st = await fstat(path);
    // One upload session per (file, size, mtime): running the same add again continues where it stopped.
    const recordDir = join(repo.path, 'uploads-cli');
    const record = join(recordDir, `${createHash('sha256').update(`${path}\0${st.size}\0${st.mtimeMs}`).digest('hex').slice(0, 32)}.json`);
    await mkdir(recordDir, { recursive: true, mode: 0o700 });
    let id: string | null = null;
    try { id = (JSON.parse(await readFile(record, 'utf8')) as { id: string }).id; } catch { /* new upload */ }
    let offset = 0;
    if (id) {
      try { offset = ((await (await api(repo, 'GET', `/v1/uploads/${id}`)).json()) as { offset: number }).offset; console.error(`resuming at ${offset} of ${st.size} bytes`); }
      catch { id = null; }
    }
    if (!id) {
      const created = (await (await api(repo, 'POST', '/v1/uploads', {
        size: st.size, name: o.name ?? basename(file), mime: o.mime, policy: o.convergent ? 'convergent' : 'random',
      })).json()) as { id: string };
      id = created.id;
      await writeFile(record, JSON.stringify({ id }), { mode: 0o600 });
    }
    const fh = await open(path, 'r');
    const PIECE = 8 * 1024 * 1024;
    const buf = Buffer.alloc(PIECE);
    let failures = 0;
    try {
      while (offset < st.size) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(PIECE, st.size - offset), offset);
        try {
          const r = await api(repo, 'PATCH', `/v1/uploads/${id}`, undefined, buf.subarray(0, bytesRead), { 'Upload-Offset': String(offset) });
          offset = ((await r.json()) as { offset: number }).offset;
          failures = 0;
          if (process.stderr.isTTY) process.stderr.write(`\r${((offset / Math.max(1, st.size)) * 100).toFixed(1)}%`);
        } catch (err) {
          // A dropped request or a moved offset: ask where the upload stands and continue from there.
          if (++failures > 5) throw err;
          await new Promise((r) => setTimeout(r, 500 * 2 ** failures));
          offset = ((await (await api(repo, 'GET', `/v1/uploads/${id}`)).json()) as { offset: number }).offset;
        }
      }
    } finally {
      await fh.close();
    }
    if (process.stderr.isTTY) process.stderr.write('\r');
    // Idempotent: if an earlier run completed but died before printing, this returns the same capability.
    const out = (await (await api(repo, 'POST', `/v1/uploads/${id}/complete`)).json()) as { cap: string; chunks: number; bytesDeduped: number; inVault?: boolean };
    await api(repo, 'DELETE', `/v1/uploads/${id}`).catch(() => undefined);
    await rm(record, { force: true });
    print(out.cap);
    console.error(`${out.chunks} chunks · ${out.bytesDeduped} bytes deduplicated · ${out.inVault ? 'in your vault (every device sees it)' : 'on this node only (run "ghostdrive backup on" to add files to your vault)'}`);
  });

program.command('get <cap>').description('fetch, verify and decrypt a file')
  .option('-o, --out <path>', 'output path (default: original name)')
  .action(async (cap: string, o: { out?: string }) => {
    const repo = await openRepo(repoPath());
    const stat = (await (await api(repo, 'POST', '/v1/stat', { cap })).json()) as { name: string };
    const bytes = new Uint8Array(await (await api(repo, 'POST', '/v1/cat', { cap })).arrayBuffer());
    const out = o.out ?? basename(stat.name);
    await writeFile(out, bytes);
    print(`${out} (${bytes.length} bytes, verified)`);
  });

for (const [name, path, desc] of [['status', '/v1/status', 'node status'], ['peers', '/v1/peers', 'connected peers'], ['ls', '/v1/ls', 'files in your vault']] as const) {
  program.command(name).description(desc).action(async () => {
    const repo = await openRepo(repoPath());
    print(await (await api(repo, 'GET', path)).json());
  });
}

for (const [name, path, desc] of [['stat', '/v1/stat', 'show a file manifest'], ['verify', '/v1/verify', 'check all blocks are present locally'], ['import', '/v1/import', 'add a shared capability to your vault']] as const) {
  program.command(`${name} <cap>`).description(desc).action(async (cap: string) => {
    const repo = await openRepo(repoPath());
    print(await (await api(repo, 'POST', path, { cap })).json());
  });
}

program.command('connect <multiaddr>').description('dial a peer').action(async (addr: string) => {
  const repo = await openRepo(repoPath());
  print(await (await api(repo, 'POST', '/v1/connect', { addr })).json());
});

/** Load every block of a capability from this node's own store and build its storage tree. */
async function storageTreeFor(cap: string) {
  const { blocksOf, StorageTree, VerifyingBlockstore } = await import('@ghostdrive/protocol');
  const { FsBlockstore } = await import('./fsBlockstore.js');
  const { join } = await import('node:path');
  const repo = await openRepo(repoPath());
  const store = new VerifyingBlockstore(new FsBlockstore(join(repo.path, 'blocks')));
  const cids = await blocksOf(store, cap);
  const blocks = await Promise.all(cids.map(async (cid) => {
    const b = await store.get(cid);
    if (!b) throw new Error(`block ${cid} is not stored on this node`);
    return b;
  }));
  return StorageTree.build(blocks);
}

program.command('commit <cap>').description('storage commitment (root, segmentCount) for a StorageEscrow deal')
  .action(async (cap: string) => {
    const tree = await storageTreeFor(cap);
    const c = tree.commitment();
    print({ root: `0x${c.root}`, segmentCount: c.segmentCount, segmentSize: c.segmentSize });
  });

program.command('erasure <cap>')
  .description('erasure-code a stored file for k+m providers: stores parity, prints the layout and one deal commitment per provider')
  .option('--k <n>', 'data shards per stripe', '10')
  .option('--m <n>', 'parity shards per stripe (providers that may be lost)', '4')
  .option('--out <file>', 'also write the layout JSON here (keep it with the deal: it is how lost blocks are rebuilt)')
  .action(async (cap: string, o: { k: string; m: string; out?: string }) => {
    const { blocksOf, planErasure, StorageTree, VerifyingBlockstore } = await import('@ghostdrive/protocol');
    const { FsBlockstore } = await import('./fsBlockstore.js');
    const { join } = await import('node:path');
    const { writeFile } = await import('node:fs/promises');
    const repo = await openRepo(repoPath());
    const store = new VerifyingBlockstore(new FsBlockstore(join(repo.path, 'blocks')));
    const cids = await blocksOf(store, cap);
    const blocks = await Promise.all(cids.map(async (cid) => {
      const b = await store.get(cid);
      if (!b) throw new Error(`block ${cid} is not stored on this node`);
      return b;
    }));
    const plan = await planErasure(blocks, Number(o.k), Number(o.m));
    for (const [cid, bytes] of plan.parityBlocks) await store.put(cid, bytes);
    const byCid = new Map<string, Uint8Array>(cids.map((c, i) => [c, blocks[i]!]));
    for (const [c, b] of plan.parityBlocks) byCid.set(c, b);
    // One StorageEscrow deal per provider, over exactly the shards placed with it.
    const providers = await Promise.all(plan.placement.map(async (list, i) => {
      const c = (await StorageTree.build(list.map((cid) => byCid.get(cid)!))).commitment();
      return { provider: i, role: i < plan.layout.k ? 'data' : 'parity', blocks: list.length, root: `0x${c.root}`, segmentCount: c.segmentCount };
    }));
    if (o.out) await writeFile(o.out, `${JSON.stringify(plan.layout, null, 2)}\n`);
    print({ k: plan.layout.k, m: plan.layout.m, stripes: plan.layout.stripes.length, parityStored: plan.parityBlocks.size, providers, layout: o.out ?? plan.layout });
  });

program.command('prove <cap>').description('answer a StorageEscrow epoch: segments + paths for submitProof')
  .requiredOption('--deal <id>', 'deal id')
  .requiredOption('--epoch <n>', 'epoch number')
  .requiredOption('--beacon <hex>', 'hash of the block that starts the epoch (0x…), used when the escrow has no drand; with --drand-round the beacon is the hash of the round\'s signature and this value is ignored')
  .option('--challenges <n>', 'challenges per epoch set in the deal (StorageEscrow.deals(id).challenges)', '32')
  .option('--drand-round <n>', 'drand round when the escrow uses drand (StorageEscrow.beaconRound(id, epoch))')
  .action(async (cap: string, o: { deal: string; epoch: string; beacon: string; challenges: string; drandRound?: string }) => {
    const { answerEpoch, fetchDrandSignature, fromHex, mixBeacon, toHex } = await import('@ghostdrive/protocol');
    const tree = await storageTreeFor(cap);
    const drandSig = o.drandRound ? await fetchDrandSignature(BigInt(o.drandRound)) : new Uint8Array(0);
    const beacon = await mixBeacon(fromHex(o.beacon), drandSig);
    const proofs = await answerEpoch(tree, beacon, BigInt(o.deal), BigInt(o.epoch), Number(o.challenges));
    print({
      deal: o.deal, epoch: o.epoch, drandSignature: `0x${toHex(drandSig)}`,
      segments: proofs.map((p) => `0x${p.segment}`),
      paths: proofs.map((p) => p.path.map((h) => `0x${h}`)),
    });
  });

// ── storage provider (StorageEscrow deals) ──

type ConfigDeal = { dealId: string; cap: string } | { dealId: string; shard: { layout: ErasureLayout; index: number; replica?: { v: 1; cids: readonly string[] }; pad?: number } };
interface ProviderConfig {
  rpcUrl: string;
  escrow: string;
  registry?: string;
  deals: ConfigDeal[];
  /** Accept deal offers from data owners automatically (see offers.ts). */
  offers?: { minPricePerGiBEpoch: string; maxStake: string; tokens?: string[] };
  /** Who runs this node, told to owners so they keep at most m shards of a file with one operator (cohorts.ts). */
  operator?: string;
}

async function readProviderConfig(repo: Repo): Promise<ProviderConfig | null> {
  const { readFile: rf } = await import('node:fs/promises');
  const { join } = await import('node:path');
  try { return JSON.parse(await rf(join(repo.path, 'provider.json'), 'utf8')) as ProviderConfig; } catch { return null; }
}

async function writeProviderConfig(repo: Repo, cfg: ProviderConfig): Promise<void> {
  const { join } = await import('node:path');
  await writeFile(join(repo.path, 'provider.json'), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

const providerCmd = program.command('provider').description('serve StorageEscrow deals: prove every epoch, repair lost blocks');

providerCmd.command('setup').description('set the chain RPC and the StorageEscrow address')
  .requiredOption('--rpc <url>', 'JSON-RPC URL (Base, Base Sepolia, or a local node)')
  .requiredOption('--escrow <address>', 'StorageEscrow contract address')
  .option('--registry <address>', 'ProviderRegistry contract address')
  .option('--operator <label>', 'who runs this node (e.g. your company), so owners spread a file over operators')
  .action(async (o: { rpc: string; escrow: string; registry?: string; operator?: string }) => {
    const { cohortLabel } = await import('@ghostdrive/protocol');
    const operator = o.operator === undefined ? undefined : cohortLabel(o.operator);
    if (o.operator !== undefined && !operator) throw new Error('--operator: 1–48 letters, digits, dots, dashes or underscores');
    const repo = await openRepo(repoPath());
    const cfg = (await readProviderConfig(repo)) ?? { rpcUrl: o.rpc, escrow: o.escrow, deals: [] };
    // Deal ids belong to one escrow contract; a new escrow starts its own numbering, so the old list would collide.
    const moved = cfg.escrow.toLowerCase() !== o.escrow.toLowerCase() && cfg.deals.length > 0;
    await writeProviderConfig(repo, {
      ...cfg, rpcUrl: o.rpc, escrow: o.escrow, deals: moved ? [] : cfg.deals, ...(o.registry ? { registry: o.registry } : {}),
      ...(operator ? { operator } : {}),
    });
    print(`saved.${moved ? ` ${cfg.deals.length} deal(s) of the previous escrow dropped.` : ''} Set GHOSTDRIVE_PROVIDER_KEY in the daemon environment (never stored on disk).`);
  });

providerCmd.command('offers')
  .description('accept deal offers automatically: the node checks each offer against the chain and the data first')
  .option('--min-price <units>', 'lowest price per GiB per epoch to accept', '0')
  .option('--max-stake <units>', 'highest stake to post for one deal', '0')
  .option('--token <address...>', 'settlement token(s) to accept (offers in any other token are refused)')
  .option('--off', 'stop accepting offers')
  .action(async (o: { minPrice: string; maxStake: string; token?: string[]; off?: boolean }) => {
    const repo = await openRepo(repoPath());
    const cfg = await readProviderConfig(repo);
    if (!cfg) throw new Error('run `ghostdrive provider setup` first');
    if (o.off) delete cfg.offers;
    else {
      const tokens = (o.token ?? []).filter((t) => /^0x[0-9a-fA-F]{40}$/.test(t));
      if (tokens.length === 0) throw new Error('name at least one settlement token with --token <address>');
      cfg.offers = { minPricePerGiBEpoch: String(BigInt(o.minPrice)), maxStake: String(BigInt(o.maxStake)), tokens };
    }
    await writeProviderConfig(repo, cfg);
    print(o.off ? 'offers off' : `accepting offers at ≥ ${cfg.offers!.minPricePerGiBEpoch} per GiB per epoch, stake ≤ ${cfg.offers!.maxStake} (restart the daemon)`);
  });

providerCmd.command('add <dealId> <cap>').description('serve a deal (the file must be stored on this node)')
  .action(async (dealId: string, cap: string) => {
    const repo = await openRepo(repoPath());
    const cfg = await readProviderConfig(repo);
    if (!cfg) throw new Error('run `ghostdrive provider setup` first');
    cfg.deals = [...cfg.deals.filter((d) => d.dealId !== dealId), { dealId, cap }];
    await writeProviderConfig(repo, cfg);
    print(`serving deal ${dealId} (${cfg.deals.length} deal(s) total)`);
  });

providerCmd.command('add-shard <dealId> <layoutFile>')
  .description('serve one shard of an erasure-coded file (see `ghostdrive erasure`); no key is needed, lost shards are rebuilt from the other providers')
  .requiredOption('--index <n>', 'this provider\'s shard index (0 … k+m-1)')
  .action(async (dealId: string, layoutFile: string, o: { index: string }) => {
    const { shardBlocks } = await import('@ghostdrive/protocol');
    const repo = await openRepo(repoPath());
    const cfg = await readProviderConfig(repo);
    if (!cfg) throw new Error('run `ghostdrive provider setup` first');
    const layout = JSON.parse(await readFile(layoutFile, 'utf8')) as ErasureLayout;
    const index = Number(o.index);
    const blocks = shardBlocks(layout, index); // validates the layout version and the index
    cfg.deals = [...cfg.deals.filter((d) => d.dealId !== dealId), { dealId, shard: { layout, index } }];
    await writeProviderConfig(repo, cfg);
    print(`serving deal ${dealId}: shard ${index} of RS(${layout.k},${layout.m}), ${blocks.length} block(s) (${cfg.deals.length} deal(s) total)`);
  });

async function chainClients(rpcUrl: string, key?: string) {
  const { createPublicClient, createWalletClient, http } = await import('viem');
  const { privateKeyToAccount } = await import('viem/accounts');
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ transport });
  const chainId = await publicClient.getChainId();
  const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  const walletClient = key ? createWalletClient({ account: privateKeyToAccount(key as `0x${string}`), transport, chain }) : null;
  return { publicClient, walletClient, chainId };
}

providerCmd.command('register')
  .description('list this node in ProviderRegistry with a bond (uses GHOSTDRIVE_PROVIDER_KEY)')
  .requiredOption('--endpoint <multiaddr>', 'public libp2p address ending in /p2p/<peer id>')
  .requiredOption('--price <units>', 'price per GiB per escrow epoch, in token units')
  .requiredOption('--capacity <GiB>', 'storage offered, in GiB')
  .requiredOption('--stake <units>', 'bond, at least the registry minimum')
  .option('--region <XX>', 'two-letter country code', 'ZZ')
  .action(async (o: { endpoint: string; price: string; capacity: string; stake: string; region: string }) => {
    const repo = await openRepo(repoPath());
    const cfg = await readProviderConfig(repo);
    if (!cfg?.registry) throw new Error('run `ghostdrive provider setup --registry <address>` first');
    const key = process.env.GHOSTDRIVE_PROVIDER_KEY;
    if (!key) throw new Error('set GHOSTDRIVE_PROVIDER_KEY');
    if (!/^[A-Z]{2}$/.test(o.region)) throw new Error('--region must be two capital letters');
    if (!/\/p2p\/[^/]+$/.test(o.endpoint)) throw new Error('--endpoint must end in /p2p/<peer id>');
    const { stringToHex } = await import('viem');
    const { publicClient, walletClient } = await chainClients(cfg.rpcUrl, key);
    const registry = cfg.registry as `0x${string}`;
    const abi = [
      { type: 'function', name: 'TOKEN', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
      { type: 'function', name: 'register', stateMutability: 'nonpayable', inputs: [{ type: 'string' }, { type: 'uint128' }, { type: 'uint32' }, { type: 'bytes2' }, { type: 'uint128' }], outputs: [] },
      { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
    ] as const;
    const token = await publicClient.readContract({ address: registry, abi, functionName: 'TOKEN' });
    const stake = BigInt(o.stake);
    const wc = walletClient!;
    await publicClient.waitForTransactionReceipt({ hash: await wc.writeContract({ address: token, abi, functionName: 'approve', args: [registry, stake], chain: wc.chain }) });
    const hash = await wc.writeContract({
      address: registry, abi, functionName: 'register', chain: wc.chain,
      args: [o.endpoint, BigInt(o.price), Number(o.capacity), stringToHex(o.region, { size: 2 }), stake],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    print(receipt.status === 'success' ? `registered ${wc.account.address} (${hash})` : `register reverted (${hash})`);
  });

providerCmd.command('restake')
  .description('top this provider\'s bond up to the registry minimum plus a margin, when it is one slash from unlisting or unlisted (uses GHOSTDRIVE_PROVIDER_KEY)')
  .option('--margin <percent>', 'margin above the minimum, in percent', '25')
  .action(async (o: { margin: string }) => {
    const repo = await openRepo(repoPath());
    const cfg = await readProviderConfig(repo);
    if (!cfg?.registry) throw new Error('run `ghostdrive provider setup --registry <address>` first');
    const key = process.env.GHOSTDRIVE_PROVIDER_KEY;
    if (!key) throw new Error('set GHOSTDRIVE_PROVIDER_KEY');
    const pct = Number(o.margin);
    if (!Number.isFinite(pct) || pct < 0 || pct > 1000) throw new Error('--margin is a percent from 0 to 1000');
    const { restakeTo } = await import('./providerStake.js');
    const { publicClient, walletClient } = await chainClients(cfg.rpcUrl, key);
    const r = await restakeTo({
      publicClient: publicClient as never, walletClient: walletClient!, registry: cfg.registry as `0x${string}`, marginBps: BigInt(Math.round(pct * 100)),
      ...(cfg.offers ? { reserve: BigInt(cfg.offers.maxStake) * 3n } : {}),
    }, ['unlisted', 'thin']);
    print(r.sent > 0n ? `restaked ${r.sent}: bond ${r.stake} (minimum ${r.minStake}), listed` : `${r.state}: bond ${r.stake} (minimum ${r.minStake})${r.reason ? ` — ${r.reason}` : ', nothing to do'}`);
  });

program.command('market')
  .description('list registered providers ranked by escrow reputation, and the ones an erasure deal would use')
  .option('--count <n>', 'providers to pick (k + m)', '14')
  .option('--shard-gib <n>', 'GiB each provider would hold', '1')
  .option('--max-price <units>', 'highest price per GiB per epoch')
  .action(async (o: { count: string; shardGib: string; maxPrice?: string }) => {
    const repo = await openRepo(repoPath());
    const cfg = await readProviderConfig(repo);
    if (!cfg?.registry) throw new Error('run `ghostdrive provider setup --registry <address>` first');
    const { readListings, readReputation, reliability, selectProviders, NotEnoughProvidersError } = await import('./market.js');
    const { publicClient } = await chainClients(cfg.rpcUrl);
    const listings = await readListings(publicClient as never, cfg.registry as `0x${string}`);
    const rep = await readReputation(publicClient as never, cfg.escrow as `0x${string}`);
    const rows = listings.map((l) => ({
      address: l.address, region: l.region, price: String(l.pricePerGiBEpoch), stake: String(l.stake), capacityGiB: l.capacityGiB,
      reliability: Number(reliability(rep.get(l.address.toLowerCase())).toFixed(3)), endpoint: l.endpoint,
    }));
    try {
      const picked = selectProviders(listings, rep, {
        count: Number(o.count), shardGiB: Number(o.shardGib), ...(o.maxPrice ? { maxPricePerGiBEpoch: BigInt(o.maxPrice) } : {}),
      });
      print({ providers: rows, selected: picked.map((p) => p.address) });
    } catch (err) {
      if (!(err instanceof NotEnoughProvidersError)) throw err;
      print({ providers: rows, selected: [], note: err.message });
    }
  });

/** Start the provider service inside the daemon when configured and a key is present. */
async function maybeStartProvider(repo: Repo, node: GhostNode): Promise<void> {
  const cfg = await readProviderConfig(repo);
  if (!cfg || (cfg.deals.length === 0 && !cfg.offers)) return;
  const key = process.env.GHOSTDRIVE_PROVIDER_KEY;
  if (!key) { print('provider: deals configured but GHOSTDRIVE_PROVIDER_KEY is not set; not proving'); return; }
  const { createPublicClient, createWalletClient, http } = await import('viem');
  const { privateKeyToAccount } = await import('viem/accounts');
  const { ProviderService } = await import('./provider.js');
  const account = privateKeyToAccount(key as `0x${string}`);
  const transport = http(cfg.rpcUrl);
  const publicClient = createPublicClient({ transport });
  const chainId = await publicClient.getChainId();
  const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } };
  const walletClient = createWalletClient({ account, transport, chain });
  const service = new ProviderService({
    publicClient: publicClient as never, walletClient, escrow: cfg.escrow as `0x${string}`,
    local: node.local, network: node.network,
    deals: cfg.deals.map((d) => ('shard' in d ? { dealId: BigInt(d.dealId), shard: d.shard } : { dealId: BigInt(d.dealId), cap: d.cap })),
    onEvent: (e) => { if (e.kind !== 'fetched') print(`provider: ${e.kind} deal ${e.dealId}${e.epoch !== undefined ? ` epoch ${e.epoch}` : ''} ${e.detail}`); },
  });
  service.start();
  print(`provider: serving ${cfg.deals.length} deal(s) as ${account.address} on chain ${chainId}`);
  // gas runway: a low wallet is said in the log and /v1/status, new deals it could not prove are refused, and an
  // optional operator funding wallet (GHOSTDRIVE_PROVIDER_FUNDER_KEY, never this provider's key) tops it up
  const { GasWatch } = await import('./providerGas.js');
  const funderKey = process.env.GHOSTDRIVE_PROVIDER_FUNDER_KEY;
  const gas = new GasWatch({
    publicClient: publicClient as never, wallet: account.address, commitments: () => service.commitments(),
    ...(process.env.GHOSTDRIVE_PROVIDER_MIN_GAS_HOURS ? { minHours: Number(process.env.GHOSTDRIVE_PROVIDER_MIN_GAS_HOURS) } : {}),
    ...(funderKey ? { funder: createWalletClient({ account: privateKeyToAccount(funderKey as `0x${string}`), transport, chain }) } : {}),
    ...(process.env.GHOSTDRIVE_PROVIDER_TOPUP_WEI ? { topUpWei: BigInt(process.env.GHOSTDRIVE_PROVIDER_TOPUP_WEI) } : {}),
    log: print,
  });
  gas.start();
  // bond: a slash that takes it below MIN_STAKE unlists this provider (no new deals, no repairs); the watch says so and
  // puts it back from the provider's own tokens, with a margin (GHOSTDRIVE_PROVIDER_RESTAKE=off: only say so)
  if (cfg.registry) {
    const { StakeWatch } = await import('./providerStake.js');
    new StakeWatch({
      publicClient: publicClient as never, walletClient, registry: cfg.registry as `0x${string}`,
      restake: process.env.GHOSTDRIVE_PROVIDER_RESTAKE !== 'off', log: print,
      // the stakes this provider's deals post come from the same tokens: keep three deals' worth
      ...(cfg.offers ? { reserve: BigInt(cfg.offers.maxStake) * 3n } : {}),
    }).start();
  }
  if (cfg.offers) {
    const { DealIntake } = await import('./offers.js');
    const intake = new DealIntake({
      node: node.libp2p, service, publicClient: publicClient as never, walletClient, escrow: cfg.escrow as `0x${string}`,
      minPricePerGiBEpoch: BigInt(cfg.offers.minPricePerGiBEpoch), maxStake: BigInt(cfg.offers.maxStake),
      acceptedTokens: (cfg.offers.tokens ?? []) as `0x${string}`[],
      ...(process.env.GHOSTDRIVE_OPERATOR ?? cfg.operator ? { operator: process.env.GHOSTDRIVE_OPERATOR ?? cfg.operator } : {}),
      gasRefusal: (offer) => gas.refusal(offer),
      refreshGas: () => gas.refresh(),
      // a cached preflight answer lasts only while the wallet balance is the one it was given on
      gasStamp: () => gas.last?.balanceWei ?? '',
      onAccepted: async (deal) => {
        // Persist, so the deal is served again after a restart.
        const now = (await readProviderConfig(repo)) ?? cfg;
        const entry: ConfigDeal = 'shard' in deal
          ? { dealId: String(deal.dealId), shard: deal.shard }
          : { dealId: String(deal.dealId), cap: deal.cap };
        now.deals = [...now.deals.filter((d) => d.dealId !== entry.dealId), entry];
        await writeProviderConfig(repo, now);
        print(`provider: accepted offer for deal ${deal.dealId}`);
      },
    });
    await intake.start();
    print('provider: accepting deal offers');
  }
}

/**
 * Delegated repair, the delegate's side (repair.ts): take tickets naming this node's wallet, and keep those pins
 * repaired while their owners are away. The wallet is GHOSTDRIVE_REPAIR_KEY, else the provider key.
 */
async function maybeStartRepairDelegate(repo: Repo, node: GhostNode): Promise<void> {
  const key = process.env.GHOSTDRIVE_REPAIR_KEY ?? process.env.GHOSTDRIVE_PROVIDER_KEY;
  if (!key) return;
  const rpc = (await readProviderConfig(repo))?.rpcUrl ?? (await (await import('./owner.js')).readOwnerConfig(repo.path))?.rpcUrl;
  if (!rpc) return;
  const { RepairWatcher, serveRepairTickets } = await import('./repair.js');
  const { repairAllowsSameSubnet } = await import('./pins.js');
  const { publicClient, walletClient } = await chainClients(rpc, key);
  const watcher = new RepairWatcher({
    repoPath: repo.path, publicClient: publicClient as never, walletClient: walletClient!, node: node.libp2p, network: node.network,
    ...(repairAllowsSameSubnet(rpc) ? { allowSameSubnet: true } : {}),
    onEvent: (h, e) => print(`repair: ${h.ticket.body.name} (${h.ticket.body.owner.slice(0, 10)}…) ${e.kind}${e.index !== undefined ? ` shard ${e.index}` : ''} ${e.detail}`),
    log: print,
  });
  await serveRepairTickets(node.libp2p, repo.path, walletClient!.account.address, () => { void watcher.refresh(); });
  watcher.start();
}

// ── data owner: erasure-coded files kept under deals (owner.json, ShardKeeper) ──

const ownerCmd = program.command('owner').description('keep your files with independent providers under StorageEscrow deals');

ownerCmd.command('setup').description('set the chain RPC, StorageEscrow, ProviderRegistry and payment token')
  .requiredOption('--rpc <url>', 'JSON-RPC URL (Base, Base Sepolia, or a local node)')
  .requiredOption('--escrow <address>', 'StorageEscrow contract address')
  .requiredOption('--registry <address>', 'ProviderRegistry contract address')
  .requiredOption('--token <address>', 'ERC-20 token deals are paid in')
  .option('--lan', 'LAN or dev network: providers may share an IP subnet (distinct wallets and peers are still required)')
  .option('--hot <wallets>', 'comma-separated provider wallets with SSD storage that may hold hot pins')
  .option('--token-usd <usd>', 'price of one payment token in US dollars, for pin quotes (known without it: tUSDC 1, tDRIVE 0.01)')
  .option('--max-deal-usd <usd>', 'most dollars one deal may escrow; a larger deal is refused before any transaction (default 100)')
  .option('--rebalance <on|off>', 'move shards off an operator that holds too many of one file when others join (default on)')
  .option('--unlinkable <on|off>', 'new pins pay from fresh deal wallets, with bucketed size and term and spread deals (default on)')
  .option('--repair-vault <address>', 'RepairVault next to the escrow: keeps pins repaired while you are away (`ghostdrive repair on`)')
  .option('--exclude-operators <labels>', 'comma-separated operators never chosen for a deal, `none` for none (default: ghostdrive-test, the label of test providers)')
  .action(async (o: { rpc: string; escrow: string; registry: string; token: string; lan?: boolean; hot?: string; tokenUsd?: string; maxDealUsd?: string; rebalance?: string; unlinkable?: string; repairVault?: string; excludeOperators?: string }) => {
    const { memoryForEscrow, mutateOwnerConfig, setsForEscrow } = await import('./owner.js');
    const { isAddress } = await import('viem');
    for (const a of [o.escrow, o.registry, o.token, ...(o.repairVault ? [o.repairVault] : [])]) if (!isAddress(a)) throw new Error(`not an address: ${a}`);
    const { cohortLabel } = await import('@ghostdrive/protocol');
    const raw = o.excludeOperators === undefined || o.excludeOperators.trim() === 'none' ? [] : o.excludeOperators.split(',').map((x) => x.trim()).filter(Boolean);
    const excludeOperators = raw.map((x) => cohortLabel(x));
    if (excludeOperators.some((x) => !x)) throw new Error('--exclude-operators: labels of 1–48 letters, digits, dots, dashes or underscores, or `none`');
    const repo = await openRepo(repoPath());
    const moved = await mutateOwnerConfig(repo.path, (disk) => {
    const cfg = disk ?? { sets: [] };
    const { allowSameSubnet: _lan, keeperMemory: _memory, ...rest } = cfg as typeof cfg & { allowSameSubnet?: boolean; keeperMemory?: unknown };
    // the keeper's memory (refusals, caps, pending cancels, extra deals) is about the old escrow's deals: it goes with them
    const memory = 'escrow' in cfg ? memoryForEscrow(cfg, o.escrow as `0x${string}`, o.token as `0x${string}`) : undefined;
    if (memory) Object.assign(rest, { keeperMemory: memory });
    // deals of another escrow are not this escrow's: their shards are placed again (a running daemon must restart)
    const { sets, moved } = 'escrow' in cfg ? setsForEscrow(cfg, o.escrow as `0x${string}`, o.token as `0x${string}`) : { sets: cfg.sets, moved: 0 };
    return { out: moved, cfg: {
      ...rest, sets, rpcUrl: o.rpc, escrow: o.escrow as `0x${string}`, registry: o.registry as `0x${string}`, token: o.token as `0x${string}`,
      ...(o.lan ? { allowSameSubnet: true } : {}),
      ...(o.hot ? { hotProviders: o.hot.split(',').map((a) => a.trim().toLowerCase()).filter((a) => isAddress(a)) } : {}),
      ...(o.tokenUsd && Number(o.tokenUsd) > 0 ? { tokenUsd: Number(o.tokenUsd) } : {}),
      ...(o.maxDealUsd && Number(o.maxDealUsd) > 0 ? { maxDealUsd: Number(o.maxDealUsd) } : {}),
      ...(o.rebalance === 'off' ? { rebalanceCohorts: false } : o.rebalance === 'on' ? { rebalanceCohorts: true } : {}),
      ...(o.unlinkable === 'off' ? { unlinkable: false } : o.unlinkable === 'on' ? { unlinkable: true } : {}),
      ...(o.repairVault ? { repairVault: o.repairVault as `0x${string}` } : {}),
      ...(o.excludeOperators !== undefined ? { excludeOperators: excludeOperators as string[] } : {}),
    } };
    });
    if (moved) print(`${moved} pin(s) had deals under the previous escrow; their shards will be placed again under this one. Restart the daemon.`);
    print('saved. Set GHOSTDRIVE_OWNER_KEY (the wallet that pays for deals) in the daemon environment (never stored on disk).');
  });

ownerCmd.command('cohort <label> <wallets...>')
  .description('say who runs which providers, so no operator holds more than m shards of one of your files (`--clear` forgets them)')
  .option('--clear', 'forget these wallets’ operator')
  .action(async (label: string, wallets: string[], o: { clear?: boolean }) => {
    const { mutateOwnerConfig } = await import('./owner.js');
    const { cohortLabel } = await import('@ghostdrive/protocol');
    const { isAddress } = await import('viem');
    const name = cohortLabel(label);
    if (!name) throw new Error('label: 1–48 letters, digits, dots, dashes or underscores');
    for (const w of wallets) if (!isAddress(w)) throw new Error(`not an address: ${w}`);
    const repo = await openRepo(repoPath());
    await mutateOwnerConfig(repo.path, (cfg) => {
      if (!cfg?.rpcUrl) throw new Error('run `ghostdrive owner setup` first');
      const cohorts = { ...(cfg.cohorts ?? {}) };
      for (const w of wallets) { if (o.clear) delete cohorts[w.toLowerCase()]; else cohorts[w.toLowerCase()] = name; }
      return { cfg: { ...cfg, cohorts }, out: undefined };
    });
    print(`${o.clear ? 'forgot' : `${name}:`} ${wallets.length} provider(s). The daemon's keeper reads this on restart.`);
  });

program.command('store <cap>')
  .description('keep a stored file with k+m independent providers: erasure-codes it here, then the daemon opens, offers and keeps the deals')
  .option('--k <n>', 'data shards per stripe', '10')
  .option('--m <n>', 'parity shards per stripe (providers that may be lost at once)', '4')
  .option('--epochs <n>', 'deal length in escrow epochs', '90')
  .option('--epoch-blocks <n>', 'epoch length: seconds when the escrow uses drand (Base, Base Sepolia: 43200 = 12 hours), blocks on a dev chain with drand off', '43200')
  .requiredOption('--price <units>', 'price per GiB per epoch you pay each provider, in token units')
  .option('--stake <units>', 'stake each provider posts per deal (lost if it stops proving)', '0')
  .option('--challenges <n>', 'challenges per epoch (2–64)', '32')
  .option('--name <name>', 'label for `ghostdrive stores`')
  .action(async (cap: string, o: { k: string; m: string; epochs: string; epochBlocks: string; price: string; stake: string; challenges: string; name?: string }) => {
    const { blocksOf, planErasure, VerifyingBlockstore } = await import('@ghostdrive/protocol');
    const { FsBlockstore } = await import('./fsBlockstore.js');
    const { join } = await import('node:path');
    const { readOwnerConfig, mutateOwnerConfig, setId } = await import('./owner.js');
    const repo = await openRepo(repoPath());
    const cfg = await readOwnerConfig(repo.path);
    if (!cfg?.rpcUrl) throw new Error('run `ghostdrive owner setup` first');
    const challenges = Number(o.challenges);
    if (!Number.isInteger(challenges) || challenges < 2 || challenges > 64) throw new Error('--challenges must be 2–64');
    const store = new VerifyingBlockstore(new FsBlockstore(join(repo.path, 'blocks')));
    const cids = await blocksOf(store, cap);
    const blocks = await Promise.all(cids.map(async (cid) => {
      const b = await store.get(cid);
      if (!b) throw new Error(`block ${cid} is not stored on this node`);
      return b;
    }));
    const plan = await planErasure(blocks, Number(o.k), Number(o.m));
    for (const [cid, bytes] of plan.parityBlocks) await store.put(cid, bytes);
    const id = setId(plan.layout);
    const added = await mutateOwnerConfig(repo.path, (now) => {
      if (!now || now.sets.some((x) => x.id === id)) return null;
      now.sets.push({
        id, name: o.name ?? id, createdAt: new Date().toISOString(), layout: plan.layout,
        terms: {
          epochs: BigInt(o.epochs), epochBlocks: BigInt(o.epochBlocks), pricePerGiBEpoch: BigInt(o.price),
          stake: BigInt(o.stake), challenges, token: now.token,
        },
        deals: plan.placement.map((_, index) => ({ index, dealId: null, provider: null })),
      });
      return { cfg: now, out: true };
    });
    if (!added) { print(`already stored as ${id}`); return; }
    print(`${id}: RS(${plan.layout.k},${plan.layout.m}), ${plan.placement.length} shard(s), ${plan.parityBlocks.size} parity block(s) stored. `
      + 'The daemon places the shards with independent providers and keeps them there (GHOSTDRIVE_OWNER_KEY pays).');
  });

program.command('stores').description('files kept under deals, and the provider and deal holding each shard').action(async () => {
  const { readOwnerConfig } = await import('./owner.js');
  const repo = await openRepo(repoPath());
  const cfg = await readOwnerConfig(repo.path);
  const { listPins } = await import('./pins.js');
  const spread = new Map((await listPins(repo.path)).map((p) => [p.id, p]));
  print((cfg?.sets ?? []).map((x) => ({
    id: x.id, name: x.name, k: x.layout.k, m: x.layout.m,
    placed: x.deals.filter((d) => d.dealId !== null).length, shards: x.deals.length,
    operators: spread.get(x.id)?.operators.note,
    deals: x.deals.map((d) => ({ index: d.index, deal: d.dealId === null ? null : String(d.dealId), provider: d.provider?.address ?? null, operator: spread.get(x.id)?.deals[d.index]?.operator ?? null })),
  })));
});

program.command('pin <cap>')
  .description('keep a file on the network in a tier: hot (3 SSD copies, proven every 6 h) or cold (erasure-coded, cheapest); see docs/PINNING.md')
  .option('--tier <tier>', 'hot | cold', 'cold')
  .option('--months <n>', 'how long to keep it (30-day months)', '12')
  .option('--name <name>', 'label for `ghostdrive pins`')
  .option('--quote', 'only show the price; nothing is pinned')
  .option('--replicas <kind>', 'unique (every deal stores its own whitened copy; default for hot) | plain (default for cold)')
  .action(async (cap: string, o: { tier: string; months: string; name?: string; quote?: boolean; replicas?: string }) => {
    if (o.tier !== 'hot' && o.tier !== 'cold') throw new Error('--tier must be hot or cold');
    if (o.replicas !== undefined && o.replicas !== 'unique' && o.replicas !== 'plain') throw new Error('--replicas must be unique or plain');
    const { FsBlockstore } = await import('./fsBlockstore.js');
    const { VerifyingBlockstore } = await import('@ghostdrive/protocol');
    const { join } = await import('node:path');
    const pins = await import('./pins.js');
    const repo = await openRepo(repoPath());
    const store = new VerifyingBlockstore(new FsBlockstore(join(repo.path, 'blocks')));
    const req = { cap, tier: o.tier as 'hot' | 'cold', months: Number(o.months) };
    const { formatTokenUnits } = await import('@ghostdrive/protocol');
    const show = (q: Awaited<ReturnType<typeof pins.quoteForCap>>) => ({
      tier: q.tier, shards: q.shards, layout: `RS(${q.k},${q.m})`, epochs: q.epochs, epochSeconds: q.epochSeconds,
      billedGiBPerShard: q.billedGiBPerShard, usdPerMonth: Number(q.billedUsdPerMonth.toFixed(6)), totalUsd: Number(q.totalUsd.toFixed(6)),
      total: `${formatTokenUnits(q.totalTokens, q.decimals)} ${q.symbol}`, totalBaseUnits: String(q.totalTokens),
      pricePerGiBEpochBaseUnits: String(q.pricePerGiBEpoch), decimals: q.decimals, tokenUsd: q.tokenUsd,
    });
    if (o.quote) { print(show(await pins.quoteForCap(repo.path, store, req))); return; }
    const made = await pins.createPin(repo.path, store, { ...req, name: o.name ?? '', ...(o.replicas ? { uniqueReplicas: o.replicas === 'unique' } : {}) });
    print(made.repriced ? `${made.id}: repriced (no deal was open yet); the daemon opens its deals at the new price`
      : made.already ? `already pinned as ${made.id}` : `${made.id}: pinned ${o.tier}; the daemon opens one deal per shard (GHOSTDRIVE_OWNER_KEY pays)`);
  });


ownerCmd.command('retry').description('ask every provider that refused an offer again on the next keeper pass (within about 75 s), instead of waiting out its cooldown')
  .action(async () => {
    const repo = await openRepo(repoPath());
    const host = repo.config.apiHost === '0.0.0.0' ? '127.0.0.1' : repo.config.apiHost;
    const status = await fetch(`http://${host}:${repo.config.apiPort}/v1/status`, { headers: { authorization: `Bearer ${repo.apiToken}` } })
      .then(async (r) => (r.ok ? await r.json() as { keeper?: { running?: boolean } } : null), () => null);
    const problem = retryProblem(status);
    if (problem) throw new Error(problem);
    await leaveRetryMark(repo.path);
    print('the daemon asks the providers that refused again on its next keeper pass (within about 75 s); its log says how many');
  });

program.command('pins').description('your pins: tier, shards placed, deals and providers').action(async () => {
  const { listPins } = await import('./pins.js');
  print(await listPins((await openRepo(repoPath())).path));
});

program.command('probes').description('retrieval probes: provider scores across owners and the proposed hot rating (preview)').action(async () => {
  const repo = await openRepo(repoPath());
  const res = await api(repo, 'GET', '/v1/probes');
  print(res.ok ? await res.json() : `no probes: ${(await res.json().catch(() => ({ error: res.status })) as { error?: unknown }).error}`);
});

const repairCmd = program.command('repair').description('keep a pin repaired while you are away: a RepairVault budget its providers (and devices you name) may spend on replacement deals, never your wallet');

repairCmd.command('on <id>')
  .description('fund a repair budget for a pin and name its delegates (its providers, plus --delegate wallets); the daemon signs and hands out the ticket')
  .option('--budget <units>', 'budget in payment-token base units (default: every shard placed once more for the full term)')
  .option('--days <n>', 'how long repairs go on (default: the pin\'s term plus 7 days)')
  .option('--delegate <wallets>', 'comma-separated extra delegate wallets: your other devices, a friend\'s node')
  .option('--grace-hours <n>', 'how long your own node has to replace a lost shard before delegates do (default 2 for hot, 6 for cold)')
  .action(async (id: string, o: { budget?: string; days?: string; delegate?: string; graceHours?: string }) => {
    const { readOwnerConfig, mutateOwnerConfig } = await import('./owner.js');
    const { openRepair } = await import('./repair.js');
    const { REPAIR_GRACE_HOT_MS } = await import('@ghostdrive/protocol');
    const { isAddress } = await import('viem');
    const repo = await openRepo(repoPath());
    const cfg = await readOwnerConfig(repo.path);
    const set = cfg?.sets.find((x) => x.id === id);
    if (!cfg || !set) throw new Error(`no pin ${id} (see \`ghostdrive pins\`)`);
    if (!cfg.repairVault) throw new Error('no RepairVault configured: `ghostdrive owner setup … --repair-vault <address>`');
    if (set.repair && !set.repair.exited) throw new Error(`${set.name} already has repairs until ${new Date(set.repair.expiresAt * 1000).toISOString().slice(0, 10)}`);
    const key = process.env.GHOSTDRIVE_OWNER_KEY;
    if (!key) throw new Error('set GHOSTDRIVE_OWNER_KEY (the wallet that funds the budget)');
    const extra = (o.delegate ?? '').split(',').map((a) => a.trim()).filter(Boolean);
    for (const a of extra) if (!isAddress(a)) throw new Error(`not an address: ${a}`);
    const { publicClient, walletClient, chainId } = await chainClients(cfg.rpcUrl, key);
    const send = async (fn: () => Promise<`0x${string}`>) => {
      const hash = await fn();
      const r = await publicClient.waitForTransactionReceipt({ hash });
      if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
      return hash;
    };
    const repair = await openRepair({
      publicClient: publicClient as never, walletClient: walletClient!, chainId, vault: cfg.repairVault, escrow: cfg.escrow, registry: cfg.registry,
      setId: set.id, name: set.name, set, extraDelegates: extra, send,
      ...(o.budget ? { amount: BigInt(o.budget) } : {}),
      ...(o.days ? { expiresAt: Math.floor(Date.now() / 1000) + Math.round(Number(o.days) * 86_400) } : {}),
      ...(o.graceHours ? { graceMs: Math.round(Number(o.graceHours) * 3_600_000) } : set.tier === 'hot' ? { graceMs: REPAIR_GRACE_HOT_MS } : {}),
    });
    // written onto owner.json as it is after the transactions (a daemon may have written meanwhile)
    await mutateOwnerConfig(repo.path, (now) => {
      const s = now?.sets.find((x) => x.id === id);
      if (!now || !s) throw new Error(`pin ${id} disappeared while its budget was funded (budget ${repair.budgetId}): run \`ghostdrive repair on\` again to record it`);
      s.repair = repair;
      return { cfg: now, out: undefined };
    });
    print(`${set.name}: repairs go on while you are away until ${new Date(repair.expiresAt * 1000).toISOString().slice(0, 10)}, budget ${repair.amount}, ${repair.delegates.length} delegate(s). The daemon signs the ticket and hands it to them.`);
  });

repairCmd.command('exit <id>')
  .description('declared exit: no new repairs for this pin and the unspent budget comes back; deals already open run to their end')
  .action(async (id: string) => {
    const { readOwnerConfig, mutateOwnerConfig } = await import('./owner.js');
    const { VAULT_ABI } = await import('./repair.js');
    const repo = await openRepo(repoPath());
    const cfg = await readOwnerConfig(repo.path);
    const set = cfg?.sets.find((x) => x.id === id);
    if (!cfg || !set?.repair || set.repair.exited) throw new Error(`no open repair budget for ${id}`);
    const key = process.env.GHOSTDRIVE_OWNER_KEY;
    if (!key) throw new Error('set GHOSTDRIVE_OWNER_KEY (the budget\'s owner)');
    const { publicClient, walletClient } = await chainClients(cfg.rpcUrl, key);
    const hash = await walletClient!.writeContract({ address: set.repair.vault, abi: VAULT_ABI, functionName: 'exit', args: [set.repair.budgetId], chain: walletClient!.chain });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
    const budgetId = set.repair.budgetId;
    await mutateOwnerConfig(repo.path, (now) => {
      const s = now?.sets.find((x) => x.id === id);
      if (!now || !s?.repair || s.repair.budgetId !== budgetId) return null;
      s.repair.exited = true;
      return { cfg: now, out: undefined };
    });
    print(`${set.name}: repairs ended and the unspent budget returned. Its deals run to their end; nothing is deleted.`);
  });

repairCmd.command('ticket <id>')
  .description('print the signed repair ticket of a pin, to give to a device or friend you named with --delegate (`ghostdrive repair accept <file>` there)')
  .action(async (id: string) => {
    const { readOwnerConfig } = await import('./owner.js');
    const set = (await readOwnerConfig((await openRepo(repoPath())).path))?.sets.find((x) => x.id === id);
    if (!set?.repair?.ticket) throw new Error(`no signed ticket for ${id} yet (the daemon signs it on its next pass)`);
    print(JSON.stringify(set.repair.ticket));
  });

repairCmd.command('accept <file>')
  .description('keep a repair ticket on this node (it repairs that pin with GHOSTDRIVE_REPAIR_KEY or the provider key)')
  .action(async (file: string) => {
    const { readFile } = await import('node:fs/promises');
    const { privateKeyToAccount } = await import('viem/accounts');
    const { acceptTicket } = await import('./repair.js');
    const key = process.env.GHOSTDRIVE_REPAIR_KEY ?? process.env.GHOSTDRIVE_PROVIDER_KEY;
    if (!key) throw new Error('set GHOSTDRIVE_REPAIR_KEY: the delegate wallet the ticket names');
    const me = privateKeyToAccount(key as `0x${string}`).address;
    const reply = await acceptTicket((await openRepo(repoPath())).path, JSON.parse(await readFile(file, 'utf8')) as unknown, me);
    print(reply.accepted ? 'kept: the daemon repairs this pin while its owner is away' : `refused: ${reply.reason}`);
  });

repairCmd.command('status').description('pins you keep repaired, and tickets this node holds for others').action(async () => {
  const { readOwnerConfig } = await import('./owner.js');
  const { readTickets } = await import('./repair.js');
  const repo = await openRepo(repoPath());
  const cfg = await readOwnerConfig(repo.path);
  print({
    mine: (cfg?.sets ?? []).filter((s) => s.repair).map((s) => ({
      id: s.id, name: s.name, until: new Date(s.repair!.expiresAt * 1000).toISOString(), exited: s.repair!.exited === true,
      budget: s.repair!.amount, delegates: s.repair!.delegates.length, signed: Boolean(s.repair!.ticket), handedTo: s.repair!.sentTo?.length ?? 0,
    })),
    holding: (await readTickets(repo.path)).map((h) => ({ name: h.ticket.body.name, owner: h.ticket.body.owner, until: new Date(h.ticket.body.expiresAt * 1000).toISOString() })),
  });
});

program.command('unpin <id>').description('stop keeping a pin: its deals run out and are not replaced').action(async (id: string) => {
  const { unpin } = await import('./pins.js');
  print(await unpin((await openRepo(repoPath())).path, id));
});

program.command('release <id>')
  .description('free this disk: delete the local copy of a stored file once every shard is held by an Active deal that has proven at least once')
  .action(async (id: string) => {
    const { readOwnerConfig } = await import('./owner.js');
    const { blocksOf, KeyRing, shardBlocks, VaultIndex } = await import('@ghostdrive/protocol');
    const { FsBlockstore } = await import('./fsBlockstore.js');
    const { FsVaultKV } = await import('./repo.js');
    const { join } = await import('node:path');
    const repo = await openRepo(repoPath());
    const cfg = await readOwnerConfig(repo.path);
    const set = cfg?.sets.find((x) => x.id === id);
    if (!cfg || !set) throw new Error(`no stored file ${id} (see \`ghostdrive stores\`)`);
    const { publicClient } = await chainClients(cfg.rpcUrl);
    const abi = [{
      type: 'function', name: 'deals', stateMutability: 'view', inputs: [{ type: 'uint256' }],
      outputs: ['address', 'address', 'address', 'bytes32', 'uint64', 'uint64', 'uint64', 'uint64', 'uint128', 'uint128', 'uint64', 'uint64', 'uint8', 'uint8', 'uint8'].map((type) => ({ type })),
    }] as const;
    for (const d of set.deals) {
      if (d.dealId === null) throw new Error(`shard ${d.index} is not placed yet; nothing deleted`);
      const deal = await publicClient.readContract({ address: cfg.escrow, abi, functionName: 'deals', args: [d.dealId] }) as readonly unknown[];
      if (deal[13] !== 1 || (deal[11] as bigint) < 1n) throw new Error(`shard ${d.index} (deal ${d.dealId}) is not Active with a proof yet; nothing deleted`);
    }
    const store = new FsBlockstore(join(repo.path, 'blocks'));
    const target = new Set<string>();
    for (let i = 0; i < set.deals.length; i++) for (const cid of shardBlocks(set.layout, i)) target.add(cid);
    // A block can also belong to a vault file that was never stored with providers (identical or convergent
    // chunks are shared). That file has no deal to rebuild from, so its blocks stay; only the stored file
    // itself — the vault entry whose blocks are exactly this layout's data blocks — is released.
    const data = set.layout.stripes.flatMap((s) => s.data.filter(Boolean));
    const keep = new Set<string>();
    const index = new VaultIndex(new FsVaultKV(join(repo.path, 'index')), await KeyRing.fromRootMaterial(repo.vaultRoot));
    for (const entry of await index.list()) {
      let blocks: string[];
      try { blocks = await blocksOf(store, entry.capString); } catch { blocks = [entry.cid]; }
      if (blocks.length === data.length && blocks.every((cid, i) => cid === data[i])) continue;
      for (const cid of blocks) if (target.has(cid)) keep.add(cid);
    }
    let removed = 0;
    let kept = 0;
    for (const cid of target) {
      if (!(await store.has(cid))) continue;
      if (keep.has(cid)) { kept += 1; continue; }
      await store.delete(cid); removed += 1;
    }
    print(`${set.name}: ${removed} local block(s) deleted.${kept ? ` ${kept} block(s) kept: a vault file that is not stored still uses them.` : ''} Reads fetch from the providers and rebuild from any ${set.layout.k} of ${set.deals.length} shards.`);
  });

/** Run the shard keeper inside the daemon when files are stored and the owner key is present; probe them either way. */
async function maybeStartKeeper(repo: Repo, node: GhostNode): Promise<import('./retrievalProber.js').RetrievalProber | null> {
  const { readOwnerConfig, daemonOwnerWriter, adoptNewSets } = await import('./owner.js');
  const cfg = await readOwnerConfig(repo.path);
  if (!cfg?.rpcUrl) return null;
  // Reads of stored files rebuild lost blocks from the other shards, with or without the key; unique replicas are read
  // through their deals' whitened copies, with the set key this node derives from its vault root.
  const { replicaDealKey, replicaSetKey, shardBlocks: shardsOf } = await import('@ghostdrive/protocol');
  const setKeyOf = (set: { id: string; uniqueReplicas?: 1 }): Uint8Array | null => {
    if (!set.uniqueReplicas) return null;
    try { return replicaSetKey(repo.vaultRoot, set.id); } catch { return null; }
  };
  const readCopies = (set: import('./owner.js').StoredSet): void => {
    const k = setKeyOf(set);
    if (!k) return;
    for (const d of set.deals) if (d.replica) node.replicas.add({ plain: shardsOf(set.layout, d.index), record: d.replica, dealKey: replicaDealKey(k, d.index, d.replica.nonce) });
  };
  for (const x of cfg.sets) { node.reader.addLayout(x.layout); readCopies(x); }
  const sets = cfg.sets;
  let keeper: import('./replacement.js').ShardKeeper | null = null;
  const prober = await startProber(repo, node, () => sets, (setId, index) => {
    const set = sets.find((x) => x.id === setId);
    if (set && keeper?.retire(set, index)) print(`keeper: moving shard ${index} of ${set.name} (reads keep failing)`);
  });
  const key = process.env.GHOSTDRIVE_OWNER_KEY;
  if (!key) { if (cfg.sets.length) print('keeper: files stored but GHOSTDRIVE_OWNER_KEY is not set; not keeping deals'); return prober; }
  const { ShardKeeper } = await import('./replacement.js');
  const { cohortSources } = await import('./pins.js');
  const { publicClient, walletClient, chainId } = await chainClients(cfg.rpcUrl, key);
  // Persist after every change; adopt sets a concurrent `ghostdrive store` wrote first, so they are never dropped.
  // Every daemon write goes through one writer: under the owner lock, after adopting what the CLI or the API wrote first
  // (new pins, unpins, reprices, repair budgets), so none is lost or undone; it stops if `owner setup` moved the escrow.
  const owner = daemonOwnerWriter(repo.path, sets, cfg, {
    adopted: (added) => { for (const x of added) { node.reader.addLayout(x.layout); readCopies(x); print(`keeper: keeping ${x.name}`); } },
    moved: (message) => {
      print(`keeper: ${message}; not writing owner.json and not keeping deals until then`);
      keeper?.stop();
      // refunds still go out (cancels, withdrawals of the main and every deal wallet); whatever is left is listed with the
      // command to finish it by hand
      void keeper?.stopReport(cfg.rpcUrl, cfg.repairVault).then((lines) => { for (const l of lines) print(`keeper: ${l}`); }).catch(() => undefined);
    },
  });
  const persist = () => owner.write(() => (pool.state ? { dealWallets: pool.state } : {}));
  // a move `owner setup` made while no daemon ran: nothing is kept, topped up or spent until a restart on the new escrow
  if (!(await owner.check())) return prober;
  // Unlinkable pins pay from fresh deal wallets (dealWallets.ts), kept funded ahead of need from the main wallet.
  const { DealWalletPool } = await import('./dealWallets.js');
  const { DEV_WINDOW } = await import('@ghostdrive/protocol');
  const dev = process.env.GHOSTDRIVE_DEAL_SPREAD === 'dev';
  const pool = new DealWalletPool({
    ownerKey: key as `0x${string}`, publicClient: publicClient as never, main: walletClient!, rpcUrl: cfg.rpcUrl,
    token: cfg.token, escrow: cfg.escrow, state: cfg.dealWallets ?? { next: 0, wallets: [] },
    save: (state) => owner.write(() => ({ dealWallets: state })),
    ...(dev ? { fundingDelay: DEV_WINDOW, firstDealDelay: DEV_WINDOW } : {}),
    // once `owner setup` moved the escrow nothing more is spent: no top-ups
    canSpend: () => !owner.stopped,
    onEvent: (line) => print(`keeper: ${line}`),
  });
  const usesPool = () => sets.some((x) => x.unlinkable && !x.paused);
  setInterval(() => { if (usesPool() && !owner.stopped) void pool.tick().catch((err: unknown) => print(`keeper: deal wallets: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)); }, 60_000).unref();
  // wallets a crash left taken before any createDeal are free; marks an older build wrote are migrated once
  void pool.recover().then(() => pool.forgetUnpaid()).catch(() => 0).then(() => (usesPool() ? pool.tick() : undefined)).catch(() => undefined);
  const { adoptFromChain, deliverTicket, refreshTicket, sendRepairTicket } = await import('./repair.js');
  keeper = new ShardKeeper({
    publicClient: publicClient as never, walletClient: walletClient!, escrow: cfg.escrow, registry: cfg.registry,
    // repair deals a delegate opened through the RepairVault are owned by the vault, not by a deal wallet: adopting one
    // only records its deal id, so the two paths never pay for the same shard
    node: node.libp2p, network: node.network, sets, dealWallets: pool,
    // checked right before every transaction: a pass in flight when the move is seen stops there
    canSpend: () => !owner.stopped,
    // who refused and how many deal wallets each tied to a file survive a restart
    ...(cfg.keeperMemory ? { memory: cfg.keeperMemory } : {}),
    saveMemory: (memory) => owner.write(() => ({ keeperMemory: memory })),
    ...(dev ? { spread: DEV_WINDOW, repairSpread: DEV_WINDOW } : {}),
    // A shard a delegate already replaced through the RepairVault while this node was away is adopted, not paid twice.
    adopt: async (set, shard) => {
      const r = (set as import('./owner.js').StoredSet).repair;
      return r?.ticket && !r.exited ? adoptFromChain(publicClient as never, r.ticket.body)(set, shard) : null;
    },
    ...(cfg.allowSameSubnet ? { allowSameSubnet: true } : {}),
    cohorts: cohortSources(cfg), rebalance: cfg.rebalanceCohorts !== false,
    ...(cfg.excludeOperators ? { excludeOperators: cfg.excludeOperators } : {}),
    ...(cfg.tokenUsd ? { tokenUsd: cfg.tokenUsd } : {}), ...(cfg.maxDealUsd ? { maxDealUsd: cfg.maxDealUsd } : {}),
    replicaKey: (set) => setKeyOf(set as import('./owner.js').StoredSet),
    onChange: async (set) => { readCopies(set as import('./owner.js').StoredSet); await persist(); },
    onEvent: (e) => print(`keeper: ${e.kind}${e.index !== undefined ? ` shard ${e.index}` : ''}${e.dealId !== undefined ? ` deal ${e.dealId}` : ''} ${e.detail}`),
  });
  // Pick up files stored while the daemon runs; sign and hand out repair tickets (`ghostdrive repair on`).
  setInterval(() => {
    if (owner.stopped) return;
    // `ghostdrive owner retry` leaves this mark: every provider that refused is asked again on the next pass. A mark
    // that came within a minute of the last retry is left again, so it is applied once the minute is over.
    void takeRetryMark(repo.path).then(async (asked) => {
      if (!asked) return;
      const n = keeper?.clearRefusals() ?? null;
      if (n === null) { await leaveRetryMark(repo.path); return; }
      print(`keeper: asking ${n} provider(s) that refused again on the next pass`);
    }).catch((err: unknown) => print(`keeper: retry: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`));
    void readOwnerConfig(repo.path).then(async (disk) => {
      if (!(await owner.check())) return;
      for (const x of disk ? adoptNewSets(sets, disk.sets) : []) { node.reader.addLayout(x.layout); readCopies(x); print(`keeper: keeping ${x.name}`); }
      let changed = false;
      for (const x of sets) {
        if (!x.repair) continue;
        // the owner replaced a shard itself: the ticket's deals are stale, so it is reissued
        if (await refreshTicket(x.repair, publicClient as never, cfg.escrow, x).catch(() => false)) changed = true;
        if (await deliverTicket(x.repair, node.identity, (endpoint, t) => sendRepairTicket(node.libp2p, endpoint, t), setKeyOf(x)).catch(() => false)) {
          changed = true;
          print(`repair: ${x.name} ticket signed, held by ${x.repair.sentTo?.length ?? 0} of ${x.repair.delegates.length} delegate(s)`);
        }
      }
      if (changed) await persist();
    }).catch((err: unknown) => print(`keeper: owner.json: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`));
  }, 15_000).unref();
  // a move `owner setup` made before this point: nothing is kept or spent
  if (!(await owner.check())) return prober;
  keeper.start();
  print(`keeper: keeping ${sets.length} file(s) as ${walletClient!.account.address} on chain ${chainId}`);
  return prober;
}

/**
 * Retrieval probes of the placed shards (retrievalProber.ts): random reads through the ordinary block exchange,
 * a signed daily report on the rendezvous relays. GHOSTDRIVE_PROBES=off turns them off. On a Mac they pause while it
 * runs on battery (`pmset -g batt`, read every ten minutes).
 */
async function startProber(
  repo: Repo, node: GhostNode,
  sets: () => readonly import('./owner.js').StoredSet[],
  onRepair: (setId: string, index: number) => void,
): Promise<import('./retrievalProber.js').RetrievalProber | null> {
  if (process.env.GHOSTDRIVE_PROBES === 'off') return null;
  const { RetrievalProber } = await import('./retrievalProber.js');
  const client = new RendezvousClient(node.libp2p);
  let onBattery = false;
  if (process.platform === 'darwin') {
    const { execFile } = await import('node:child_process');
    const check = (): void => { execFile('pmset', ['-g', 'batt'], (err, out) => { onBattery = !err && /'Battery Power'/.test(out); }); };
    check();
    setInterval(check, 10 * 60_000).unref();
  }
  const prober = new RetrievalProber({
    libp2p: node.libp2p, identity: node.identity, repoPath: repo.path,
    fetchManyFrom: (peer, cids, ms) => node.exchange.fetchManyFrom(peer, cids, ms),
    targets: () => sets().filter((s) => !s.paused).flatMap((s) => s.deals.flatMap((d) => (d.provider && d.dealId !== null
      ? [{ setId: s.id, index: d.index, provider: d.provider.address.toLowerCase(), endpoint: d.provider.endpoint, layout: s.layout, ...(d.replica ? { cids: d.replica.cids } : {}) }] : []))),
    conditions: () => ({ onBattery }),
    onRepair: (setId, index) => onRepair(setId, index),
    rendezvous: {
      publish: async (key, blob) => {
        let filed = 0;
        for (const server of client.candidates().slice(0, 6)) {
          if (filed >= 2) break;
          await client.ask(server, key, { blob, addrs: [] }, 8000);
          if (client.servers.has(server.toString())) filed++;
        }
        return filed;
      },
      collect: async (key) => {
        for (const server of client.candidates().slice(0, 4)) {
          const entries = await client.ask(server, key, null, 8000);
          if (client.servers.has(server.toString())) return entries.map((e) => decodeBlob(e.blob));
        }
        return [];
      },
    },
    log: (line) => print(line),
  });
  prober.start();
  return prober;
}

program.command('audit').description('proof-of-storage self audit: a sample of 64 blocks, or every block with --full')
  .option('--full', 'read and verify every block this node holds')
  .option('--repair', 'fetch every block that fails again from your other devices, the backup or peers')
  .action(async (o: { full?: boolean; repair?: boolean }) => {
    const repo = await openRepo(repoPath());
    print(await (await api(repo, 'POST', '/v1/audit', { full: o.full === true, repair: o.repair === true })).json());
  });

// ── The node as the user's model host ──
const aiCmd = program.command('ai').description('the model this node answers with (Ollama here, or an OpenAI-compatible endpoint with your key)');

aiCmd.command('set').description('configure the model host')
  .option('--kind <kind>', 'ollama | openai')
  .option('--url <baseUrl>', 'Ollama address or the OpenAI-compatible base URL')
  .option('--model <name>', 'model name, e.g. qwen3.5:4b')
  .option('--key <apiKey>', 'API key for an openai endpoint (stored in config.json, mode 0600)')
  .action(async (o: { kind?: string; url?: string; model?: string; key?: string }) => {
    const repo = await openRepo(repoPath());
    const kind = o.kind === 'openai' ? 'openai' : o.kind === 'ollama' ? 'ollama' : repo.config.ai.kind;
    const ai = {
      ...repo.config.ai, kind,
      ...(o.url ? { baseUrl: o.url } : {}), ...(o.model ? { model: o.model } : {}), ...(o.key ? { apiKey: o.key } : {}),
    };
    const next = await setConfig(repo.path, { ai });
    const status = await new AiUpstream(next.ai).status();
    print(status.ok ? `ai ready: ${status.model} via ${status.kind}` : `saved; not ready yet: ${status.error}`);
    print('restart the daemon to apply');
  });

cliPoint('ai-after-set', aiCmd, cliCtx);
cliPoint('after-ai', program, cliCtx);

aiCmd.command('status').description('is the configured model reachable?').action(async () => {
  const repo = await openRepo(repoPath());
  print(await new AiUpstream(repo.config.ai).status());
});

const meshCmd = program.command('mesh').description('Ghost Mesh: the private network of your own devices, and tunnels to their local services');

meshCmd.command('status').description('mesh epoch, devices connected over the mesh, revoked devices').action(async () => {
  const repo = await openRepo(repoPath());
  const status = (await (await api(repo, 'GET', '/v1/mesh')).json()) as Record<string, unknown>;
  print({ ...status, services: repo.config.meshServices, tunnels: repo.config.meshTunnels });
});

meshCmd.command('join <addr>').description('prove to one of your devices (multiaddr or peer id) that this node holds the same vault')
  .action(async (addr: string) => {
    const repo = await openRepo(repoPath());
    print(await (await api(repo, 'POST', '/v1/mesh/join', { addr })).json());
  });

meshCmd.command('allow <name> <port>').description('let your other devices open a tunnel to 127.0.0.1:<port> on this machine (e.g. ollama 11434)')
  .action(async (name: string, port: string) => {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error('a service name is lower-case letters, digits and dashes');
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('port must be 1–65535');
    const repo = await openRepo(repoPath());
    await setConfig(repo.path, { meshServices: { ...repo.config.meshServices, [name]: p } });
    print(`${name} on 127.0.0.1:${p} is open to your own devices over the mesh (and nobody else); restart the daemon to apply`);
  });

meshCmd.command('deny <name>').description('close a service to the mesh').action(async (name: string) => {
  const repo = await openRepo(repoPath());
  const next = { ...repo.config.meshServices };
  delete next[name];
  await setConfig(repo.path, { meshServices: next });
  print(`${name} closed; restart the daemon to apply`);
});

const tunnelCmd = meshCmd.command('tunnel').description('local ports that reach a service on another of your devices');
tunnelCmd.command('add <name>').description('listen on 127.0.0.1:<local> and forward to <name> on the remote device')
  .requiredOption('--remote <addr>', "the other device: a multiaddr ending in /p2p/<peer id>, or its peer id")
  .requiredOption('--local <port>', 'local port to listen on (127.0.0.1)')
  .action(async (name: string, o: { remote: string; local: string }) => {
    const local = Number(o.local);
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error('a service name is lower-case letters, digits and dashes');
    if (!Number.isInteger(local) || local < 1 || local > 65535) throw new Error('--local must be a port 1–65535');
    const repo = await openRepo(repoPath());
    const tunnels = [...repo.config.meshTunnels.filter((t) => t.name !== name), { name, remote: o.remote, local }];
    await setConfig(repo.path, { meshTunnels: tunnels });
    print(`tunnel ${name}: 127.0.0.1:${local} → ${o.remote}; restart the daemon to apply`);
  });
tunnelCmd.command('remove <name>').action(async (name: string) => {
  const repo = await openRepo(repoPath());
  await setConfig(repo.path, { meshTunnels: repo.config.meshTunnels.filter((t) => t.name !== name) });
  print(`tunnel ${name} removed; restart the daemon to apply`);
});

cliPoint('after-mesh', program, cliCtx);

program.command('id').description("this node's Ghost ID (the owner's address on the network) and mailbox key").action(async () => {
  const repo = await openRepo(repoPath());
  const keys = await KeyRing.fromRootMaterial(repo.vaultRoot);
  const [id, box] = await Promise.all([keys.identity(), keys.mailbox()]);
  print({ ghostId: id.ghostId, boxKey: box.boxKey, ...(repo.config.alias ? { alias: repo.config.alias } : {}) });
});

program.command('alias <name>').description('the alias claim this node answers with (register it on Base from a client)').action(async (name: string) => {
  const clean = normalizeAlias(name);
  const err = aliasError(clean);
  if (err) throw new Error(`alias: ${err}`);
  await setConfig(repoPath(), { alias: clean });
  print(`alias @${clean} (restart the daemon to apply)`);
});

program.command('inbox').description('envelopes received for the owner, waiting for a client to collect them').action(async () => {
  const repo = await openRepo(repoPath());
  print(await (await api(repo, 'GET', '/v1/inbox')).json());
});

program.command('send <ghostId> <text>').description("seal a message to a Ghost ID with this node's keys and deliver it (or queue it)")
  .option('--at <when>', 'deliver at this time (ISO 8601, or "+2h", "+30m")')
  .option('--box <boxKey>', "the recipient's mailbox key if the swarm lookup cannot find it")
  .action(async (ghostId: string, text: string, opts: { at?: string; box?: string }) => {
    const repo = await openRepo(repoPath());
    const keys = await KeyRing.fromRootMaterial(repo.vaultRoot);
    const [id, box] = await Promise.all([keys.identity(), keys.mailbox()]);
    let boxKey = opts.box;
    if (!boxKey) {
      const res = await api(repo, 'POST', '/v1/lookup', { ghostId }).catch(() => null);
      const found = res ? ((await res.json()) as { record?: { boxKey: string } }).record : undefined;
      if (!found) throw new Error('nobody is receiving for that Ghost ID right now; pass --box <boxKey> from their QR or card');
      boxKey = found.boxKey;
    }
    const env = await sealMessage(id, box, { ghostId, boxKey }, { text, at: Date.now(), ...(repo.config.alias ? { alias: repo.config.alias } : {}) });
    const at = opts.at ? parseWhen(opts.at) : Date.now();
    print(await (await api(repo, 'POST', '/v1/send', { envelope: env, at })).json());
  });

/** "+2h", "+30m", "+1d" or an ISO 8601 time. */
function parseWhen(s: string): number {
  const rel = /^\+(\d+)([mhd])$/.exec(s.trim());
  if (rel) return Date.now() + Number(rel[1]) * { m: 60_000, h: 3600_000, d: 86_400_000 }[rel[2] as 'm' | 'h' | 'd']!;
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error('--at: use ISO 8601 or +30m / +2h / +1d');
  return t;
}

program.command('memory').description('the memory index on this node: passages, sources, what is pending')
  .option('--off', 'turn the memory index off (restart the daemon to apply)')
  .option('--on', 'turn it on (needs `ghostdrive backup on`)')
  .action(async (o: { off?: boolean; on?: boolean }) => {
    if (o.off || o.on) { await setConfig(repoPath(), { memory: !!o.on }); print(`memory ${o.on ? 'on' : 'off'}; restart the daemon to apply`); return; }
    const repo = await openRepo(repoPath());
    print(await (await api(repo, 'GET', '/v1/memory')).json());
  });

program.command('mcp').description('serve this node to an agent over the Model Context Protocol (stdio): memory, files, messages')
  .action(async () => {
    // A bridge to the running daemon's /v1/mcp with the agent token: the same tools an agent inside a client
    // gets, and the same approvals (with no approval provider installed, sending and sharing are refused).
    // It never holds the full API token or the vault keys, so a prompt injection cannot walk around the approvals.
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const { agentToken } = await import('./api.js');
    const repo = await openRepo(repoPath());
    const target = apiTarget(repo);
    const base = target.base;
    // the listener proves it holds this repository's token before any token is sent, and again before every request:
    // this bridge runs for hours and the port can change hands when the daemon restarts
    const proof = await proveApi(target, repo.apiToken, false);
    if (proof === 'down') throw new Error('start the node first (`ghostdrive daemon`, or start it as a service): the MCP tools run inside it, under its approvals');
    if (proof === 'foreign') throw new Error(`the program on ${target.address} is not this repository's daemon (it did not prove it holds the token); nothing was sent`);
    const provingFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      if ((await proveApi(target, repo.apiToken, false)) !== 'ok') throw new Error('the node on its port did not prove itself; the request was not sent');
      return fetch(input, init);
    };
    const remote = new StreamableHTTPClientTransport(new URL(`${base}/v1/mcp`), { fetch: provingFetch, requestInit: { headers: { authorization: `Bearer ${agentToken(repo.apiToken)}` } } });
    const local = new StdioServerTransport();
    local.onmessage = (m) => { void remote.send(m).catch((err: unknown) => console.error(`ghostdrive mcp: ${err instanceof Error ? err.message : String(err)}`)); };
    remote.onmessage = (m) => { void local.send(m); };
    remote.onerror = (err) => console.error(`ghostdrive mcp: ${err.message}`);
    local.onclose = () => { void remote.close(); };
    await remote.start();
    await local.start();
    // stdout is the protocol channel; say hello on stderr only.
    console.error(`ghostdrive mcp: serving on stdio through ${base}/v1/mcp (sending needs an approval provider)`);
  });

program.command('connector').argument('[action]', 'on, off, rotate (revoke every link) or link (print it)', 'link')
  .option('--public <url>', 'the https address your tunnel gives this node, e.g. https://abc.trycloudflare.com')
  .description('a link that connects ChatGPT or Claude on the web to this node\u2019s memory over MCP (the same tools, more restricted, and the same approvals as `ghostdrive mcp`)')
  .action(async (action: string, o: { public?: string }) => {
    const { connectorSecret } = await import('./api.js');
    let repo = await openRepo(repoPath());
    if (action === 'on') await setConfig(repo.path, { connector: true });
    else if (action === 'off') await setConfig(repo.path, { connector: false });
    else if (action === 'rotate') await setConfig(repo.path, { connectorEpoch: repo.config.connectorEpoch + 1 });
    else if (action !== 'link') throw new Error('use on, off, rotate or link');
    repo = await openRepo(repoPath());
    if (!repo.config.connector) { print('connector: off. `ghostdrive connector on`, then restart the daemon.'); return; }
    const path = `/mcp/${connectorSecret(repo.apiToken, repo.config.connectorEpoch)}`;
    const base = (o.public ?? '').replace(/\/+$/, '');
    print(`connector: on${action === 'link' ? '' : ' (restart the daemon to apply)'}`);
    print(base ? `link: ${base}${path}` : `local link: http://127.0.0.1:${repo.config.apiPort}${path}`);
    if (!base) print(`ChatGPT and Claude reach it over https: e.g. \`cloudflared tunnel --url http://127.0.0.1:${repo.config.apiPort}\`, then \`ghostdrive connector link --public <the https address>\`.`);
    print('Paste the link in ChatGPT (Settings › Connectors › Create) or Claude (Settings › Connectors › Add custom connector), no authentication.');
    print('The link is the key: it reads your memory and files; sending and sharing never happen through it without an approval. `ghostdrive connector rotate` revokes it.');
  });

const apiCmd = program.command('api').description('local API access for clients');
apiCmd.command('token').description('print the API token a client needs to reach this node').action(async () => {
  const repo = await openRepo(repoPath());
  print(repo.apiToken);
});
apiCmd.command('allow <origin>').description('allow a browser origin (e.g. https://client.example.com) to call the API').action(async (origin: string) => {
  const repo = await openRepo(repoPath());
  const clean = origin.replace(/\/+$/, '');
  const corsOrigins = [...new Set([...repo.config.corsOrigins, clean])];
  await setConfig(repo.path, { corsOrigins });
  print(`allowed origins: ${corsOrigins.join(', ')} (restart the daemon to apply)`);
});

loadProductEntry().then(() => { applyCliPoints(); return program.parseAsync(); }).catch((err: unknown) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
