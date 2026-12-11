import { describe, expect, it } from 'vitest';
import { ACCESS_KEEP, OPENS, alertsFor, opensOf, recordOpen, type AccessDoc } from '../access.js';

const doc = (): AccessDoc => ({});
const open = (deviceId: string, at: number, method = 'passkey') => ({ deviceId, name: `Mac ${deviceId}`, method, at });

describe('access journal', () => {
  it('records each opening once, newest first', () => {
    const d = doc();
    recordOpen(d, open('a', 1000));
    recordOpen(d, open('b', 3000));
    recordOpen(d, open('a', 2000));
    recordOpen(d, open('a', 2000)); // the same opening written twice (a retry) stays one entry
    expect(opensOf(d).map((o) => `${o.deviceId}@${o.at}`)).toEqual(['b@3000', 'a@2000', 'a@1000']);
  });
  it('keeps the newest ACCESS_KEEP openings', () => {
    const d = doc();
    for (let i = 0; i < ACCESS_KEEP + 25; i++) recordOpen(d, open('a', i));
    const list = opensOf(d);
    expect(list).toHaveLength(ACCESS_KEEP);
    expect(list.at(-1)!.at).toBe(25);
    expect(Object.keys(OPENS.all(d))).toHaveLength(ACCESS_KEEP);
  });
  it('alerts on openings by other devices since this device last looked, never on its own', () => {
    const d = doc();
    recordOpen(d, open('me', 5000));
    recordOpen(d, open('thief', 6000, 'words'));
    recordOpen(d, open('laptop', 4000));
    expect(alertsFor(opensOf(d), 'me', 4500).map((o) => o.deviceId)).toEqual(['thief']);
    expect(alertsFor(opensOf(d), 'me', 7000)).toEqual([]);
  });
  it('an opening with an over-long name is recorded cut to size, not written invisible', () => {
    const d = doc();
    recordOpen(d, { deviceId: 'd'.repeat(200), name: 'N'.repeat(201), method: 'm'.repeat(40), at: 1000 });
    const [entry] = opensOf(d);
    expect(entry).toMatchObject({ at: 1000 });
    expect(entry!.deviceId).toHaveLength(128);
    expect(entry!.name).toHaveLength(200);
    expect(entry!.method).toHaveLength(32);
    // a cut through an astral character leaves no lone surrogate behind
    recordOpen(d, { deviceId: 'a', name: `${'x'.repeat(199)}\u{1F600}y`, method: 'passkey', at: 2000 });
    expect(opensOf(d)[0]!.name).toHaveLength(199);
    // an unusable time writes nothing rather than an entry no read will show
    recordOpen(d, open('b', Number.NaN));
    expect(opensOf(d).map((o) => o.deviceId)).not.toContain('b');
  });
  it('drops malformed entries a damaged or hostile document could hold', () => {
    const d = doc() as Record<string, unknown>;
    d['open:x'] = { deviceId: 5, at: 'soon' };
    d['open:y'] = { deviceId: 'b', name: 'B', method: 'passkey', at: 10 };
    expect(opensOf(d as AccessDoc).map((o) => o.deviceId)).toEqual(['b']);
  });
});

import { BACKUP_DOC_IDS, VAULT_DOCS } from '../vaultDocs.js';
import { ACCESS_DOC } from '../access.js';
describe('the access journal travels with the vault', () => {
  it('syncs between devices and is mirrored by a backup node', () => {
    expect(VAULT_DOCS).toContain(ACCESS_DOC);
    expect(BACKUP_DOC_IDS).toContain(ACCESS_DOC);
  });
});
