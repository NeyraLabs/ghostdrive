import { describe, expect, it } from 'vitest';
import { BackupMirror } from '../backup.js';

describe('BackupMirror.stop', () => {
  it('unsubscribes, waits for a mirror pass in flight, and queues no pass after stop', async () => {
    // Only the lifecycle wiring is under test, so the mirror is built without a node (as in backup.test.ts):
    // `docs.get` answers empty documents, `sync` just counts, and a gated promise stands in for a pass in flight.
    let reads = 0;
    let subscriptions = 0;
    let unsubscriptions = 0;
    let syncStops = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const mirror = Object.create(BackupMirror.prototype) as BackupMirror;
    Object.assign(mirror, {
      stats: { files: 0, blocks: 0, missing: 0, lastMirror: 0 },
      mirroring: gate,
      off: () => { unsubscriptions += 1; },
      stopped: false,
      lifecycle: 0,
      revokedPeers: new Set(),
      onDocChange: () => undefined,
      docs: {
        get: async () => { reads += 1; return {}; },
        onChange: () => { subscriptions += 1; return () => { unsubscriptions += 1; }; },
      },
      sync: { start: async () => undefined, stop: async () => { syncStops += 1; } },
      node: { local: { has: async () => true }, network: { get: async () => undefined }, exchange: {} },
    });

    let stopped = false;
    const stopping = mirror.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(unsubscriptions).toBe(1);
    expect(syncStops).toBe(1);
    expect(stopped).toBe(false); // the pass in flight has not finished yet
    release();
    await stopping;
    expect(stopped).toBe(true);

    await mirror.mirror();
    expect(reads).toBe(0); // no pass is queued after stop

    // A start after a stop re-subscribes and mirrors again.
    await mirror.start();
    expect(subscriptions).toBe(1);
    await mirror.mirror();
    expect(reads).toBeGreaterThan(0);
    await mirror.stop();
    expect(unsubscriptions).toBe(2);
  });
});
