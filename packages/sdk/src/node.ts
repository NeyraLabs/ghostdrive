/**
 * Node-only: open the node on this machine from its repository (default `~/.ghostdrive`, or `GHOSTDRIVE_REPO`).
 * Reads the API port and token, and the vault root for messages (from the node's sealed secret: the OS keychain,
 * the Secret Service or GHOSTDRIVE_NODE_KEK, as the node keeps it). A process that can open the node's secret can
 * read the vault; `withoutKeys` needs only the token.
 *
 *   import { connectLocal } from '@ghostdrive/sdk/node';
 *   const gd = await connectLocal();
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { KeyRing, localNodeTarget } from '@ghostdrive/protocol';
import { readSecret } from '@ghostdrive/protocol/node-secret';
import { Ghostdrive, GhostdriveError } from './client.js';

export interface LocalOptions {
  /** Repository path; default `$GHOSTDRIVE_REPO` or `~/.ghostdrive`. */
  readonly repo?: string;
  /** Skip the vault keys (no messages); the process then needs only `api.token` and `config.json`. */
  readonly withoutKeys?: boolean;
}

export async function connectLocal(opts: LocalOptions = {}): Promise<Ghostdrive> {
  // withoutKeys is a boolean, not a truthiness test: the string "false" (as a config file or environment
  // variable hands over) is truthy, so it skipped the vault keys the caller meant to load, while "true"
  // and 1 worked only by accident and 0/null silently opened the node's secret. Refuse anything that is
  // not true or false, before reading the repository or its key.
  if (opts.withoutKeys !== undefined && typeof opts.withoutKeys !== 'boolean') {
    throw new GhostdriveError('connectLocal withoutKeys must be true or false, e.g. connectLocal({ withoutKeys: true })');
  }
  const repo = opts.repo ?? process.env.GHOSTDRIVE_REPO ?? join(homedir(), '.ghostdrive');
  let token: string;
  let config: { apiHost?: string; apiPort?: number };
  try {
    [token, config] = await Promise.all([
      readFile(join(repo, 'api.token'), 'utf8').then((s) => s.trim()),
      readFile(join(repo, 'config.json'), 'utf8').then((s) => JSON.parse(s) as { apiHost?: string; apiPort?: number }),
    ]);
  } catch (err) {
    throw new GhostdriveError(`no Ghostdrive repository at ${repo}: run \`ghostdrive init\` (${err instanceof Error ? err.message : String(err)})`);
  }
  // the node on this computer, always proved before the token goes to it, even on a LAN address
  const url = localNodeTarget(config.apiHost, config.apiPort).base;
  if (opts.withoutKeys) return new Ghostdrive({ url, token, local: true });
  let secret: Uint8Array;
  try { ({ secret } = await readSecret(repo)); } catch (err) { throw new GhostdriveError(`cannot open the node's key in ${repo}: ${err instanceof Error ? err.message : String(err)}`); }
  const keys = await KeyRing.fromRootMaterial(secret.slice(32, 64));
  secret.fill(0);
  return new Ghostdrive({ url, token, keys, local: true });
}
