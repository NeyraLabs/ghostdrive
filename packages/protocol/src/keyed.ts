/**
 * Collections kept as one top-level key per item (`goal:<id>`) instead of one nested map (`goals: { <id>: … }`).
 *
 * Why: Automerge resolves a key that two replicas create at the same time to ONE of the two values. When two devices
 * each create the same empty map before they sync (`d.goals ??= {}` on a new vault, or on the first write after an
 * update), every item written into the losing map is gone after the merge. A top-level key per item merges per item,
 * so concurrent writes on two devices both survive.
 *
 * Older vaults still hold the nested map. Reads merge it in (the top-level key wins), a write that touches an item
 * moves that item to its top-level key, and `upgrade` moves the rest once. The nested map itself is never created
 * again, only read and emptied.
 */

type Bag = Record<string, unknown>;

const isMap = (v: unknown): v is Bag => !!v && typeof v === 'object' && !Array.isArray(v);
/** An item id is data, so only an own entry counts: `toString`/`__proto__` must not resolve through the prototype. */
const own = (o: Bag | undefined, id: string): unknown =>
  (o && Object.prototype.hasOwnProperty.call(o, id) ? o[id] : undefined);
/** A plain deep copy: Automerge refuses to place an object that already lives elsewhere in the document. */
const plain = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

export interface Keyed<T> {
  /** The top-level key prefix, e.g. `goal:`. */
  readonly prefix: string;
  /** Every item by id: the legacy nested map, overlaid with the top-level keys. */
  all(doc: object | null | undefined): Record<string, T>;
  /** One item, for reading. */
  get(doc: object | null | undefined, id: string): T | undefined;
  /** One item for editing in place inside a change: moved from the legacy map to its top-level key first. */
  edit(doc: object, id: string): T | undefined;
  /** Writes (or replaces) an item at its top-level key and drops any legacy copy. */
  put(doc: object, id: string, value: T): void;
  /** Removes an item from both shapes. */
  remove(doc: object, id: string): void;
  /** Moves every legacy item to its top-level key; the legacy map is left empty. Returns how many moved. */
  upgrade(doc: object): number;
}

/**
 * A keyed collection at `prefix` whose older vaults kept it at the nested map `legacy` (a key, or a path of keys for a
 * map nested two deep, e.g. `['connectors', 'mcp']`).
 */
export function keyed<T>(prefix: string, legacy: string | readonly string[], opts: { readonly skip?: readonly string[] } = {}): Keyed<T> {
  const path = typeof legacy === 'string' ? [legacy] : legacy;
  const skip = new Set(opts.skip ?? []);
  const legacyMap = (doc: object | null | undefined): Bag | undefined => {
    let cur: unknown = doc;
    for (const k of path) { if (!isMap(cur)) return undefined; cur = own(cur, k); }
    return isMap(cur) ? cur : undefined;
  };
  const self: Keyed<T> = {
    prefix,
    all(doc) {
      // fromEntries defines `__proto__` as an own entry; assigning it would set the result's prototype and lose the item.
      const out = new Map<string, T>();
      const old = legacyMap(doc);
      if (old) for (const [id, v] of Object.entries(old)) if (v != null && !skip.has(id)) out.set(id, v as T);
      if (doc) for (const [k, v] of Object.entries(doc as Bag)) if (k.startsWith(prefix) && v != null) out.set(k.slice(prefix.length), v as T);
      return Object.fromEntries(out) as Record<string, T>;
    },
    get(doc, id) {
      const top = doc ? (doc as Bag)[prefix + id] : undefined;
      if (top != null) return top as T;
      if (skip.has(id)) return undefined;
      const v = own(legacyMap(doc), id);
      return v == null ? undefined : (v as T);
    },
    edit(doc, id) {
      const d = doc as Bag;
      if (d[prefix + id] != null) return d[prefix + id] as T;
      const old = legacyMap(doc);
      const v = skip.has(id) ? undefined : own(old, id);
      if (v == null) return undefined;
      d[prefix + id] = plain(v);
      delete old![id];
      return d[prefix + id] as T;
    },
    put(doc, id, value) {
      (doc as Bag)[prefix + id] = plain(value);
      const old = legacyMap(doc);
      if (old && !skip.has(id) && Object.prototype.hasOwnProperty.call(old, id)) delete old[id];
    },
    remove(doc, id) {
      delete (doc as Bag)[prefix + id];
      const old = legacyMap(doc);
      if (old && !skip.has(id) && Object.prototype.hasOwnProperty.call(old, id)) delete old[id];
    },
    upgrade(doc) {
      const old = legacyMap(doc);
      if (!old) return 0;
      let n = 0;
      for (const id of Object.keys(old)) {
        if (skip.has(id)) continue;
        const v = old[id];
        if (v != null && (doc as Bag)[prefix + id] == null) { (doc as Bag)[prefix + id] = plain(v); n++; }
        delete old[id];
      }
      return n;
    },
  };
  return self;
}
