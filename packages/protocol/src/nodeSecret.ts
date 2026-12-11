/**
 * Node.js only (`@ghostdrive/protocol/node-secret`, never imported from the browser entry).
 *
 * Where the node keeps its 64-byte secret ([0..32) libp2p identity seed, [32..64) the vault key-ring root).
 *
 * The secret is sealed on disk as `secret.sealed` (AES-256-GCM under a 32-byte key-encryption key) and the KEK lives
 * in the operating system's secret store, so the file alone opens nothing: not a copied home folder, a backup, a
 * synced folder or a tool that can only read files. Code that runs as the person can still ask the store for the KEK;
 * a node that must never hold the vault at all is made with `ghostdrive init --storage-only`.
 *
 *   keychain   macOS login keychain, through /usr/bin/security (the item's only trusted app is that tool)
 *   libsecret  Linux Secret Service, through `secret-tool`, in a desktop session (a headless keyring may be locked
 *              after a reboot, which would stop a server's node; servers use `env` or say so explicitly)
 *   env        GHOSTDRIVE_NODE_KEK (64 hex characters), for servers that inject credentials (systemd, containers); or
 *              the same 64 hex characters in a file: GHOSTDRIVE_NODE_KEK_FILE, or the systemd credential
 *              `ghostdrive-node-kek` ($CREDENTIALS_DIRECTORY, e.g. LoadCredentialEncrypted=), so the key is in no
 *              unit file and no process environment
 *   file       no store: the secret stays in `secret.key`, mode 0600, and the node says so on every start
 *
 * GHOSTDRIVE_SECRET_STORE picks one explicitly. An old plaintext `secret.key` is sealed on the next start and the
 * plaintext is overwritten and removed once the sealed copy has been read back.
 */
import { execFile, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type StoreKind = 'keychain' | 'libsecret' | 'env' | 'file';

export const PLAIN_FILE = 'secret.key';
export const SEALED_FILE = 'secret.sealed';
const AAD = Buffer.from('ghostdrive/node-secret/v1');
const SERVICE = 'Ghostdrive node';
const SECRET_TOOL_SERVICE = 'ghostdrive-node';
const SECURITY = '/usr/bin/security';

interface Sealed { readonly v: 1; readonly store: Exclude<StoreKind, 'file'>; readonly account: string; readonly iv: string; readonly ct: string }

/** The keychain account for this repository: its absolute path, hashed, so two repos on one Mac never share a KEK. */
export function accountFor(path: string): string {
  return `node-${createHash('sha256').update(resolve(path)).digest('hex').slice(0, 24)}`;
}

function run(cmd: string, args: readonly string[], input?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    if (input === undefined) {
      execFile(cmd, args, { encoding: 'utf8', timeout: 15_000 }, (e, out, err) => {
        const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1) : 0;
        done({ code, out: String(out ?? ''), err: String(err ?? '') });
      });
      return;
    }
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
    p.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
    p.on('error', (e) => done({ code: 1, out, err: err || e.message }));
    p.on('close', (code) => done({ code: code ?? 1, out, err }));
    p.stdin.end(input);
  });
}

const hexKey = (s: string): Buffer | null => (/^[0-9a-f]{64}$/i.test(s.trim()) ? Buffer.from(s.trim(), 'hex') : null);

/** The systemd credential name the node reads from $CREDENTIALS_DIRECTORY. */
export const KEK_CREDENTIAL = 'ghostdrive-node-kek';

/** Where an operator-provided KEK file is: GHOSTDRIVE_NODE_KEK_FILE, else the systemd credential, else none. */
export function kekFilePath(): string | null {
  const named = (process.env.GHOSTDRIVE_NODE_KEK_FILE ?? '').trim();
  if (named) return named;
  const creds = (process.env.CREDENTIALS_DIRECTORY ?? '').trim();
  return creds && existsSync(join(creds, KEK_CREDENTIAL)) ? join(creds, KEK_CREDENTIAL) : null;
}

/** The operator's KEK: GHOSTDRIVE_NODE_KEK, else the file kekFilePath() names. */
function operatorKek(): Buffer | null {
  // A KEK the operator named but mistyped must stop the node, never quietly fall through to another
  // store: on a headless machine that fall-through is the plaintext `file` store, so a typo in
  // GHOSTDRIVE_NODE_KEK would leave the vault key unsealed while the operator believes it sealed.
  const direct = (process.env.GHOSTDRIVE_NODE_KEK ?? '').trim();
  if (direct) {
    const kek = hexKey(direct);
    if (!kek) throw new Error('GHOSTDRIVE_NODE_KEK does not hold 64 hex characters');
    return kek;
  }
  const file = kekFilePath();
  if (!file) return null;
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { throw new Error(`the node KEK file ${file} cannot be read`); }
  const kek = hexKey(raw);
  if (!kek) throw new Error(`the node KEK file ${file} does not hold 64 hex characters`);
  return kek;
}

/** The KEK of one store: read it, or keep a new one. */
interface KekStore {
  get(account: string): Promise<Buffer | null>;
  put(account: string, kek: Buffer): Promise<void>;
}

const STORES: Record<Exclude<StoreKind, 'file'>, KekStore> = {
  keychain: {
    async get(account) {
      const r = await run(SECURITY, ['find-generic-password', '-s', SERVICE, '-a', account, '-w']);
      return r.code === 0 ? hexKey(r.out) : null;
    },
    async put(account, kek) {
      // `security -i` reads the command from stdin, so the key never appears in the process list.
      const r = await run(SECURITY, ['-i'], `add-generic-password -U -s "${SERVICE}" -a ${account} -l "${SERVICE} key" -w ${kek.toString('hex')}\n`);
      if (r.code !== 0) throw new Error(`the keychain refused the node key: ${r.err.trim() || `exit ${r.code}`}`);
    },
  },
  libsecret: {
    async get(account) {
      const r = await run('secret-tool', ['lookup', 'service', SECRET_TOOL_SERVICE, 'account', account]);
      return r.code === 0 ? hexKey(r.out) : null;
    },
    async put(account, kek) {
      const r = await run('secret-tool', ['store', `--label=${SERVICE} key`, 'service', SECRET_TOOL_SERVICE, 'account', account], kek.toString('hex'));
      if (r.code !== 0) throw new Error(`the Secret Service refused the node key: ${r.err.trim() || `exit ${r.code}`}`);
    },
  },
  env: {
    async get() { return operatorKek(); },
    async put(_account, kek) {
      // The environment cannot be written to: the operator provides the KEK and the node uses that key.
      const have = operatorKek();
      if (!have || !have.equals(kek)) throw new Error('GHOSTDRIVE_NODE_KEK (or its file) does not hold 64 hex characters');
    },
  },
};

let secretToolChecked: boolean | null = null;
async function hasSecretTool(): Promise<boolean> {
  if (secretToolChecked === null) secretToolChecked = !!process.env.DBUS_SESSION_BUS_ADDRESS && !!process.env.XDG_CURRENT_DESKTOP && (await run('secret-tool', ['--version'])).code === 0;
  return secretToolChecked;
}

/** The store this machine uses for a new or migrated secret. */
export async function chooseStore(): Promise<StoreKind> {
  const asked = (process.env.GHOSTDRIVE_SECRET_STORE ?? '').trim();
  if (asked) {
    if (asked !== 'keychain' && asked !== 'libsecret' && asked !== 'env' && asked !== 'file') throw new Error(`GHOSTDRIVE_SECRET_STORE must be keychain, libsecret, env or file (got "${asked}")`);
    return asked;
  }
  if (operatorKek()) return 'env';
  if (process.platform === 'darwin' && existsSync(SECURITY)) return 'keychain';
  if (process.platform === 'linux' && await hasSecretTool()) return 'libsecret';
  return 'file';
}

function seal(secret: Uint8Array, kek: Buffer, store: Sealed['store'], account: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(AAD);
  const ct = Buffer.concat([c.update(secret), c.final(), c.getAuthTag()]);
  return { v: 1, store, account, iv: iv.toString('base64'), ct: ct.toString('base64') };
}

function unseal(s: Sealed, kek: Buffer): Uint8Array {
  const ct = Buffer.from(s.ct, 'base64');
  const d = createDecipheriv('aes-256-gcm', kek, Buffer.from(s.iv, 'base64'));
  d.setAAD(AAD);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return new Uint8Array(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]));
}

function parseSealed(raw: string): Sealed {
  const s = JSON.parse(raw) as Partial<Sealed>;
  if (s.v !== 1 || (s.store !== 'keychain' && s.store !== 'libsecret' && s.store !== 'env') || typeof s.account !== 'string' || typeof s.iv !== 'string' || typeof s.ct !== 'string') {
    throw new Error(`${SEALED_FILE} is corrupt`);
  }
  return s as Sealed;
}

/** Writes a file through a temporary name, so a crash never leaves half a secret. */
async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
}

/** Overwrites the plaintext secret with zeros before it is removed. */
async function shred(path: string): Promise<void> {
  try {
    const h = await open(path, 'r+');
    try { const { size } = await h.stat(); await h.write(Buffer.alloc(size), 0, size, 0); await h.sync(); } finally { await h.close(); }
  } catch { /* already gone */ }
  await rm(path, { force: true });
}

export function hasSecret(path: string): boolean {
  return existsSync(join(path, SEALED_FILE)) || existsSync(join(path, PLAIN_FILE));
}

/** What the secret protects: a node that opens a vault, or a storage-only node (its identity, no vault). */
export interface SecretOptions { readonly storageOnly?: boolean }

let warned = false;
/** The warning for an unsealed secret.key; exported for tests. */
export function plainWarning(path: string, opts: SecretOptions = {}): string {
  const why = process.env.GHOSTDRIVE_SECRET_STORE === 'file' ? 'GHOSTDRIVE_SECRET_STORE=file' : 'no keychain or Secret Service here';
  return opts.storageOnly
    ? `[ghostdrive] note: ${join(path, PLAIN_FILE)} holds this storage node's identity key unsealed (${why}). `
      + 'No vault is kept here: the node stores only ciphertext. Anything that runs as you could act as this node (its peer id). '
      + 'Set GHOSTDRIVE_NODE_KEK to seal it.'
    : `[ghostdrive] warning: ${join(path, PLAIN_FILE)} holds this node's vault key unsealed (${why}). `
      + 'Anything that runs as you can read it. Set GHOSTDRIVE_NODE_KEK, or make a backup node with `ghostdrive init --storage-only`.';
}
function warnPlain(path: string, opts: SecretOptions): void {
  if (warned) return;
  warned = true;
  console.error(plainWarning(path, opts));
}

/** Seals `secret` into the repository with the given store (a new KEK unless the store already holds one). */
async function writeSealed(path: string, secret: Uint8Array, store: Sealed['store']): Promise<void> {
  const account = accountFor(path);
  const impl = STORES[store];
  let kek = await impl.get(account);
  if (!kek) {
    kek = store === 'env' ? operatorKek() : randomBytes(32);
    if (!kek) throw new Error('GHOSTDRIVE_NODE_KEK (or its file) does not hold 64 hex characters');
    await impl.put(account, kek);
    const back = await impl.get(account);
    if (!back || !back.equals(kek)) throw new Error(`the ${store} did not keep the node key`);
  }
  const sealed = seal(secret, kek, store, account);
  // read it back before the plaintext goes
  if (!Buffer.from(unseal(sealed, kek)).equals(Buffer.from(secret))) throw new Error('sealing the node key failed its check');
  await writeAtomic(join(path, SEALED_FILE), JSON.stringify(sealed) + '\n');
}

/** Stores a new or changed 64-byte secret in the strongest store this machine has. */
export async function writeSecret(path: string, secret: Uint8Array, opts: SecretOptions = {}): Promise<StoreKind> {
  if (secret.length !== 64) throw new Error('the node secret must be 64 bytes');
  const sealedPath = join(path, SEALED_FILE);
  const store: StoreKind = existsSync(sealedPath) ? parseSealed(await readFile(sealedPath, 'utf8')).store : await chooseStore();
  if (store === 'file') {
    await writeAtomic(join(path, PLAIN_FILE), secret);
    warnPlain(path, opts);
    return 'file';
  }
  await writeSealed(path, secret, store);
  await shred(join(path, PLAIN_FILE));
  return store;
}

/**
 * Reads the 64-byte secret. A plaintext `secret.key` is sealed now when this machine has a store; if sealing fails
 * the node keeps working from the plaintext and says why.
 */
export async function readSecret(path: string, opts: SecretOptions = {}): Promise<{ secret: Uint8Array; store: StoreKind }> {
  const sealedPath = join(path, SEALED_FILE);
  if (existsSync(sealedPath)) {
    const s = parseSealed(await readFile(sealedPath, 'utf8'));
    const kek = await STORES[s.store].get(s.account);
    if (!kek) {
      throw new Error(s.store === 'env'
        ? `this node's key is sealed with GHOSTDRIVE_NODE_KEK: set it to the same 64 hex characters${kekFilePath() ? ` (the file ${kekFilePath()} does not hold them)` : ', or point GHOSTDRIVE_NODE_KEK_FILE / the systemd credential ghostdrive-node-kek at a file with them'}`
        : `this node's key is sealed with the ${s.store === 'keychain' ? 'macOS keychain' : 'Secret Service'}, and its item ("${SERVICE}", ${s.account}) is missing or locked`);
    }
    let secret: Uint8Array;
    try { secret = unseal(s, kek); } catch { throw new Error(`${SEALED_FILE} does not open with the key in the ${s.store}`); }
    if (secret.length !== 64) throw new Error(`${SEALED_FILE} is corrupt (expected 64 bytes)`);
    // a plaintext copy left by a crash mid-migration
    if (existsSync(join(path, PLAIN_FILE))) await shred(join(path, PLAIN_FILE));
    return { secret, store: s.store };
  }
  const plain = new Uint8Array(await readFile(join(path, PLAIN_FILE)));
  if (plain.length !== 64) throw new Error(`${PLAIN_FILE} is corrupt (expected 64 bytes)`);
  const store = await chooseStore();
  if (store === 'file') { warnPlain(path, opts); return { secret: plain, store }; }
  try {
    await writeSealed(path, plain, store);
    await shred(join(path, PLAIN_FILE));
    return { secret: plain, store };
  } catch (err) {
    await rm(sealedPath, { force: true });
    console.error(`[ghostdrive] could not seal ${PLAIN_FILE} with the ${store}: ${err instanceof Error ? err.message : String(err)}`);
    warnPlain(path, opts);
    return { secret: plain, store: 'file' };
  }
}
