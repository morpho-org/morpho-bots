import { BaseError, HttpRequestError, parseEther, TimeoutError } from 'viem'
import { base, mainnet } from 'viem/chains'
import { describe, expect, it } from 'vitest'

import type { Logger, LogLevel } from '../src/logger'

import { createBalanceMonitor } from '../src/balance'
import { LEAK_URL, poisoned, SECRET, wrapped } from '../src/testing'

const ADDRESS = `0x${'ab'.repeat(20)}` as const

const throwingCause = () =>
  Object.defineProperty(poisoned(new BaseError(SECRET)), 'cause', {
    get: () => {
      throw new Error(SECRET)
    }
  })

function captureLogger() {
  const events: { level: LogLevel; event: string; fields?: Record<string, unknown> }[] = []
  const make = (level: LogLevel) => (event: string, fields?: Record<string, unknown>) => {
    events.push({ level, event, fields })
  }
  const logger: Logger = {
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error')
  }
  return { logger, events }
}

describe('createBalanceMonitor', () => {
  it('logs signer.balance at info with a numeric balanceEth', async () => {
    const { logger, events } = captureLogger()
    const monitor = createBalanceMonitor({
      address: ADDRESS,
      read: async () => parseEther('1'),
      logger,
      chain: base,
      everyBlocks: 10n
    })
    await monitor.maybeLog(100n)
    const balance = events.find(e => e.event === 'signer.balance')
    expect(balance?.level).toBe('info')
    expect(balance?.fields?.balanceWei).toBe(parseEther('1'))
    expect(balance?.fields?.balanceEth).toBe(1)
    expect(typeof balance?.fields?.balanceEth).toBe('number')
  })

  it('only reads once within the block cadence, then again past the window', async () => {
    const { logger, events } = captureLogger()
    let reads = 0
    const monitor = createBalanceMonitor({
      address: ADDRESS,
      read: async () => {
        reads += 1
        return parseEther('1')
      },
      logger,
      chain: base,
      everyBlocks: 10n
    })
    await monitor.maybeLog(100n) // first call always logs
    await monitor.maybeLog(105n) // within window → skipped
    expect(reads).toBe(1)
    await monitor.maybeLog(110n) // delta == everyBlocks → logs again
    expect(reads).toBe(2)
    expect(events.filter(e => e.event === 'signer.balance')).toHaveLength(2)
  })

  it.each([
    ['times out', poisoned(new TimeoutError({ body: {}, url: LEAK_URL })), 'rpc_timeout'],
    [
      'fails at the RPC',
      poisoned(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 500 })),
      'rpc_failed'
    ],
    [
      'is throttled',
      wrapped(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 429 })),
      'rpc_throttled'
    ],
    ['throws any other error', poisoned(new Error(SECRET)), 'unknown'],
    ['throws a non-error', `${LEAK_URL} ${SECRET}`, 'unknown'],
    ['throws an RPC error whose cause throws when read', throwingCause(), 'unknown']
  ])(
    'logs signer.balance_failed with a fixed code and no error text when the read %s',
    async (_, thrown, code) => {
      const { logger, events } = captureLogger()
      const monitor = createBalanceMonitor({
        address: ADDRESS,
        read: async () => {
          throw thrown
        },
        logger,
        chain: base,
        everyBlocks: 10n
      })
      await monitor.maybeLog(100n)
      expect(events).toMatchObject([
        { level: 'warn', event: 'signer.balance_failed', fields: { address: ADDRESS, code } }
      ])
      expect(JSON.stringify(events)).not.toContain(SECRET)
      expect(JSON.stringify(events)).not.toContain('rpc.example')
    }
  )

  it("defaults to a minute of the chain's blocks", async () => {
    const logged = async (chain: typeof base | typeof mainnet, at: bigint[]) => {
      const { logger, events } = captureLogger()
      const monitor = createBalanceMonitor({
        address: ADDRESS,
        read: async () => 1n,
        logger,
        chain
      })
      for (const block of at) await monitor.maybeLog(block)
      return events.filter(e => e.event === 'signer.balance').length
    }
    expect(await logged(base, [0n, 299n, 300n])).toBe(2)
    expect(await logged(mainnet, [0n, 4n, 5n])).toBe(2)
    expect(await logged(base, [0n, 299n])).toBe(1)
  })
})
