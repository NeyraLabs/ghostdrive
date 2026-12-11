/**
 * The one list of documents a vault keeps. A client syncs these between the person's devices, a move to new words
 * carries them over (with the sealed settings), and a backup node mirrors them. Keeping three hand-written lists
 * equal failed once: some documents lived on one device only, lost with it or on a move to new words.
 */
import { ACCESS_DOC } from './access.js';
import { FILES_DOC } from './filesDoc.js';
import { MOVE_DOC } from './move.js';

/** The sealed settings document: carried by a move and mirrored by a backup node, kept out of live sync. */
export const SETTINGS_DOC = 'settings:v1';

// ── identifiers reserved for products built on the protocol ──────────────────────────────────────────────────────
// Document ids that name a product. They are wire constants (devices sync documents under these names), so the values
// never change; they are plain strings kept here so this core file imports no product file, and each product file
// re-exports its own id.
export const PASS_DOC = 'pass:v1';
export const CALLS_DOC = 'calls:v1';
export const KNOWLEDGE_DOC = 'knowledge:v1';
export const GHOST_DOC = 'ghost:v1';
export const NOTION_DOC = 'notion:v1';
export const GROUPS_DOC = 'groups:v1';
export const CALENDAR_DOC = 'calendar:v1';
export const MAIL_DOC = 'mail:v1';
export const CONTRIBUTIONS_DOC = 'contrib:v1';
export const APPLICATIONS_DOC = 'applications:v1';
export const AGENT_DOC = 'agent:v1';
export const HOUSE_DOC = 'house:v1';
export const INBOX_DOC = 'inbox:v1';
export const CREW_DOC = 'crew:v1';
export const CONSENT_DOC = 'consent:v1';

// Every synced document of a vault, the core's own and those of products built on the protocol, in the order the
// documents have always had; the array stays inside this block because it names product documents. Frozen, like the
// two lists derived from it: `readonly` is compile-time only, and a caller that pushed or sorted in place would make
// live sync disagree with the backup and move snapshots taken at load.
export const VAULT_DOCS: readonly string[] = Object.freeze([
  'profile:v1', 'notes:v1', FILES_DOC, 'wise:v1', CONSENT_DOC, 'chat:v1', 'identity:v1', 'contacts:v1', GROUPS_DOC, GHOST_DOC,
  CALENDAR_DOC, NOTION_DOC, MAIL_DOC, MOVE_DOC, CALLS_DOC, 'rooms:v1', 'library:v1', KNOWLEDGE_DOC, APPLICATIONS_DOC,
  CONTRIBUTIONS_DOC, 'city:v1', 'keeper:v1', AGENT_DOC, HOUSE_DOC, INBOX_DOC, CREW_DOC,
  'shares:v1',
  // where and how the vault was opened (access.ts): synced so each device can tell its person about the others
  ACCESS_DOC,
  PASS_DOC,
  'radar:v1',
]);
// ── end of the identifiers reserved for products built on the protocol ─────────────────────────────────────────────

/** What a backup node mirrors: every synced document plus the sealed settings. */
export const BACKUP_DOC_IDS: readonly string[] = Object.freeze([...VAULT_DOCS, SETTINGS_DOC]);

/** What a move to new words carries over: the synced documents (not the move record itself) plus the settings. */
export const MOVE_DOC_IDS: readonly string[] = Object.freeze([...VAULT_DOCS.filter((id) => id !== MOVE_DOC), SETTINGS_DOC]);
