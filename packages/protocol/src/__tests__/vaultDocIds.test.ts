/** Pins the vault document ids (their literal values) and the three document lists, so moving a constant between files can never change a synced document. */
import { describe, expect, it } from 'vitest';
import * as docs from '../vaultDocs.js';
import * as barrel from '../index.js';

// ── identifiers reserved for products built on the protocol ──────────────────────────────────────────────────────
// This test pins the wire values of the document ids, product-named ones included; everything below is that block.
const IDS: Record<string, string> = {
  PASS_DOC: 'pass:v1',
  CALLS_DOC: 'calls:v1',
  KNOWLEDGE_DOC: 'knowledge:v1',
  GHOST_DOC: 'ghost:v1',
  NOTION_DOC: 'notion:v1',
  GROUPS_DOC: 'groups:v1',
  CALENDAR_DOC: 'calendar:v1',
  MAIL_DOC: 'mail:v1',
  CONTRIBUTIONS_DOC: 'contrib:v1',
  APPLICATIONS_DOC: 'applications:v1',
  AGENT_DOC: 'agent:v1',
  HOUSE_DOC: 'house:v1',
  INBOX_DOC: 'inbox:v1',
  CREW_DOC: 'crew:v1',
  CONSENT_DOC: 'consent:v1',
  ACCESS_DOC: 'access:v1',
  FILES_DOC: 'files:v1',
  MOVE_DOC: 'move:v1',
  SETTINGS_DOC: 'settings:v1',
};

describe('vault document ids', () => {
  for (const [name, value] of Object.entries(IDS)) {
    it(`${name} is ${value}`, () => {
      expect((barrel as Record<string, unknown>)[name]).toBe(value);
    });
  }

  it('VAULT_DOCS is what it was', () => {
    expect([...docs.VAULT_DOCS]).toEqual([
    'profile:v1',
    'notes:v1',
    'files:v1',
    'wise:v1',
    'consent:v1',
    'chat:v1',
    'identity:v1',
    'contacts:v1',
    'groups:v1',
    'ghost:v1',
    'calendar:v1',
    'notion:v1',
    'mail:v1',
    'move:v1',
    'calls:v1',
    'rooms:v1',
    'library:v1',
    'knowledge:v1',
    'applications:v1',
    'contrib:v1',
    'city:v1',
    'keeper:v1',
    'agent:v1',
    'house:v1',
    'inbox:v1',
    'crew:v1',
    'shares:v1',
    'access:v1',
    'pass:v1',
    'radar:v1',
  ]);
  });

  it('BACKUP_DOC_IDS is what it was', () => {
    expect([...docs.BACKUP_DOC_IDS]).toEqual([
    'profile:v1',
    'notes:v1',
    'files:v1',
    'wise:v1',
    'consent:v1',
    'chat:v1',
    'identity:v1',
    'contacts:v1',
    'groups:v1',
    'ghost:v1',
    'calendar:v1',
    'notion:v1',
    'mail:v1',
    'move:v1',
    'calls:v1',
    'rooms:v1',
    'library:v1',
    'knowledge:v1',
    'applications:v1',
    'contrib:v1',
    'city:v1',
    'keeper:v1',
    'agent:v1',
    'house:v1',
    'inbox:v1',
    'crew:v1',
    'shares:v1',
    'access:v1',
    'pass:v1',
    'radar:v1',
    'settings:v1',
  ]);
  });

  it('MOVE_DOC_IDS is what it was', () => {
    expect([...docs.MOVE_DOC_IDS]).toEqual([
    'profile:v1',
    'notes:v1',
    'files:v1',
    'wise:v1',
    'consent:v1',
    'chat:v1',
    'identity:v1',
    'contacts:v1',
    'groups:v1',
    'ghost:v1',
    'calendar:v1',
    'notion:v1',
    'mail:v1',
    'calls:v1',
    'rooms:v1',
    'library:v1',
    'knowledge:v1',
    'applications:v1',
    'contrib:v1',
    'city:v1',
    'keeper:v1',
    'agent:v1',
    'house:v1',
    'inbox:v1',
    'crew:v1',
    'shares:v1',
    'access:v1',
    'pass:v1',
    'radar:v1',
    'settings:v1',
  ]);
  });

  it('the document lists are frozen, so a caller cannot make sync, backup and move disagree', () => {
    for (const list of [docs.VAULT_DOCS, docs.BACKUP_DOC_IDS, docs.MOVE_DOC_IDS]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => (list as string[]).push('evil:v1')).toThrow();
    }
    expect(docs.VAULT_DOCS).not.toContain('evil:v1');
    expect(docs.BACKUP_DOC_IDS).not.toContain('evil:v1');
    expect(docs.MOVE_DOC_IDS).not.toContain('evil:v1');
  });
});
// ── end of the identifiers reserved for products built on the protocol ─────────────────────────────────────────────
