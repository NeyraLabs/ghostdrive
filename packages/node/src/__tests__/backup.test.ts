import { describe, expect, it } from 'vitest';
import { BackupMirror } from '../backup.js';

describe('BackupMirror.mirror', () => {
  it('a failed pass does not stop every later pass', async () => {
    // Only the serialising chain and the files-doc read are under test, so the mirror is
    // built without a node: `docs.get` fails once (unreadable heads), then answers an
    // empty files doc.
    let fail = true;
    const mirror = Object.create(BackupMirror.prototype) as BackupMirror;
    Object.assign(mirror, {
      stats: { files: 0, blocks: 0, missing: 0, lastMirror: 0 },
      mirroring: Promise.resolve(),
      docs: { get: async () => { if (fail) throw new Error('heads unreadable'); return {}; } },
      node: { local: { has: async () => true }, network: { get: async () => undefined } },
    });
    await mirror.mirror();
    expect(mirror.stats.lastMirror).toBe(0);
    fail = false;
    await mirror.mirror();
    expect(mirror.stats.lastMirror).toBeGreaterThan(0);
    expect(mirror.stats.files).toBe(0);
  });
});
