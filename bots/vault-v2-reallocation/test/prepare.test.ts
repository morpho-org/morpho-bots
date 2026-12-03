import { LEAK_URL, recordLogs, SECRET } from '@repo/kit/testing'
import { describe, expect, it } from 'vitest'

import { createReallocationPreparer } from '../src/prepare'
import { makeMarket, makeVaultData, VAULT } from './helpers'

describe('createReallocationPreparer', () => {
  it('logs a reverted simulation without its reason', async () => {
    const { lines, logger } = recordLogs()
    const market = makeMarket({ utilization: 0n, vaultAssets: 1n })

    const outcome = await createReallocationPreparer({
      encode: () => '0x01',
      simulate: async () => ({ status: 'revert', reason: `${LEAK_URL} ${SECRET}` }),
      dryRun: false,
      logger
    })({
      id: 'request',
      key: VAULT,
      task: 'reallocate',
      seq: 0,
      version: 'v',
      input: {
        reading: { ...makeVaultData([market]), block: 1 },
        reallocation: {
          deallocations: [],
          allocations: [{ marketId: market.id, marketParams: market.params, assets: 1n }]
        }
      }
    })

    expect(outcome).toStrictEqual({ ok: false, reason: 'reverted', backoff: false })
    const logged = JSON.stringify(lines, (_key, value: unknown) =>
      typeof value === 'bigint' ? `${value}` : value
    )
    expect(lines.filter(({ event }) => event === 'reallocation.sim_revert').length).toBe(1)
    expect(logged).not.toContain(SECRET)
    expect(logged).not.toContain('rpc.example')
  })
})
