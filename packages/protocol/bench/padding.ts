/**
 * What size buckets cost on realistic sealed updates (src/padding.ts). Run from the repo root:
 *   npx tsx packages/protocol/bench/padding.ts
 * Prints per channel: samples, mean sealed bytes unpadded and padded, overhead, and how many distinct lengths an
 * observer sees before and after.
 */
import * as Automerge from '@automerge/automerge';
import { KeyRing } from '../src/crypto.js';
import { base32Decode, base64urlEncode } from '../src/index.js';
import { sealMessage } from '../src/messages.js';

type Notes = Record<string, { title: string; body: string }>;
const words = 'the launch plan needs a press kit a budget and a date for the first city meetup with every team'.split(' ');

interface Row { channel: string; plain: number[]; padded: number[] }
const rows: Row[] = [];

async function main(): Promise<void> {
  const k = await KeyRing.fromRootMaterial(new Uint8Array(32).fill(3));

  // 1. typing in a note: one change per few words, as the editor saves them
  let doc = Automerge.from<Notes>({});
  const changes: Uint8Array[] = [];
  const snapshots: Uint8Array[] = [];
  for (let i = 0; i < 400; i++) {
    const id = `n${Math.floor(i / 40)}`;
    doc = Automerge.change(doc, (d) => {
      if (!d[id]) d[id] = { title: `Note ${id}`, body: '' };
      else Automerge.splice(d, [id, 'body'], d[id]!.body.length, 0, `${words[i % words.length]} ${words[(i * 7) % words.length]} `);
    });
    changes.push(Automerge.getLastLocalChange(doc)!);
    if (i % 40 === 39) snapshots.push(Automerge.save(doc));
  }
  const docRow: Row = { channel: 'doc change blocks (typing, 400 edits)', plain: [], padded: [] };
  for (const c of changes) {
    docRow.plain.push((await k.sealDoc('notes:v1', c, { pad: false })).length);
    docRow.padded.push((await k.sealDoc('notes:v1', c, { pad: true })).length);
  }
  rows.push(docRow);
  const snapRow: Row = { channel: 'doc snapshots (10 → 100 notes)', plain: [], padded: [] };
  for (const s of snapshots) {
    snapRow.plain.push((await k.sealDoc('notes:v1', s, { pad: false })).length);
    snapRow.padded.push((await k.sealDoc('notes:v1', s, { pad: true })).length);
  }
  rows.push(snapRow);

  // 2. sync frames: head records of a few documents, the newest change blocks inline
  const frameRow: Row = { channel: 'docsync frames (1–6 docs, inline changes)', plain: [], padded: [] };
  for (let i = 0; i < 200; i++) {
    const docsN = 1 + (i % 6);
    const docs = await Promise.all(Array.from({ length: docsN }, async (_, j) => {
      const listed = Array.from({ length: 1 + (i % 4) }, (_, c) => `bafkrei${c}`.padEnd(59, 'q'));
      // DocStore.head() inlines the newest INLINE_MAX_BLOCKS (4) change blocks, keyed by CID; a head listing at
      // most 4 changes carries every one of them inline.
      const inline = Object.fromEntries(await Promise.all(listed.map(async (cid, c) => {
        const sealed = await k.sealDoc('notes:v1', changes[(i + j + c) % changes.length]!, { pad: false });
        return [cid, base64urlEncode(sealed)] as const;
      })));
      return { docId: `doc${j}:v1`, heads: [`h${i}${j}`.padEnd(64, 'a')], changes: listed, inline };
    }));
    const value = { v: 1, docs, pad: 1 };
    frameRow.plain.push((await k.sealSync(value)).length);
    frameRow.padded.push((await k.sealSync(value, { pad: true, max: 256 * 1024 })).length);
  }
  rows.push(frameRow);

  // 3. mail: short and long texts (v2 envelopes carry the sender's 1216-byte X-Wing box key in the body)
  const a = await KeyRing.fromRootMaterial(new Uint8Array(32).fill(1));
  const b = await KeyRing.fromRootMaterial(new Uint8Array(32).fill(2));
  const [alice, aliceBox, bob, bobBox] = [await a.identity(), await a.mailbox(), await b.identity(), await b.mailbox()];
  const mailRow: Row = { channel: 'mail messages (20–4000 chars)', plain: [], padded: [] };
  for (let i = 0; i < 60; i++) {
    const text = 'x'.repeat(20 + Math.floor((i / 60) ** 2 * 4000));
    const to = { ghostId: bob.ghostId, boxKey: bobBox.boxKey };
    mailRow.plain.push(base32Decode((await sealMessage(alice, aliceBox, to, { text, at: i }, { pad: false })).ct).length);
    mailRow.padded.push(base32Decode((await sealMessage(alice, aliceBox, to, { text, at: i }, { pad: true })).ct).length);
  }
  rows.push(mailRow);

  const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;
  console.log('| channel | samples | mean bytes, unpadded | mean bytes, padded | overhead | distinct lengths before → after |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows) {
    const p = mean(r.plain); const q = mean(r.padded);
    console.log(`| ${r.channel} | ${r.plain.length} | ${Math.round(p)} | ${Math.round(q)} | +${Math.round((q / p - 1) * 100)}% | ${new Set(r.plain).size} → ${new Set(r.padded).size} |`);
  }
  const allP = rows.reduce((s, r) => s + r.plain.reduce((t, x) => t + x, 0), 0);
  const allQ = rows.reduce((s, r) => s + r.padded.reduce((t, x) => t + x, 0), 0);
  console.log(`\nall channels: ${(allP / 1024).toFixed(1)} KiB → ${(allQ / 1024).toFixed(1)} KiB (+${Math.round((allQ / allP - 1) * 100)}%)`);
}

void main();
