import { describe, expect, it } from 'vitest';
import { NotEnoughProvidersError, REPUTATION_WINDOW_BLOCKS, peerIdOf, readReputation, reliability, selectProviders, type ProviderListing, type Reputation } from '../market.js';

let n = 0;
function listing(over: Partial<ProviderListing> & { ip?: string; peer?: string } = {}): ProviderListing {
  n += 1;
  const ip = over.ip ?? `198.51.${n}.10`;
  return {
    address: (over.address ?? `0x${n.toString(16).padStart(40, '0')}`) as `0x${string}`,
    endpoint: over.endpoint ?? `/ip4/${ip}/tcp/4001/p2p/${over.peer ?? `12D3KooWPeer${n}`}`,
    stake: over.stake ?? 100n,
    pricePerGiBEpoch: over.pricePerGiBEpoch ?? 5n,
    capacityGiB: over.capacityGiB ?? 1000,
    region: over.region ?? `R${n % 10}`,
    ...(over.operator ? { operator: over.operator } : {}),
  };
}
const rep = (entries: [ProviderListing, Reputation][]) => new Map(entries.map(([p, r]) => [p.address.toLowerCase(), r]));

describe('reliability', () => {
  it('starts new providers at 0.5; one failure cancels ten proven epochs', () => {
    expect(reliability(undefined)).toBe(0.5);
    expect(reliability({ proven: 100, failed: 0 })).toBeGreaterThan(0.99);
    expect(reliability({ proven: 10, failed: 1 })).toBe(0.5);
    expect(reliability({ proven: 9, failed: 1 })).toBeLessThan(0.5);
  });
});

describe('selectProviders', () => {
  it('prefers reliable, then cheaper, then better-staked providers', () => {
    const steady = listing({ pricePerGiBEpoch: 9n });
    const cheap = listing({ pricePerGiBEpoch: 2n });
    const rich = listing({ pricePerGiBEpoch: 2n, stake: 500n });
    const picked = selectProviders([cheap, steady, rich], rep([[steady, { proven: 50, failed: 0 }]]), { count: 3, shardGiB: 1 });
    expect(picked.map((p) => p.address)).toEqual([steady.address, rich.address, cheap.address]);
  });

  it('never puts two shards with one wallet, one peer or one /24', () => {
    const a = listing({ ip: '203.0.113.5' });
    const sameSubnet = listing({ ip: '203.0.113.99' });
    const samePeer = listing({ peer: peerIdOf(a.endpoint)! });
    const sameWallet = listing({ address: a.address });
    const other = listing({ ip: '192.0.2.1' });
    const picked = selectProviders([a, sameSubnet, samePeer, sameWallet, other], new Map(), { count: 2, shardGiB: 1 });
    expect(picked.map((p) => p.endpoint)).toEqual([a.endpoint, other.endpoint]);
    expect(() => selectProviders([a, sameSubnet, samePeer, sameWallet], new Map(), { count: 2, shardGiB: 1 })).toThrow(NotEnoughProvidersError);
  });

  it('spreads across regions first and repeats a region only when it must', () => {
    const de1 = listing({ region: 'DE' });
    const de2 = listing({ region: 'DE' });
    const sg = listing({ region: 'SG', pricePerGiBEpoch: 9n });
    expect(selectProviders([de1, de2, sg], new Map(), { count: 2, shardGiB: 1 }).map((p) => p.region)).toEqual(['DE', 'SG']);
    expect(selectProviders([de1, de2, sg], new Map(), { count: 3, shardGiB: 1 })).toHaveLength(3);
  });

  it('keeps a replacement independent of the providers that still hold the other shards', () => {
    const holder = listing({ ip: '203.0.113.5', region: 'DE' });
    const sameNet = listing({ ip: '203.0.113.77', region: 'FR' });
    const fresh = listing({ ip: '192.0.2.44', region: 'DE' });
    expect(selectProviders([sameNet, fresh, holder], new Map(), { count: 1, shardGiB: 1, avoid: [holder] }).map((p) => p.address)).toEqual([fresh.address]);
    expect(selectProviders([sameNet], new Map(), { count: 1, shardGiB: 1, avoid: [holder], allowSameSubnet: true })).toHaveLength(1);
  });

  it('skips providers that are full, too expensive, unaddressable or repeatedly failing', () => {
    const full = listing({ capacityGiB: 1 });
    const pricey = listing({ pricePerGiBEpoch: 50n });
    const noPeer = listing({ endpoint: '/ip4/192.0.2.9/tcp/4001' });
    const flaky = listing();
    const good = listing();
    const picked = selectProviders([full, pricey, noPeer, flaky, good], rep([[flaky, { proven: 3, failed: 2 }]]),
      { count: 1, shardGiB: 10, maxPricePerGiBEpoch: 10n });
    expect(picked.map((p) => p.address)).toEqual([good.address]);
  });

  it('keeps at most m shards with one operator, new operators first, and fills a thin market only when told to', () => {
    const single = Array.from({ length: 5 }, () => listing({ operator: 'operator-one' }));
    const indie = [listing({ operator: 'alice' }), listing({ operator: 'bob' })];
    // hot: three copies, at most two with one operator; the two independents go first
    const hot = selectProviders([...single, ...indie], new Map(), { count: 3, shardGiB: 1, maxPerCohort: 2 });
    expect(hot.filter((p) => p.operator === 'operator-one').length).toBe(1);
    expect(hot.map((p) => p.operator).sort()).toEqual(['alice', 'bob', 'operator-one']);
    // only one operator: the rule cannot be met; without degrade that is an error, with it the copies still land
    expect(() => selectProviders(single, new Map(), { count: 3, shardGiB: 1, maxPerCohort: 2 })).toThrow(NotEnoughProvidersError);
    expect(selectProviders(single, new Map(), { count: 3, shardGiB: 1, maxPerCohort: 2, degrade: true })).toHaveLength(3);
    // a replacement counts the operators already holding the file's other shards
    const held = [single[0]!, single[1]!];
    const next = selectProviders([...single.slice(2), indie[0]!], new Map(), { count: 1, shardGiB: 1, avoid: held, maxPerCohort: 2 });
    expect(next[0]!.operator).toBe('alice');
    // the owner's own map wins over a declaration, and degrade never bends the machine and network rules
    const twin = listing({ ip: '203.0.113.7', operator: 'x' });
    const twinNet = listing({ ip: '203.0.113.8', operator: 'y' });
    const cohorts = { pinned: { [twin.address]: 'acme', [twinNet.address]: 'acme' } };
    expect(() => selectProviders([twin, twinNet], new Map(), { count: 2, shardGiB: 1, maxPerCohort: 1, degrade: true, cohorts })).toThrow(NotEnoughProvidersError);
  });

  it('property: never more than the cap per operator when enough operators exist', () => {
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    for (let run = 0; run < 200; run++) {
      const operators = 1 + Math.floor(next() * 6);
      const market = Array.from({ length: 4 + Math.floor(next() * 20) }, () => listing({ operator: `op${Math.floor(next() * operators)}` }));
      const cap = 1 + Math.floor(next() * 4);
      const count = 1 + Math.floor(next() * 8);
      try {
        const picked = selectProviders(market, new Map(), { count, shardGiB: 1, maxPerCohort: cap });
        const per = new Map<string, number>();
        for (const p of picked) per.set(p.operator!, (per.get(p.operator!) ?? 0) + 1);
        for (const c of per.values()) expect(c).toBeLessThanOrEqual(cap);
        expect(picked).toHaveLength(count);
      } catch (err) {
        expect(err).toBeInstanceOf(NotEnoughProvidersError);
        // it only refuses when the market truly cannot hold `count` within the cap
        const per = new Map<string, number>();
        for (const p of market) per.set(p.operator!, (per.get(p.operator!) ?? 0) + 1);
        const room = [...per.values()].reduce((n, c) => n + Math.min(c, cap), 0);
        expect(room).toBeLessThan(count);
      }
    }
  });
});

describe('readReputation on a public RPC', () => {
  it('scans in chunks, halves the chunk when the RPC refuses the range, and looks back one window by default', async () => {
    const ranges: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => 1_000_000n,
      getContractEvents: async (a: { fromBlock: bigint; toBlock: bigint }) => {
        if (a.toBlock - a.fromBlock + 1n > 2_500n) throw new Error('exceed maximum block range');
        ranges.push([a.fromBlock, a.toBlock]);
        return a.fromBlock === 800_000n ? [{ eventName: 'DealCreated', args: { id: 1n, provider: '0xAB' } }, { eventName: 'EpochProven', args: { id: 1n } }] : [];
      },
    };
    const rep = await readReputation(client as never, '0x0000000000000000000000000000000000000001');
    expect(rep.get('0xab')).toEqual({ proven: 1, failed: 0 });
    expect(ranges[0]?.[0]).toBe(1_000_000n - REPUTATION_WINDOW_BLOCKS);
    expect(ranges.at(-1)?.[1]).toBe(1_000_000n);
    expect(ranges.every(([f, t]) => t - f + 1n <= 2_500n)).toBe(true);
    // contiguous, no gap and no overlap
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]![0]).toBe(ranges[i - 1]![1] + 1n);
  });

  it('counts proven epochs and failures of a deal created before the window, naming its provider from the escrow', async () => {
    const provider = '0x00000000000000000000000000000000000000ab';
    const lookups: bigint[] = [];
    const client = {
      getBlockNumber: async () => 1_000_000n,
      getContractEvents: async (a: { fromBlock: bigint }) => a.fromBlock === 800_000n ? [
        // deal 7 predates the window: no DealCreated in the scan, but it proved twice and failed inside it
        { eventName: 'EpochProven', args: { id: 7n } },
        { eventName: 'EpochProven', args: { id: 7n } },
        { eventName: 'DealFailed', args: { id: 7n } },
        { eventName: 'DealCreated', args: { id: 8n, provider: '0xCD' } },
        { eventName: 'EpochProven', args: { id: 8n } },
      ] : [],
      readContract: async (a: { functionName: string; args: [bigint] }) => {
        lookups.push(a.args[0]);
        return ['0x0000000000000000000000000000000000000001', provider, '0x0000000000000000000000000000000000000002',
          `0x${'0'.repeat(64)}`, 1n, 2n, 3n, 4n, 5n, 6n, 0n, 0n, 0, 1, 0];
      },
    };
    const rep = await readReputation(client as never, '0x0000000000000000000000000000000000000001');
    expect(rep.get(provider)).toEqual({ proven: 2, failed: 1 });
    expect(rep.get('0xcd')).toEqual({ proven: 1, failed: 0 });
    expect(lookups).toEqual([7n]); // only the deal the scan could not name
  });

  it('gives up below 100 blocks per chunk', async () => {
    const client = { getBlockNumber: async () => 1_000n, getContractEvents: async () => { throw new Error('no'); } };
    await expect(readReputation(client as never, '0x0000000000000000000000000000000000000001', 0n)).rejects.toThrow('no');
  });
});
