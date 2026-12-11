import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { keccak256, toFunctionSelector, toHex, type Hex } from 'viem';

const { viem } = await network.create();
const [gov, steward, alice] = await viem.getWalletClients();
const DAY = 86_400;

// ABI for propose(uint8,string,string) with raw body bytes: a crafted call can put bytes in a string
// that no UTF-8 encoder would produce, so the board itself has to refuse them.
function proposeCalldata(body: Buffer): Hex {
  const title = Buffer.from('Title');
  const word = (n: number) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
  const tail = (b: Buffer) => Buffer.concat([word(b.length), b, Buffer.alloc((32 - (b.length % 32)) % 32)]);
  const head = Buffer.concat([word(0), word(96), word(96 + tail(title).length)]);
  return `0x${Buffer.concat([Buffer.from(toFunctionSelector('propose(uint8,string,string)').slice(2), 'hex'), head, tail(title), tail(body)]).toString('hex')}` as Hex;
}

describe('KernelBoard text encoding', () => {
  it('refuses malformed UTF-8 instead of counting continuation bytes as nothing', async () => {
    const board = await viem.deployContract('KernelBoard', [
      gov!.account.address, steward!.account.address, keccak256(toHex('founding kernel')), 1n, 30 * DAY, 3 * DAY, 3600, 1, '',
    ]);
    const publicClient = await viem.getPublicClient();
    // One counted character and 300 lone continuation bytes: over the 256 limit in bytes, invalid UTF-8,
    // and accepted before (continuation bytes added nothing to the count).
    const body = Buffer.concat([Buffer.from('a'), Buffer.alloc(300, 0x80)]);
    await assert.rejects(publicClient.call({ to: board.address, data: proposeCalldata(body), account: alice!.account.address }));
    for (const bad of [Buffer.from([0xff]), Buffer.from([0xc0, 0x80]), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0xe2, 0x82])]) {
      await assert.rejects(publicClient.call({ to: board.address, data: proposeCalldata(bad), account: alice!.account.address }));
    }
    assert.equal(await board.read.count(), 1n);
    // Valid multibyte text still counts code points, not bytes.
    await board.write.propose([0, 'Title', 'я'.repeat(256)], { account: alice!.account });
    assert.equal(await board.read.count(), 2n);
  });
});
