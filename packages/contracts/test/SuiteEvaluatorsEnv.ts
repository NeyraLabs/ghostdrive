import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadSuiteConfig } from '../scripts/lib/config.ts';

const A = '0x1111111111111111111111111111111111111111';
const B = '0x2222222222222222222222222222222222222222';

describe('SUITE_EVALUATORS: a hand-written evaluator list is read as written', () => {
  it('tolerates spaces and a trailing comma instead of throwing on " 0x…" or ""', () => {
    process.env.SUITE_EVALUATORS = `${A}, ${B},`;
    try {
      const cfg = loadSuiteConfig({ chainId: 31337, registry: null });
      assert.deepEqual(cfg.evaluators, [A, B]);
    } finally { delete process.env.SUITE_EVALUATORS; }
  });
  it('refuses a bad entry naming the variable', () => {
    process.env.SUITE_EVALUATORS = `${A},not-an-address`;
    try {
      assert.throws(() => loadSuiteConfig({ chainId: 31337, registry: null }), /SUITE_EVALUATORS/);
    } finally { delete process.env.SUITE_EVALUATORS; }
  });
});
