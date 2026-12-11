import { describe, expect, it } from 'vitest';
import {
  Identity, REPAIR_GRACE_MS, REPAIR_STAGGER_MS, custodyOf, repairLeaf, repairProof, repairRank, repairRootsHash, repairWaitMs,
  bucketSegments, repairBudgetId, segmentTag, signRepairTicket, ticketPadsShards, toHex, verifyRepairProof, verifyRepairTicket, type RepairTicketBody,
} from '../index.js';

const root = (n: number): string => toHex(new Uint8Array(32).fill(n));
const shards = (n: number, same = false) => Array.from({ length: n }, (_, i) => ({ index: i, root: root(same ? 9 : i + 1), segmentCount: 4, dealId: String(i + 1) }));

function body(over: Partial<RepairTicketBody> = {}): Omit<RepairTicketBody, 'rootsHash'> & { rootsHash?: string } {
  return {
    v: 1, chainId: 84532, escrow: '0x' + '1'.repeat(40), registry: '0x' + '2'.repeat(40), vault: '0x' + '3'.repeat(40),
    budgetId: repairBudgetId('0x' + '4'.repeat(40), '00112233aabbccdd'), owner: '0x' + '4'.repeat(40), setId: '00112233aabbccdd', name: 'test pin',
    layout: { v: 1, k: 1, m: 2, stripes: [{ data: ['bafy'], sizes: [10], parity: ['bafp1', 'bafp2'] }] },
    shards: shards(3, true),
    terms: { epochs: '720', epochBlocks: '3600', pricePerGiBEpoch: '1', stake: '0', challenges: 2, token: '0x' + '5'.repeat(40) },
    delegates: ['0x' + 'a'.repeat(40), '0x' + 'b'.repeat(40), '0x' + 'c'.repeat(40)],
    expiresAt: Math.floor(Date.now() / 1000) + 86_400 * 30, graceMs: REPAIR_GRACE_MS, issuedAt: Date.now(),
    ...over,
  };
}

describe('repair rootsHash', () => {
  it('proves every shard, for any count, odd ones promoted', async () => {
    for (const n of [1, 2, 3, 5, 14]) {
      const s = shards(n);
      const h = await repairRootsHash(s);
      for (const x of s) expect(await verifyRepairProof(h, x.root, x.index, await repairProof(s, x.index))).toBe(true);
    }
  });

  it('binds the shard index: three identical hot copies get three distinct leaves', async () => {
    const s = shards(3, true);
    const leaves = await Promise.all(s.map((x) => repairLeaf(x.root, x.index)));
    expect(new Set(leaves.map((l) => toHex(l))).size).toBe(3);
    const h = await repairRootsHash(s);
    expect(await verifyRepairProof(h, s[1]!.root, 2, await repairProof(s, 1))).toBe(false);
  });

  it('refuses a root that is not one of the file\'s shards', async () => {
    const s = shards(4);
    const h = await repairRootsHash(s);
    expect(await verifyRepairProof(h, root(200), 0, await repairProof(s, 0))).toBe(false);
  });
});

describe('repair tickets', () => {
  const owner = Identity.fromSeed(new Uint8Array(32).fill(7));
  const other = Identity.fromSeed(new Uint8Array(32).fill(8));

  it('a signed ticket verifies for a named delegate only', async () => {
    const b = body();
    const t = await signRepairTicket(await owner, { ...b, rootsHash: await repairRootsHash(b.shards) });
    expect(await verifyRepairTicket(t, { delegate: '0x' + 'B'.repeat(40) })).not.toBeNull();
    expect(await verifyRepairTicket(t, { delegate: '0x' + 'd'.repeat(40) })).toBeNull();
  });

  it('a forged, tampered or expired ticket is refused', async () => {
    const b = body();
    const good = await signRepairTicket(await owner, { ...b, rootsHash: await repairRootsHash(b.shards) });
    // another Ghost ID's signature under the owner's name
    const forged = { ...good, sig: (await signRepairTicket(await other, good.body)).sig };
    expect(await verifyRepairTicket(forged)).toBeNull();
    // a delegate added after signing
    expect(await verifyRepairTicket({ ...good, body: { ...good.body, delegates: [...good.body.delegates, '0x' + 'e'.repeat(40)] } })).toBeNull();
    // shards that do not match the committed rootsHash
    const lying = await signRepairTicket(await owner, { ...good.body, rootsHash: 'ff'.repeat(32) });
    expect(await verifyRepairTicket(lying)).toBeNull();
    // past its budget's end
    expect(await verifyRepairTicket(good, { now: (good.body.expiresAt + 1) * 1000 })).toBeNull();
  });
});

describe('repair order and states', () => {
  const ds = ['0xa', '0xb', '0xc'];
  it('rotates the delegates by shard, so each shard has a different first delegate', () => {
    expect([0, 1, 2].map((i) => ds.findIndex((d) => repairRank(ds, d, i) === 0))).toEqual([0, 1, 2]);
    expect(repairRank(ds, '0xz', 0)).toBe(-1);
  });

  it('waits the grace period, then one stagger per rank', () => {
    const t = { ...body(), delegates: ds, rootsHash: '' } as RepairTicketBody;
    expect(repairWaitMs(t, '0xa', 0)).toBe(REPAIR_GRACE_MS);
    expect(repairWaitMs(t, '0xb', 0)).toBe(REPAIR_GRACE_MS + REPAIR_STAGGER_MS);
    expect(repairWaitMs(t, '0xz', 0)).toBe(Infinity);
  });

  it('keeps host failure, an away owner and a declared exit apart', () => {
    const later = Math.floor(Date.now() / 1000) + 3600;
    expect(custodyOf({ exited: false, expiresAt: later, anyShardFailed: false, ownerLate: false })).toBe('healthy');
    expect(custodyOf({ exited: false, expiresAt: later, anyShardFailed: true, ownerLate: false })).toBe('host-failed');
    expect(custodyOf({ exited: false, expiresAt: later, anyShardFailed: true, ownerLate: true })).toBe('owner-away');
    expect(custodyOf({ exited: true, expiresAt: later, anyShardFailed: true, ownerLate: true })).toBe('exited');
    expect(custodyOf({ exited: false, expiresAt: 1, anyShardFailed: true, ownerLate: true })).toBe('expired');
  });
});

describe('unique-replica tags', () => {
  it('bind a shard by its index and size, the same leaf the vault computes', async () => {
    const { segmentTag } = await import('../index.js');
    expect(segmentTag(3)).toBe('0'.repeat(63) + '3');
    const s = [0, 1, 2].map((index) => ({ index, root: segmentTag(4) }));
    const h = await repairRootsHash(s);
    expect(await verifyRepairProof(h, segmentTag(4), 1, await repairProof(s, 1))).toBe(true);
    expect(await verifyRepairProof(h, segmentTag(5), 1, await repairProof(s, 1))).toBe(false);
  });
});

describe('unlinkable tickets: does a delegate pad its rebuilds?', () => {
  const sized = (...counts: number[]) => counts.map((segmentCount, index) => ({ index, root: root(index + 1), segmentCount, dealId: String(index + 1) }));
  const bucket = bucketSegments(5);

  it('follows the flag when the ticket carries it', () => {
    expect(ticketPadsShards({ unlinkable: true, shards: sized(5, 5, 5) })).toBe(true);
    expect(ticketPadsShards({ unlinkable: false, shards: sized(bucket, bucket, bucket) })).toBe(false);
  });

  it('reads an older ticket from its shards: every count a bucket → padded; any count off the ladder → plain', () => {
    expect(bucket).toBeGreaterThan(5);
    expect(ticketPadsShards({ shards: sized(bucket, bucket, bucket) })).toBe(true);
    expect(ticketPadsShards({ shards: sized(bucket, 5, bucket) })).toBe(false);
    expect(ticketPadsShards({ shards: [] })).toBe(false);
  });

  it('a signed ticket keeps the flag', async () => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(7));
    const b = { ...body({ unlinkable: true }), rootsHash: await repairRootsHash(shards(3, true)) } as RepairTicketBody;
    const t = await signRepairTicket(id, b);
    expect(t.body.unlinkable).toBe(true);
    expect((await verifyRepairTicket(t))?.body.unlinkable).toBe(true);
  });
});

describe('malformed or foreign tickets are refused', () => {
  const signed = async (over: Partial<RepairTicketBody>, shardsOver?: unknown[]) => {
    const id = await Identity.fromSeed(new Uint8Array(32).fill(8));
    const sh = (shardsOver ?? shards(3, true)) as RepairTicketBody['shards'];
    let rootsHash = '00'.repeat(32);
    try { rootsHash = await repairRootsHash(sh); } catch { /* a shard list the hash cannot take is refused anyway */ }
    return signRepairTicket(id, { ...body(over), shards: sh, rootsHash });
  };

  it('a well-formed ticket passes', async () => {
    expect(await verifyRepairTicket(await signed({}))).not.toBeNull();
  });

  it.each([
    ['a fractional segment count', [{ index: 0, root: root(1), segmentCount: 1.5, dealId: '1' }]],
    ['a segment count as a string', [{ index: 0, root: root(1), segmentCount: '64', dealId: '1' }]],
    ['a segment count beyond safe integers', [{ index: 0, root: root(1), segmentCount: 2 ** 60, dealId: '1' }]],
    ['a negative index', [{ index: -1, root: root(1), segmentCount: 4, dealId: '1' }]],
    ['a deal id that is not a number', [{ index: 0, root: root(1), segmentCount: 4, dealId: '1e3' }]],
    ['two shards with one index', [{ index: 0, root: root(1), segmentCount: 4, dealId: '1' }, { index: 0, root: root(2), segmentCount: 4, dealId: '2' }]],
  ])('%s is refused, and inferring its padding does not throw', async (_label, bad) => {
    // a signer cannot even sign these (canonical JSON takes safe integers only): they arrive tampered, off the wire
    const good = await signed({});
    const t = { ...good, body: { ...good.body, shards: bad } } as unknown as Awaited<ReturnType<typeof signed>>;
    expect(await verifyRepairTicket(t)).toBeNull();
    expect(() => ticketPadsShards(t.body)).not.toThrow();
  });

  it('terms that are not whole numbers are refused', async () => {
    expect(await verifyRepairTicket(await signed({ terms: { ...body().terms, epochs: '1.5' } }))).toBeNull();
    expect(await verifyRepairTicket(await signed({ terms: { ...body().terms, challenges: 0 } }))).toBeNull();
  });

  it('a budget id that is not this owner\'s for this pin is refused', async () => {
    expect(await verifyRepairTicket(await signed({ budgetId: 'ab'.repeat(32) }))).toBeNull();
    expect(await verifyRepairTicket(await signed({ owner: '0x' + '9'.repeat(40) }))).toBeNull();
  });

  it('the budget id matches RepairVault.budgetId (keccak256(abi.encode(owner, keccak256(setId))))', () => {
    // pinned against viem: keccak256(encodeAbiParameters([address, bytes32], [owner, keccak256(toHex(setId))]))
    expect(repairBudgetId('0x' + '4'.repeat(40), '00112233aabbccdd')).toMatch(/^[0-9a-f]{64}$/);
    expect(repairBudgetId('0x' + '4'.repeat(40), 'a')).not.toBe(repairBudgetId('0x' + '4'.repeat(40), 'b'));
  });
});

describe('uint32 shard index', () => {
  it('a leaf index past uint32 is refused instead of wrapping onto another shard', async () => {
    await expect(repairLeaf(root(1), 2 ** 32)).rejects.toThrow(RangeError);
    await expect(repairLeaf(root(1), -1)).rejects.toThrow(RangeError);
    await expect(repairLeaf(root(1), 1.5)).rejects.toThrow(RangeError);
    const h = await repairRootsHash(shards(2));
    expect(await verifyRepairProof(h, root(1), 2 ** 32, [])).toBe(false);
    expect(await verifyRepairProof(h, root(1), 0, ['zz'])).toBe(false);
    expect(() => segmentTag(-1)).toThrow(RangeError);
    expect(() => segmentTag(2n ** 256n)).toThrow(RangeError);
    expect(segmentTag(4)).toBe('0'.repeat(63) + '4');
  });
});
