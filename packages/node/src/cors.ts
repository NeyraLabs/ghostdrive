/**
 * Which web pages may call a relay service from a browser (pulse, faucet, storage and others). An empty
 * list does not let every site in, which would let any page spend its visitors' addresses on the services' per-network
 * budgets and read the answers. Unless the operator names origins, only ghostdrive.com and its subdomains, an embedding
 * desktop shell, and pages on this computer for development are allowed. A write from any other page is refused outright:
 * CORS alone only hides the answer of a simple POST, it does not stop it. Calls without an Origin (nodes, scripts) are not browsers and pass as before.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { requestNetwork } from './clientIp.js';

const APP = /^https:\/\/([a-z0-9-]+\.)*ghostdrive\.com$|^app:\/\/ghostdrive$|^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * Networks on a ban list a deployment may set: every relay service asks here before it answers, so a network that
 * is banned is refused by every service of the relay alike. Null while no ban list runs.
 */
let bannedNetwork: ((network: string) => boolean) | null = null;
export function setRelayBans(check: ((network: string) => boolean) | null): void { bannedNetwork = check; }

export function originAllowed(origin: string | undefined, list?: readonly string[]): boolean {
  if (!origin) return true;
  return list?.length ? list.includes(origin) || list.includes('*') : APP.test(origin);
}

/**
 * Sets the CORS headers for an allowed page. False when the request comes from a banned network, or from a
 * page that is not allowed and is not a plain read: the caller answers 403 and does nothing else.
 */
export function relayCors(req: IncomingMessage, res: ServerResponse, list: readonly string[] | undefined, headers = 'Content-Type', checkBans = true): boolean {
  if (checkBans && bannedNetwork?.(requestNetwork(req))) return false;
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  if (!originAllowed(origin, list)) return req.method === 'GET' || req.method === 'HEAD';
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', headers);
  return true;
}
