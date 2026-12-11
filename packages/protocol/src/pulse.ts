/**
 * The network's pulse: how many devices are online, how many people have joined, how many nodes carry the network.
 * Counted by the public relay without learning who anyone is:
 *  - online and nodes: the relay's own live connections (peer ids are counted, never published);
 *  - joined: each vault sends one anonymous ticket (KeyRing.pulseTicket, the same on all its devices, unlinkable to
 *    anything else) with how it signs in, once, and only if the person has not opted out. A small proof of work
 *    per ticket makes faking thousands of members slow; the relay also limits tickets per address.
 */
import { sha256 } from '@noble/hashes/sha2.js';

export const PULSE_METHODS = ['passkey', 'phrase', 'wallet', 'device'] as const;
export type PulseMethod = (typeof PULSE_METHODS)[number];

/** Leading zero bits the work hash needs: about 260,000 hashes, under a second in a browser. */
export const PULSE_WORK_BITS = 18;

export interface PulseJoin {
  readonly ticket: string;
  readonly method: PulseMethod;
  readonly nonce: number;
}

export interface PulseStats {
  /** Distinct devices connected to this relay in the last two minutes (nodes included). */
  readonly online: number;
  /** Distinct nodes (peers that serve the network's DHT) among them. */
  readonly nodes: number;
  /** Members who joined: distinct tickets, by how they sign in, and today (UTC). */
  readonly joined: { readonly total: number; readonly today: number; readonly byMethod: Readonly<Record<PulseMethod, number>> };
  /** When the relay counted (ms). */
  readonly at: number;
  /**
   * When someone last joined (ms) and how many joined in each of the last 24 hours, the current hour last: what says
   * at a glance that sign-up stopped.
   */
  readonly recent?: { readonly lastJoinAt: number | null; readonly byHour: readonly number[] };
}

const enc = new TextEncoder();

function leadingZeroBits(h: Uint8Array): number {
  let n = 0;
  for (const b of h) {
    if (b === 0) { n += 8; continue; }
    return n + Math.clz32(b) - 24;
  }
  return n;
}

const workHash = (ticket: string, nonce: number): Uint8Array => sha256(enc.encode(`ghostdrive-pulse-v1:${ticket}:${nonce}`));

export function isTicket(t: unknown): t is string {
  return typeof t === 'string' && /^[0-9a-f]{64}$/.test(t);
}

/** Checks a join: a 32-byte hex ticket, a known method, and enough work. */
export function verifyPulseJoin(j: unknown, bits = PULSE_WORK_BITS): j is PulseJoin {
  if (!Number.isInteger(bits) || bits < 0 || bits > 256) return false;
  if (!j || typeof j !== 'object') return false;
  const { ticket, method, nonce } = j as Record<string, unknown>;
  if (!isTicket(ticket) || !PULSE_METHODS.includes(method as PulseMethod)) return false;
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) return false;
  return leadingZeroBits(workHash(ticket, nonce)) >= bits;
}

/** Finds the nonce for a ticket, yielding to the page every `slice` hashes so the interface never stalls. */
export async function solvePulseWork(ticket: string, bits = PULSE_WORK_BITS, slice = 4096, signal?: AbortSignal): Promise<number> {
  if (!Number.isInteger(bits) || bits < 0 || bits > 256) throw new RangeError('pulse work bits must be an integer in [0, 256]');
  if (!Number.isSafeInteger(slice) || slice < 1) throw new RangeError('pulse work slice must be a positive integer');
  for (let nonce = 0; ; nonce++) {
    if (leadingZeroBits(workHash(ticket, nonce)) >= bits) return nonce;
    if (nonce % slice === slice - 1) {
      if (signal?.aborted) throw new Error('aborted');
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}
