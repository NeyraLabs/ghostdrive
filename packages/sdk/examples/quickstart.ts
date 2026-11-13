/**
 * An agent with memory on the person's own node, in ten lines. Needs `ghostdrive daemon` running on this machine.
 *   npm run example --workspace=@ghostdrive/sdk
 */
import { connectLocal } from '../src/node.js';

const gd = await connectLocal();
const kept = await gd.remember('Lease', 'The lease runs until 30 June 2027; notice is 60 days.', { tags: ['home'] });
console.log('kept', kept.name, kept.cap.slice(0, 40) + '…');

const recalled = await gd.recall('when do I have to give notice on the lease?');
console.log(`recall (${recalled.source})`);
for (const h of recalled.hits) console.log(`  ${h.score.toFixed(2)}  ${h.title}: ${h.text.slice(0, 80)}`);

const status = await gd.status();
console.log('node', status.peerId.slice(-8), status.peers, 'peers');
