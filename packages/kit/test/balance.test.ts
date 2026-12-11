import { BaseError, HttpRequestError, parseEther, TimeoutError } from 'viem';
import { base, mainnet } from 'viem/chains';
import { describe, expect, it } from 'vitest';

import type { Logger, LogLevel } from '../src/logger';

import { createBalanceMonitor } from '../src/balance';
import { LEAK_URL, leaves, poisoned, SECRET, wrapped } from '../src/testing';

const ADDRESS = `0x${'ab'.repeat(20)}` as const;

const throwingCause = () =>
  Object.defineProperty(poisoned(new BaseError(SECRET)), 'cause', {
    get: () => {
      throw new Error(SECRET);
    },
  });

function captureLogger() {
  const events: { level: LogLevel; event: string; fields?: Record<string, unknown> }[] = [];
  const make = (level: LogLevel) => (event: string, fields?: Record<string, unknown>) => {
    events.push({ level, event, fields });
  };
  const logger: Logger = {
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
  };
  return { logger, events };
}

describe('createBalanceMonitor', () => {
  it('reports the balance it read, for the signer it reads', async () => {
    const { logger, events } = captureLogger();
    const monitor = createBalanceMonitor({
      address: ADDRESS,
      read: async () => parseEther('1'),
      logger,
      chain: base,
      everyBlocks: 10n,
    });
    await monitor.maybeLog(100n);
    expect(events).toMatchObject([
      {
        level: 'info',
        event: 'signer.balance',
        fields: { address: ADDRESS, balanceWei: parseEther('1'), balanceEth: 1 },
      },
    ]);
  });

  it('only reads once within the block cadence, then again past the window', async () => {
    const { logger, events } = captureLogger();
    let reads = 0;
    const monitor = createBalanceMonitor({
      address: ADDRESS,
      read: async () => {
        reads += 1;
        return parseEther('1');
      },
      logger,
      chain: base,
      everyBlocks: 10n,
    });
    await monitor.maybeLog(100n); // first call always logs
    await monitor.maybeLog(105n); // within window → skipped
    expect(reads).toBe(1);
    await monitor.maybeLog(110n); // delta == everyBlocks → logs again
    expect(reads).toBe(2);
    expect(events).toHaveLength(2);
  });

  it.each([
    ['times out', poisoned(new TimeoutError({ body: {}, url: LEAK_URL })), 'rpc_timeout'],
    [
      'fails at the RPC',
      poisoned(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 500 })),
      'rpc_failed',
    ],
    [
      'is throttled',
      wrapped(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 429 })),
      'rpc_throttled',
    ],
    ['throws any other error', poisoned(new Error(SECRET)), 'unknown'],
    ['throws a non-error', `${LEAK_URL} ${SECRET}`, 'unknown'],
    ['throws an RPC error whose cause throws when read', throwingCause(), 'unknown'],
  ])('reports a fixed code and no error text when the read %s', async (_, thrown, code) => {
    const { logger, events } = captureLogger();
    const monitor = createBalanceMonitor({
      address: ADDRESS,
      read: async () => {
        throw thrown;
      },
      logger,
      chain: base,
      everyBlocks: 10n,
    });
    await monitor.maybeLog(100n);
    expect(events).toHaveLength(1);
    expect(leaves(events)).toEqual(expect.arrayContaining(['warn', ADDRESS, code]));
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain('rpc.example');
  });

  it("defaults to a minute of the chain's blocks", async () => {
    const reads = async (chain: typeof base | typeof mainnet, at: bigint[]) => {
      let count = 0;
      const monitor = createBalanceMonitor({
        address: ADDRESS,
        read: async () => {
          count += 1;
          return 1n;
        },
        logger: captureLogger().logger,
        chain,
      });
      for (const block of at) await monitor.maybeLog(block);
      return count;
    };
    expect(await reads(base, [0n, 299n, 300n])).toBe(2);
    expect(await reads(mainnet, [0n, 4n, 5n])).toBe(2);
    expect(await reads(base, [0n, 299n])).toBe(1);
  });
});
