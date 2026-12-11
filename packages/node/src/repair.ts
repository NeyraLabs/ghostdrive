/**
 * Delegated repair: a pin stays repaired while its owner is away (contracts/RepairVault.sol, protocol repairTicket.ts).
 *
 * Owner side, while online (`ghostdrive repair on`): reads each shard's storage root from its deal, funds a RepairVault
 * budget for the file (default: the price of the pin once more, until the pin's end plus a week), names the delegates
 * (default: every provider of the pin, plus any wallets the owner adds, e.g. its other devices), signs a repair ticket
 * with its Ghost ID and hands it to each provider over /ghostdrive/repair-ticket/1.0.0.
 *
 * Delegate side (any node holding a ticket and a delegate key, GHOSTDRIVE_REPAIR_KEY or the provider key): a
 * ShardKeeper in delegate mode over the ticket's file. It never places a first shard and never moves one. When a
 * shard's deal Fails it waits the ticket's grace period (the owner's keeper replaces it within minutes when the owner
 * is online), plus a stagger by its rank in the shard's delegate order; then, unless someone already replaced the
 * shard (a deal by the owner's wallet or a vault repair for the same root, read from the chain), it rebuilds the shard
 * from the surviving providers — ciphertext only, the ticket carries no key — and opens the replacement deal through
 * the vault, paid from the budget. The vault refuses anything outside the ticket's file, budget, caps and term.
 *
 * Three states (protocol `custodyOf`): host-failed → repaired; owner-away → repaired until the budget ends, nothing
 * removed; exited (`ghostdrive repair exit`) → no new repairs, open deals run to their end. No surviving copy is
 * ever deleted to keep "all or nothing".
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { multiaddr } from '@multiformats/multiaddr';
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { keccak256, parseEventLogs, toHex as viemHex } from 'viem';
import {
  REPAIR_GRACE_MS, fromHex, repairProof, repairRootsHash, repairWaitMs, segmentTag, signRepairTicket, ticketPadsShards, toHex as hexOf, verifyRepairTicket,
  type Blockstore, type CohortSources, type ReplicaRecord, type RepairShard, type RepairTicketBody, type Signer, type SignedRepairTicket,
} from '@ghostdrive/protocol';
import { readListings, type ProviderListing } from './market.js';
import { ShardKeeper, type DealPayer, type KeeperEvent, type ShardDeal, type ShardSet } from './replacement.js';

export const REPAIR_TICKET_PROTOCOL = '/ghostdrive/repair-ticket/1.0.0';
const MAX_FRAME = 4 * 1024 * 1024;
const GiB = 1024 ** 3;
const STATUS = { Open: 0, Active: 1 } as const;

export const VAULT_ABI = [
  {
    type: 'function', name: 'open', stateMutability: 'nonpayable',
    inputs: [
      { name: 'setId', type: 'bytes32' }, { name: 'token', type: 'address' }, { name: 'amount', type: 'uint128' },
      { name: 'rootsHash', type: 'bytes32' }, { name: 'expiresAt', type: 'uint64' }, { name: 'maxEpochs', type: 'uint64' },
      { name: 'maxPricePerEpoch', type: 'uint128' }, { name: 'delegates', type: 'address[]' }, { name: 'uniqueReplicas', type: 'bool' },
    ],
    outputs: [{ name: 'id', type: 'bytes32' }],
  },
  {
    type: 'function', name: 'repair', stateMutability: 'nonpayable',
    inputs: [
      { name: 'id', type: 'bytes32' }, { name: 'root', type: 'bytes32' }, { name: 'index', type: 'uint32' }, { name: 'proof', type: 'bytes32[]' },
      { name: 'provider', type: 'address' }, { name: 'segmentCount', type: 'uint64' }, { name: 'epochs', type: 'uint64' },
      { name: 'epochBlocks', type: 'uint64' }, { name: 'pricePerEpoch', type: 'uint128' }, { name: 'stake', type: 'uint128' },
      { name: 'challenges', type: 'uint8' }, { name: 'replicaNonce', type: 'bytes16' },
    ],
    outputs: [{ name: 'dealId', type: 'uint256' }],
  },
  { type: 'function', name: 'cancel', stateMutability: 'nonpayable', inputs: [{ name: 'dealId', type: 'uint256' }], outputs: [] },
  { type: 'function', name: 'exit', stateMutability: 'nonpayable', inputs: [{ name: 'id', type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'budgetId', stateMutability: 'pure', inputs: [{ name: 'owner', type: 'address' }, { name: 'setId', type: 'bytes32' }], outputs: [{ type: 'bytes32' }] },
  {
    type: 'function', name: 'budgets', stateMutability: 'view', inputs: [{ name: '', type: 'bytes32' }],
    outputs: [
      { name: 'owner', type: 'address' }, { name: 'token', type: 'address' }, { name: 'rootsHash', type: 'bytes32' },
      { name: 'expiresAt', type: 'uint64' }, { name: 'maxEpochs', type: 'uint64' }, { name: 'maxPricePerEpoch', type: 'uint128' },
      { name: 'balance', type: 'uint128' }, { name: 'exited', type: 'bool' }, { name: 'uniqueReplicas', type: 'bool' },
    ],
  },
  {
    type: 'event', name: 'RepairOpened', inputs: [
      { name: 'id', type: 'bytes32', indexed: true }, { name: 'dealId', type: 'uint256', indexed: true },
      { name: 'provider', type: 'address', indexed: true }, { name: 'root', type: 'bytes32', indexed: false },
      { name: 'index', type: 'uint32', indexed: false }, { name: 'delegate', type: 'address', indexed: false },
      { name: 'replicaNonce', type: 'bytes16', indexed: false },
    ],
  },
] as const;

const ESCROW_ABI = [
  {
    type: 'function', name: 'deals', stateMutability: 'view', inputs: [{ name: '', type: 'uint256' }],
    outputs: ['address', 'address', 'address', 'bytes32', 'uint64', 'uint64', 'uint64', 'uint64', 'uint128', 'uint128', 'uint64', 'uint64', 'uint8', 'uint8', 'uint8'].map((type) => ({ type })),
  },
  {
    type: 'event', name: 'DealCreated', inputs: [
      { name: 'id', type: 'uint256', indexed: true }, { name: 'owner', type: 'address', indexed: true },
      { name: 'provider', type: 'address', indexed: true }, { name: 'root', type: 'bytes32', indexed: false },
      { name: 'segmentCount', type: 'uint64', indexed: false },
    ],
  },
] as const;
const ERC20_ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;

type Wallet = WalletClient<Transport, Chain | undefined, Account>;
const lower = (a: string): string => a.toLowerCase();
const hex = (s: string): Hex => (s.startsWith('0x') ? s : `0x${s}`) as Hex;
const strip = (s: string): string => s.replace(/^0x/i, '').toLowerCase();

/** The vault's bytes32 for a stored file's id. */
export const vaultSetId = (setId: string): Hex => keccak256(viemHex(setId));

/** What owner.json keeps about a pin's repair budget. */
export interface SetRepair {
  readonly vault: Address;
  readonly budgetId: Hex;
  /** Unix seconds. */
  readonly expiresAt: number;
  readonly delegates: readonly string[];
  readonly amount: string;
  exited?: boolean;
  /** What the ticket says; the daemon signs it with the node's Ghost ID (the CLI does not hold the vault keys). */
  readonly body: RepairTicketBody;
  ticket?: SignedRepairTicket;
  /** Delegate wallets that took the ticket. */
  sentTo?: string[];
}

// ───────────────────────────── owner side ─────────────────────────────

/**
 * The numeric options of `ghostdrive repair on`, as decimal text: `--budget` is a whole number of token
 * units the vault can hold (1..2^128-1), `--days` a positive number of days still in the future once
 * rounded to seconds, `--grace-hours` a non-negative number of hours. Number()/BigInt() alone read
 * `0x10` as 16, a negative budget/days reached the chain (an approve, then a vault revert or an empty
 * budget), and a fractional budget threw a raw SyntaxError after the chain clients were built.
 */
export function repairOnTerms(
  o: { budget?: string; days?: string; graceHours?: string }, nowMs = Date.now(),
): { amount?: bigint; expiresAt?: number; graceMs?: number } {
  const decimal = (flag: string, value: string): number => {
    if (!/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) throw new Error(`${flag} is a decimal number, 0 or more`);
    return Number(value);
  };
  const out: { amount?: bigint; expiresAt?: number; graceMs?: number } = {};
  if (o.budget !== undefined) {
    if (!/^\d+$/.test(o.budget) || BigInt(o.budget) < 1n || BigInt(o.budget) > 2n ** 128n - 1n) {
      throw new Error('--budget is a whole number of token units from 1 to 2^128-1');
    }
    out.amount = BigInt(o.budget);
  }
  if (o.days !== undefined) {
    const days = decimal('--days', o.days);
    const nowSec = Math.floor(nowMs / 1000);
    const expiresAt = nowSec + Math.round(days * 86_400);
    if (!(days > 0) || !Number.isSafeInteger(expiresAt) || expiresAt <= nowSec) throw new Error('--days must leave the repair budget expiring in the future');
    out.expiresAt = expiresAt;
  }
  if (o.graceHours !== undefined) {
    const graceMs = Math.round(decimal('--grace-hours', o.graceHours) * 3_600_000);
    if (!Number.isSafeInteger(graceMs)) throw new Error('--grace-hours is a decimal number, 0 or more');
    out.graceMs = graceMs;
  }
  return out;
}

export interface OpenRepairOptions {
  readonly publicClient: PublicClient;
  readonly walletClient: Wallet;
  readonly chainId: number;
  readonly vault: Address;
  readonly escrow: Address;
  readonly registry: Address;
  readonly setId: string;
  readonly name: string;
  readonly set: ShardSet;
  /** Budget in token units; default: every shard placed once more for the set's full term. */
  readonly amount?: bigint;
  /** Unix seconds; default: now + the set's term (epochs × epoch length, seconds on drand chains) + 7 days. */
  readonly expiresAt?: number;
  /** Extra delegate wallets (the owner's other devices, a friend's node); the set's providers are always included. */
  readonly extraDelegates?: readonly string[];
  readonly graceMs?: number;
  readonly send: (fn: () => Promise<Hex>) => Promise<Hex>;
}

/**
 * Every shard of a placed set as the vault and the ticket know it, read from its deals: its storage root, or with
 * unique replicas its segment count as the leaf tag (each deal's whitened root changes with every replacement).
 */
export async function shardRoots(publicClient: PublicClient, escrow: Address, set: ShardSet): Promise<RepairShard[]> {
  const out: RepairShard[] = [];
  for (const d of set.deals) {
    if (d.dealId === null) throw new Error(`shard ${d.index} is not placed yet: repairs start once every shard has a deal`);
    const deal = await publicClient.readContract({ address: escrow, abi: ESCROW_ABI, functionName: 'deals', args: [d.dealId] }) as readonly unknown[];
    const segmentCount = Number(deal[4] as bigint);
    out.push({
      index: d.index, root: set.uniqueReplicas ? segmentTag(segmentCount) : strip(deal[3] as string), segmentCount, dealId: String(d.dealId),
      provider: d.provider ? lower(d.provider.address) : null, endpoint: d.provider?.endpoint ?? null,
      ...(d.replica ? { replica: { v: 1 as const, nonce: d.replica.nonce, cids: [...d.replica.cids] } } : {}),
    });
  }
  return out;
}

/** Funds the vault budget and writes the ticket's body; the daemon signs it and hands it to the delegates. */
export async function openRepair(o: OpenRepairOptions): Promise<SetRepair> {
  const { publicClient, walletClient, set } = o;
  const shards = await shardRoots(publicClient, o.escrow, set);
  const rootsHash = await repairRootsHash(shards);
  const { epochs, epochBlocks, pricePerGiBEpoch, token } = set.terms;
  const priceOf = (s: RepairShard) => pricePerGiBEpoch * BigInt(Math.max(1, Math.ceil((s.segmentCount * 1024) / GiB)));
  const maxPricePerEpoch = shards.reduce((m, s) => (priceOf(s) > m ? priceOf(s) : m), 0n);
  const amount = o.amount ?? shards.reduce((n, s) => n + priceOf(s) * epochs, 0n);
  const expiresAt = o.expiresAt ?? Math.floor(Date.now() / 1000) + Number(epochs * epochBlocks) + 7 * 86_400;
  const delegates = [...new Set([...shards.flatMap((s) => (s.provider ? [s.provider] : [])), ...(o.extraDelegates ?? []).map(lower)])].slice(0, 16);
  if (delegates.length === 0) throw new Error('no delegates: the pin has no providers yet and none were named');
  const sid = vaultSetId(o.setId);
  await o.send(() => walletClient.writeContract({ address: token, abi: ERC20_ABI, functionName: 'approve', args: [o.vault, amount], chain: walletClient.chain }));
  await o.send(() => walletClient.writeContract({
    address: o.vault, abi: VAULT_ABI, functionName: 'open', chain: walletClient.chain,
    args: [sid, token, amount, hex(rootsHash), BigInt(expiresAt), epochs, maxPricePerEpoch, delegates as Address[], Boolean(set.uniqueReplicas)],
  }));
  const budgetId = await publicClient.readContract({ address: o.vault, abi: VAULT_ABI, functionName: 'budgetId', args: [walletClient.account.address, sid] });
  const body: RepairTicketBody = {
    v: 1, chainId: o.chainId, escrow: lower(o.escrow), registry: lower(o.registry), vault: lower(o.vault), budgetId: strip(budgetId),
    owner: lower(walletClient.account.address), setId: o.setId, name: o.name, layout: set.layout, shards,
    terms: { epochs: String(epochs), epochBlocks: String(epochBlocks), pricePerGiBEpoch: String(pricePerGiBEpoch), stake: String(set.terms.stake), challenges: set.terms.challenges, token: lower(token) },
    ...(set.allowProviders ? { allowProviders: set.allowProviders.map(lower) } : {}),
    ...(set.uniqueReplicas ? { uniqueReplicas: true } : {}),
    ...(set.unlinkable ? { unlinkable: true } : {}),
    rootsHash, delegates, expiresAt, graceMs: o.graceMs ?? REPAIR_GRACE_MS, issuedAt: Date.now(),
  };
  return { vault: o.vault, budgetId, expiresAt, delegates, amount: String(amount), body };
}

/**
 * Daemon side, each pass: signs a repair's ticket once, and hands it to every delegate provider that has not taken it
 * yet. Returns true when the repair changed (persist it).
 */
export async function deliverTicket(
  r: SetRepair, identity: Signer, send: (endpoint: string, t: SignedRepairTicket) => Promise<{ accepted: boolean }>,
  replicaKey?: Uint8Array | null,
): Promise<boolean> {
  if (r.exited) return false;
  let changed = false;
  if (!r.ticket) {
    // Unique replicas: the daemon (which holds the vault root) adds k_set, the whitening key path, before signing.
    const body = r.body.uniqueReplicas && !r.body.replicaKey && replicaKey ? { ...r.body, replicaKey: hexOf(replicaKey) } : r.body;
    if (body.uniqueReplicas && !body.replicaKey) return false;
    r.ticket = await signRepairTicket(identity, body);
    changed = true;
  }
  const sent = new Set(r.sentTo ?? []);
  for (const s of r.body.shards) {
    if (!s.provider || !s.endpoint || sent.has(s.provider) || !r.delegates.includes(s.provider)) continue;
    const reply = await send(s.endpoint, r.ticket).catch(() => ({ accepted: false }));
    if (reply.accepted) { sent.add(s.provider); changed = true; }
  }
  r.sentTo = [...sent];
  return changed;
}

/**
 * The owner replaced a shard itself (or adopted a delegate's repair): the ticket's deals are out of date, so a
 * delegate could pay again for a shard already back. Rewrites the ticket's shards from the chain; the daemon signs and
 * hands out the new ticket on its next pass (a delegate keeps the newest by issuedAt). False when nothing changed.
 */
export async function refreshTicket(r: SetRepair, publicClient: PublicClient, escrow: Address, set: ShardSet): Promise<boolean> {
  if (r.exited || !r.ticket) return false;
  const now = new Map(set.deals.map((d) => [d.index, d.dealId === null ? null : String(d.dealId)]));
  if (r.body.shards.every((s) => now.get(s.index) === s.dealId)) return false;
  const shards = await shardRoots(publicClient, escrow, set);
  Object.assign(r, { body: { ...r.ticket.body, shards, issuedAt: Date.now() } });
  r.ticket = undefined;
  r.sentTo = [];
  return true;
}

/** Hands a ticket to one delegate node. */
export async function sendRepairTicket(node: Libp2p, target: string | PeerId, ticket: SignedRepairTicket, timeoutMs = 30_000): Promise<{ accepted: boolean; reason?: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  const stream = typeof target === 'string'
    ? await node.dialProtocol(multiaddr(target), REPAIR_TICKET_PROTOCOL, { signal })
    : await node.dialProtocol(target, REPAIR_TICKET_PROTOCOL, { signal });
  const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
  await lp.write(new TextEncoder().encode(JSON.stringify(ticket)), { signal });
  const reply = JSON.parse(new TextDecoder().decode((await lp.read({ signal })).subarray())) as { accepted: boolean; reason?: string };
  await stream.close().catch(() => undefined);
  return reply;
}

// ───────────────────────────── delegate side ─────────────────────────────

/** A ticket a delegate holds, with what it has learned since (which deal holds each shard now). */
export interface HeldTicket {
  readonly ticket: SignedRepairTicket;
  /** Shard index → current deal id and provider, as this delegate last saw them. */
  current: Record<string, { dealId: string; provider: string; endpoint: string; replica?: ReplicaRecord }>;
}

const ticketsFile = (repoPath: string): string => join(repoPath, 'repair-tickets.json');

export async function readTickets(repoPath: string): Promise<HeldTicket[]> {
  try { return JSON.parse(await readFile(ticketsFile(repoPath), 'utf8')) as HeldTicket[]; } catch { return []; }
}

/**
 * Runs one read-change-write of the tickets file at a time in this process: a ticket arriving over libp2p, a keeper
 * recording a new deal and a refresh dropping an exited budget would otherwise overwrite each other's change.
 */
let ticketsTurn: Promise<unknown> = Promise.resolve();
export function updateTickets<T>(fn: () => Promise<T>): Promise<T> {
  const run = ticketsTurn.then(fn, fn);
  ticketsTurn = run.catch(() => undefined);
  return run;
}

export async function writeTickets(repoPath: string, tickets: readonly HeldTicket[]): Promise<void> {
  const tmp = `${ticketsFile(repoPath)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(tickets, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, ticketsFile(repoPath));
}

/** Keeps a verified ticket naming `delegate`; a newer ticket for the same budget replaces the older one. */
export async function acceptTicket(repoPath: string, x: unknown, delegate: string): Promise<{ accepted: boolean; reason?: string }> {
  const t = await verifyRepairTicket(x, { delegate });
  if (!t) return { accepted: false, reason: 'not a valid, unexpired repair ticket naming this node' };
  return updateTickets(async () => {
    const held = await readTickets(repoPath);
    const old = held.find((h) => h.ticket.body.budgetId === t.body.budgetId);
    if (old && old.ticket.body.issuedAt >= t.body.issuedAt) return { accepted: true };
    // A budget lives in one vault. A "newer" ticket for it naming another vault is forged (any Ghost ID can sign one):
    // its vault could report the budget exited and stop this delegate's real repair.
    if (old && lower(old.ticket.body.vault) !== lower(t.body.vault)) return { accepted: false, reason: 'a ticket for this budget already names another vault' };
    await writeTickets(repoPath, [...held.filter((h) => h !== old), { ticket: t, current: old?.current ?? {} }]);
    return { accepted: true };
  });
}

/** Serves /ghostdrive/repair-ticket/1.0.0: a delegate takes the tickets that name its wallet. */
export async function serveRepairTickets(node: Libp2p, repoPath: string, delegate: string, onTicket?: () => void): Promise<void> {
  await node.handle(REPAIR_TICKET_PROTOCOL, (stream: Stream) => {
    void (async () => {
      const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
      try {
        const x = JSON.parse(new TextDecoder().decode((await lp.read()).subarray())) as unknown;
        const reply = await acceptTicket(repoPath, x, delegate);
        await lp.write(new TextEncoder().encode(JSON.stringify(reply)));
        if (reply.accepted) onTicket?.();
      } catch {
        await lp.write(new TextEncoder().encode(JSON.stringify({ accepted: false, reason: 'bad request' }))).catch(() => undefined);
      } finally {
        await stream.close().catch(() => undefined);
      }
    })();
  }, { maxInboundStreams: 4 });
}

const listing = (address: string, endpoint: string): ProviderListing => ({
  address: address as Address, endpoint, stake: 0n, pricePerGiBEpoch: 0n, capacityGiB: 0, region: 'ZZ',
});

/** The ShardSet a delegate keeps for a ticket: the ticket's layout and terms, with the deals it last saw. */
export function ticketSet(h: HeldTicket): ShardSet {
  const b = h.ticket.body;
  return {
    layout: b.layout,
    terms: {
      epochs: BigInt(b.terms.epochs), epochBlocks: BigInt(b.terms.epochBlocks), pricePerGiBEpoch: BigInt(b.terms.pricePerGiBEpoch),
      stake: BigInt(b.terms.stake), challenges: b.terms.challenges, token: b.terms.token as Address,
    },
    deals: b.shards.map((s): ShardDeal => {
      const now = h.current[String(s.index)];
      if (now) return { index: s.index, dealId: BigInt(now.dealId), provider: listing(now.provider, now.endpoint), ...(now.replica ? { replica: now.replica } : {}) };
      return {
        index: s.index, dealId: s.dealId === null ? null : BigInt(s.dealId), provider: s.provider ? listing(s.provider, s.endpoint ?? '') : null,
        ...(s.replica ? { replica: s.replica } : {}),
      };
    }),
    ...(b.allowProviders ? { allowProviders: b.allowProviders } : {}),
    ...(b.uniqueReplicas ? { uniqueReplicas: 1 as const } : {}),
    // an unlinkable pin's shards are padded to a bucket: rebuild them the same way or nothing matches the ticket
    ...(ticketPadsShards(b) ? { unlinkable: true } : {}),
  };
}

/** A ticket's budget as the vault holds it now: its end (unix seconds), whether the owner exited it, what is left. */
export async function budgetState(publicClient: PublicClient, t: RepairTicketBody): Promise<{ expiresAt: bigint; exited: boolean; balance: bigint }> {
  const b = await publicClient.readContract({ address: t.vault as Address, abi: VAULT_ABI, functionName: 'budgets', args: [hex(t.budgetId)] }) as readonly unknown[];
  return { expiresAt: BigInt(b[3] as bigint), exited: b[7] === true, balance: BigInt(b[6] as bigint) };
}

/**
 * Pays a delegate's replacement deals from the ticket's vault budget. Reads the budget first: a repair after the
 * owner's `repair exit`, after the budget's end, or for more than is left (RepairVault: Exited, Expired, OverBudget)
 * only reverts, and a reverted transaction still costs the delegate gas.
 */
export function vaultPayer(publicClient: PublicClient, walletClient: Wallet, t: RepairTicketBody, send: (fn: () => Promise<Hex>) => Promise<Hex>): DealPayer {
  const vault = t.vault as Address;
  return {
    open: async (r) => {
      const b = await budgetState(publicClient, t);
      if (b.exited) throw new Error('the owner closed this repair budget');
      if (b.expiresAt <= BigInt(Math.floor(Date.now() / 1000))) throw new Error('the repair budget has ended');
      if (r.pricePerEpoch * r.epochs > b.balance) throw new Error(`the repair budget has ${b.balance} left, this repair costs ${r.pricePerEpoch * r.epochs}`);
      const proof = (await repairProof(t.shards, r.shard.index)).map(hex);
      const shard = t.shards.find((s) => s.index === r.shard.index);
      const tag = t.uniqueReplicas ? segmentTag(r.segmentCount) : strip(r.root);
      if (!shard || strip(shard.root) !== tag) throw new Error(`the rebuilt shard ${r.shard.index} does not match the ticket`);
      const nonce = r.replicaNonce ? hex(r.replicaNonce) : hex('00'.repeat(16));
      const tx = await send(() => walletClient.writeContract({
        address: vault, abi: VAULT_ABI, functionName: 'repair', chain: walletClient.chain,
        args: [hex(t.budgetId), r.root, r.shard.index, proof, r.provider, r.segmentCount, r.epochs, r.epochBlocks, r.pricePerEpoch, r.stake, r.challenges, nonce],
      }));
      const receipt = await publicClient.getTransactionReceipt({ hash: tx });
      const log = parseEventLogs({ abi: VAULT_ABI, logs: receipt.logs, eventName: 'RepairOpened' })[0];
      if (!log) throw new Error('RepairOpened not found in the receipt');
      return log.args.dealId;
    },
    cancel: async (dealId) => {
      await send(() => walletClient.writeContract({ address: vault, abi: VAULT_ABI, functionName: 'cancel', args: [dealId], chain: walletClient.chain }));
    },
  };
}

/** Blocks covering about `ms` on this chain, from the last 1000 blocks' pace. */
async function blocksFor(publicClient: PublicClient, ms: number): Promise<bigint> {
  const latest = await publicClient.getBlock({ blockTag: 'latest' });
  const back = latest.number > 1000n ? 1000n : latest.number;
  if (back === 0n) return 0n;
  const older = await publicClient.getBlock({ blockNumber: latest.number - back });
  const perBlockMs = Math.max(1, Number(latest.timestamp - older.timestamp) * 1000 / Number(back));
  return BigInt(Math.ceil(ms / perBlockMs));
}

/**
 * "Has someone already replaced this shard?" — a vault repair for the same file and shard, or a new deal by the
 * owner's own wallet for the same root, still Open or Active, seen in the last `lookbackMs`.
 */
export function adoptFromChain(publicClient: PublicClient, t: RepairTicketBody, opts: { lookbackMs?: number; chunk?: bigint; listings?: () => Promise<ProviderListing[]> } = {}) {
  return async (_set: ShardSet, shard: ShardDeal): Promise<{ dealId: bigint; provider: ProviderListing; replicaNonce?: string } | null> => {
    const s = t.shards.find((x) => x.index === shard.index);
    if (!s) return null;
    const span = await blocksFor(publicClient, opts.lookbackMs ?? Math.max(3 * t.graceMs, 86_400_000));
    const latest = await publicClient.getBlockNumber();
    const from = latest > span ? latest - span : 0n;
    const found: { dealId: bigint; provider: Address; replicaNonce?: string }[] = [];
    // Public RPCs cap the getLogs range ("Request exceeds defined limit"): halve the chunk on a refusal, as
    // readReputation does; once it is under 100 blocks the refusal is not about the range and is thrown.
    let step = opts.chunk && opts.chunk > 0n ? opts.chunk : 10_000n;
    for (let a = from; a <= latest;) {
      const to = a + step - 1n > latest ? latest : a + step - 1n;
      let repairs, own;
      try {
        repairs = await publicClient.getLogs({ address: t.vault as Address, event: VAULT_ABI[6], args: { id: hex(t.budgetId) }, fromBlock: a, toBlock: to });
        // The owner's own replacements (plain shards: same root). With unique replicas every deal has a new root; the
        // owner's keeper then reissues the ticket instead (refreshTicket).
        own = t.uniqueReplicas ? [] : await publicClient.getLogs({ address: t.escrow as Address, event: ESCROW_ABI[1], args: { owner: t.owner as Address }, fromBlock: a, toBlock: to });
      } catch (err) {
        if (step <= 100n) throw err;
        step /= 2n;
        continue;
      }
      for (const l of repairs) {
        if (l.args.index !== shard.index || l.args.dealId === undefined || !l.args.provider) continue;
        const n = l.args.replicaNonce ? strip(l.args.replicaNonce) : '';
        found.push({ dealId: l.args.dealId, provider: l.args.provider, ...(n && /[^0]/.test(n) ? { replicaNonce: n } : {}) });
      }
      for (const l of own) if (l.args.root && strip(l.args.root) === strip(s.root) && l.args.id !== undefined && l.args.provider) found.push({ dealId: l.args.id, provider: l.args.provider });
      a = to + 1n;
    }
    for (const f of found.sort((x, y) => (y.dealId > x.dealId ? 1 : -1))) {
      if (shard.dealId !== null && f.dealId <= shard.dealId) continue;
      const deal = await publicClient.readContract({ address: t.escrow as Address, abi: ESCROW_ABI, functionName: 'deals', args: [f.dealId] }) as readonly unknown[];
      const status = Number(deal[13]);
      if (status !== STATUS.Open && status !== STATUS.Active) continue;
      const known = (await opts.listings?.().catch(() => []))?.find((l) => lower(l.address) === lower(f.provider));
      return { dealId: f.dealId, provider: known ?? listing(f.provider, ''), ...(f.replicaNonce ? { replicaNonce: f.replicaNonce } : {}) };
    }
    return null;
  };
}

export interface RepairWatcherOptions {
  readonly repoPath: string;
  readonly publicClient: PublicClient;
  readonly walletClient: Wallet;
  readonly node: Libp2p;
  readonly network: Blockstore;
  readonly cohorts?: CohortSources;
  readonly allowSameSubnet?: boolean;
  readonly onEvent?: (h: HeldTicket, e: KeeperEvent) => void;
  /** A ticket this node will not keep, and why (a malformed or foreign ticket never stops the others). */
  readonly log?: (line: string) => void;
}

/** Runs one delegate keeper per held ticket, and picks up new tickets as they arrive. */
export class RepairWatcher {
  private readonly keepers = new Map<string, ShardKeeper>();
  /** The vault each running keeper pays from (a budget id is only meaningful inside its vault). */
  private readonly vaults = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly o: RepairWatcherOptions) {}

  get count(): number { return this.keepers.size; }

  private send = async (fn: () => Promise<Hex>): Promise<Hex> => {
    const hash = await fn();
    const r = await this.o.publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
    return hash;
  };

  /** Starts keepers for tickets not yet kept; stops and forgets the ones whose budget the owner exited. */
  async refresh(): Promise<void> {
    const me = lower(this.o.walletClient.account.address);
    const held = await readTickets(this.o.repoPath);
    for (const h of held) {
      try {
        if (await this.exited(h)) continue;
        await this.keep(h, me);
      } catch (err) {
        // one bad ticket (malformed, foreign, or its budget gone) is skipped; the next ones still get their keepers
        this.o.log?.(`repair: ticket ${String(h.ticket?.body?.budgetId ?? '?').slice(0, 10)} not kept: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * After `repair exit` the vault refuses every repair, so a keeper left running would only send transactions that
   * revert and still cost gas. True when the ticket's budget is exited: its keeper is stopped and the ticket dropped.
   */
  private async exited(h: HeldTicket): Promise<boolean> {
    const t = h.ticket?.body;
    if (!t?.vault || !t.budgetId) return false;
    // only the vault a running keeper pays from may stop it
    const running = this.vaults.get(t.budgetId);
    if (running && running !== lower(t.vault)) return false;
    if (!(await budgetState(this.o.publicClient, t)).exited) return false;
    this.keepers.get(t.budgetId)?.stop();
    this.keepers.delete(t.budgetId);
    this.vaults.delete(t.budgetId);
    await updateTickets(async () => {
      const all = await readTickets(this.o.repoPath);
      await writeTickets(this.o.repoPath, all.filter((x) => x.ticket.body.budgetId !== t.budgetId));
    });
    this.o.log?.(`repair: ticket ${t.budgetId.slice(0, 10)} dropped: the owner exited repair`);
    return true;
  }

  /** The budgets already found on chain to match their tickets (checked once per budget). */
  private readonly checked = new Set<string>();

  /** Starts the keeper for one held ticket, once its budget on chain is the one the ticket describes. */
  private async keep(h: HeldTicket, me: string): Promise<void> {
    {
      const expires = h.ticket?.body?.expiresAt;
      if (typeof expires === 'number' && expires * 1000 <= Date.now()) return; // over: nothing to keep, nothing to report
      const valid = await verifyRepairTicket(h.ticket, { delegate: me });
      if (!valid) throw new Error('not a valid, unexpired ticket naming this node');
      const t = valid.body;
      if (this.keepers.has(t.budgetId)) return;
      if (!this.checked.has(t.budgetId)) {
        const b = await this.o.publicClient.readContract({ address: t.vault as Address, abi: VAULT_ABI, functionName: 'budgets', args: [hex(t.budgetId)] }) as readonly unknown[];
        if (lower(String(b[0])) !== lower(t.owner)) throw new Error('the vault holds no budget of this owner under this id');
        if (strip(String(b[2])) !== strip(t.rootsHash)) throw new Error('the budget on chain covers other shards than the ticket');
        this.checked.add(t.budgetId);
      }
      const set = ticketSet(h);
      const keeper = new ShardKeeper({
        publicClient: this.o.publicClient, walletClient: this.o.walletClient, escrow: t.escrow as Address, registry: t.registry as Address,
        node: this.o.node, network: this.o.network, sets: [set],
        ...(this.o.allowSameSubnet ? { allowSameSubnet: true } : {}),
        ...(this.o.cohorts ? { cohorts: this.o.cohorts } : {}),
        payer: vaultPayer(this.o.publicClient, this.o.walletClient, t, this.send),
        ...(t.replicaKey ? { replicaKey: () => fromHex(t.replicaKey!) } : {}),
        adopt: adoptFromChain(this.o.publicClient, t, { listings: () => readListings(this.o.publicClient, t.registry as Address) }),
        delegate: { waitMs: (_s, shard) => repairWaitMs(t, me, shard.index) },
        onChange: (s) => updateTickets(async () => {
          const all = await readTickets(this.o.repoPath);
          const mine = all.find((x) => x.ticket.body.budgetId === t.budgetId);
          if (!mine) return;
          for (const d of s.deals) {
            if (d.dealId !== null && d.provider) mine.current[String(d.index)] = { dealId: String(d.dealId), provider: lower(d.provider.address), endpoint: d.provider.endpoint, ...(d.replica ? { replica: d.replica } : {}) };
          }
          await writeTickets(this.o.repoPath, all);
        }),
        onEvent: (e) => this.o.onEvent?.(h, e),
      });
      this.keepers.set(t.budgetId, keeper);
      this.vaults.set(t.budgetId, lower(t.vault));
      keeper.start(5 * 60_000);
    }
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 10 * 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const k of this.keepers.values()) k.stop();
    this.keepers.clear();
    this.vaults.clear();
  }
}
