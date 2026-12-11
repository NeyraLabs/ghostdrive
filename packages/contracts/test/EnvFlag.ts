import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { envFlag } from '../scripts/lib/env.ts';

describe('envFlag: a boolean env flag is never silently read as off', () => {
  it('reads the usual on spellings as on, so DEPLOY_LOCAL=true rehearses instead of deploying', () => {
    for (const v of ['1', 'true', 'TRUE', ' yes ']) { process.env.DEPLOY_LOCAL = v; assert.equal(envFlag('DEPLOY_LOCAL'), true, v); }
  });
  it('reads unset and the usual off spellings as off', () => {
    delete process.env.DEPLOY_LOCAL; assert.equal(envFlag('DEPLOY_LOCAL'), false);
    for (const v of ['', '0', 'false', 'No']) { process.env.DEPLOY_LOCAL = v; assert.equal(envFlag('DEPLOY_LOCAL'), false, v); }
    delete process.env.DEPLOY_LOCAL;
  });
});
