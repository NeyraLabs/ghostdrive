/**
 * Ghost Mesh: the private network of one person's devices (their nodes, desktop clients, browser tabs of the same
 * vault). Every device of the vault can derive the mesh key for the current epoch (KeyRing.meshKey); a device that
 * cannot is not part of the mesh, whatever else it can reach on the public network.
 *
 * Why not libp2p's private network (pnet)? pnet wraps every connection of a node in one pre-shared key. A Ghostdrive
 * node also talks to the public network on the same libp2p host: relays and the DHT, other people's Ghost IDs
 * (messages), group members of other vaults, storage providers. Under pnet it could reach none of them, and pnet
 * does not apply to browser WebRTC at all. So the mesh is a mutual proof run on a connection after Noise has
 * authenticated both peer ids:
 *
 *   initiator I → responder R   { v: 1, epoch, nonce: nI }
 *   R → I                       { nonce: nR, mac: HMAC(K_epoch, "resp" ‖ R ‖ I ‖ epoch ‖ nI ‖ nR) }
 *   I → R                       { mac: HMAC(K_epoch, "init" ‖ I ‖ R ‖ epoch ‖ nI ‖ nR) }
 *   R → I                       { ok: true }
 *
 * Each proof names its prover and its verifier by their Noise-authenticated peer ids and covers both fresh nonces,
 * so a proof cannot be replayed, reflected, or relayed by a third peer that sits between two devices: it would name
 * the wrong peer. Mesh services (tunnels, mesh.ts on the node) serve only connections that passed this proof.
 *
 * Revocation. A revoked device's peer id is refused by every other device, and the vault moves to the next epoch.
 * Honest limit: every device today holds the vault root, so a revoked device that was taken apart (its root
 * extracted) can still derive any epoch's key. The revoke stops a lost or stolen device that runs Ghostdrive as
 * shipped, and refuses its known peer id everywhere; cutting off a device that holds the root needs new recovery
 * words.
 */

import { keyed } from './keyed.js';

export const MESH_AUTH_PROTOCOL = '/ghostdrive/mesh-auth/1.0.0';
export const TUNNEL_PROTOCOL = '/ghostdrive/tunnel/1.0.0';
const DOMAIN = 'ghostdrive mesh-auth v1';
export const MESH_NONCE_BYTES = 32;

/** A device the person removed; kept so the device cannot register itself again and is refused by the mesh. */
export interface RevokedDevice {
  readonly at: number;
  readonly name?: string;
  readonly peerId?: string;
}

/** The part of the `identity:v1` document the mesh reads. */
export interface MeshIdentityDoc {
  meshEpoch?: number;
  revoked?: Record<string, RevokedDevice>;
  devices?: Record<string, { peerId?: string; name: string }>;
}

export interface MeshState {
  readonly epoch: number;
  /** Peer ids refused by the mesh. */
  readonly revokedPeers: ReadonlySet<string>;
  /** Device ids that were revoked (a revoked device stops itself when it sees its own id here). */
  readonly revokedDevices: ReadonlySet<string>;
}

/**
 * Devices and revoked devices of `identity:v1`, one top-level key each (keyed.ts): two devices registering before
 * they sync would otherwise keep only one of the two `devices` maps they created, and lose the other's record.
 */
export const DEVICES = keyed<{ peerId?: string; name: string }>('device:', 'devices');
export const REVOKED = keyed<RevokedDevice>('revoked:', 'revoked');

export function meshState(d: Partial<MeshIdentityDoc> | null | undefined): MeshState {
  const revoked = Object.entries(REVOKED.all(d));
  const epoch = Number.isSafeInteger(d?.meshEpoch) && (d?.meshEpoch ?? 0) >= 0 ? d!.meshEpoch! : 0;
  return {
    epoch,
    revokedPeers: new Set(revoked.map(([, r]) => r.peerId).filter((p): p is string => !!p)),
    revokedDevices: new Set(revoked.map(([id]) => id)),
  };
}

/**
 * Revokes a device in the identity document: its record leaves the list, it is remembered as revoked (so it cannot
 * register itself again) and the vault moves to the next mesh epoch. Mutates (inside DocStore.change).
 */
export function revokeDevice(d: MeshIdentityDoc, deviceId: string, now: number): void {
  const rec = DEVICES.get(d, deviceId);
  REVOKED.put(d, deviceId, { at: now, ...(rec?.name ? { name: rec.name } : {}), ...(rec?.peerId ? { peerId: rec.peerId } : {}) });
  DEVICES.remove(d, deviceId);
  d.meshEpoch = meshState(d).epoch + 1;
}

const te = new TextEncoder();

function message(role: 'init' | 'resp', prover: string, verifier: string, epoch: number, nonceI: Uint8Array, nonceR: Uint8Array): Uint8Array {
  const head = te.encode(`${DOMAIN}\n${role}\n${prover}\n${verifier}\n${epoch}\n`);
  const out = new Uint8Array(head.length + nonceI.length + nonceR.length);
  out.set(head, 0);
  out.set(nonceI, head.length);
  out.set(nonceR, head.length + nonceI.length);
  return out;
}

/** The proof `prover` sends to `verifier` (peer ids as strings) with the epoch's mesh key. */
export async function meshProof(key: CryptoKey, role: 'init' | 'resp', prover: string, verifier: string, epoch: number, nonceI: Uint8Array, nonceR: Uint8Array): Promise<Uint8Array> {
  if (nonceI.length !== MESH_NONCE_BYTES || nonceR.length !== MESH_NONCE_BYTES) throw new Error('mesh nonces must be 32 bytes');
  // The proof message is newline-joined, so a peer id carrying a newline could spell another
  // (prover, verifier) pair and a proof for one pair would verify for the other. Real peer ids
  // never contain one; refuse rather than sign an ambiguous message. Same for an epoch JSON
  // cannot spell as the integer the other side reads.
  if (!prover || !verifier || /[\n\r\0]/.test(prover) || /[\n\r\0]/.test(verifier)) throw new Error('mesh peer ids must be non-empty and carry no newline');
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('mesh epoch must be a non-negative integer');
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message(role, prover, verifier, epoch, nonceI, nonceR) as BufferSource));
}

/** Compares two MACs in time that depends only on their length. */
export function sameMac(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
