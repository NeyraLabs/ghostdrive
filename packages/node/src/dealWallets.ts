/**
 * Deal wallets (unlinkable pins; protocol unlinkable.ts): the wallets the ShardKeeper opens and pays deals
 * from instead of the owner's main wallet.
 *
 *   derived     wallet i = BIP-32 m/369'/1'/i' from HMAC-SHA512(DEAL_WALLET_SEED_LABEL, owner key): the owner key
 *               restores them all, nothing else is stored
 *   pooled      `poolSize` wallets are kept funded and unused, so a new pin takes a wallet that was topped up hours
 *               earlier, not one funded in the block before its deal
 *   denominated the main wallet only ever sends them TOKEN_DENOMINATIONS of the payment token and ETH_TOPUP_WEI of
 *               ETH, each top-up after a random FUNDING_DELAY
 *   one per pin a wallet never pays two deals of one file (the replicas would be tied again); once its deal has ended
 *               it withdraws what the escrow owes it and pays a later deal of another file. Nothing goes back to
 *               the main wallet.
 *
 * owner.json keeps each wallet's index, address, state and the files it paid for: no keys.
 */

import { createHmac } from 'node:crypto';
import { createWalletClient, http, type Account, type Address, type Chain, type PublicClient, type Transport, type WalletClient } from 'viem';
import { HDKey, hdKeyToAccount } from 'viem/accounts';
import { serialized } from './accountQueue.js';
import { DEAL_WALLET_SEED_LABEL, ETH_TOPUP_WEI, FUNDING_DELAY, delayIn, dealWalletPath, topUpsFor, type Window } from '@ghostdrive/protocol';

export interface DealWalletRecord {
  readonly index: number;
  readonly address: Address;
  /** When its top-up is due (ms); null once sent. */
  fundAt: number | null;
  /** Token base units sent to it so far (fixed denominations only). */
  funded: string;
  /** The set ids of the deals it has paid for: it never pays a second deal of these. */
  sets: string[];
  /** It pays an open deal now. */
  busy: boolean;
  /**
   * The set it was taken for while no deal exists on chain yet: it joins `sets` only when its deal is created
   * (`commit`), so a placement that fails before that (no provider, a refused amount) does not use the wallet up.
   */
  pending?: string;
  /** The deal it pays now (bound on acceptance): only that deal's end frees it. */
  deal?: string;
  /**
   * A top-up in flight: the legs still owed (the ETH leg, then each token denomination), recorded as each leg
   * lands, so a round that fails part-way resumes instead of sending the legs that already succeeded again.
   */
  funding?: { eth: boolean; tokens: string[] };
  /** Not before this time (ms) does it pay its first deal: a random age after its funding, so a top-up and a deal are
   *  not in neighbouring blocks. Absent on wallets funded by older builds (ready). */
  readyAt?: number;
}

/** Records written from this version on mark a file on a wallet only when its deal reaches the chain (`commit`). */
export const DEAL_WALLET_STATE_VERSION = 2;

export interface DealWalletState {
  next: number;
  wallets: DealWalletRecord[];
  /** Absent: written by a build that marked files before their deals existed (forgetUnpaid migrates it once). */
  v?: number;
}

export interface DealWalletPoolOptions {
  /** False once this node must not spend any more (owner.json moved to another escrow): no top-up, no withdraw. */
  readonly canSpend?: () => boolean;
  readonly ownerKey: `0x${string}`;
  readonly publicClient: PublicClient;
  /** The owner's main wallet: only ever sends fixed top-ups. */
  readonly main: WalletClient<Transport, Chain | undefined, Account>;
  readonly rpcUrl: string;
  /** How deal wallets reach the chain; default http(rpcUrl). */
  readonly transport?: Transport;
  readonly token: Address;
  readonly escrow: Address;
  readonly state: DealWalletState;
  /** Persist after every change (owner.json). */
  readonly save: (s: DealWalletState) => Promise<void>;
  /** Funded, unused wallets kept ready. Default 4. */
  readonly poolSize?: number;
  /** Token top-up each pooled wallet gets, in base units (rounded to a denomination). Default 10 tokens. */
  readonly topUp?: bigint;
  /** The one fixed ETH top-up for gas, in wei (default ETH_TOPUP_WEI; a chain with dearer gas sets its own). */
  readonly ethTopUp?: bigint;
  readonly fundingDelay?: Window;
  /** Age between a wallet's funding and its first deal (default 5–30 min). */
  readonly firstDealDelay?: Window;
  readonly rand?: () => number;
  readonly now?: () => number;
  readonly onEvent?: (line: string) => void;
}

const ERC20 = [
  { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const;
const ESCROW = [
  { type: 'function', name: 'owed', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'withdraw', stateMutability: 'nonpayable', inputs: [{ type: 'address' }], outputs: [] },
] as const;

/** The master key every deal wallet derives from. */
export function dealWalletRoot(ownerKey: `0x${string}`): HDKey {
  const seed = createHmac('sha512', DEAL_WALLET_SEED_LABEL).update(Buffer.from(ownerKey.slice(2), 'hex')).digest();
  return HDKey.fromMasterSeed(seed);
}

/** Deal wallet `i` of an owner key. */
export function dealWalletAccount(ownerKey: `0x${string}`, i: number): Account {
  return hdKeyToAccount(dealWalletRoot(ownerKey).derive(dealWalletPath(i)));
}

/** Default age between a deal wallet's funding and its first deal. */
export const FIRST_DEAL_DELAY: Window = { minMs: 5 * 60_000, maxMs: 30 * 60_000 };

export class DealWalletPool {
  private decimals: number | null = null;
  constructor(private readonly o: DealWalletPoolOptions) {
    // a pool with no wallet yet has nothing an older build wrote: it starts at the current version
    if (o.state.v === undefined && o.state.wallets.length === 0) o.state.v = DEAL_WALLET_STATE_VERSION;
  }

  get state(): DealWalletState { return this.o.state; }
  private now(): number { return (this.o.now ?? Date.now)(); }
  private say(line: string): void { this.o.onEvent?.(line); }

  /** A wallet client for deal wallet `i`. */
  client(i: number): WalletClient<Transport, Chain | undefined, Account> {
    return createWalletClient({ account: dealWalletAccount(this.o.ownerKey, i), transport: this.o.transport ?? http(this.o.rpcUrl), chain: this.o.main.chain });
  }

  private async tokenDecimals(): Promise<number> {
    this.decimals ??= Number(await this.o.publicClient.readContract({ address: this.o.token, abi: ERC20, functionName: 'decimals' }));
    return this.decimals;
  }

  /** `cleanup`: a refund to the deal wallet itself, which still goes after an escrow move. */
  private async send(fn: () => Promise<`0x${string}`>, cleanup = false): Promise<void> {
    if (!cleanup && this.o.canSpend && !this.o.canSpend()) throw new Error('not spending: owner setup moved the escrow; restart the daemon');
    const r = await this.o.publicClient.waitForTransactionReceipt({ hash: await fn() });
    if (r.status !== 'success') throw new Error('top-up reverted');
  }

  /** Free wallets (not busy) that may pay a deal of `setId`. */
  private candidates(setId: string | null): DealWalletRecord[] {
    return this.o.state.wallets.filter((w) => !w.busy && (setId === null || !w.sets.includes(setId)));
  }

  /**
   * One round: tops the pool up to `poolSize` free wallets (new ones get a top-up time a random delay ahead) and
   * sends the top-ups that are due, each in fixed denominations from the main wallet.
   */
  async tick(): Promise<void> {
    if (this.o.canSpend && !this.o.canSpend()) return;
    const want = this.o.poolSize ?? 4;
    const rand = this.o.rand ?? Math.random;
    let changed = false;
    // a top-up scheduled under a longer window than the one now in force (a test run, a shortened config) is brought
    // inside it: the window is the promise, not the time picked under an older one
    const window = this.o.fundingDelay ?? FUNDING_DELAY;
    for (const w of this.o.state.wallets) {
      if (w.fundAt !== null && w.fundAt - this.now() > window.maxMs) { w.fundAt = this.now() + delayIn(window, rand); changed = true; }
    }
    while (this.candidates(null).length < want) {
      const index = this.o.state.next++;
      const address = dealWalletAccount(this.o.ownerKey, index).address;
      this.o.state.wallets.push({ index, address, fundAt: this.now() + delayIn(this.o.fundingDelay ?? FUNDING_DELAY, rand), funded: '0', sets: [], busy: false });
      changed = true;
    }
    if (changed) await this.o.save(this.o.state);
    const decimals = await this.tokenDecimals();
    for (const w of this.o.state.wallets) {
      if (w.fundAt === null || w.fundAt > this.now()) continue;
      const amounts = topUpsFor(this.o.topUp ?? 10n * 10n ** BigInt(decimals), decimals);
      const chain = this.o.main.chain;
      // the main wallet also pays the keeper's own sends: one at a time per account (accountQueue.ts)
      const main = this.o.main.account.address;
      w.funding ??= { eth: false, tokens: amounts.map(String) };
      if (!w.funding.eth) {
        await serialized(main, () => this.send(() => this.o.main.sendTransaction({ to: w.address, value: this.o.ethTopUp ?? ETH_TOPUP_WEI, chain, account: this.o.main.account })));
        w.funding.eth = true;
        await this.o.save(this.o.state);
      }
      while (w.funding.tokens.length > 0) {
        const a = BigInt(w.funding.tokens[0]!);
        await serialized(main, () => this.send(() => this.o.main.writeContract({ address: this.o.token, abi: ERC20, functionName: 'transfer', args: [w.address, a], chain })));
        w.funding.tokens.shift();
        w.funded = String(BigInt(w.funded) + a);
        await this.o.save(this.o.state);
      }
      delete w.funding;
      w.fundAt = null;
      w.readyAt = this.now() + delayIn(this.o.firstDealDelay ?? FIRST_DEAL_DELAY, this.o.rand ?? Math.random);
      await this.o.save(this.o.state);
      this.say(`deal wallet ${w.index} topped up with fixed amounts`);
    }
  }

  /**
   * A funded, free wallet that holds at least `need` token base units and has never paid for `setId`, marked busy;
   * null when none is ready (the pool tops one up within the funding delay). Ended deals' refunds are withdrawn first.
   */
  async take(setId: string, need: bigint): Promise<{ index: number; client: WalletClient<Transport, Chain | undefined, Account> } | null> {
    const window = this.o.fundingDelay ?? FUNDING_DELAY;
    const rand = this.o.rand ?? Math.random;
    const minGas = (this.o.ethTopUp ?? ETH_TOPUP_WEI) / 3n;
    for (const w of this.candidates(setId)) {
      if (w.fundAt !== null || (w.readyAt !== undefined && w.readyAt > this.now())) continue;
      try {
        // gas first: a wallet that cannot pay for approve + createDeal (+ a withdraw) is topped up, not used
        const gas = await this.o.publicClient.getBalance({ address: w.address });
        if (gas < minGas) { w.fundAt = this.now() + delayIn(window, rand); continue; }
        await this.reclaim(w);
        const balance = await this.o.publicClient.readContract({ address: this.o.token, abi: ERC20, functionName: 'balanceOf', args: [w.address] });
        if (balance < need) { w.fundAt = this.now() + delayIn(window, rand); continue; }
      } catch (err) {
        // one wallet's failed read or withdraw never stalls the pin: the next wallet is tried
        this.say(`deal wallet ${w.index} skipped (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`);
        continue;
      }
      w.busy = true;
      w.pending = setId;
      await this.o.save(this.o.state);
      return { index: w.index, client: this.client(w.index) };
    }
    // Every free wallet has already paid a deal of this file: a new one joins the pool (funded within the window)
    // instead of the shard waiting for ever.
    if (!this.o.state.wallets.some((w) => !w.busy && w.fundAt !== null && !w.sets.includes(setId))) {
      const index = this.o.state.next++;
      this.o.state.wallets.push({ index, address: dealWalletAccount(this.o.ownerKey, index).address, fundAt: this.now() + delayIn(window, rand), funded: '0', sets: [], busy: false });
      this.say(`deal wallet ${index} added: every free wallet has already paid a deal of this file`);
    }
    await this.o.save(this.o.state);
    return null;
  }

  /** The deal of the wallet's pending set is being created on chain: from now on the wallet never pays that file again. */
  async commit(index: number): Promise<void> {
    const w = this.o.state.wallets.find((x) => x.index === index);
    if (!w?.pending) return;
    if (!w.sets.includes(w.pending)) w.sets.push(w.pending);
    delete w.pending;
    await this.o.save(this.o.state);
  }

  /**
   * The wallet is free for another deal: its deal has ended, or the placement it was taken for stopped. A set that
   * never got a deal from it (no `commit`) is forgotten, so the wallet can still pay that file later.
   */
  async release(index: number, dealId?: bigint): Promise<void> {
    const w = this.o.state.wallets.find((x) => x.index === index);
    if (!w || (!w.busy && !w.pending)) return;
    // the end of an older deal never frees a wallet that already pays another one
    if (dealId !== undefined && w.deal !== undefined && w.deal !== String(dealId)) return;
    w.busy = false;
    delete w.pending;
    delete w.deal;
    await this.o.save(this.o.state);
  }

  /** The wallet's deal was accepted: it stays busy until that deal (and only that deal) ends. */
  async bind(index: number, dealId: bigint): Promise<void> {
    const w = this.o.state.wallets.find((x) => x.index === index);
    if (!w) return;
    w.deal = String(dealId);
    await this.o.save(this.o.state);
  }

  /**
   * On start: a wallet left busy with an uncommitted file never sent createDeal (commit comes first), so it is free.
   * A committed busy wallet without a bound deal stays busy: its deal may be open on chain (the keeper resolves it).
   */
  async recover(): Promise<number> {
    let n = 0;
    for (const w of this.o.state.wallets) if (w.busy && w.pending && w.deal === undefined) { w.busy = false; delete w.pending; n++; }
    if (n) await this.o.save(this.o.state);
    return n;
  }

  /**
   * Wallets marked by an older build, which recorded a file before its deal existed: a wallet whose token balance
   * still equals everything it was sent has never paid a deal (createDeal pulls the price), so its marks are dropped.
   * A deal that was opened and fully refunded looks the same; that rare case may reuse the wallet once.
   */
  async forgetUnpaid(): Promise<number> {
    // once, on records an older build wrote: from version 2 a mark means a deal reached the chain, and a refunded,
    // reclaimed deal must keep its mark (else one wallet would pay two copies of a file)
    if ((this.o.state.v ?? 1) >= DEAL_WALLET_STATE_VERSION) return 0;
    let n = 0;
    for (const w of this.o.state.wallets) {
      if (w.busy || w.sets.length === 0 || w.fundAt !== null) continue;
      const balance = await this.o.publicClient.readContract({ address: this.o.token, abi: ERC20, functionName: 'balanceOf', args: [w.address] });
      if (balance === BigInt(w.funded)) { w.sets = []; n++; }
    }
    this.o.state.v = DEAL_WALLET_STATE_VERSION;
    await this.o.save(this.o.state);
    if (n) this.say(`${n} deal wallet(s) marked by an older build were never charged: free again`);
    return n;
  }

  /** Withdraws what the escrow owes wallet `w` (refunds, a failed deal's remainder) back to the same wallet. */
  /**
   * After an escrow move: every deal wallet withdraws what this escrow owes it (a refund, still sent after the move);
   * the wallets still owed something afterwards are returned for the log.
   */
  async reclaimAll(): Promise<{ index: number; address: string; token: string; owed: bigint }[]> {
    const left: { index: number; address: string; token: string; owed: bigint }[] = [];
    for (const w of this.o.state.wallets) {
      try { await this.reclaim(w); } catch { /* listed below */ }
      try {
        const owed = await this.o.publicClient.readContract({ address: this.o.escrow, abi: ESCROW, functionName: 'owed', args: [this.o.token, w.address] });
        if (owed > 0n) left.push({ index: w.index, address: w.address, token: this.o.token, owed });
      } catch { /* unreadable: nothing to add */ }
    }
    return left;
  }

  private async reclaim(w: DealWalletRecord): Promise<void> {
    const owed = await this.o.publicClient.readContract({ address: this.o.escrow, abi: ESCROW, functionName: 'owed', args: [this.o.token, w.address] });
    if (owed === 0n) return;
    const c = this.client(w.index);
    await this.send(() => c.writeContract({ address: this.o.escrow, abi: ESCROW, functionName: 'withdraw', args: [this.o.token], chain: c.chain }), true);
    this.say(`deal wallet ${w.index} withdrew a refund to itself`);
  }
}
