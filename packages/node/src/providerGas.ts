/**
 * Gas safety for a provider: every proof is a transaction its own wallet pays for, and an empty wallet fails every deal
 * it serves after two missed epochs (StorageEscrow MAX_CONSECUTIVE_MISSES), silently. Measured on Base Sepolia
 * (18 submitProof receipts): 680k–820k gas for 32 challenges with 1 KiB segments, almost all of it calldata;
 * proofGas() is that line. The watch turns the wallet balance into a runway (proofs and hours left at the current gas
 * price and the deals' proof rate), says when it gets short, refuses new deals the wallet could not keep proving, and
 * can top the wallet up from a separate funding wallet in fixed amounts.
 */
import type { Account, Address, Chain, PublicClient, Transport, WalletClient } from 'viem';

/** Gas of one submitProof with `challenges` 1 KiB segments (fixed part + per challenge, fitted to the receipts). */
export const proofGas = (challenges: number): bigint => 60_000n + 23_500n * BigInt(challenges);

/** What one served deal costs in proofs: its epoch length and the challenges per proof. */
export interface ProofCommitment { readonly epochSeconds: number; readonly challenges: number }

export interface GasRunway {
  /** Proofs the balance pays for at this gas price, at the commitments' mix of challenge counts. */
  readonly proofsLeft: number;
  /** Hours until the balance is spent at the commitments' proof rate; Infinity with no commitments. */
  readonly hoursLeft: number;
  /** Gas the commitments burn per hour. */
  readonly gasPerHour: bigint;
}

/** Runway of `balanceWei` at `gasPriceWei` for `commitments` (all deals proving, every epoch). */
export function runway(balanceWei: bigint, gasPriceWei: bigint, commitments: readonly ProofCommitment[]): GasRunway {
  const price = gasPriceWei > 0n ? gasPriceWei : 1n;
  let gasPerHour = 0n;
  let proofsPerHour = 0;
  for (const c of commitments) {
    if (c.epochSeconds <= 0) continue;
    const perHour = 3600 / c.epochSeconds;
    proofsPerHour += perHour;
    gasPerHour += BigInt(Math.ceil(Number(proofGas(c.challenges)) * perHour));
  }
  if (gasPerHour === 0n) {
    return { proofsLeft: Number(balanceWei / (proofGas(32) * price)), hoursLeft: Infinity, gasPerHour: 0n };
  }
  const hoursLeft = Number(balanceWei) / Number(gasPerHour * price);
  return { proofsLeft: Math.floor(hoursLeft * proofsPerHour), hoursLeft, gasPerHour };
}

/**
 * Why a new deal is refused for gas, or null: after taking it, the wallet must still cover `minHours` of every deal it
 * proves (default 72 h, three days to notice and top up).
 */
export function gasRefusal(
  balanceWei: bigint, gasPriceWei: bigint, commitments: readonly ProofCommitment[], offer: ProofCommitment, minHours = 72,
): string | null {
  const r = runway(balanceWei, gasPriceWei, [...commitments, offer]);
  if (r.hoursLeft >= minHours) return null;
  return `not enough gas: with this deal the wallet proves for ${r.hoursLeft.toFixed(1)} h, below ${minHours} h; top it up first`;
}

export interface GasStatus {
  readonly wallet: Address;
  readonly balanceWei: string;
  readonly gasPriceWei: string;
  readonly proofsLeft: number;
  /** null = no deal to prove yet. */
  readonly hoursLeft: number | null;
  readonly low: boolean;
  readonly minHours: number;
  readonly checkedAt: number;
  readonly lastTopUpAt: number | null;
}

/**
 * The fixed top-up amount from GHOSTDRIVE_PROVIDER_TOPUP_WEI: unset (or blank) keeps the default. Anything set
 * must be a positive decimal amount of wei — BigInt() alone also accepts hex/octal/binary (`0x10` is 16 wei,
 * not the amount the operator typed), turns blanks into 0, lets a negative through to the funder transaction,
 * and throws a bare SyntaxError on `1e18` after the provider service has already started.
 */
export function topUpWeiFromEnv(value: string | undefined): bigint | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (!/^[0-9]+$/.test(v) || BigInt(v) === 0n) {
    throw new Error('GHOSTDRIVE_PROVIDER_TOPUP_WEI must be a positive decimal amount of wei (digits only, e.g. 500000000000000)');
  }
  return BigInt(v);
}

export interface GasWatchOptions {
  readonly publicClient: PublicClient;
  readonly wallet: Address;
  /** The deals proved now (ProviderService.commitments). */
  readonly commitments: () => readonly ProofCommitment[];
  /** Below this many hours the wallet is low (default 72). */
  readonly minHours?: number;
  /** Optional operator wallet that tops the provider up; never the provider's own key. */
  readonly funder?: WalletClient<Transport, Chain | undefined, Account>;
  /** Fixed top-up amount (default 0.0005 ETH); at most one top-up per `topUpEveryMs` (default 1 h). */
  readonly topUpWei?: bigint;
  readonly topUpEveryMs?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

let current: GasStatus | null = null;
/** The running provider's last gas check (GET /v1/status `providerGas`); null when this node proves nothing. */
export const currentGasStatus = (): GasStatus | null => current;

export class GasWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTopUp: number | null = null;
  private wasLow = false;
  private status: GasStatus | null = null;

  constructor(private readonly o: GasWatchOptions) {}

  get last(): GasStatus | null { return this.status; }

  private get minHours(): number { return this.o.minHours ?? 72; }
  private now(): number { return (this.o.now ?? Date.now)(); }

  /** Why an offer is refused for gas, from the last check (no check yet: accepted, the deal intake re-checks next time). */
  refusal(offer: ProofCommitment): string | null {
    const s = this.status;
    if (!s) return null;
    return gasRefusal(BigInt(s.balanceWei), BigInt(s.gasPriceWei), this.o.commitments(), offer, this.minHours);
  }

  /**
   * A fresh reading when the last one is older than `maxAgeMs` (a preflight right after a top-up sees the top-up).
   * Read-only: it never sends a top-up, so a peer asking preflights cannot make this node spend its funder's ETH, and it
   * never waits for a top-up in flight (it shares only the chain read).
   */
  async refresh(maxAgeMs = 15_000): Promise<GasStatus> {
    if (this.status && this.now() - this.status.checkedAt < maxAgeMs) return this.status;
    return this.record(await this.readChain());
  }

  private reading: Promise<{ balance: bigint; gasPrice: bigint }> | null = null;
  /** One balance + gas price read at a time: concurrent readers (refreshes, a check) share the read in flight. */
  private readChain(): Promise<{ balance: bigint; gasPrice: bigint }> {
    this.reading ??= Promise.all([this.o.publicClient.getBalance({ address: this.o.wallet }), this.o.publicClient.getGasPrice()])
      .then(([balance, gasPrice]) => ({ balance, gasPrice }))
      .finally(() => { this.reading = null; });
    return this.reading;
  }

  private checking: Promise<GasStatus> | null = null;
  /**
   * A reading and, when the wallet is low and a funder is set, a top-up (at most one per `topUpEveryMs`). Concurrent
   * checks share one; a refresh in flight never makes a check skip its top-up. `topUp: false` is a refresh.
   */
  check(o: { topUp?: boolean } = {}): Promise<GasStatus> {
    if (o.topUp === false) return this.refresh(0);
    this.checking ??= this.checkAndTopUp().finally(() => { this.checking = null; });
    return this.checking;
  }

  private async checkAndTopUp(): Promise<GasStatus> {
    const reading = await this.readChain();
    const status = this.record(reading);
    if (!status.low || !this.o.funder || (this.lastTopUp !== null && this.now() - this.lastTopUp < (this.o.topUpEveryMs ?? 3_600_000))) return status;
    const value = this.o.topUpWei ?? 500_000_000_000_000n;
    try {
      const hash = await this.o.funder.sendTransaction({ to: this.o.wallet, value, account: this.o.funder.account, chain: this.o.funder.chain });
      await this.o.publicClient.waitForTransactionReceipt({ hash });
      this.lastTopUp = this.now();
      this.o.log?.(`provider: topped up ${this.o.wallet} with ${value} wei from the funding wallet`);
    } catch (err) {
      this.o.log?.(`provider: top-up failed (${err instanceof Error ? err.message : String(err)})`);
      return status;
    }
    // the balance after the top-up, so the next preflight answer and the status show it at once
    return this.record(await this.readChain().catch(() => reading));
  }

  /** Turns a chain reading into the status (and the low / ok-again log lines). */
  private record({ balance, gasPrice }: { balance: bigint; gasPrice: bigint }): GasStatus {
    const commitments = this.o.commitments();
    const r = runway(balance, gasPrice, commitments);
    const low = commitments.length > 0 && r.hoursLeft < this.minHours;
    if (low && !this.wasLow) this.o.log?.(`provider: gas low — ${r.hoursLeft.toFixed(1)} h (${r.proofsLeft} proofs) left for ${commitments.length} deal(s); top up ${this.o.wallet}`);
    if (!low && this.wasLow) this.o.log?.(`provider: gas ok again — ${r.hoursLeft.toFixed(1)} h left`);
    this.wasLow = low;
    this.status = {
      wallet: this.o.wallet, balanceWei: String(balance), gasPriceWei: String(gasPrice), proofsLeft: r.proofsLeft,
      hoursLeft: Number.isFinite(r.hoursLeft) ? r.hoursLeft : null, low, minHours: this.minHours, checkedAt: this.now(), lastTopUpAt: this.lastTopUp,
    };
    current = this.status;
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
