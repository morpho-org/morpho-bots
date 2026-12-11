import { fileURLToPath } from 'node:url';
import soltag from 'soltag/vite';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const BOT_DIR = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  plugins: [soltag({ solc: { optimizer: { enabled: true, runs: 200 } } })],
  test: {
    name: 'quoter',
    include: ['test/**/*.test.ts'],
    // These cases spawn the real CLI through tsx. Allow for cold starts under parallel CPU
    // contention without reducing test parallelism.
    testTimeout: 30_000,
    // The e2e suite forks Base and reads RPC_URL_8453; see the liquidation bots' configs for why
    // loadEnv is safe when the file is absent.
    env: {
      QUOTER_BOT_BUILD_REVISION: 'abcdef0123456789',
      QUOTER_BOT_BUILD_IMAGE_TAG: 'test-deployment',
      ...loadEnv('test', BOT_DIR, ''),
    },
  },
});
