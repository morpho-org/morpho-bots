import soltag from 'soltag/vite';
import { defineConfig } from 'vitest/config';

// Soltag compiles lens templates before runtime. Keep the optimizer on: this lens otherwise
// hits Solidity's stack limit.
export default defineConfig({
  plugins: [soltag({ solc: { optimizer: { enabled: true, runs: 200 } } })],
  test: {
    name: 'vault-v2-reallocation',
  },
});
