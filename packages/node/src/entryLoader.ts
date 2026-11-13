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
  const named = /Cannot find (?:module|package) '([^']+)'/.exec(err.message)?.[1];
  if (!named) return false;
  // Node names the resolved file ("/dist/product.js"), a CommonJS loader the specifier as written; a file the product
  // entry imports and cannot find has another name and is not ours to ignore
  return named === spec || /(?:^|[\\/])product\.[jt]s$/.test(named);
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
