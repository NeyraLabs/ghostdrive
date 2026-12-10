/**
 * Loads the optional extension entry (compiled to product.js) next to the CLI when it is there. A tree without it
 * runs with the core commands only; every other failure, including a missing file inside the product entry, is
 * rethrown. The specifier is built at run time so that neither the compiler nor a bundler resolves it: the single-file
 * bundles import the entry statically instead and then have nothing to load.
 */
import { isProductLoaded } from './extensions.js';

export const PRODUCT_ENTRY = ['./product', 'js'].join('.');

/** Is `err` Node saying that `spec` itself (not something it imports) is not there? */
export function isMissingProductEntry(err: unknown, spec: string): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false;
  const m = /Cannot find (?:module|package) '([^']+)'(?: imported from ([^\n]+)|\nRequire stack:\n- ([^\n]+))?/.exec(err.message);
  if (!m) return false;
  const named = m[1]!;
  const importer = m[2] ?? m[3];
  if (named === spec) return true;
  // Node names the resolved file ("/dist/product.js"), a CommonJS loader the specifier as written. The entry sits
  // beside this loader, so a missing product.js anywhere else (a file the entry itself imports, say lib/product.js)
  // is not ours to ignore: when the error names the importer, only its sibling counts.
  if (!/(?:^|[\\/])product\.[jt]s$/.test(named)) return false;
  if (!importer) return true;
  const dirOf = (path: string): string => {
    const s = path.trim().replace(/^file:\/\//, '').replace(/\\/g, '/');
    const i = s.lastIndexOf('/');
    return i < 0 ? '' : s.slice(0, i);
  };
  return dirOf(named) === dirOf(importer);
}

export interface ProductLoaderOptions {
  /** The dynamic import; tests pass their own. */
  readonly importer?: (spec: string) => Promise<unknown>;
}

/** Imports the product entry unless it is already loaded; ignores only "not found" for that exact specifier. */
export async function loadProductEntry(opts: ProductLoaderOptions = {}): Promise<boolean> {
  if (isProductLoaded()) return true;
  const spec = PRODUCT_ENTRY;
  const importer = opts.importer ?? ((s: string) => import(s));
  try {
    await importer(spec);
    return true;
  } catch (err) {
    if (isMissingProductEntry(err, spec)) return false;
    throw err;
  }
}
