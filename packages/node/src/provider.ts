/**
 * Storage provider automation for StorageEscrow deals (packages/contracts).
 *
 * Every tick, for each deal this node serves:
 *   1. Repair: every block of the deal must be present locally and hash-verify. Missing or corrupt blocks are
 *      fetched again from the swarm (verified against their CID) before anything is proven.
 *   2. Prove: for every epoch whose window is open and that is not proven yet, read the hash of the block that
 *      starts the epoch, answer the two challenges from the local storage tree, and submit the proof.
 * The service never needs the file's key: deals, repair and proofs operate on ciphertext blocks only.
 */
import type { ProofCommitment } from './providerGas.js';
import type { Account, Address, Hex, PublicClient, WalletClient, Chain, Transport } from 'viem';
import { bytesToHex, hexToBytes } from 'viem';
import {
  BlockVerificationError, ErasureBlockstore, SEGMENT_SIZE, StorageTree, answerEpoch, shardBlocks, type ErasureLayout, fetchDrandSignature, mixBeacon, parseCap, type Blockstore,
} from '@ghostdrive/protocol';
import type { NetworkBlockstore } from '@ghostdrive/swarm';

/** The parts of StorageEscrow's ABI the provider uses. */
export const STORAGE_ESCROW_ABI = [
  {
    type: 'function', name: 'deals', stateMutability: 'view', inputs: [{ name: '', type: 'uint256' }],
    outputs: [
      { name: 'owner', type: 'address' }, { name: 'provider', type: 'address' }, { name: 'token', type: 'address' },
      { name: 'root', type: 'bytes32' }, { name: 'segmentCount', type: 'uint64' }, { name: 'epochs', type: 'uint64' },
      { name: 'epochBlocks', type: 'uint64' }, { name: 'startBlock', type: 'uint64' }, { name: 'pricePerEpoch', type: 'uint128' },
      { name: 'stake', type: 'uint128' }, { name: 'settled', type: 'uint64' }, { name: 'provenCount', type: 'uint64' },
      { name: 'consecutiveMisses', type: 'uint8' }, { name: 'status', type: 'uint8' }, { name: 'challenges', type: 'uint8' },
    ],
  },
  {
    type: 'function', name: 'proven', stateMutability: 'view',
    inputs: [{ name: '', type: 'uint256' }, { name: '', type: 'uint64' }], outputs: [{ name: '', type: 'bool' }],
  },
  { type: 'function', name: 'windowOf', stateMutability: 'view', inputs: [{ name: 'id', type: 'uint256' }, { name: 'epoch', type: 'uint64' }], outputs: [{ name: 'byTime', type: 'bool' }, { name: 'opensAfter', type: 'uint64' }, { name: 'closesAt', type: 'uint64' }] },
  {
    type: 'function', name: 'beaconRound', stateMutability: 'view',
    inputs: [{ name: 'id', type: 'uint256' }, { name: 'epoch', type: 'uint64' }], outputs: [{ name: '', type: 'uint64' }],
  },
  {
    type: 'function', name: 'owed', stateMutability: 'view',
    inputs: [{ name: 'token', type: 'address' }, { name: 'account', type: 'address' }], outputs: [{ name: '', type: 'uint256' }],
  },
  { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ name: 'token', type: 'address' }], outputs: [] },
  {
    type: 'function', name: 'submitProof', stateMutability: 'nonpayable',
    inputs: [
      { name: 'id', type: 'uint256' }, { name: 'epoch', type: 'uint64' }, { name: 'drandSignature', type: 'bytes' },
      { name: 'segments', type: 'bytes[]' }, { name: 'paths', type: 'bytes32[][]' },
    ],
    outputs: [],
  },
] as const;

const STATUS_ACTIVE = 1;

/**
 * A deal this node serves. Either a whole file (`cap`: only its manifest is decrypted, to list the blocks), or one
 * shard of an erasure-coded file (`shard`: shard `index` of every stripe in `layout`, see ghostdrive erasure). A shard
 * deal needs no key at all, and a lost shard is rebuilt from the other providers' shards.
 */
export type ProviderDeal =
  | { readonly dealId: bigint; readonly cap: string }
  | { readonly dealId: bigint; readonly shard: ProviderShard };

/**
 * A shard deal: shard `index` of `layout`, or, for a set of unique replicas (protocol replicas.ts), this deal's own
 * whitened copy of it (`replica.cids`). The provider never learns the whitening key: a lost block of a copy comes back
 * from the swarm (the owner regenerates it), not from the stripe, and a copy that cannot be repaired fails its deal,
 * which the owner replaces with a fresh copy elsewhere.
 */
export interface ProviderShard {
  readonly layout: ErasureLayout;
  readonly index: number;
  readonly replica?: { readonly v: 1; readonly cids: readonly string[] };
  /** Unlinkable pins: zero segments after the blocks, so the deal's segment count is a bucket (protocol unlinkable.ts). */
  readonly pad?: number;
}

/** One deal as provider.json stores it: the id is a decimal string, never a JSON number. */
export type ProviderConfigDeal = { dealId: string; cap: string } | { dealId: string; shard: ProviderShard };

/** provider.json: the chain this node serves deals on, the deals, and the offer terms it accepts. */
export interface ProviderConfig {
  rpcUrl: string;
  escrow: string;
  registry?: string;
  deals: ProviderConfigDeal[];
  /** Accept deal offers from data owners automatically (see offers.ts). */
  offers?: { minPricePerGiBEpoch: string; maxStake: string; tokens?: string[] };
  /** Who runs this node, told to owners so they keep at most m shards of a file with one operator (cohorts.ts). */
  operator?: string;
}

const decimalString = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * provider.json as parsed JSON, checked before anything trusts it. The BigInt fields (deal ids, the offer
 * limits) are stored as decimal strings because a bare JSON number is rounded by JSON.parse past 2^53, so
 * `BigInt(dealId)` would silently serve a different deal than the file names, and a hand-edited "-5", "0x10"
 * or "abc" would be accepted as another amount or throw inside the daemon's start, taking the whole node
 * down on every restart. A file that is not this shape is no config at all, like one that does not parse.
 * The value itself is returned, so fields this version does not know survive a rewrite.
 */
export function providerConfigOf(value: unknown): ProviderConfig | null {
  if (!record(value)) return null;
  if (typeof value.rpcUrl !== 'string' || !value.rpcUrl || typeof value.escrow !== 'string' || !value.escrow) return null;
  if (value.registry !== undefined && typeof value.registry !== 'string') return null;
  if (value.operator !== undefined && typeof value.operator !== 'string') return null;
  if (!Array.isArray(value.deals)) return null;
  for (const deal of value.deals) {
    if (!record(deal) || !decimalString(deal.dealId)) return null;
    if ('shard' in deal) {
      const shard = deal.shard;
      if (!record(shard) || !record(shard.layout) || !Number.isInteger(shard.index) || (shard.index as number) < 0) return null;
      if (shard.pad !== undefined && (!Number.isInteger(shard.pad) || (shard.pad as number) < 0)) return null;
      if (shard.replica !== undefined
        && (!record(shard.replica) || shard.replica.v !== 1 || !Array.isArray(shard.replica.cids)
          || shard.replica.cids.some((cid: unknown) => typeof cid !== 'string'))) return null;
    } else if (typeof deal.cap !== 'string' || !deal.cap) return null;
  }
  if (value.offers !== undefined) {
    const offers = value.offers;
    if (!record(offers) || !decimalString(offers.minPricePerGiBEpoch) || !decimalString(offers.maxStake)) return null;
    if (offers.tokens !== undefined
      && (!Array.isArray(offers.tokens) || offers.tokens.some((token: unknown) => typeof token !== 'string'))) return null;
  }
  return value as unknown as ProviderConfig;
}

/** The CIDs a shard deal stores, in commitment order. Throws on an invalid layout or index. */
export function shardCidsOf(shard: ProviderShard): string[] {
  const plain = shardBlocks(shard.layout, shard.index);
  if (!shard.replica) return plain;
  if (shard.replica.v !== 1 || shard.replica.cids.length !== plain.length) throw new RangeError('replica copy does not match its shard');
  return [...shard.replica.cids];
}

/** A deal's blocks as its storage tree sees them: an unlinkable pin's zero padding (`shard.pad` segments) appended. */
function padded(deal: ProviderDeal, blocks: Uint8Array[]): Uint8Array[] {
  const pad = 'shard' in deal ? deal.shard.pad ?? 0 : 0;
  return pad ? [...blocks, new Uint8Array(pad * SEGMENT_SIZE)] : blocks;
}

export interface ProviderEvent {
  /** 'fetched': a block downloaded while checking an offer (prepare); 'repaired': one that was lost or corrupt. */
  readonly kind: 'fetched' | 'repaired' | 'proved' | 'unrepairable' | 'error' | 'root-mismatch';
  readonly dealId: bigint;
  readonly epoch?: bigint;
  readonly detail: string;
}

export interface ProviderOptions {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient<Transport, Chain | undefined, Account>;
  readonly escrow: Address;
  /** This node's own store (verifying) and the swarm-backed store used for repair. */
  readonly local: Blockstore;
  readonly network: NetworkBlockstore;
  readonly deals: readonly ProviderDeal[];
  readonly onEvent?: (e: ProviderEvent) => void;
  /** Where to get drand quicknet signatures (default: public relays). The escrow verifies them on-chain. */
  readonly drandSignature?: (round: bigint) => Promise<Uint8Array>;
}

export interface ProviderStats {
  proofsSubmitted: number;
  blocksRepaired: number;
  errors: number;
}

const hex = (s: string): Hex => `0x${s}`;

export class ProviderService {
  readonly stats: ProviderStats = { proofsSubmitted: 0, blocksRepaired: 0, errors: 0 };
  private readonly trees = new Map<bigint, StorageTree>();
  /** Per shard deal: the swarm, plus rebuilding from the stripe when no peer holds a shard. */
  private readonly rebuilders = new Map<bigint, ErasureBlockstore>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Deals being fetched for the first time (prepare): their downloads are not repairs. */
  private readonly fetching = new Set<bigint>();

  /** Deals served on every tick; starts with opts.deals, grows as offers are accepted (see DealIntake). */
  private readonly deals: ProviderDeal[];
  /** What each active deal costs in proofs, read from the chain on every pass (providerGas.ts runway). */
  private readonly proofCosts = new Map<bigint, ProofCommitment>();

  constructor(private readonly opts: ProviderOptions) {
    this.deals = [...opts.deals];
  }

  get dealIds(): bigint[] { return this.deals.map((d) => d.dealId); }

  /** The proofs this node owes: one entry per active deal it serves (empty until the first pass has read them). */
  commitments(): ProofCommitment[] { return [...this.proofCosts.values()]; }

  /** This node's own block store (offers that are refused after a fetch clean up through it). */
  get local(): Blockstore { return this.opts.local; }

  /** Serve another deal from the next tick on. Replaces a deal with the same id. */
  addDeal(deal: ProviderDeal): void {
    const i = this.deals.findIndex((d) => d.dealId === deal.dealId);
    if (i >= 0) this.deals[i] = deal; else this.deals.push(deal);
    this.trees.delete(deal.dealId);
    this.rebuilders.delete(deal.dealId);
  }

  /**
   * Fetches (or rebuilds) every block of `deal` into the local store and returns its storage commitment, without
   * touching the chain. Used to check an offer before accepting it.
   */
  async prepare(deal: ProviderDeal): Promise<{ root: string; segmentCount: number; bytes: number }> {
    this.fetching.add(deal.dealId);
    let blocks: Uint8Array[];
    try { blocks = await this.repair(deal); } finally { this.fetching.delete(deal.dealId); }
    const c = (await StorageTree.build(padded(deal, blocks))).commitment();
    return { root: c.root, segmentCount: c.segmentCount, bytes: blocks.reduce((n, b) => n + b.length, 0) };
  }

  start(intervalMs = 4000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private emit(e: ProviderEvent): void {
    if (e.kind === 'error' || e.kind === 'unrepairable' || e.kind === 'root-mismatch') this.stats.errors += 1;
    this.opts.onEvent?.(e);
  }

  /** One pass over all deals. Safe to call concurrently (later calls return immediately). */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const deal of [...this.deals]) {
        try {
          await this.serveDeal(deal);
        } catch (err) {
          this.emit({ kind: 'error', dealId: deal.dealId, detail: err instanceof Error ? err.message : String(err) });
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Present and valid locally, repaired from the swarm if not. Null when no peer has it either. */
  private source(deal: ProviderDeal): { get(cid: string): Promise<Uint8Array | undefined> } {
    if (!('shard' in deal) || deal.shard.replica) return this.opts.network;
    let r = this.rebuilders.get(deal.dealId);
    if (!r) { r = new ErasureBlockstore(this.opts.network, [deal.shard.layout]); this.rebuilders.set(deal.dealId, r); }
    return r;
  }

  private async ensureBlock(deal: ProviderDeal, cid: string): Promise<{ block: Uint8Array; repaired: boolean } | null> {
    let block: Uint8Array | undefined;
    try {
      block = await this.opts.local.get(cid);
    } catch (err) {
      if (!(err instanceof BlockVerificationError)) throw err;
      await this.opts.local.delete(cid); // corrupt on disk
    }
    if (block) return { block, repaired: false };
    // Verified against its CID and stored locally on success; a shard deal falls back to rebuilding from the stripe.
    const fetched = await this.source(deal).get(cid);
    if (!fetched) {
      this.emit({ kind: 'unrepairable', dealId: deal.dealId, detail: `block ${cid} missing locally and in the swarm` });
      return null;
    }
    const first = this.fetching.has(deal.dealId);
    if (!first) this.stats.blocksRepaired += 1;
    this.emit({ kind: first ? 'fetched' : 'repaired', dealId: deal.dealId, detail: cid });
    return { block: fetched, repaired: true };
  }

  /**
   * Make every block of the deal present and valid locally, in commitment order (manifest, chunk lists, chunks).
   * The manifest and lists are repaired first, because the block list cannot be read without them.
   */
  private async repair(deal: ProviderDeal): Promise<Uint8Array[]> {
    if ('shard' in deal) return this.repairShard(deal);
    const { blocksOf } = await import('@ghostdrive/protocol');
    const cap = parseCap(deal.cap);
    if (!(await this.ensureBlock(deal, cap.cid))) throw new Error('manifest block unavailable');
    let cids: string[] | null = null;
    for (let attempt = 0; attempt < 64 && !cids; attempt++) {
      try {
        cids = await blocksOf(this.opts.network, cap);
      } catch (err) {
        if (!(err instanceof BlockVerificationError)) throw err;
        await this.opts.local.delete(err.cid); // a corrupt chunk-list block: drop it so the swarm copy is fetched
        if (!(await this.ensureBlock(deal, err.cid))) throw new Error(`chunk list ${err.cid} unavailable`);
      }
    }
    if (!cids) throw new Error('could not read the block list');
    const blocks: Uint8Array[] = [];
    let changed = false;
    for (const cid of cids) {
      const got = await this.ensureBlock(deal, cid);
      if (!got) throw new Error(`cannot repair block ${cid}`);
      changed ||= got.repaired;
      blocks.push(got.block);
    }
    if (changed) this.trees.delete(deal.dealId);
    return blocks;
  }

  /** Every shard this provider holds for an erasure-coded deal, present and valid locally, in commitment order. */
  private async repairShard(deal: Extract<ProviderDeal, { shard: unknown }>): Promise<Uint8Array[]> {
    const blocks: Uint8Array[] = [];
    let changed = false;
    for (const cid of shardCidsOf(deal.shard)) {
      const got = await this.ensureBlock(deal, cid);
      if (!got) throw new Error(`cannot repair shard block ${cid}`);
      if (got.repaired && !(await this.opts.local.has(cid))) await this.opts.local.put(cid, got.block);
      changed ||= got.repaired;
      blocks.push(got.block);
    }
    if (changed) this.trees.delete(deal.dealId);
    return blocks;
  }

  private async serveDeal(deal: ProviderDeal): Promise<void> {
    const { publicClient, walletClient, escrow } = this.opts;
    const d = await publicClient.readContract({ address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'deals', args: [deal.dealId] });
    const [, provider, token, root, segmentCount, epochs, epochBlocks, startBlock, , , , , , status, challenges] = d;
    if (status !== STATUS_ACTIVE || provider.toLowerCase() !== walletClient.account.address.toLowerCase()) { this.proofCosts.delete(deal.dealId); return; }

    const blocks = await this.repair(deal);
    let tree = this.trees.get(deal.dealId);
    if (!tree) {
      tree = await StorageTree.build(padded(deal, blocks));
      const c = tree.commitment();
      if (hex(c.root).toLowerCase() !== root.toLowerCase() || BigInt(c.segmentCount) !== segmentCount) {
        this.emit({ kind: 'root-mismatch', dealId: deal.dealId, detail: `local root ${c.root} does not match the deal` });
        return;
      }
      this.trees.set(deal.dealId, tree);
    }

    // Windows are seconds from the accepting block's timestamp with drand on, block counts with it off (windowOf).
    const [byTime, origin] = await publicClient.readContract({ address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'windowOf', args: [deal.dealId, 0n] });
    // block-counted epochs (drand off, local chains) are costed at 2 s a block
    this.proofCosts.set(deal.dealId, { epochSeconds: Number(byTime ? epochBlocks : epochBlocks * 2n), challenges: Number(challenges) });
    const now = byTime ? (await publicClient.getBlock({ blockTag: 'latest' })).timestamp : await publicClient.getBlockNumber();
    if (now <= origin) return;
    const current = (now - origin - 1n) / epochBlocks; // epoch whose window contains `now`
    let proved = false;
    for (let e = current; e >= 0n && e >= current - 1n; e--) {
      if (e >= epochs) continue;
      const start = origin + e * epochBlocks;
      if (now <= start || now > start + epochBlocks) continue;
      const done = await publicClient.readContract({ address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'proven', args: [deal.dealId, e] });
      if (done) continue;
      const round = await publicClient.readContract({ address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'beaconRound', args: [deal.dealId, e] });
      const drandSig = round === 0n ? new Uint8Array(0) : await (this.opts.drandSignature ?? fetchDrandSignature)(round);
      const beacon = byTime ? await mixBeacon(new Uint8Array(32), drandSig) : await mixBeacon(hexToBytes((await publicClient.getBlock({ blockNumber: startBlock + e * epochBlocks })).hash), drandSig);
      const proofs = await answerEpoch(tree, beacon, deal.dealId, e, challenges);
      const hash = await walletClient.writeContract({
        address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'submitProof', chain: walletClient.chain,
        args: [deal.dealId, e, bytesToHex(drandSig), proofs.map((p) => hex(p.segment)), proofs.map((p) => p.path.map(hex))],
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') throw new Error(`submitProof for epoch ${e} reverted`);
      this.stats.proofsSubmitted += 1;
      this.emit({ kind: 'proved', dealId: deal.dealId, epoch: e, detail: hash });
      proved = true;
    }
    // The escrow pays by pull (a token cannot block a proof): collect what this epoch earned.
    if (proved) await this.withdraw(token);
  }

  /** Withdraws everything the escrow owes this provider in `token`; returns the amount (0 when nothing is owed). */
  async withdraw(token: `0x${string}`): Promise<bigint> {
    const { publicClient, walletClient, escrow } = this.opts;
    const owed = await publicClient.readContract({ address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'owed', args: [token, walletClient.account.address] });
    if (owed === 0n) return 0n;
    const hash = await walletClient.writeContract({ address: escrow, abi: STORAGE_ESCROW_ABI, functionName: 'withdraw', args: [token], chain: walletClient.chain });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error('withdraw reverted');
    return owed;
  }
}
