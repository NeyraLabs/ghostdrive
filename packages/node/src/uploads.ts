/**
 * Resumable uploads into the local node, for files of any size and connections that drop.
 *
 *   POST   /v1/uploads                {size, name?, mime?, policy?}  → 201 {id, offset: 0, size}
 *   GET    /v1/uploads/<id>                                          → {id, offset, size, name}
 *   PATCH  /v1/uploads/<id>           Upload-Offset: <n>, raw bytes   → {offset}; 409 {offset} when n is not the
 *                                                                       current offset (the client resumes from it)
 *   POST   /v1/uploads/<id>/complete                                 → the same result as POST /v1/add
 *   DELETE /v1/uploads/<id>
 *
 * Bytes are appended to <repo>/uploads/<id>.part (mode 600, on the user's own machine, behind the API token) and
 * survive a daemon restart. Completing streams the file through Drive.putStream, so nothing is held in memory and the
 * capability equals what POST /v1/add would give for the same bytes. Completing is idempotent: the result is kept
 * for a day, so a client that lost the response (crash, dropped connection) gets the same capability from GET or a
 * second complete. Sessions and results idle for a day are removed.
 */

import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { join } from 'node:path';
import type { Drive, KeyPolicy, PutStats } from '@ghostdrive/protocol';

/** Largest file a session accepts (the two-level manifest holds far more; this bounds a disk-filling mistake). */
export const MAX_SESSION_BYTES = 256 * 1024 ** 3;
/** Largest body of one PATCH. */
export const MAX_PATCH_BYTES = 64 * 1024 * 1024;
const MAX_OPEN_SESSIONS = 32;
/** All open sessions together may promise at most this much, and never more than the disk has free minus a margin. */
export const MAX_OPEN_BYTES = 512 * 1024 ** 3;
const DISK_MARGIN = 1024 ** 3;
const IDLE_MS = 24 * 60 * 60 * 1000;
const ID = /^[0-9a-f]{32}$/;

export class UploadError extends Error {
  constructor(readonly status: number, message: string, readonly offset?: number) { super(message); }
}

export interface UploadMeta {
  readonly id: string;
  readonly size: number;
  readonly name: string;
  readonly mime: string;
  readonly policy: KeyPolicy;
  readonly created: number;
}

/** What a completed upload produced; kept so a repeated complete returns the same answer. */
export interface UploadResult {
  readonly cap: string;
  readonly cid: string;
  readonly stats: PutStats;
}

export type UploadStatus = UploadMeta & { offset: number; result?: UploadResult };

export class UploadSessions {
  /** One writer per session at a time: a second PATCH waits, then finds the offset moved and gets a 409. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(readonly dir: string) {}

  private meta(id: string): string { return join(this.dir, `${id}.json`); }
  private part(id: string): string { return join(this.dir, `${id}.part`); }
  private done(id: string): string { return join(this.dir, `${id}.done`); }

  private async serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(id, run.catch(() => undefined));
    try { return await run; } finally { if (this.locks.get(id) === run) this.locks.delete(id); }
  }

  async create(input: Record<string, unknown>): Promise<UploadMeta & { offset: number }> {
    const size = Number(input.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SESSION_BYTES) throw new UploadError(400, `"size" must be 0..${MAX_SESSION_BYTES}`);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.sweep();
    const open = (await readdir(this.dir)).filter((f) => f.endsWith('.part')).length;
    if (open >= MAX_OPEN_SESSIONS) throw new UploadError(429, `${open} uploads already open; complete or delete one`);
    // Disk quota: what open sessions already promised plus this one must fit (the part file grows to `size`).
    const promised = await this.promisedBytes();
    const free = await statfs(this.dir).then((f) => Number(f.bavail) * Number(f.bsize), () => Number.POSITIVE_INFINITY);
    if (promised + size > Math.min(MAX_OPEN_BYTES, free - DISK_MARGIN)) {
      throw new UploadError(507, `not enough room: open uploads already need ${promised} bytes; complete or delete one, or free disk space`);
    }
    const meta: UploadMeta = {
      id: randomBytes(16).toString('hex'),
      size,
      name: typeof input.name === 'string' && input.name ? input.name.slice(0, 255) : 'untitled',
      mime: typeof input.mime === 'string' && input.mime ? input.mime.slice(0, 255) : 'application/octet-stream',
      policy: input.policy === 'convergent' ? 'convergent' : 'random',
      created: Date.now(),
    };
    await writeFile(this.part(meta.id), new Uint8Array(0), { mode: 0o600 });
    await writeFile(this.meta(meta.id), JSON.stringify(meta), { mode: 0o600 });
    return { ...meta, offset: 0 };
  }

  async status(id: string): Promise<UploadStatus> {
    if (!ID.test(id)) throw new UploadError(404, 'no such upload');
    let meta: UploadMeta;
    try { meta = JSON.parse(await readFile(this.meta(id), 'utf8')) as UploadMeta; } catch { throw new UploadError(404, 'no such upload'); }
    const done = await readFile(this.done(id), 'utf8').then((t) => JSON.parse(t) as UploadResult, () => null);
    if (done) return { ...meta, offset: meta.size, result: done };
    const offset = (await stat(this.part(id)).catch(() => null))?.size;
    if (offset === undefined) throw new UploadError(404, 'no such upload');
    return { ...meta, offset };
  }

  /** Appends `body` at `offset`. Bytes past the declared size are refused before anything is written. */
  append(id: string, offset: number, body: Readable, declaredLength?: number): Promise<number> {
    return this.serial(id, async () => {
      const s = await this.status(id);
      if (s.result) throw new UploadError(409, 'upload already completed', s.offset);
      if (!Number.isSafeInteger(offset) || offset !== s.offset) throw new UploadError(409, `upload is at offset ${s.offset}`, s.offset);
      if (declaredLength !== undefined && (declaredLength > MAX_PATCH_BYTES || s.offset + declaredLength > s.size)) {
        throw new UploadError(413, `at most ${Math.min(MAX_PATCH_BYTES, s.size - s.offset)} more bytes`);
      }
      const out = createWriteStream(this.part(id), { flags: 'a', mode: 0o600 });
      let written = 0;
      try {
        for await (const chunk of body) {
          const buf = chunk as Buffer;
          if (written + buf.length > MAX_PATCH_BYTES || s.offset + written + buf.length > s.size) {
            throw new UploadError(413, `at most ${Math.min(MAX_PATCH_BYTES, s.size - s.offset)} more bytes`);
          }
          if (!out.write(buf)) await new Promise<void>((r) => out.once('drain', () => r()));
          written += buf.length;
        }
      } finally {
        // Whatever arrived before a drop stays: the client asks for the offset and continues from there.
        await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      }
      return s.offset + written;
    });
  }

  /**
   * Encrypts the finished upload into `drive`, deletes the plaintext and keeps the result. `fresh` is false when the
   * upload had already been completed (the stored result is returned, nothing is encrypted again).
   */
  complete(id: string, drive: Drive): Promise<{ meta: UploadMeta; result: UploadResult; fresh: boolean }> {
    return this.serial(id, async () => {
      const { offset, result: earlier, ...meta } = await this.status(id);
      if (earlier) return { meta, result: earlier, fresh: false };
      if (offset !== meta.size) throw new UploadError(409, `upload is at offset ${offset} of ${meta.size}`, offset);
      const part = this.part(id);
      const put = await drive.putStream(
        () => createReadStream(part, { highWaterMark: 1024 * 1024 }) as unknown as AsyncIterable<Uint8Array>,
        { name: meta.name, mime: meta.mime, policy: meta.policy },
      );
      const result: UploadResult = { cap: put.capString, cid: put.cap.cid, stats: put.stats };
      await writeFile(this.done(id), JSON.stringify(result), { mode: 0o600 });
      await rm(part, { force: true });
      return { meta, result, fresh: true };
    });
  }

  remove(id: string): Promise<void> {
    if (!ID.test(id)) return Promise.reject(new UploadError(404, 'no such upload'));
    // Serialized with append/complete: a DELETE landing mid-append or mid-complete waits its turn, so the
    // client is never told bytes/a capability were stored for a session that no longer exists, and a
    // completing session cannot leave an orphan .done behind.
    return this.serial(id, async () => {
      await rm(this.part(id), { force: true });
      await rm(this.done(id), { force: true });
      await rm(this.meta(id), { force: true });
    });
  }

  /** Bytes still to come for every open session (declared size minus what is already on disk). */
  private async promisedBytes(): Promise<number> {
    let total = 0;
    for (const f of await readdir(this.dir).catch(() => [] as string[])) {
      const id = f.replace(/\.json$/, '');
      if (!f.endsWith('.json') || !ID.test(id)) continue;
      try {
        const meta = JSON.parse(await readFile(this.meta(id), 'utf8')) as UploadMeta;
        const have = (await stat(this.part(id)).catch(() => null))?.size ?? 0;
        total += Math.max(0, meta.size - have);
      } catch { /* a session being removed */ }
    }
    return total;
  }

  /** Removes sessions untouched for a day, and day-old .part/.done files whose session .json is gone. */
  async sweep(now = Date.now()): Promise<number> {
    let removed = 0;
    const files = await readdir(this.dir).catch(() => [] as string[]);
    const sessions = new Set(files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')));
    for (const f of files) {
      if (f.endsWith('.part') || f.endsWith('.done')) {
        const id = f.replace(/\.(part|done)$/, '');
        // A fresh .part may belong to a create() that has not written its .json yet; only idle orphans go.
        // The check is repeated under the session lock, so an append/complete/remove that started after the
        // listing cannot have its files taken from under it.
        if (ID.test(id) && !sessions.has(id)
          && now - ((await stat(join(this.dir, f)).catch(() => null))?.mtimeMs ?? now) > IDLE_MS) {
          const gone = await this.serial(id, async () => {
            if (await stat(this.meta(id)).catch(() => null)) return false;
            const at = (await stat(join(this.dir, f)).catch(() => null))?.mtimeMs;
            if (at === undefined || now - at <= IDLE_MS) return false;
            await rm(join(this.dir, f), { force: true });
            return true;
          });
          if (gone) removed += 1;
        }
        continue;
      }
      const id = f.replace(/\.json$/, '');
      if (!f.endsWith('.json') || !ID.test(id)) continue;
      const touched = Math.max(
        (await stat(this.meta(id)).catch(() => null))?.mtimeMs ?? 0,
        (await stat(this.part(id)).catch(() => null))?.mtimeMs ?? 0,
        (await stat(this.done(id)).catch(() => null))?.mtimeMs ?? 0,
      );
      if (now - touched > IDLE_MS) { await this.remove(id); removed += 1; }
    }
    return removed;
  }
}
