import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests run against the workspace sources, like the root suite does. Resolving through each package's built
// `dist/` made the suite fail whenever the build was older than the source (four false failures once).
const alias = {
  // the Node-only subpath first: a prefix alias would send it to index.ts
  '@ghostdrive/protocol/node-secret': fileURLToPath(new URL('../protocol/src/nodeSecret.ts', import.meta.url)),
  '@ghostdrive/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
  '@ghostdrive/swarm': fileURLToPath(new URL('../swarm/src/index.ts', import.meta.url)),
};

export default defineConfig({
  resolve: { alias },
  // Throwaway repositories keep their node key unsealed: no test writes items into the developer's keychain
// (secretStore.test.ts switches stores itself).
  test: { include: ['src/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, env: { GHOSTDRIVE_SECRET_STORE: 'file' } },
});
