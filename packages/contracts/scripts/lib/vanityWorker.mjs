// Worker for vanity.ts: tries salts until a CREATE2 address matches the nibble pattern. Plain JS so a worker needs no
// TypeScript loader. workerData: { mode, factory, sender, chainId, initCodeHash, initializerHash?, prefix, suffix, seed }.
import { parentPort, workerData } from 'node:worker_threads';
import { keccak_256 } from '@noble/hashes/sha3.js';

const hex = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const { mode, factory, sender, chainId, initCodeHash, initializerHash, prefix, suffix, seed } = workerData;
const pre = [...prefix].map((c) => parseInt(c, 16));
const suf = [...suffix].map((c) => parseInt(c, 16));
const salt = new Uint8Array(32);
salt.set(hex(sender), 0);              // permissioned: the first 20 bytes are the deployer
salt[20] = mode === 'createx' ? 1 : 0; // 0x01: chain-bound (CreateX redeploy protection)
const seedBytes = hex(seed);           // 8 random bytes so each run and worker starts elsewhere
salt.set(seedBytes, 21);
const guardIn = new Uint8Array(96);    // abi.encode(address sender, uint256 chainid, bytes32 salt)
guardIn.set(hex(sender), 12);
guardIn.set(hex(BigInt(chainId).toString(16).padStart(64, '0')), 32);
const safeIn = new Uint8Array(64);     // Safe ProxyFactory: keccak256(abi.encodePacked(keccak256(initializer), saltNonce))
if (mode === 'safe') safeIn.set(hex(initializerHash), 0);
const addrIn = new Uint8Array(85);     // 0xff ++ factory ++ salt ++ keccak(initCode)
addrIn[0] = 0xff;
addrIn.set(hex(factory), 1);
addrIn.set(hex(initCodeHash), 53);
const nib = (a, i) => (i % 2 === 0 ? a[12 + (i >> 1)] >> 4 : a[12 + (i >> 1)] & 15);
let counter = 0;
for (;;) {
  // bytes 21..28 are this worker's random seed, 29..31 count; past 2^24 tries the seed's last byte moves on
  if (counter > 0xffffff) { salt[28] = (salt[28] + 1) & 255; counter = 0; }
  salt[29] = (counter >>> 16) & 255; salt[30] = (counter >>> 8) & 255; salt[31] = counter & 255;
  let s = salt;
  if (mode === 'createx') { guardIn.set(salt, 64); s = keccak_256(guardIn); }
  else if (mode === 'safe') { safeIn.set(salt, 32); s = keccak_256(safeIn); }
  addrIn.set(s, 21);
  const h = keccak_256(addrIn);
  let ok = true;
  for (let i = 0; ok && i < pre.length; i++) if (nib(h, i) !== pre[i]) ok = false;
  for (let i = 0; ok && i < suf.length; i++) if (nib(h, 40 - suf.length + i) !== suf[i]) ok = false;
  if (ok) {
    parentPort.postMessage({ salt: '0x' + Buffer.from(salt).toString('hex'), address: '0x' + Buffer.from(h.subarray(12)).toString('hex') });
    break;
  }
  counter++;
}
