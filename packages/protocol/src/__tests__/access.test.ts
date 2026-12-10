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
  it('drops malformed entries a damaged or hostile document could hold', () => {
    const d = doc() as Record<string, unknown>;
    d['open:x'] = { deviceId: 5, at: 'soon' };
    d['open:y'] = { deviceId: 'b', name: 'B', method: 'passkey', at: 10 };
    expect(opensOf(d as AccessDoc).map((o) => o.deviceId)).toEqual(['b']);
  });
  it('a journal full of malformed entries cannot push out the opening just recorded', () => {
    const d = doc() as Record<string, unknown>;
    for (let i = 0; i < ACCESS_KEEP; i++) d[`open:bad${i}`] = { deviceId: 5, at: '9999999999999' };
    recordOpen(d as AccessDoc, open('me', 1000));
    expect(opensOf(d as AccessDoc).map((o) => o.deviceId)).toEqual(['me']);
    expect(Object.keys(OPENS.all(d as AccessDoc))).toHaveLength(ACCESS_KEEP);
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
