import fs from 'node:fs'
import { defineConfig } from 'vitest/config'

// Bots with soltag lenses need their own config for the transform and fork env. Other members
// use project defaults; the public mirror omits members it doesn't ship.
const members = [
  'packages/contracts',
  'packages/utils',
  'packages/kit',
  'framework/engine',
  'framework/kernel',
  'framework/validators',
  'framework/controller',
  'framework/tests',
  'tools/ci-scripts',
  'packages/swaps',
  'packages/offers',
  'packages/oxlint-plugin',
  'packages/telemetry',
  'tools/sessions',
  'tools/realtime-app',
  'tools/journal',
  'bots/blue-liquidation',
  'bots/vault-v1-reallocation',
  'bots/vault-v2-reallocation',
  'bots/midnight-liquidation',
  'bots/midnight-crossed-books',
  'bots/monitor',
  'bots/quoter',
  'bots/roller'
].filter(member => fs.existsSync(new URL(`${member}/package.json`, import.meta.url)))

export default defineConfig({
  test: {
    projects: [
      // Workspace-wide invariants that belong to no single member (dependency deduplication).
      { test: { name: 'workspace', root: import.meta.dirname, include: ['test/**/*.test.ts'] } },
      ...members
    ]
  }
})
