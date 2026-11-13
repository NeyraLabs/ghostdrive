// A CLI process adding pins to owner.json while a daemon writes it (ownerLock.test.ts).
import { mutateOwnerConfig } from '../../owner.js';

const [dir, prefix, count] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  await mutateOwnerConfig(dir!, (cfg) => {
    if (!cfg) throw new Error('no owner.json');
    cfg.sets.push({
      id: `${prefix}${i}`, name: `${prefix}${i}`, createdAt: 'x', layout: { k: 1, m: 0, stripes: [] } as never,
      terms: { epochs: 1n, epochBlocks: 30n, pricePerGiBEpoch: 1n, stake: 0n, challenges: 16, token: cfg.token }, deals: [],
    });
    return { cfg, out: undefined };
  });
}
