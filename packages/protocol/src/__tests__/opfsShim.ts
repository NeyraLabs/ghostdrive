/** In-memory stand-in for the OPFS directory API, enough for OpfsBlockstore and OpfsSnapshotStore. */
import type { OpfsDirectoryHandle, OpfsFileHandle, OpfsWritable } from '../opfsBlockstore.js';

const notFound = (): Error => Object.assign(new Error('not found'), { name: 'NotFoundError' });

class MemFile implements OpfsFileHandle {
  readonly kind = 'file' as const;
  data = new Uint8Array(0);
  constructor(readonly name: string) {}
  async getFile() {
    const data = this.data.slice();
    return { size: data.length, arrayBuffer: async () => data.buffer };
  }
  async createWritable(): Promise<OpfsWritable> {
    const parts: Uint8Array[] = [];
    return {
      write: async (d) => { parts.push(d.slice()); },
      close: async () => {
        const total = parts.reduce((s, p) => s + p.length, 0);
        const out = new Uint8Array(total); let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        this.data = out; // swap on close, like the real API
      },
      abort: async () => { parts.length = 0; },
    };
  }
}

export class MemDir implements OpfsDirectoryHandle {
  readonly kind = 'directory' as const;
  readonly entries = new Map<string, MemDir | MemFile>();
  constructor(readonly name = '') {}
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<OpfsDirectoryHandle> {
    const e = this.entries.get(name);
    if (e instanceof MemDir) return e;
    if (e) throw Object.assign(new Error('type'), { name: 'TypeMismatchError' });
    if (!o?.create) throw notFound();
    const d = new MemDir(name); this.entries.set(name, d); return d;
  }
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<OpfsFileHandle> {
    const e = this.entries.get(name);
    if (e instanceof MemFile) return e;
    if (e) throw Object.assign(new Error('type'), { name: 'TypeMismatchError' });
    if (!o?.create) throw notFound();
    const f = new MemFile(name); this.entries.set(name, f); return f;
  }
  async removeEntry(name: string): Promise<void> {
    if (!this.entries.delete(name)) throw notFound();
  }
  async *values(): AsyncIterable<MemDir | MemFile> { yield* this.entries.values(); }
  /** All file bytes under this directory, for "nothing in clear text" checks. */
  allBytes(): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const e of this.entries.values()) out.push(...(e instanceof MemDir ? e.allBytes() : [e.data]));
    return out;
  }
}
