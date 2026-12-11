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
  // The token the node writes is base64url, and it travels as a bearer header: a hand-edited api.token with
  // whitespace or control characters inside it (two lines pasted together, a stray tab) or non-ASCII bytes can
  // never be that header -- fetch refuses it or mangles it, and the proof then reads as a wrong token or another
  // program on the port. Name the file here instead. (Leading/trailing whitespace is already trimmed above.)
  if (token && !/^[!-~]+$/.test(token)) {
    throw new GhostdriveError(`no Ghostdrive repository at ${repo}: api.token contains whitespace, control or non-ASCII characters, so it is not a bearer token; run \`ghostdrive init\``);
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
