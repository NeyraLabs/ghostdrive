/**
 * A user with no wallet creates a vault, loses the device, and recovers everything with the
 * recovery phrase. The user's own node runs as a backup device (same vault root); it also relays for browsers.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as Automerge from '@automerge/automerge';
import {
  DocStore, Drive, FILES_DOC, KeyRing, MemoryBlockstore, MemorySnapshotStore, bytesEqual, generateVaultRoot, phraseToRoot,
  readFile, readFilesDoc, rootToPhrase, upsertFileRecord, type DocHead, type FilesDoc,
} from '@ghostdrive/protocol';
import { createBrowserPeer, DocSync, type BrowserPeer } from '@ghostdrive/swarm';
import { GhostNode } from '../host.js';
import { BackupMirror, BACKUP_DOCS } from '../backup.js';

type Notes = Record<string, { title: string; body: string }>;
const cleanup: { stop(): Promise<void> }[] = [];
afterAll(async () => { await Promise.all(cleanup.map((c) => c.stop().catch(() => undefined))); });

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 250));
  }
}

interface Device { peer: BrowserPeer; keys: KeyRing; store: DocStore; sync: DocSync }

async function browserDevice(relayWs: string, root: Uint8Array): Promise<Device> {
  const keys = await KeyRing.fromRootMaterial(root);
  const blocks = new MemoryBlockstore();
  const peer = await createBrowserPeer({ blocks, bootstrap: [relayWs] });
  const store = new DocStore({ automerge: Automerge, blocks, keys, heads: new MemorySnapshotStore() });
  const sync = new DocSync(peer.libp2p, {
    keys,
    localHeads: async () => Promise.all(BACKUP_DOCS.map((d) => store.head(d))),
    onRemote: async (docs: readonly DocHead[]) => { for (const d of docs) await store.importRemote(d, peer.network).catch(() => false); },
    discoverEveryMs: 1_000,
  });
  await waitFor(() => peer.addresses().some((a) => a.includes('/p2p-circuit')));
  await sync.start();
  return { peer, keys, store, sync };
}

describe('recovery with a phrase and a backup node', () => {
  it('a new device gets the files and notes back after the only device is lost', async () => {
    const root = generateVaultRoot();
    const phrase = rootToPhrase(root);

    const node = await GhostNode.create({
      listen: ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'],
      identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: root, blocks: new MemoryBlockstore(),
    });
    cleanup.push(node);
    const backup = new BackupMirror(node, new MemorySnapshotStore(), { discoverEveryMs: 1_000 });
    await backup.start();
    cleanup.push(backup);
    const ws = node.addresses.find((a) => a.includes('/ws/')) as string;

    // 1. The only device: stores a file and writes a note.
    const laptop = await browserDevice(ws, root);
    const data = new Uint8Array(randomBytes(600_000));
    const put = await new Drive(laptop.peer.network, laptop.keys).putFile(data, { name: 'passport-scan.pdf', mime: 'application/pdf' });
    await laptop.store.change<FilesDoc>(FILES_DOC, (d) => upsertFileRecord(d, {
      cid: put.cap.cid, capString: put.capString, name: 'passport-scan.pdf', mime: 'application/pdf', size: data.length, chunks: put.stats.chunks, created: Date.now(),
    }));
    await laptop.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Wifi', body: 'password on the fridge' }; });
    await laptop.sync.announce();

    // 2. The backup node syncs the documents and copies every block of the file.
    await waitFor(async () => {
      if (backup.stats.files !== 1 || backup.stats.missing !== 0 || backup.stats.blocks === 0) { void backup.mirror(); return false; }
      return Object.keys(await backup.docs.get<Notes>('notes:v1')).length === 1;
    });

    // 3. The laptop is lost.
    await laptop.sync.stop();
    await laptop.peer.stop();

    // 4. A new phone with only the phrase.
    const phone = await browserDevice(ws, phraseToRoot(phrase));
    cleanup.push(phone.sync, phone.peer);
    await waitFor(async () => readFilesDoc(await phone.store.get<FilesDoc>(FILES_DOC)).live.length === 1
      && (await phone.store.get<Notes>('notes:v1')).n1?.body === 'password on the fridge');

    const [entry] = readFilesDoc(await phone.store.get<FilesDoc>(FILES_DOC)).live;
    const got = await readFile(phone.peer.network, entry!.capString);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(got.manifest.name).toBe('passport-scan.pdf');
    expect(node.exchange.stats.served).toBeGreaterThan(0); // the file came from the backup node
  }, 180_000);
});
