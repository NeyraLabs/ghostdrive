import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests run against the workspace sources (same reason as packages/node/vitest.config.ts).
const alias = {
  // the Node-only subpath first: a prefix alias would send it to index.ts
  '@ghostdrive/protocol/node-secret': fileURLToPath(new URL('../protocol/src/nodeSecret.ts', import.meta.url)),
  '@ghostdrive/protocol': fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)),
  '@ghostdrive/swarm': fileURLToPath(new URL('../swarm/src/index.ts', import.meta.url)),
  '@ghostdrive/node': fileURLToPath(new URL('../node/src/index.ts', import.meta.url)),
};

export default defineConfig({
  resolve: { alias },
  // throwaway repositories: never items in the developer's keychain
  test: { include: ['src/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, env: { GHOSTDRIVE_SECRET_STORE: 'file' } },
});
