import { describe, expect, it } from 'vitest';
import { PRODUCT_ENTRY, isMissingProductEntry, loadProductEntry } from '../entryLoader.js';
import { markProductLoaded } from '../extensions.js';

const notFound = (file: string, from: string): Error =>
  Object.assign(new Error(`Cannot find module '${file}' imported from ${from}`), { code: 'ERR_MODULE_NOT_FOUND' });

describe('the guarded load of the product entry', () => {
  it('loads the entry when it is there', async () => {
    const asked: string[] = [];
    expect(await loadProductEntry({ importer: async (s) => { asked.push(s); return {}; } })).toBe(true);
    expect(asked).toEqual([PRODUCT_ENTRY]);
  });

  it('runs with the core only when the entry is missing, and ignores only that', async () => {
    expect(await loadProductEntry({ importer: async () => { throw notFound('/app/dist/product.js', '/app/dist/entryLoader.js'); } })).toBe(false);
    // a CommonJS loader names the specifier as written
    const cjs = Object.assign(new Error(`Cannot find module '${PRODUCT_ENTRY}'\nRequire stack:\n- /app/x.cjs`), { code: 'MODULE_NOT_FOUND' });
    expect(await loadProductEntry({ importer: async () => { throw cjs; } })).toBe(false);
  });

  it('rethrows every other error, including a file the entry itself cannot find', async () => {
    const inner = notFound('/app/dist/extra.js', '/app/dist/product.js');
    await expect(loadProductEntry({ importer: async () => { throw inner; } })).rejects.toBe(inner);
    // a missing file the entry imports that is itself named product.js, but not beside the loader, is not the entry
    const innerProduct = notFound('/app/dist/lib/product.js', '/app/dist/product.js');
    await expect(loadProductEntry({ importer: async () => { throw innerProduct; } })).rejects.toBe(innerProduct);
    const depProduct = notFound('/app/node_modules/foo/product.js', '/app/dist/product.js');
    expect(isMissingProductEntry(depProduct, PRODUCT_ENTRY)).toBe(false);
    const cjsInner = Object.assign(new Error("Cannot find module '/app/dist/lib/product.js'\nRequire stack:\n- /app/dist/product.cjs"), { code: 'MODULE_NOT_FOUND' });
    expect(isMissingProductEntry(cjsInner, PRODUCT_ENTRY)).toBe(false);
    const dep = notFound('/app/node_modules/commander/index.js', '/app/dist/other.js');
    await expect(loadProductEntry({ importer: async () => { throw dep; } })).rejects.toBe(dep);
    const boom = new SyntaxError('Unexpected token');
    await expect(loadProductEntry({ importer: async () => { throw boom; } })).rejects.toBe(boom);
    expect(isMissingProductEntry('product', PRODUCT_ENTRY)).toBe(false);
    expect(isMissingProductEntry(Object.assign(new Error('Cannot find module \'/a/product.js\''), { code: 'EACCES' }), PRODUCT_ENTRY)).toBe(false);
  });

  it('does not import again once the entry has run (the bundle imports it statically)', async () => {
    markProductLoaded();
    let called = false;
    expect(await loadProductEntry({ importer: async () => { called = true; return {}; } })).toBe(true);
    expect(called).toBe(false);
  });
});
