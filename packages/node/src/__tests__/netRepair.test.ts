/**
 * Regressions with real nodes: a corrupt block on disk is set aside and fetched again instead of
 * failing the read, and a revoked device gets no blocks from the person's own nodes.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile as readDisk, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore, blocksOf, bytesEqual, readFile, selfAudit } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { FsBlockstore } from '../fsBlockstore.js';

const nodes: GhostNode[] = [];
const dirs: string[] = [];

async function spawn(opts: { blocks?: FsBlockstore; vaultRoot?: Uint8Array; fetchTimeoutMs?: number } = {}): Promise<GhostNode> {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'],
    identitySeed: new Uint8Array(randomBytes(32)),
    vaultRoot: opts.vaultRoot ?? new Uint8Array(randomBytes(32)),
    blocks: opts.blocks ?? new MemoryBlockstore(),
    provide: false,
    ...(opts.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: opts.fetchTimeoutMs } : {}),
  });
  nodes.push(node);
  return node;
}

afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

const blockPath = (root: string, cid: string): string => join(root, cid.slice(-3, -1), cid);

describe('a corrupt block on disk is repaired from a peer', () => {
  it('flip one byte: the read still succeeds, the bad copy goes to quarantine, the good block is back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-net1-'));
    dirs.push(dir);
    const root = join(dir, 'blocks');
    const a = await spawn({ blocks: new FsBlockstore(root) });
    const b = await spawn();
    await a.dial(b.addresses[0] as string);
    const data = new Uint8Array(randomBytes(700_000));
    const put = await a.drive.putFile(data, { name: 'corrupt-me.bin' });
    await readFile(b.network, put.capString); // b now holds every block

    const victim = (await blocksOf(a.network, put.capString)).at(-1) as string;
    const bytes = new Uint8Array(await readDisk(blockPath(root, victim)));
    const at = Math.floor(bytes.length / 2);
    bytes[at] = (bytes[at] ?? 0) ^ 0xff;
    await writeFile(blockPath(root, victim), bytes);

    const got = await readFile(a.network, put.capString);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(await readdir(join(dir, 'quarantine'))).toHaveLength(1);
    expect(bytesEqual(new Uint8Array(await readDisk(blockPath(root, victim))), bytes)).toBe(false);
  });

  it('a full audit finds the one corrupt block a 64-block sample can miss, and repair fetches it again', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-net1b-'));
    dirs.push(dir);
    const root = join(dir, 'blocks');
    const a = await spawn({ blocks: new FsBlockstore(root) });
    const b = await spawn();
    await a.dial(b.addresses[0] as string);
    const put = await a.drive.putFile(new Uint8Array(randomBytes(200_000)));
    await readFile(b.network, put.capString);
    const victim = (await blocksOf(a.network, put.capString))[0] as string;
    await writeFile(blockPath(root, victim), new Uint8Array(randomBytes(64)));

    const audit = await selfAudit(a.local, Number.POSITIVE_INFINITY);
    expect(audit.failed).toEqual([victim]);
    expect(audit.sampled).toBeGreaterThan(1);
    expect(await a.reader.get(victim)).toBeDefined();
    expect((await selfAudit(a.local, Number.POSITIVE_INFINITY)).failed).toEqual([]);
  });
});

describe('a revoked device gets no blocks from the person’s nodes', () => {
  it('the backup answers the revoked peer "not found" and still serves the other devices', async () => {
    const vaultRoot = new Uint8Array(randomBytes(32));
    const backup = await spawn({ vaultRoot });
    const revoked = await spawn({ vaultRoot, fetchTimeoutMs: 2_000 });
    const other = await spawn({ vaultRoot });
    await revoked.dial(backup.addresses[0] as string);
    await other.dial(backup.addresses[0] as string);
    const put = await backup.drive.putFile(new Uint8Array(randomBytes(50_000)), { name: 'after-revoke.txt' });
    backup.exchange.refuse = (peer) => peer === revoked.peerId;

    await expect(readFile(revoked.network, put.capString)).rejects.toThrow();
    expect(backup.exchange.stats.refused).toBeGreaterThan(0);
    const got = await readFile(other.network, put.capString);
    expect(got.manifest.name).toBe('after-revoke.txt');
  });
});

describe('notes and files added on a node reach the person’s other node', () => {
  it('notes:v1 written on one backup node arrives on the other, and a file added on A joins the vault list B mirrors', async () => {
    const { BackupMirror } = await import('../backup.js');
    const { MemorySnapshotStore, FILES_DOC: FILES, readFilesDoc } = await import('@ghostdrive/protocol');
    const vaultRoot = new Uint8Array(randomBytes(32));
    const a = await spawn({ vaultRoot });
    const b = await spawn({ vaultRoot });
    const ma = new BackupMirror(a, new MemorySnapshotStore(), { discoverEveryMs: 1_000 });
    const mb = new BackupMirror(b, new MemorySnapshotStore(), { discoverEveryMs: 1_000 });
    a.vaultDocs = ma.docs;
    await ma.start();
    await mb.start();
    await b.dial(a.addresses[0] as string);

    await ma.docs.change<{ notes?: Record<string, { title: string }> }>('notes:v1', (d) => { d.notes ??= {}; d.notes.n1 = { title: 'Private AI without the cloud' }; });
    const data = new Uint8Array(randomBytes(120_000));
    const put = await a.drive.putFile(data, { name: 'from-the-cli.bin' });
    const listed = await a.addFile({ cid: put.cap.cid, capString: put.capString, name: 'from-the-cli.bin', mime: 'application/octet-stream', size: data.length, chunks: put.stats.chunks, created: Date.now() });
    expect(listed.inVault).toBe(true);

    const until = Date.now() + 45_000;
    let note: string | undefined;
    let files = 0;
    while (Date.now() < until && (!note || files === 0)) {
      await mb.sync.exchange(a.libp2p.peerId).catch(() => false);
      note = (await mb.docs.get<{ notes?: Record<string, { title: string }> }>('notes:v1').catch(() => ({})) as { notes?: Record<string, { title: string }> }).notes?.n1?.title;
      files = readFilesDoc(await mb.docs.get(FILES).catch(() => ({}))).live.length;
      if (!note || files === 0) await new Promise((r) => setTimeout(r, 500));
    }
    expect(note).toBe('Private AI without the cloud');
    expect(files).toBe(1);
    await mb.mirror();
    expect(mb.stats.missing).toBe(0);
    expect(mb.stats.blocks).toBeGreaterThan(0);
    await ma.stop();
    await mb.stop();
  }, 60_000);
});
