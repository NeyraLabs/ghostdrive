import { describe, expect, it } from 'vitest';
import { MemoryIndex } from '../memory/memoryIndex.js';

function snapshot(mutate: (header: Record<string, unknown>) => void): Uint8Array {
  const index = new MemoryIndex('test', 2);
  index.replaceRef('note:1', 'fp', [{ id: 'a', ref: 'note:1', kind: 'note', title: 't', text: 'secret text', updated: 1 }], [new Float32Array([1, 0])]);
  const buf = index.serialize();
  const len = new DataView(buf.buffer, buf.byteOffset).getUint32(4);
  const header = JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + len))) as Record<string, unknown>;
  mutate(header);
  const json = new TextEncoder().encode(JSON.stringify(header));
  const pad = (4 - (json.length % 4)) % 4;
  const vectors = buf.subarray(buf.length - 8);
  const out = new Uint8Array(8 + json.length + pad + vectors.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x474d4931);
  view.setUint32(4, json.length);
  out.set(json, 8);
  out.set(vectors, 8 + json.length + pad);
  return out;
}

describe('memory index deserialize', () => {
  it('refuses a passage whose source is not in refs, instead of keeping it searchable for ever', () => {
    expect(MemoryIndex.deserialize(snapshot(() => {})).search(new Float32Array([1, 0]))).toHaveLength(1);
    // removeRef keys off refs, so an orphan passage could never be removed or replaced
    expect(() => MemoryIndex.deserialize(snapshot((h) => { h.refs = {}; }))).toThrow(/no source/);
    expect(() => MemoryIndex.deserialize(snapshot((h) => { h.dim = 0; }))).toThrow(/unknown memory index/);
    expect(() => MemoryIndex.deserialize(snapshot((h) => { h.refs = { 'note:1': 5 }; }))).toThrow(/unknown memory index/);
  });
});
