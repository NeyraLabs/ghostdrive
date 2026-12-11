/**
 * Backup device: a node that holds the same vault root as the user's browser joins their device sync as one
 * more device. It keeps the user's documents (profile, notes, file list, and the other documents of the vault) and a copy of every block of every file
 * in the list, so a new device with only the recovery phrase can get everything back while the old ones are gone.
 * The node can read the file list because it holds the user's root; run it only on a machine the user controls.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as Automerge from '@automerge/automerge';
import { BACKUP_DOC_IDS, DocStore, FILES_DOC, blocksOf, meshState, readFilesDoc, type DocHead, type FilesDoc, type MeshIdentityDoc, type SnapshotStore } from '@ghostdrive/protocol';
import { DocSync } from '@ghostdrive/swarm';
import type { GhostNode } from './host.js';

/** Every document a client keeps in a vault, plus the sealed settings: one list in the protocol (vaultDocs.ts). */
export const BACKUP_DOCS: readonly string[] = BACKUP_DOC_IDS;

/** Sealed head records on disk, one file each, written atomically. */
export class FsSnapshotStore implements SnapshotStore {
  constructor(private readonly dir: string) {}
  private file(name: string): string {
    if (!/^[\w.-]+$/.test(name)) throw new Error(`bad snapshot name ${name}`);
    return join(this.dir, name);
  }
  async read(name: string): Promise<Uint8Array | undefined> {
    try { return new Uint8Array(await readFile(this.file(name))); } catch { return undefined; }
  }
  async write(name: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file(name)}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, bytes, { mode: 0o600 });
    await rename(tmp, this.file(name));
  }
}

/**
 * The revoked peers after reading the identity document again. A document that was never written reads as
 * empty, so a read that throws is a failure (a damaged or unreachable block), not "nobody is revoked":
 * the last known set stands until a read succeeds, or one transient failure unrevokes every device.
 */
export async function revokedPeersAfter(
  read: () => Promise<Partial<MeshIdentityDoc> | null | undefined>, previous: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  try { return meshState(await read()).revokedPeers; } catch { return previous; }
}

export interface BackupStats {
  files: number;
  blocks: number;
  missing: number;
  lastMirror: number;
}

export class BackupMirror {
  readonly docs: DocStore;
  readonly sync: DocSync;
  readonly stats: BackupStats = { files: 0, blocks: 0, missing: 0, lastMirror: 0 };
  private mirroring: Promise<void> = Promise.resolve();
  /** Peer ids of devices the person revoked (identity:v1): this node no longer syncs the vault with them. */
  private revokedPeers: ReadonlySet<string> = new Set();

  constructor(private readonly node: GhostNode, heads: SnapshotStore, options: { discoverEveryMs?: number } = {}) {
    this.docs = new DocStore({ automerge: Automerge, blocks: node.local, keys: node.keys, heads });
    this.sync = new DocSync(node.libp2p, {
      keys: node.keys,
      localHeads: async () => Promise.all(BACKUP_DOCS.map((d) => this.docs.head(d))),
      onRemote: async (remote: readonly DocHead[]) => {
        for (const h of remote) {
          if (!BACKUP_DOCS.includes(h.docId)) continue;
          await this.docs.importRemote(h, node.network).catch(() => false);
        }
      },
      ...(options.discoverEveryMs ? { discoverEveryMs: options.discoverEveryMs } : {}),
      refuse: (peer) => this.revokedPeers.has(peer.toString()),
    });
    this.docs.onChange((docId) => {
      if (docId === FILES_DOC) void this.mirror();
      if (docId === 'identity:v1') void this.readRevoked();
    });
  }

  static forRepo(node: GhostNode, repoPath: string): BackupMirror {
    return new BackupMirror(node, new FsSnapshotStore(join(repoPath, 'docs')));
  }

  private async readRevoked(): Promise<void> {
    this.revokedPeers = await revokedPeersAfter(() => this.docs.get<MeshIdentityDoc>('identity:v1'), this.revokedPeers);
    // Doc sync refusing them is not enough: the heads also travel in sealed presence entries, so the blocks behind
    // them must be refused too, or a revoked device keeps reading every change made after its revocation.
    this.node.exchange.refuse = (peer) => this.revokedPeers.has(peer);
  }

  async start(): Promise<void> {
    await this.readRevoked();
    await this.sync.start();
    void this.mirror();
  }

  async stop(): Promise<void> { await this.sync.stop(); }

  /** Fetches every block of every live file in the list that this node does not hold yet. Serialised. */
  mirror(): Promise<void> {
    this.mirroring = this.mirroring.then(async () => {
      const { live } = readFilesDoc(await this.docs.get<FilesDoc>(FILES_DOC));
      let blocks = 0; let missing = 0;
      for (const entry of live) {
        try {
          for (const cid of await blocksOf(this.node.network, entry.capString)) {
            if (await this.node.local.has(cid) || await this.node.network.get(cid)) blocks += 1;
            else missing += 1;
          }
        } catch {
          missing += 1; // manifest not reachable yet; retried on the next change or announce
        }
      }
      Object.assign(this.stats, { files: live.length, blocks, missing, lastMirror: Date.now() });
    });
    return this.mirroring;
  }
}
