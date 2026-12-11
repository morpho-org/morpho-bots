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
    name: 'blue-liquidation',
    // Load the fork RPC from `.env.test.local` without overriding the exported CI value.
    // Missing credentials stay unset so the fork suite can intentionally skip locally.
    env: loadEnv('test', BOT_DIR, ''),
  },
});
