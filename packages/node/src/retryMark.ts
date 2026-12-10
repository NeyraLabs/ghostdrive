/**
 * `ghostdrive owner retry` asks the running daemon to forget its providers' refusals: a mark in the repo the daemon
 * removes when it reads it (the refusals live in the daemon's memory, so a mark is how the CLI reaches them).
 */
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const RETRY_MARK = 'retry-offers';

/** Leaves the mark. */
export async function leaveRetryMark(repoPath: string, now = new Date()): Promise<void> {
  await writeFile(join(repoPath, RETRY_MARK), `${now.toISOString()}\n`, { mode: 0o600 });
}

/** True once per mark left: the mark is removed as it is read. A mark that cannot be removed throws instead of looking like no mark, so the daemon's log says why `owner retry` never applies. */
export async function takeRetryMark(repoPath: string): Promise<boolean> {
  try { await unlink(join(repoPath, RETRY_MARK)); return true; }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false; throw err; }
}

/** Why `ghostdrive owner retry` cannot reach a keeper, from the daemon's /v1/status (null: no daemon answered). */
export function retryProblem(status: { keeper?: { running?: boolean } } | null): string | null {
  if (!status) return 'no daemon runs for this repo: start `ghostdrive daemon`; refusals live in its keeper\'s memory';
  if (!status.keeper?.running) return 'the daemon keeps no pins (GHOSTDRIVE_OWNER_KEY not set, or nothing pinned): there are no refusals to retry';
  return null;
}
