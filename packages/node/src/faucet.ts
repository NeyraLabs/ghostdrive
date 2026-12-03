/**
 * The one-click testnet faucet relay (protocol faucet.ts), served on 127.0.0.1:<faucetPort> for the relay's tunnel to
 * expose as https://<relay>/faucet/…:
 *   GET  /faucet/status?wallet=0x…   enabled, amount, claims left today, and for a wallet its claim nonce and next time
 *   POST /faucet/claim               { wallet, deadline, sig, request, turnstile? }: the wallet's EIP-712 claim and the
 *                                    Ghost ID's faucet_request; submits TestDriveFaucetV2.dripFor and pays the gas,
 *                                    and sends a little testnet ETH when the wallet has none for its own fees
 *   GET  /faucet/stats               counts only
 * Limits: one claim a day per Ghost ID and per wallet (the contract holds the wallet one too), a few per address a day
 * (CF-Connecting-IP; the tunnel makes every peer 127.0.0.1), and a global cap per UTC day. With a Turnstile secret the
 * claim also needs a Turnstile token. The relay serves the testnet its RPC reports (the live one is DRIVE 369, chain
 * 6290369) and refuses mainnets, as the contract does; the status names the chain so clients sign for the right one.
 * The relayer key comes from the environment, never from a file in the repo, and is never logged. Addresses are kept
 * only as salted hashes, and only for a day: the claim log on disk holds the last 24 hours and is rewritten without
 * older lines at every start and every claim.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FAUCET_EIP712_TYPES, FAUCET_REQUEST_TTL, faucetClaimMessage, faucetDomain, faucetRequestProblem } from '@ghostdrive/protocol';
import { networkOf, requestIp } from './clientIp.js';
import { relayCors } from './cors.js';

export const FAUCET_DAILY_CAP = 369;
/**
 * Claims a day from one network address. Ten, not three: a workplace, a co-working space or a mobile carrier's
 * shared address puts several real people behind one address, and three left the fourth unable to claim.
 * The global cap, one claim per Ghost ID and per wallet, and the hourly attempt limit still bound a single farmer.
 */
export const FAUCET_PER_ADDRESS_PER_DAY = 10;
/**
 * Claim attempts from one network per hour, counted whether they succeed or not, before the queue: a failing attempt
 * still costs a Turnstile check and chain reads inside the one-at-a-time queue. An IPv6 address is counted by its /64.
 */
export const FAUCET_ATTEMPTS_PER_ADDRESS_PER_HOUR = 20;
/** Claims waiting in the queue at once; more answer "busy" instead of waiting behind everyone. */
export const FAUCET_MAX_QUEUED = 32;
/**
 * A wallet below this much ETH gets GAS_TOP_UP, so it can pay its own fees on the testnet (votes, claims). Base
 * Sepolia gas runs near 0.006 gwei, so a vote (~100k gas) costs about 0.0000006 ETH: the top-up pays for ~30 of them.
 */
export const GAS_FLOOR = 5_000_000_000_000n; // 0.000005 ETH
export const GAS_TOP_UP = 20_000_000_000_000n; // 0.00002 ETH
/** The relayer stops taking claims below this: enough for a top-up and the drip itself, with room to spare. */
export const RELAYER_FLOOR = 100_000_000_000_000n; // 0.0001 ETH
/** Where the relay reads its chain when GHOSTDRIVE_FAUCET_RPC is unset; the live relay sets its own (DRIVE 369). */
export const FAUCET_RPC = 'https://base-sepolia-rpc.publicnode.com';
/** Mainnets the relay refuses to serve, as the faucet contract refuses to deploy on them. */
export const FAUCET_MAINNETS: ReadonlySet<number> = new Set([1, 8453]);
const DAY = 86_400_000;
const MAX_BODY = 8 * 1024;

type Hex = `0x${string}`;

/** What the relay needs from the chain; viemFaucetChain is the real one, tests pass a fake. */
export interface FaucetChain {
  readonly relayer: Hex;
  chainId(): Promise<number>;
  nonce(wallet: Hex): Promise<bigint>;
  /** Seconds since epoch when the wallet may claim again; 0 = now. */
  nextDripAt(wallet: Hex): Promise<bigint>;
  amount(): Promise<bigint>;
  faucetBalance(): Promise<bigint>;
  ethBalance(address: Hex): Promise<bigint>;
  /** Submits dripFor and waits for it; throws with the contract's error name when it would revert. */
  dripFor(to: Hex, chain: bigint, deadline: bigint, sig: Hex): Promise<Hex>;
  sendEth(to: Hex, wei: bigint): Promise<Hex>;
  /** The address that signed the claim, recovered off-chain. */
  recoverClaimer(faucet: Hex, to: Hex, chain: bigint, nonce: bigint, deadline: bigint, sig: Hex): Promise<Hex>;
}

export interface FaucetRelayOptions {
  readonly dir: string;
  readonly port: number;
  readonly faucet: Hex;
  readonly chain: FaucetChain;
  readonly dailyCap?: number;
  readonly perAddressPerDay?: number;
  /** Claim attempts per network per hour, successful or not (default FAUCET_ATTEMPTS_PER_ADDRESS_PER_HOUR). */
  readonly attemptsPerAddressPerHour?: number;
  /** Cloudflare Turnstile secret: when set, a claim needs a token that Cloudflare accepts. */
  readonly turnstileSecret?: string;
  readonly verifyTurnstile?: (token: string, ip: string) => Promise<boolean>;
  readonly origins?: readonly string[];
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

export type ClaimResult =
  | { status: 'sent'; drip: Hex; gas: Hex | null; amount: string; nextAt: number }
  | { status: 'invalid' | 'limited' | 'too_soon' | 'empty' | 'paused' | 'failed'; error: string; nextAt?: number };

interface Logged { readonly at: number; readonly ghost: string; readonly wallet: string; readonly addr: string }

export class FaucetRelay {
  private server: Server | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private attempts = new Map<string, number[]>();
  private claims: Logged[] = [];
  private salt = '';
  /** The chain this relay serves, read from its RPC at load; claims and requests must name it. */
  private chainId = 0;

  constructor(private readonly o: FaucetRelayOptions) {}

  private now(): number { return this.o.now?.() ?? Date.now(); }
  private get file(): string { return join(this.o.dir, 'claims.jsonl'); }
  private get cap(): number { return this.o.dailyCap ?? FAUCET_DAILY_CAP; }
  private hash(x: string): string { return createHash('sha256').update(`${this.salt}\0${x.toLowerCase()}`).digest('hex').slice(0, 32); }

  /** Refuses mainnets; serves the testnet its RPC reports. Loads the last day of claims so a restart keeps the limits. */
  async load(): Promise<void> {
    const id = await this.o.chain.chainId();
    if (FAUCET_MAINNETS.has(id)) throw new Error(`the faucet relay serves testnets only, not mainnet chain ${id}`);
    this.chainId = id;
    await mkdir(this.o.dir, { recursive: true, mode: 0o700 });
    const saltFile = join(this.o.dir, 'salt');
    try { this.salt = (await readFile(saltFile, 'utf8')).trim(); } catch { /* first start */ }
    if (!this.salt) { this.salt = randomBytes(16).toString('hex'); await writeFile(saltFile, this.salt, { mode: 0o600 }); }
    let text = '';
    try { text = await readFile(this.file, 'utf8'); } catch { /* first start */ }
    const since = this.now() - DAY;
    this.claims = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Logged).filter((c) => c.at > since);
    if (text) await this.persist();
  }

  /** Writes the last day of claims, and nothing older, in place of the log (a temp file, then a rename). */
  private async persist(): Promise<void> {
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, this.recent().map((c) => `${JSON.stringify(c)}\n`).join(''), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  async start(): Promise<void> {
    await this.load();
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.o.port, '127.0.0.1', () => resolve());
    });
    this.o.log?.(`faucet: http://127.0.0.1:${this.o.port}/faucet/status (relayer ${this.o.chain.relayer}, ${this.cap} claims a day)`);
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => { if (this.server) this.server.close(() => r()); else r(); });
    await this.queue;
  }

  private recent(): Logged[] {
    const since = this.now() - DAY;
    this.claims = this.claims.filter((c) => c.at > since);
    return this.claims;
  }

  /** Claims made since the start of this UTC day. */
  private today(): number {
    const start = Math.floor(this.now() / DAY) * DAY;
    return this.recent().filter((c) => c.at >= start).length;
  }

  async status(wallet: string | null): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {
      enabled: true, chainId: this.chainId, faucet: this.o.faucet, relayer: this.o.chain.relayer,
      leftToday: Math.max(0, this.cap - this.today()), turnstile: Boolean(this.o.turnstileSecret),
    };
    try {
      const [amount, balance, gas] = await this.chainState();
      out.amount = amount.toString();
      out.empty = balance < amount;
      out.paused = gas < RELAYER_FLOOR;
      if (wallet && /^0x[0-9a-fA-F]{40}$/.test(wallet)) {
        const w = wallet.toLowerCase() as Hex;
        const [nonce, next] = await Promise.all([this.o.chain.nonce(w), this.o.chain.nextDripAt(w)]);
        const local = this.recent().filter((c) => c.wallet === this.hash(w)).map((c) => c.at + DAY);
        out.nonce = nonce.toString();
        out.nextAt = Math.max(Number(next) * 1000, ...local, 0);
      }
    } catch (err) {
      // the error's own text can carry the RPC address and its key: the log has it, the page does not
      this.o.log?.(`faucet: status could not read the chain: ${err instanceof Error ? err.message : String(err)}`);
      out.error = 'could not read the chain; try again in a minute';
    }
    return out;
  }

  /** The faucet's amount, balance and the relayer's gas, read at most every 30 s (every status GET used to read them). */
  private stateCache: { at: number; value: Promise<[bigint, bigint, bigint]> } | null = null;
  private chainState(): Promise<[bigint, bigint, bigint]> {
    const t = this.now();
    if (this.stateCache && t - this.stateCache.at < 30_000) return this.stateCache.value;
    const value = Promise.all([this.o.chain.amount(), this.o.chain.faucetBalance(), this.o.chain.ethBalance(this.o.chain.relayer)]);
    this.stateCache = { at: t, value };
    value.catch(() => { if (this.stateCache?.value === value) this.stateCache = null; });
    return value;
  }

  /** One claim at a time, so the relayer's transactions never race for a nonce. */
  claim(body: unknown, address: string): Promise<ClaimResult> {
    const t = this.now();
    const key = networkOf(address);
    const hour = (this.attempts.get(key) ?? []).filter((x) => x > t - 3600_000);
    if (hour.length >= (this.o.attemptsPerAddressPerHour ?? FAUCET_ATTEMPTS_PER_ADDRESS_PER_HOUR)) {
      this.attempts.set(key, hour);
      return Promise.resolve({ status: 'limited', error: 'too many tries from this network; wait an hour' });
    }
    if (this.queued >= FAUCET_MAX_QUEUED) return Promise.resolve({ status: 'limited', error: 'the faucet is busy; try again in a minute' });
    hour.push(t);
    this.attempts.set(key, hour);
    if (this.attempts.size > 50_000) for (const [k, v] of this.attempts) if (!v.some((x) => x > t - 3600_000)) this.attempts.delete(k);
    this.queued += 1;
    const run = this.queue.then(() => this.claimNow(body, address)).finally(() => { this.queued -= 1; });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async claimNow(body: unknown, address: string): Promise<ClaimResult> {
    const b = body as { wallet?: unknown; deadline?: unknown; sig?: unknown; request?: unknown; turnstile?: unknown } | null;
    if (!b || typeof b.wallet !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(b.wallet)) return { status: 'invalid', error: 'wallet must be an address' };
    if (typeof b.sig !== 'string' || !/^0x[0-9a-fA-F]{130,}$/.test(b.sig)) return { status: 'invalid', error: 'sig must be the wallet’s signature' };
    const deadline = typeof b.deadline === 'number' || typeof b.deadline === 'string' ? BigInt(b.deadline) : -1n;
    const t = this.now();
    const nowS = BigInt(Math.floor(t / 1000));
    if (deadline < nowS || deadline > nowS + BigInt(FAUCET_REQUEST_TTL + 60)) return { status: 'invalid', error: 'the claim has expired; try again' };
    const wallet = b.wallet.toLowerCase() as Hex;
    const problem = await faucetRequestProblem(b.request, wallet, t, this.chainId);
    if (problem) return { status: 'invalid', error: problem };
    const ghost = (b.request as { signer: string }).signer;

    // the limits, before anything costs gas
    const recent = this.recent();
    const [g, w, a] = [this.hash(ghost), this.hash(wallet), this.hash(networkOf(address))];
    const last = (k: 'ghost' | 'wallet', v: string): number | undefined => recent.filter((c) => c[k] === v).map((c) => c.at).sort((x, y) => y - x)[0];
    const lastGhost = last('ghost', g); const lastWallet = last('wallet', w);
    if (lastGhost !== undefined || lastWallet !== undefined) {
      return { status: 'too_soon', error: 'one claim a day: come back tomorrow', nextAt: Math.max(lastGhost ?? 0, lastWallet ?? 0) + DAY };
    }
    if (recent.filter((c) => c.addr === a).length >= (this.o.perAddressPerDay ?? FAUCET_PER_ADDRESS_PER_DAY)) return { status: 'limited', error: 'too many claims from this network today; try tomorrow' };
    if (this.today() >= this.cap) return { status: 'limited', error: 'today’s test tokens are all given out; try tomorrow' };
    if (this.o.turnstileSecret) {
      const token = typeof b.turnstile === 'string' ? b.turnstile : '';
      const ok = token && await (this.o.verifyTurnstile ?? ((tk, ip) => turnstileOk(this.o.turnstileSecret!, tk, ip)))(token, address);
      if (!ok) return { status: 'invalid', error: 'the human check did not pass; reload and try again' };
    }

    try {
      const sig = b.sig as Hex;
      const nonce = await this.o.chain.nonce(wallet);
      const signer = (await this.o.chain.recoverClaimer(this.o.faucet, wallet, BigInt(this.chainId), nonce, deadline, sig)).toLowerCase();
      if (signer !== wallet) return { status: 'invalid', error: 'the wallet signature does not hold' };
      const next = Number(await this.o.chain.nextDripAt(wallet)) * 1000;
      if (next > t) return { status: 'too_soon', error: 'this wallet already claimed today', nextAt: next };
      const [amount, balance, gas] = await Promise.all([this.o.chain.amount(), this.o.chain.faucetBalance(), this.o.chain.ethBalance(this.o.chain.relayer)]);
      if (balance < amount) return { status: 'empty', error: 'the faucet is empty right now; it is refilled soon' };
      if (gas < RELAYER_FLOOR) { this.o.log?.('faucet: the relayer is low on gas; claims paused'); return { status: 'paused', error: 'the faucet is paused for a refill; try later' }; }

      const drip = await this.o.chain.dripFor(wallet, BigInt(this.chainId), deadline, sig);
      const entry: Logged = { at: this.now(), ghost: g, wallet: w, addr: a };
      this.claims.push(entry);
      await this.persist();
      let gasTx: Hex | null = null;
      try {
        if ((await this.o.chain.ethBalance(wallet)) < GAS_FLOOR) gasTx = await this.o.chain.sendEth(wallet, GAS_TOP_UP);
      } catch (err) { this.o.log?.(`faucet: gas top-up failed: ${short(err)}`); }
      this.o.log?.(`faucet: sent ${amount / 10n ** 18n} tDRIVE${gasTx ? ' + gas' : ''} (${this.today()}/${this.cap} today)`);
      return { status: 'sent', drip, gas: gasTx, amount: amount.toString(), nextAt: entry.at + DAY };
    } catch (err) {
      const m = short(err);
      if (/TooSoon/.test(m)) return { status: 'too_soon', error: 'this wallet already claimed today' };
      if (/Empty/.test(m)) return { status: 'empty', error: 'the faucet is empty right now; it is refilled soon' };
      if (/BadSignature|Expired|WrongChain/.test(m)) return { status: 'invalid', error: 'the wallet signature does not hold; try again' };
      this.o.log?.(`faucet: claim failed: ${m}`);
      return { status: 'failed', error: 'the network did not take the claim; try again in a minute' };
    }
  }

  private cors(req: IncomingMessage, res: ServerResponse): boolean { return relayCors(req, res, this.o.origins); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.cors(req, res)) { res.writeHead(403).end(); return; }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const url = new URL(req.url ?? '/', 'http://faucet.local');
    const json = (code: number, body: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body)); };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
      if (req.method === 'GET' && url.pathname === '/faucet/status') { json(200, await this.status(url.searchParams.get('wallet'))); return; }
      if (req.method === 'GET' && url.pathname === '/faucet/stats') { json(200, { today: this.today(), cap: this.cap, lastDay: this.recent().length }); return; }
      if (req.method === 'POST' && url.pathname === '/faucet/claim') {
        const address = requestIp(req);
        const r = await this.claim(await readBody(req), address);
        const code = r.status === 'sent' ? 200 : r.status === 'invalid' ? 400 : r.status === 'too_soon' || r.status === 'limited' ? 429 : r.status === 'failed' ? 502 : 503;
        json(code, r);
        return;
      }
      res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  }
}

function short(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 200);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('too large');
    parts.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}

async function turnstileOk(secret: string, token: string, ip: string): Promise<boolean> {
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: ip }), signal: AbortSignal.timeout(10_000),
    });
    return ((await r.json()) as { success?: boolean }).success === true;
  } catch { return false; }
}

const FAUCET_ABI = [
  { type: 'function', name: 'nonces', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'nextDripAt', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'amount', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'token', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'dripFor', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'chain', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'sig', type: 'bytes' }], outputs: [] },
  { type: 'error', name: 'TooSoon', inputs: [{ name: 'nextAt', type: 'uint64' }] },
  { type: 'error', name: 'Empty', inputs: [] },
  { type: 'error', name: 'Expired', inputs: [] },
  { type: 'error', name: 'BadSignature', inputs: [] },
  { type: 'error', name: 'WrongChain', inputs: [] },
] as const;
const ERC20_BALANCE = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] }] as const;

/** The real chain: the testnet `rpc` reports (the live relay runs on DRIVE 369), signing with the relayer key (0x + 64 hex) held only in memory. */
export async function viemFaucetChain(o: { rpc?: string; faucet: Hex; key: Hex }): Promise<FaucetChain> {
  const { createPublicClient, createWalletClient, defineChain, http, recoverTypedDataAddress } = await import('viem');
  const { privateKeyToAccount } = await import('viem/accounts');
  const rpc = o.rpc ?? FAUCET_RPC;
  const transport = http(rpc, { timeout: 20_000 });
  const probe = createPublicClient({ transport });
  const id = await probe.getChainId();
  const chain = defineChain({
    id, name: `testnet ${id}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const pub = createPublicClient({ chain, transport });
  const account = privateKeyToAccount(o.key);
  const wallet = createWalletClient({ chain, transport, account });
  let token: Hex | null = null;
  const read = <T>(functionName: 'nonces' | 'nextDripAt' | 'amount' | 'token', args: readonly unknown[] = []): Promise<T> =>
    pub.readContract({ address: o.faucet, abi: FAUCET_ABI, functionName, args } as never) as Promise<T>;
  const mined = async (hash: Hex): Promise<Hex> => {
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (r.status !== 'success') throw new Error(`transaction ${hash} reverted`);
    return hash;
  };
  return {
    relayer: account.address,
    chainId: () => pub.getChainId(),
    nonce: (w) => read<bigint>('nonces', [w]),
    nextDripAt: (w) => read<bigint>('nextDripAt', [w]),
    amount: () => read<bigint>('amount'),
    faucetBalance: async () => {
      token ??= await read<Hex>('token');
      return pub.readContract({ address: token, abi: ERC20_BALANCE, functionName: 'balanceOf', args: [o.faucet] });
    },
    ethBalance: (address) => pub.getBalance({ address }),
    dripFor: async (to, chainId, deadline, sig) => {
      // simulate first: a claim that would revert costs nothing and names its reason
      const { request } = await pub.simulateContract({ address: o.faucet, abi: FAUCET_ABI, functionName: 'dripFor', args: [to, chainId, deadline, sig], account });
      return mined(await wallet.writeContract(request));
    },
    sendEth: async (to, wei) => mined(await wallet.sendTransaction({ to, value: wei })),
    recoverClaimer: (faucet, to, chainId, nonce, deadline, sig) => recoverTypedDataAddress({
      domain: faucetDomain(faucet), types: FAUCET_EIP712_TYPES, primaryType: 'Claim', message: faucetClaimMessage(to, Number(chainId), nonce, deadline), signature: sig,
    }),
  };
}

/** Makes the relayer key once, in an environment file only its owner can read; returns the address, never the key. */
export async function makeFaucetKey(file: string): Promise<{ address: Hex; created: boolean }> {
  const { privateKeyToAccount } = await import('viem/accounts');
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { /* none yet */ }
  const have = /^GHOSTDRIVE_FAUCET_KEY=(0x[0-9a-fA-F]{64})$/m.exec(text)?.[1];
  if (have) return { address: privateKeyToAccount(have as Hex).address, created: false };
  const key = `0x${randomBytes(32).toString('hex')}` as Hex;
  await writeFile(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}GHOSTDRIVE_FAUCET_KEY=${key}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return { address: privateKeyToAccount(key).address, created: true };
}
