/**
 * Chat threads and projects (`chat:v1`), one top-level key each (keyed.ts): the node writes an agent's
 * thread while a device writes its own, and two `threads` maps created on both sides before a sync kept only one.
 * Frozen: the prefixes are wire layout, and a caller respelling `CHAT_THREADS.prefix` would build project keys for
 * threads (the collection itself reads by its own prefix, so the property would lie about where items live).
 */
import { keyed } from './keyed.js';

export const CHAT_THREADS = Object.freeze(keyed<unknown>('thread:', 'threads'));
export const CHAT_PROJECTS = Object.freeze(keyed<unknown>('project:', 'projects'));
