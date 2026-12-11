/**
 * Bond safety for a provider: ProviderRegistry unlists a provider the moment a slash takes its stake below MIN_STAKE
 * (ProviderRegistry.sol, `if (p.stake < MIN_STAKE) _unlist`), and a bond registered at exactly MIN_STAKE goes on the
 * first slash, however small. Unlisted, it is never offered a replacement or a repair again, silently (a provider can lose its whole
 * bond to missed proofs and drop out of the listing).
 *
 * The watch reads the provider's own bond. One slash from unlisting (`thin`) it only says so: topping a bond up is the
 * operator's call (`ghostdrive provider restake`). Unlisted, it puts the bond back with `addStake` from the provider's
 * own tokens, up to MIN_STAKE plus a margin, keeping a reserve for the stakes its deals post, and at most a few times
 * a week: a provider that keeps getting slashed must stay delisted, that is the safeguard working.
 */
import type { Account, Address, Chain, PublicClient, Transport, WalletClient } from 'viem';

const REGISTRY = [
  { type: 'function', name: 'MIN_STAKE', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
  { type: 'function', name: 'TOKEN', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'SLASH_BPS', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint16' }] },
  {
    type: 'function', name: 'providerOf', stateMutability: 'view', inputs: [{ type: 'address' }],
    outputs: [{
      type: 'tuple', components: [
        { name: 'endpoint', type: 'string' }, { name: 'stake', type: 'uint128' }, { name: 'pricePerGiBEpoch', type: 'uint128' },
        { name: 'capacityGiB', type: 'uint32' }, { name: 'region', type: 'bytes2' }, { name: 'registeredAt', type: 'uint64' },
        { name: 'exitAt', type: 'uint64' },
      ],
    }],
  },
  { type: 'function', name: 'addStake', stateMutability: 'nonpayable', inputs: [{ type: 'uint128' }], outputs: [] },
  { type: 'function', name: 'register', stateMutability: 'nonpayable', inputs: [{ type: 'string' }, { type: 'uint128' }, { type: 'uint32' }, { type: 'bytes2' }, { type: 'uint128' }], outputs: [] },
] as const;
const ERC20 = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;

export type StakeState = 'unregistered' | 'exiting' | 'listed' | 'thin' | 'unlisted';

/** Default margin above MIN_STAKE a restake aims for (25 %). */
export const STAKE_MARGIN_BPS = 2_500n;

/**
 * Where a bond stands: `unlisted` below MIN_STAKE, `thin` when one more slash (at most `slashBps` of the bond) would
 * unlist it, else `listed`; and how much `addStake` brings it to MIN_STAKE plus `marginBps` of it (never negative).
 */
export function stakePlan(
  stake: bigint, minStake: bigint, slashBps: bigint, registered: boolean, exiting: boolean, marginBps = STAKE_MARGIN_BPS,
): { state: StakeState; topUp: bigint } {
  if (!registered) return { state: 'unregistered', topUp: 0n };
  if (exiting) return { state: 'exiting', topUp: 0n };
  const target = minStake + (minStake * marginBps) / 10_000n;
  const nextSlash = (stake * slashBps) / 10_000n || (stake > 0n ? 1n : 0n);
  const state: StakeState = stake < minStake ? 'unlisted' : stake - nextSlash < minStake ? 'thin' : 'listed';
  const gap = target - stake;
  return { state, topUp: state === 'listed' || gap < 0n ? 0n : gap };
}

export interface StakeWatchOptions {
  readonly publicClient: PublicClient;
  /** The provider's own wallet: its bond is its own money. */
  readonly walletClient: WalletClient<Transport, Chain | undefined, Account>;
  readonly registry: Address;
  /** Put an unlisted bond back automatically (default true; GHOSTDRIVE_PROVIDER_RESTAKE=off: only say so). */
  readonly restake?: boolean;
  readonly marginBps?: bigint;
  /** Tokens the wallet keeps for the stakes its deals post: a restake never spends below this (default 0). */
  readonly reserve?: bigint;
  /** At most this many automatic restakes per `windowMs` (default 3 per 7 days); then it stays unlisted and says so. */
  readonly maxRestakes?: number;
  readonly windowMs?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

export interface StakeStatus { readonly state: StakeState; readonly stake: string; readonly minStake: string; readonly checkedAt: number }

/** Reads a provider's bond and, when `send` is true and it is unlisted or thin, tops it up to the margin. */
export async function restakeTo(
  o: Pick<StakeWatchOptions, 'publicClient' | 'walletClient' | 'registry' | 'marginBps' | 'reserve'>, states: readonly StakeState[],
): Promise<{ state: StakeState; stake: bigint; minStake: bigint; sent: bigint; reason?: string }> {
  const { publicClient: pub, registry } = o;
  const me = o.walletClient.account.address;
  const [minStake, slashBps, p] = await Promise.all([
    pub.readContract({ address: registry, abi: REGISTRY, functionName: 'MIN_STAKE' }),
    pub.readContract({ address: registry, abi: REGISTRY, functionName: 'SLASH_BPS' }),
    pub.readContract({ address: registry, abi: REGISTRY, functionName: 'providerOf', args: [me] }),
  ]);
  const plan = stakePlan(p.stake, minStake, BigInt(slashBps), p.registeredAt !== 0n, p.exitAt !== 0n, o.marginBps);
  if (!states.includes(plan.state) || plan.topUp === 0n) return { state: plan.state, stake: p.stake, minStake, sent: 0n };
  const token = await pub.readContract({ address: registry, abi: REGISTRY, functionName: 'TOKEN' });
  const balance = await pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [me] });
  const reserve = o.reserve ?? 0n;
  if (balance < plan.topUp + reserve) {
    return { state: plan.state, stake: p.stake, minStake, sent: 0n, reason: `needs ${plan.topUp} plus a ${reserve} reserve for deal stakes, wallet holds ${balance} of ${token}` };
  }
  const w = o.walletClient;
  const allowance = await pub.readContract({ address: token, abi: ERC20, functionName: 'allowance', args: [me, registry] });
  if (allowance < plan.topUp) await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: token, abi: ERC20, functionName: 'approve', args: [registry, plan.topUp], account: w.account, chain: w.chain }) });
  await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: registry, abi: REGISTRY, functionName: 'addStake', args: [plan.topUp], account: w.account, chain: w.chain }) });
  return { state: 'listed', stake: p.stake + plan.topUp, minStake, sent: plan.topUp };
}

/** Lists this provider in the registry: approve the bond, then register. A mined approve can still have reverted;
 * sending register after it only burns gas on a second revert, so a reverted approve stops here. */
export async function registerProvider(
  o: Pick<StakeWatchOptions, 'publicClient' | 'walletClient' | 'registry'> & {
    endpoint: string; price: bigint; capacity: number; region: `0x${string}`; stake: bigint;
  },
): Promise<{ hash: `0x${string}`; status: string }> {
  const pub = o.publicClient;
  const w = o.walletClient;
  const token = await pub.readContract({ address: o.registry, abi: REGISTRY, functionName: 'TOKEN' });
  const approve = await w.writeContract({ address: token, abi: ERC20, functionName: 'approve', args: [o.registry, o.stake], account: w.account, chain: w.chain });
  const approveReceipt = await pub.waitForTransactionReceipt({ hash: approve });
  if (approveReceipt.status !== 'success') throw new Error(`stake approve reverted (${approve}); not registered`);
  const hash = await w.writeContract({
    address: o.registry, abi: REGISTRY, functionName: 'register', account: w.account, chain: w.chain,
    args: [o.endpoint, o.price, o.capacity, o.region, o.stake],
  });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  return { hash, status: receipt.status };
}

export class StakeWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private said: StakeState | null = null;
  private status: StakeStatus | null = null;
  private running: Promise<StakeStatus> | null = null;
  private restakes: number[] = [];
  private capSaid = false;

  constructor(private readonly o: StakeWatchOptions) {}

  get last(): StakeStatus | null { return this.status; }
  private now(): number { return (this.o.now ?? Date.now)(); }

  /** One check at a time: an overlapping call waits for the one running, so a slow addStake is never sent twice. */
  check(): Promise<StakeStatus> {
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  private async run(): Promise<StakeStatus> {
    const window = this.o.windowMs ?? 7 * 86_400_000;
    this.restakes = this.restakes.filter((t) => this.now() - t < window);
    const allowed = (this.o.restake ?? true) && this.restakes.length < (this.o.maxRestakes ?? 3);
    let r = await restakeTo(this.o, []); // read only
    const say = (line: string): void => { if (r.state !== this.said) this.o.log?.(line); };
    if (r.state === 'thin') say(`provider: bond ${r.stake} is one slash from unlisting (min ${r.minStake}); run \`ghostdrive provider restake\` to add a margin`);
    if (r.state === 'unlisted') {
      say(`provider: unlisted — bond ${r.stake} is below the minimum ${r.minStake}; no new deals or repairs reach this node`);
      if (allowed) {
        try {
          r = await restakeTo(this.o, ['unlisted']);
          if (r.sent > 0n) { this.restakes.push(this.now()); this.capSaid = false; this.o.log?.(`provider: restaked ${r.sent}; listed again with a bond of ${r.stake}`); }
          else if (r.reason && r.state !== this.said) this.o.log?.(`provider: cannot restake — ${r.reason}`);
        } catch (err) {
          this.o.log?.(`provider: restake failed (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`);
        }
      } else if ((this.o.restake ?? true) && !this.capSaid) {
        this.capSaid = true;
        this.o.log?.(`provider: restaked ${this.restakes.length} time(s) this week and still slashed: staying unlisted until the operator looks (\`ghostdrive provider restake\`)`);
      }
    }
    this.said = r.state;
    this.status = { state: r.state, stake: String(r.stake), minStake: String(r.minStake), checkedAt: this.now() };
    return this.status;
  }

  start(intervalMs = 300_000): void {
    if (this.timer) return;
    void this.check().catch(() => undefined);
    this.timer = setInterval(() => { void this.check().catch(() => undefined); }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
