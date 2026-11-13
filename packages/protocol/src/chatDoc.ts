/**
 * Chat threads and projects (`chat:v1`), one top-level key each (keyed.ts): the node writes an agent's
 * thread while a device writes its own, and two `threads` maps created on both sides before a sync kept only one.
 */
import { keyed } from './keyed.js';

export const CHAT_THREADS = keyed<unknown>('thread:', 'threads');
export const CHAT_PROJECTS = keyed<unknown>('project:', 'projects');
