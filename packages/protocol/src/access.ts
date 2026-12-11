/**
 * The access journal (`access:v1`): every time the vault is opened on a device, that device
 * writes one entry, sealed in the vault like every document and synced to the person's other devices and nodes. The
 * other devices show it ("opened on … with …") so the person can lock a device they do not recognise.
 *
 * Honest limit: a device writes its own entry. A thief who opens the vault with the recovery words on a modified client
 * can leave it out. Only a key release that a node logs (the node holds a share of the key and records every release) makes the journal
 * complete; until then it catches anyone who uses Ghostdrive as shipped, which is how a stolen laptop or a phished
 * login usually goes.
 */
import { keyed } from './keyed.js';

export const ACCESS_DOC = 'access:v1';
/** Openings kept; older ones are dropped when a new one is written. */
export const ACCESS_KEEP = 200;

export interface AccessOpen {
  readonly deviceId: string;
  /** The device's name as it registered (e.g. "Chrome on Mac"). */
  readonly name: string;
  /** How the vault was opened: passkey, device (this computer's key), words, wallet, node. */
  readonly method: string;
  readonly at: number;
}

export type AccessDoc = Record<string, unknown>;

export const OPENS = keyed<AccessOpen>('open:', 'opens');

const valid = (o: unknown): o is AccessOpen => {
  const r = o as Partial<AccessOpen> | null;
  return !!r && typeof r.deviceId === 'string' && typeof r.name === 'string' && typeof r.method === 'string'
    && typeof r.at === 'number' && Number.isFinite(r.at) && r.deviceId.length <= 128 && r.name.length <= 200 && r.method.length <= 32;
};

/** Every well-formed opening, newest first. */
export function opensOf(d: AccessDoc | null | undefined): AccessOpen[] {
  return Object.values(OPENS.all(d)).filter(valid).map((o) => ({ deviceId: o.deviceId, name: o.name, method: o.method, at: o.at })).sort((a, b) => b.at - a.at);
}

/** A field cut to the length `valid` accepts, never leaving half a surrogate pair at the cut. */
const cut = (s: string, n: number): string => {
  const t = s.slice(0, n);
  const c = t.charCodeAt(t.length - 1);
  return c >= 0xd800 && c <= 0xdbff ? t.slice(0, -1) : t;
};

/** Writes one opening (idempotent per device and time) and drops the oldest past ACCESS_KEEP. Mutates. */
export function recordOpen(d: AccessDoc, o: AccessOpen): void {
  // Write only what opensOf will read back: an over-long device name (or id/method) stored whole
  // would be dropped as malformed on every read, so the opening would never show or alert, yet
  // would still take a slot in the journal. Cut the fields instead; an unusable time writes nothing.
  if (!Number.isFinite(o.at)) return;
  const entry = { deviceId: cut(o.deviceId, 128), name: cut(o.name, 200), method: cut(o.method, 32), at: o.at };
  OPENS.put(d, `${entry.deviceId}@${entry.at}`, entry);
  const all = Object.entries(OPENS.all(d)).sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0));
  for (const [id] of all.slice(ACCESS_KEEP)) OPENS.remove(d, id);
}

/** Openings by other devices after `seenAt`: what this device should tell its person about. */
export function alertsFor(opens: readonly AccessOpen[], me: string, seenAt: number): AccessOpen[] {
  return opens.filter((o) => o.deviceId !== me && o.at > seenAt);
}
