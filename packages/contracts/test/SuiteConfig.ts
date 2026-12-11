import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { loadSuiteConfig, type TestnetFile } from '../scripts/lib/config.ts';

const testnet = JSON.parse(readFileSync(new URL('../config/testnet.json', import.meta.url), 'utf8')) as TestnetFile;
const clone = (): TestnetFile => JSON.parse(JSON.stringify(testnet)) as TestnetFile;

describe('suite config governance and treasury bps', () => {
  it('refuses a quorum outside 1-10,000 bps instead of deploying a governor that rejects or never reaches it', () => {
    for (const quorum of [0, -1, 10_001, 1.5]) {
      const t = clone();
      t.governance.quorumBps[t.timing] = quorum;
      assert.throws(() => loadSuiteConfig({ testnet: t }), /quorum .* must be 1-10,000 bps/);
    }
  });

  it('refuses a treasury period cap outside 1-10,000 bps instead of reverting mid-deploy or limiting nothing', () => {
    for (const periodCapBps of [0, -369, 10_001, 3.69]) {
      const t = clone();
      t.treasury.periodCapBps = periodCapBps;
      assert.throws(() => loadSuiteConfig({ testnet: t }), /periodCapBps must be 1-10,000 bps/);
    }
  });

  it('still loads the recorded testnet config', () => {
    const cfg = loadSuiteConfig({ testnet: clone() });
    assert.ok(cfg.quorumBps >= 1n && cfg.quorumBps <= 10_000n);
    assert.ok(cfg.treasuryPeriodCap > 0n && cfg.treasuryPeriodCap <= cfg.amounts.treasury);
  });
});
