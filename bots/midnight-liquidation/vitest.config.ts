import { fileURLToPath } from 'node:url';
import soltag from 'soltag/vite';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const BOT_DIR = fileURLToPath(new URL('.', import.meta.url));

// Soltag compiles lens templates before runtime. Keep the optimizer on: this lens otherwise
// hits Solidity's stack limit.
export default defineConfig({
  plugins: [soltag({ solc: { optimizer: { enabled: true, runs: 200 } } })],
  test: {
    name: 'midnight-liquidation',
    // vitest does not load .env files itself. The fork suite reads RPC_URL_8453 from
    // .env.test.local and skips when it is unset. `loadEnv` with an empty prefix passes an
    // already-exported value straight through, so CI's secret survives.
    env: loadEnv('test', BOT_DIR, ''),
  },
});
