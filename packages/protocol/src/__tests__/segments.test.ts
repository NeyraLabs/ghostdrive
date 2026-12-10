import { describe, expect, it } from 'vitest';
import { cidOf } from '../cid';
import {
  SEGMENT_MAX_BYTES, SEGMENT_MIN_BYTES, SegmentBuilder, SegmentError, compactionPlan, parseSegment, readSegmentBlock, segmentRange,
} from '../segments';

async function block(seed: number, size = 4096): Promise<{ cid: string; bytes: Uint8Array }> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (seed * 31 + i * 7) & 0xff;
  return { cid: await cidOf(bytes), bytes };
}

describe('segments', () => {
  it('packs blocks into a CAR whose sections give every block back under its own CID', async () => {
    const blocks = await Promise.all([1, 2, 3].map((s) => block(s, 256 * 1024)));
    const b = new SegmentBuilder();
    for (const x of blocks) expect(b.add(x.cid, x.bytes)).toBe(true);
    const seg = await b.build();
    // a standard IPFS reader opens the same bytes (checked by a test outside this package)
    // 768 KiB is under the providers' 1 MiB minimum: one filler block comes last
    const sections = parseSegment(seg.bytes).slice(0, 3);
    expect(sections.map((e) => e.cid)).toEqual(blocks.map((x) => x.cid));
    expect(seg.bytes.length).toBe(SEGMENT_MIN_BYTES);
    for (const [i, e] of sections.entries()) expect(seg.bytes.subarray(e.offset, e.offset + e.length)).toEqual(blocks[i]!.bytes);
    expect(seg.payloadBytes).toBe(3 * 256 * 1024);
  });

  it('reads one block back from exactly its byte range, checked against its CID', async () => {
    const blocks = await Promise.all([4, 5, 6, 7].map((s) => block(s, 1000 + s)));
    const b = new SegmentBuilder();
    for (const x of blocks) b.add(x.cid, x.bytes);
    const seg = await b.build();
    const e = seg.entries[2]!;
    const [start, end] = segmentRange(e).replace('bytes=', '').split('-').map(Number) as [number, number];
    const ranged = seg.bytes.slice(start, end + 1);
    expect(await readSegmentBlock(e, ranged, true)).toEqual(blocks[2]!.bytes);
    expect(await readSegmentBlock(e, seg.bytes)).toEqual(blocks[2]!.bytes);
  });

  it('refuses a range whose bytes do not hash to the CID (a provider cannot serve wrong data)', async () => {
    const x = await block(8);
    const b = new SegmentBuilder();
    b.add(x.cid, x.bytes);
    const seg = await b.build();
    const e = seg.entries[0]!;
    const bad = seg.bytes.slice(e.offset, e.offset + e.length);
    bad[10] = bad[10]! ^ 1;
    await expect(readSegmentBlock(e, bad, true)).rejects.toThrow(SegmentError);
    await expect(readSegmentBlock(e, bad.slice(1), true)).rejects.toThrow(/expected/);
  });

  it('pads a small segment to the providers’ 1 MiB minimum, and parses back with the filler last', async () => {
    const x = await block(9, 100);
    const b = new SegmentBuilder();
    b.add(x.cid, x.bytes);
    const seg = await b.build();
    expect(seg.bytes.length).toBe(SEGMENT_MIN_BYTES);
    const all = parseSegment(seg.bytes);
    expect(all).toHaveLength(2);
    expect(all[0]).toEqual(seg.entries[0]);
    expect(all[1]!.cid).toBe(await cidOf(new Uint8Array(all[1]!.length)));
    expect(seg.payloadBytes).toBe(100);
    expect(seg.entries).toHaveLength(1);
  });

  it('stops before the size limit and keeps a block already added once', async () => {
    const b = new SegmentBuilder(SEGMENT_MIN_BYTES);
    const x = await block(10, 256 * 1024);
    expect(b.add(x.cid, x.bytes)).toBe(true);
    expect(b.add(x.cid, x.bytes)).toBe(true);
    expect(b.count).toBe(1);
    const more = await Promise.all([11, 12, 13].map((s) => block(s, 256 * 1024)));
    expect(more.map((m) => b.add(m.cid, m.bytes))).toEqual([true, true, false]);
    const seg = await b.build();
    expect(seg.bytes.length).toBeLessThanOrEqual(SEGMENT_MIN_BYTES);
    expect(() => new SegmentBuilder(SEGMENT_MAX_BYTES + 1)).toThrow(SegmentError);
  });

  it('never builds a segment carrying a block that does not match its CID', async () => {
    const x = await block(14);
    const y = await block(15);
    const b = new SegmentBuilder();
    b.add(x.cid, y.bytes);
    await expect(b.build()).rejects.toThrow(/does not match/);
    expect(() => new SegmentBuilder().add(x.cid, new Uint8Array(0))).toThrow(SegmentError);
  });

  it('refuses a section whose CID overruns its declared length', () => {
    // header length 0; section declares 4 bytes (CID prefix), then a second section supplies the hash bytes
    const cidPrefix = [0x01, 0x55, 0x12, 0x20];
    const second = new Uint8Array(37);
    second[0] = 36;
    second.set(cidPrefix, 1);
    const car = new Uint8Array([0x00, 0x04, ...cidPrefix, ...second]);
    expect(() => parseSegment(car)).toThrow(SegmentError);
    // buffer ending mid-hash is a SegmentError too, not a raw CIDError
    const truncated = new Uint8Array([0x00, 0x0a, ...cidPrefix, 1, 2, 3, 4, 5, 6]);
    expect(() => parseSegment(truncated)).toThrow(SegmentError);
  });

  it('plans compaction for segments mostly dead, most dead first', () => {
    expect(compactionPlan([
      { id: 'a', payloadBytes: 100, liveBytes: 60 },
      { id: 'b', payloadBytes: 100, liveBytes: 10 },
      { id: 'c', payloadBytes: 100, liveBytes: 50 },
      { id: 'd', payloadBytes: 0, liveBytes: 0 },
    ])).toEqual(['b', 'c']);
    expect(() => compactionPlan([], 0)).toThrow(SegmentError);
  });
});
