import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FAUCET_CHAIN_ID, FAUCET_EIP712_TYPES, Identity, faucetClaimMessage, faucetDomain, signFaucetRequest } from '@ghostdrive/protocol';
import { FaucetRelay, GAS_TOP_UP, makeFaucetKey, type FaucetChain } from '../faucet.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

type Hex = `0x${string}`;
const FAUCET: Hex = '0x00000000000000000000000000000000000fa0ce';
const DRIP = 369n * 10n ** 18n;
const T0 = 1_800_000_000_000;
const key = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** A chain in memory with the contract's rules: nonces, one drip a day, a balance. */
function fakeChain(opts: { id?: number; balance?: bigint; relayerEth?: bigint; now: () => number }) {
  const nonces = new Map<string, bigint>();
  const last = new Map<string, number>();
  const eth = new Map<string, bigint>();
  let balance = opts.balance ?? DRIP * 10n;
  const sent: { kind: 'drip' | 'eth'; to: string; chain?: bigint }[] = [];
  const relayer: Hex = '0x000000000000000000000000000000000000beef';
  eth.set(relayer, opts.relayerEth ?? 10n ** 18n);
  let n = 0;
  const chain: FaucetChain = {
    relayer,
    chainId: async () => opts.id ?? FAUCET_CHAIN_ID,
    nonce: async (w) => nonces.get(w) ?? 0n,
    nextDripAt: async (w) => BigInt(last.has(w) ? Math.floor(last.get(w)! / 1000) + 86_400 : 0),
    amount: async () => DRIP,
    faucetBalance: async () => balance,
    ethBalance: async (a) => eth.get(a.toLowerCase()) ?? 0n,
    dripFor: async (to, chainId) => {
      if (balance < DRIP) throw new Error('reverted: Empty()');
      nonces.set(to, (nonces.get(to) ?? 0n) + 1n); last.set(to, opts.now()); balance -= DRIP; sent.push({ kind: 'drip', to, chain: chainId });
      return `0x${(++n).toString(16).padStart(64, '0')}` as Hex;
    },
    sendEth: async (to, wei) => { eth.set(to.toLowerCase(), (eth.get(to.toLowerCase()) ?? 0n) + wei); sent.push({ kind: 'eth', to }); return `0x${(++n).toString(16).padStart(64, 'e')}` as Hex; },
    recoverClaimer: (faucet, to, chainId, nonce, deadline, sig) => recoverTypedDataAddress({ domain: faucetDomain(faucet), types: FAUCET_EIP712_TYPES, primaryType: 'Claim', message: faucetClaimMessage(to, Number(chainId), nonce, deadline), signature: sig }),
  };
  return { chain, sent, eth, setBalance: (b: bigint) => { balance = b; } };
}

async function person(n: number, now: number, nonce = 0n, chainId = FAUCET_CHAIN_ID) {
  const account = privateKeyToAccount(key(100 + n));
  const id = await Identity.fromSeed(new Uint8Array(32).fill(n));
  const wallet = account.address.toLowerCase() as Hex;
  const deadline = BigInt(Math.floor(now / 1000) + 300);
  const sig = await account.signTypedData({ domain: faucetDomain(FAUCET), types: FAUCET_EIP712_TYPES, primaryType: 'Claim', message: faucetClaimMessage(wallet, chainId, nonce, deadline) });
  const request = await signFaucetRequest(id, wallet, now, chainId);
  return { account, id, wallet, body: { wallet, deadline: Number(deadline), sig, request } };
}

async function relay(o: Partial<{ id: number; balance: bigint; relayerEth: bigint; cap: number; perAddress: number; attempts: number; turnstile: boolean }> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gd-faucet-')); dirs.push(dir);
  let now = T0;
  const fake = fakeChain({ ...o, now: () => now });
  const r = new FaucetRelay({
    dir, port: 0, faucet: FAUCET, chain: fake.chain, now: () => now,
    ...(o.cap ? { dailyCap: o.cap } : {}), ...(o.perAddress ? { perAddressPerDay: o.perAddress } : {}), ...(o.attempts ? { attemptsPerAddressPerHour: o.attempts } : {}),
    ...(o.turnstile ? { turnstileSecret: 'secret', verifyTurnstile: async (t: string) => t === 'human' } : {}),
  });
  await r.load();
  return { r, fake, dir, tick: (ms: number) => { now += ms; }, now: () => now };
}

describe('the one-click faucet relay', () => {
  // the status said viem's own error text (it carries the RPC URL, a key in it when the RPC has one),
  // and every unauthenticated GET cost three chain reads
  it('says the chain could not be read without its error text, and reads it at most every few seconds', async () => {
    const { r, fake, tick } = await relay();
    let reads = 0;
    const amount = fake.chain.amount;
    fake.chain.amount = async () => { reads++; return amount(); };
    await r.status(null); await r.status(null);
    expect(reads).toBe(1);
    tick(31_000); await r.status(null);
    expect(reads).toBe(2);
    fake.chain.faucetBalance = async () => { throw new Error('HTTP request failed. URL: https://base-sepolia.example/v2/SECRETKEY'); };
    tick(31_000);
    const s = await r.status(null);
    expect(String(s.error)).toMatch(/could not read the chain/);
    expect(JSON.stringify(s)).not.toContain('SECRETKEY');
  });

  it('submits a signed claim, pays the gas and tops up a wallet with no ETH', async () => {
    const { r, fake, dir } = await relay();
    const anna = await person(1, T0);
    const res = await r.claim(anna.body, '203.0.113.1');
    expect(res.status).toBe('sent');
    expect(fake.sent).toEqual([{ kind: 'drip', to: anna.wallet, chain: 6290369n }, { kind: 'eth', to: anna.wallet }]);
    expect(fake.eth.get(anna.wallet)).toBe(GAS_TOP_UP);
    // the log keeps hashes, never the wallet, the Ghost ID or the address
    const log = await readFile(join(dir, 'claims.jsonl'), 'utf8');
    expect(log).not.toContain(anna.wallet.slice(2));
    expect(log).not.toContain(anna.id.ghostId);
    expect(log).not.toContain('203.0.113.1');
  });

  it('keeps only the last day of claims on disk, also after a restart', async () => {
    const { r, fake, dir, tick, now } = await relay();
    expect((await r.claim((await person(1, T0)).body, '1.1.1.1')).status).toBe('sent');
    tick(86_400_000 + 1);
    expect((await r.claim((await person(2, now())).body, '2.2.2.2')).status).toBe('sent');
    const lines = (await readFile(join(dir, 'claims.jsonl'), 'utf8')).split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    // a relay that was down for a day finds yesterday's lines gone once it starts
    tick(86_400_000 + 1);
    await new FaucetRelay({ dir, port: 0, faucet: FAUCET, chain: fake.chain, now }).load();
    expect(await readFile(join(dir, 'claims.jsonl'), 'utf8')).toBe('');
  });

  it('holds one claim a day per Ghost ID and per wallet, also across a restart', async () => {
    const { r, fake, dir, tick } = await relay();
    const anna = await person(1, T0);
    expect((await r.claim(anna.body, '1.1.1.1')).status).toBe('sent');
    // the same Ghost ID asking for a second wallet
    const other = await person(2, T0);
    const sameGhost = { ...other.body, request: await signFaucetRequest(anna.id, other.wallet, T0) };
    expect(await r.claim(sameGhost, '2.2.2.2')).toMatchObject({ status: 'too_soon' });
    // a restarted relay remembers
    const again = new FaucetRelay({ dir, port: 0, faucet: FAUCET, chain: fake.chain, now: () => T0 + 1000 });
    await again.load();
    expect((await again.claim((await person(1, T0 + 1000, 1n)).body, '3.3.3.3')).status).toBe('too_soon');
    tick(86_400_000 + 1);
    expect((await r.claim((await person(1, T0 + 86_400_001, 1n)).body, '1.1.1.1')).status).toBe('sent');
  });

  it('limits claims per address and per day', async () => {
    const { r } = await relay({ perAddress: 2, cap: 3 });
    expect((await r.claim((await person(1, T0)).body, '9.9.9.9')).status).toBe('sent');
    expect((await r.claim((await person(2, T0)).body, '9.9.9.9')).status).toBe('sent');
    expect(await r.claim((await person(3, T0)).body, '9.9.9.9')).toMatchObject({ status: 'limited' });
    expect((await r.claim((await person(4, T0)).body, '8.8.8.8')).status).toBe('sent');
    expect(await r.claim((await person(5, T0)).body, '7.7.7.7')).toMatchObject({ status: 'limited', error: expect.stringMatching(/all given out/) });
  });

  it('lets a small office behind one address claim: ten people a day, the eleventh waits', async () => {
    const { r } = await relay({ cap: 50 });
    for (let i = 1; i <= 10; i++) expect((await r.claim((await person(i, T0)).body, '5.5.5.5')).status).toBe('sent');
    expect(await r.claim((await person(11, T0)).body, '5.5.5.5')).toMatchObject({ status: 'limited' });
  });

  it('refuses forged, swapped, stale and expired claims before spending gas', async () => {
    const { r, fake, tick } = await relay();
    const anna = await person(1, T0);
    const ben = await person(2, T0);
    // ben's wallet signature put on anna's claim
    expect(await r.claim({ ...anna.body, sig: ben.body.sig }, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    // a request naming another wallet
    expect(await r.claim({ ...anna.body, request: ben.body.request }, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    expect(await r.claim({ wallet: 'nope' }, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    expect(await r.claim(null, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    tick(20 * 60_000);
    expect(await r.claim(anna.body, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    expect(fake.sent).toEqual([]);
  });

  // only successful drips were counted,
  // so one signed request replayed with a bad signature kept the one-at-a-time queue busy without limit.
  it('counts failed attempts per network before the queue, an IPv6 network by its /64', async () => {
    const { r, fake, tick, now } = await relay({ attempts: 3 });
    const anna = await person(1, T0);
    const ben = await person(2, T0);
    const bad = { ...anna.body, sig: ben.body.sig };
    for (let i = 0; i < 3; i++) expect(await r.claim(bad, '2001:db8:1:2::' + (i + 1))).toMatchObject({ status: 'invalid' });
    expect(await r.claim(bad, '2001:db8:1:2:ffff::9')).toMatchObject({ status: 'limited', error: expect.stringMatching(/too many tries/) });
    expect(await r.claim(ben.body, '2001:db8:1:2::77')).toMatchObject({ status: 'limited' }); // even a good claim, same /64
    expect((await r.claim(ben.body, '2001:db8:9:9::1')).status).toBe('sent'); // another network is not affected
    tick(3600_000 + 1);
    expect(await r.claim((await person(1, now())).body, '2001:db8:1:2::5')).toMatchObject({ status: 'sent' }); // a fresh request an hour later
    expect(fake.sent.filter((x) => x.kind === 'drip')).toHaveLength(2);
  });

  it('says empty, and pauses when the relayer runs low on gas', async () => {
    const empty = await relay({ balance: 0n });
    expect(await empty.r.claim((await person(1, T0)).body, '1.1.1.1')).toMatchObject({ status: 'empty' });
    const dry = await relay({ relayerEth: 10n });
    expect(await dry.r.claim((await person(1, T0)).body, '1.1.1.1')).toMatchObject({ status: 'paused' });
    expect(dry.fake.sent).toEqual([]);
  });

  it('asks for the human check when a Turnstile secret is set', async () => {
    const { r } = await relay({ turnstile: true });
    const anna = await person(1, T0);
    expect(await r.claim(anna.body, '1.1.1.1')).toMatchObject({ status: 'invalid', error: expect.stringMatching(/human check/) });
    expect((await r.claim({ ...anna.body, turnstile: 'human' }, '1.1.1.1')).status).toBe('sent');
  });

  it('serves the testnet its RPC reports, and refuses mainnets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-faucet-')); dirs.push(dir);
    const main = fakeChain({ id: 8453, now: () => T0 });
    await expect(new FaucetRelay({ dir, port: 0, faucet: FAUCET, chain: main.chain }).load()).rejects.toThrow(/testnets only/);
    // the live relay serves DRIVE 369 (6290369); a relay pointed at Base Sepolia serves that instead — the chain
    // comes from the deployment, and the status names it so clients sign for the right one (issue #5)
    const { r } = await relay();
    expect((await r.status(null)).chainId).toBe(6290369);
    const sepolia = await relay({ id: 84532 });
    expect((await sepolia.r.status(null)).chainId).toBe(84532);
    expect((await sepolia.r.claim((await person(1, T0, 0n, 84532)).body, '1.1.1.1')).status).toBe('sent');
    expect(sepolia.fake.sent.filter((x) => x.kind === 'drip')[0]?.chain).toBe(84532n);
  });

  it('refuses a claim signed for another chain before spending gas', async () => {
    const { r, fake } = await relay();
    // a claim and request made for Base Sepolia, sent to the DRIVE 369 relay
    expect(await r.claim((await person(1, T0, 0n, 84532)).body, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    // the request names this chain but the wallet signed the claim for another
    const anna = await person(1, T0);
    const wrongClaim = await person(1, T0, 0n, 84532);
    expect(await r.claim({ ...anna.body, sig: wrongClaim.body.sig }, '1.1.1.1')).toMatchObject({ status: 'invalid' });
    expect(fake.sent).toEqual([]);
  });

  it('reports status for a wallet over HTTP, with CORS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-faucet-')); dirs.push(dir);
    const fake = fakeChain({ now: () => Date.now() });
    const port = 43000 + Math.floor(Math.random() * 2000);
    const r = new FaucetRelay({ dir, port, faucet: FAUCET, chain: fake.chain });
    await r.start();
    try {
      const anna = await person(1, Date.now());
      const s = await fetch(`http://127.0.0.1:${port}/faucet/status?wallet=${anna.wallet}`, { headers: { origin: 'https://www.ghostdrive.com' } });
      expect(s.headers.get('access-control-allow-origin')).toBe('https://www.ghostdrive.com');
      expect(await s.json()).toMatchObject({ enabled: true, chainId: FAUCET_CHAIN_ID, amount: DRIP.toString(), nonce: '0', nextAt: 0, leftToday: 369, empty: false, paused: false });
      const c = await fetch(`http://127.0.0.1:${port}/faucet/claim`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '5.5.5.5' }, body: JSON.stringify(anna.body) });
      expect(c.status).toBe(200);
      const again = await fetch(`http://127.0.0.1:${port}/faucet/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(anna.body) });
      expect(again.status).toBe(429);
    } finally { await r.stop(); }
  });

  it('makes the relayer key once, owner-only, and gives back only the address', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-faucet-')); dirs.push(dir);
    const file = join(dir, 'faucet.env');
    const a = await makeFaucetKey(file);
    const b = await makeFaucetKey(file);
    expect(a.created).toBe(true);
    expect(b).toEqual({ address: a.address, created: false });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(a)).not.toMatch(/[0-9a-f]{64}/);
  });
});
