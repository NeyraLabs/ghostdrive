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
      readFile(join(repo, 'config.json'), 'utf8').then((s) => {
        const parsed = JSON.parse(s) as { apiHost?: unknown; apiPort?: unknown };
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          // a hand-edited config can hold anything: a non-string apiHost crashed localNodeTarget with a raw
          // TypeError, and a fractional or out-of-range apiPort built an address nothing can dial, which then
          // read as "node down" instead of "config broken". Name the field here, where it is wrapped below.
          if (parsed.apiHost !== undefined && parsed.apiHost !== null && typeof parsed.apiHost !== 'string') throw new Error('config.json apiHost is not a string');
          const apiPort = typeof parsed.apiPort === 'string' && /^\d+$/.test(parsed.apiPort) ? Number(parsed.apiPort) : parsed.apiPort;
          if (apiPort !== undefined && apiPort !== null && (!Number.isInteger(apiPort) || (apiPort as number) < 1 || (apiPort as number) > 65535)) throw new Error('config.json apiPort is not a port');
          return { apiHost: parsed.apiHost as string | undefined, apiPort: apiPort as number | undefined };
        }
        return parsed as { apiHost?: string; apiPort?: number };
      }),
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
