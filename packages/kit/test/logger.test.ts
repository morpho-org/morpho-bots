import { readDeploylessBatchLens } from '@repo/utils';
import { HttpRequestError, zeroAddress } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '../src/logger';

import { base } from '../src/chains';
import { createDeploylessClient } from '../src/client';
import { withLogging } from '../src/index';
import { createLogger } from '../src/logger';
import { rpcEndpoints } from '../src/rpc-endpoint';
import { LEAK_URL, poisoned, SECRET } from '../src/testing';

/** `07-21 16:42:35` — the UTC stamp every stderr line must carry. */
const TIME_SHAPE = /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** Parses a captured stderr line, asserts its `time` stamp, and returns the rest for `toEqual`. */
function parseLine(raw: unknown) {
  const { time, ...rest } = JSON.parse(String(raw)) as Record<string, unknown>;
  expect(time).toMatch(TIME_SHAPE);
  return rest;
}

describe('createLogger', () => {
  // Restore console spies even when an assertion throws first, so a failure in one test
  // cannot leak its captured calls into the next.
  afterEach(() => vi.restoreAllMocks());

  it('drops lines below the configured minimum level', () => {
    const logger: Logger = createLogger('warn');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    logger.debug('rindexer.lag');
    logger.info('block.new');
    logger.warn('rindexer.lag');
    logger.error('tick.error');

    expect(err).toHaveBeenCalledTimes(2); // warn + error → stderr
    expect(log).not.toHaveBeenCalled(); // stdout stays reserved for program output
  });

  it('routes every level to stderr', () => {
    const logger = createLogger('debug');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    logger.debug('a');
    logger.info('b');
    logger.warn('c');
    logger.error('d');

    expect(err).toHaveBeenCalledTimes(4);
    expect(log).not.toHaveBeenCalled();
  });

  it('stamps the current utc time onto every line', () => {
    const logger = createLogger('debug');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const fmt = (date: Date) =>
      `${date.toISOString().slice(5, 10)} ${date.toISOString().slice(11, 19)}`;
    const before = new Date();
    logger.info('block.new');
    const after = new Date();

    const { time } = JSON.parse(String(err.mock.calls[0]?.[0])) as Record<string, unknown>;
    // Second-resolution stamp taken between the fences — it must equal one of them.
    expect([fmt(before), fmt(after)]).toContain(String(time));
  });

  it('serializes bigint fields as decimal strings', () => {
    const logger = createLogger('debug');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    logger.info('tx.sent', { nonce: 7n, maxFeePerGasWei: 300_000_000_000n });

    expect(parseLine(err.mock.calls[0]?.[0])).toEqual({
      level: 'info',
      event: 'tx.sent',
      nonce: '7',
      maxFeePerGasWei: '300000000000',
    });
  });

  it('recurses into nested bigint fields', () => {
    const logger = createLogger('debug');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    logger.info('tx.bumped', { tx: { nonce: 7n }, attempts: [1n, 2n] });

    expect(parseLine(err.mock.calls[0]?.[0])).toEqual({
      level: 'info',
      event: 'tx.bumped',
      tx: { nonce: '7' },
      attempts: ['1', '2'],
    });
  });

  it('stamps bound context onto every line', () => {
    const logger = createLogger('debug', { context: { bot: 'blue-liquidation', chainId: 8453 } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    logger.info('block.new', { height: 42n });
    logger.warn('state.reset');

    const first = parseLine(err.mock.calls[0]?.[0]);
    const second = parseLine(err.mock.calls[1]?.[0]);
    expect(first).toEqual({
      level: 'info',
      event: 'block.new',
      bot: 'blue-liquidation',
      chainId: 8453,
      height: '42',
    });
    // Context is present even when the call passes no fields of its own.
    expect(second).toEqual({
      level: 'warn',
      event: 'state.reset',
      bot: 'blue-liquidation',
      chainId: 8453,
    });
  });
});

describe('createLogger BetterStack opt-in contract', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stays fully silent when BOTH env vars are unset', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createLogger('info', { env: {} });
    // Both unset is the opt-out: no warning line at construction.
    expect(err).not.toHaveBeenCalled();
  });

  it('token-only fails loud (names the missing host)', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createLogger('info', { env: { BETTERSTACK_SOURCE_TOKEN: 'tok' } });

    expect(err).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(err.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line.level).toBe('error');
    expect(line.event).toBe('logship.misconfigured');
    expect(line.detail).toContain('BETTERSTACK_INGESTING_HOST');
  });

  it('host-only fails loud (names the missing token)', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createLogger('info', { env: { BETTERSTACK_INGESTING_HOST: 's1.betterstackdata.com' } });

    expect(err).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(err.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line.event).toBe('logship.misconfigured');
    expect(line.detail).toContain('BETTERSTACK_SOURCE_TOKEN');
  });

  it('treats blank/whitespace as unset — a blank token with a host still fails loud', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Blank/whitespace does not count as set: this is token-unset + host-set → partial config.
    createLogger('info', {
      env: { BETTERSTACK_SOURCE_TOKEN: '  ', BETTERSTACK_INGESTING_HOST: 'h' },
    });
    expect(err).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(err.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(line.detail).toContain('BETTERSTACK_SOURCE_TOKEN');
  });

  it('accepts a nonblank malformed paired host without synchronous validation', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() =>
      createLogger('info', {
        env: {
          BETTERSTACK_SOURCE_TOKEN: 'tok',
          BETTERSTACK_INGESTING_HOST: 'not a valid host',
        },
      }),
    ).not.toThrow();
    expect(
      err.mock.calls
        .map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
        .some((line) => line.event === 'logship.misconfigured'),
    ).toBe(false);
  });
});

describe('createLogger BetterStack path', () => {
  afterEach(() => vi.restoreAllMocks());

  it('performs zero network activity when the env vars are unset', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.reject(new Error('network must not be touched')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const logger = createLogger('debug', { env: {} });
    logger.info('tx.sent', { nonce: 1n });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('performs zero network activity under partial (token-only) config', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 202 }));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const logger = createLogger('debug', { env: { BETTERSTACK_SOURCE_TOKEN: 'tok' } });
      logger.info('tx.sent', { nonce: 1n });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes nested bigints without throwing when BetterStack is enabled (HTTP mocked)', () => {
    // Mock the HTTP layer so no real request can escape even if a batch were to flush.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const logger = createLogger('debug', {
      env: {
        BETTERSTACK_SOURCE_TOKEN: 'tok',
        BETTERSTACK_INGESTING_HOST: 's1.betterstackdata.com',
      },
    });

    // The BetterStack transport builds its payload via JSON.stringify synchronously inside
    // shipToLogger — a raw bigint there throws and is routed to onError as a `logship.error` line.
    // With flattening in place this must not happen.
    expect(() => logger.info('tx.bumped', { tx: { nonce: 7n }, attempts: [1n, 2n] })).not.toThrow();

    const lines = err.mock.calls.map(
      (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
    );
    // No serialization failure reached the BetterStack transport's onError.
    expect(lines.some((line) => line.event === 'logship.error')).toBe(false);
    // The one structured line carries the bigints as decimal strings (correct string form).
    const { time, ...structured } = lines.find((line) => line.event === 'tx.bumped') ?? {};
    expect(time).toMatch(TIME_SHAPE);
    expect(structured).toEqual({
      level: 'info',
      event: 'tx.bumped',
      tx: { nonce: '7' },
      attempts: ['1', '2'],
    });
    fetchSpy.mockClear();
  });

  it('ships a line to BetterStack within a second of logging it', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const logger = createLogger('info', {
        env: { BETTERSTACK_SOURCE_TOKEN: 'tok', BETTERSTACK_INGESTING_HOST: 's1.example.com' },
      });
      logger.info('live.flow');
      await vi.advanceTimersByTimeAsync(900);
      expect(fetchSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ships live lines to BetterStack only, and operator lines to both', async () => {
    vi.useFakeTimers();
    try {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response(null, { status: 202 })));
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const logger = createLogger('info', {
        env: { BETTERSTACK_SOURCE_TOKEN: 'tok', BETTERSTACK_INGESTING_HOST: 's1.example.com' },
      });

      logger.info('live.flow');
      expect(err).not.toHaveBeenCalled();
      logger.info('tick.end');
      expect(err).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);

      const shipped = JSON.stringify(fetchSpy.mock.calls);
      expect(shipped).toContain('live.flow');
      expect(shipped).toContain('tick.end');
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes live lines nowhere when shipping is off', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = createLogger('info', { env: {} });

    logger.info('live.flow');
    expect(err).not.toHaveBeenCalled();
    logger.info('tick.end');
    expect(err).toHaveBeenCalledTimes(1);
  });
});

describe('createLogger BetterStack shipping failures', () => {
  const leaky = (Base: new (message: string) => Error) => {
    const name = `${LEAK_URL}${SECRET}`;
    const Leaky = { [name]: class extends Base {} }[name];
    const error = new Leaky(`${LEAK_URL} rejected ${SECRET}`);
    error.name = `${LEAK_URL}${SECRET}`;
    return error;
  };

  const refuse = (status: number) => () =>
    Promise.resolve(
      new Response(`${LEAK_URL} ${SECRET}`, { status, statusText: `${LEAK_URL} ${SECRET}` }),
    );

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [
      'the request fails before a response',
      () => Promise.reject(leaky(TypeError)),
      { code: 'request_failed' },
    ],
    ['the request throws anything else', () => Promise.reject(leaky(Error)), { code: 'unknown' }],
    ['the endpoint refuses the batch', refuse(500), { code: 'http_error', http_status: 500 }],
    ['the endpoint rate-limits the batch', refuse(429), { code: 'rate_limited' }],
  ])('logs a fixed code and no error text when %s', async (_, respond, failure) => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(respond);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = createLogger('info', {
      env: { BETTERSTACK_SOURCE_TOKEN: 'tok', BETTERSTACK_INGESTING_HOST: 's1.example.com' },
    });

    logger.info('live.flow');
    await vi.advanceTimersByTimeAsync(10_000);

    const failures = err.mock.calls
      .map((call) => parseLine(call[0]))
      .filter((line) => line.event === 'logship.error');
    expect(failures).toContainEqual(expect.objectContaining(failure));
    expect(JSON.stringify(failures)).not.toContain(SECRET);
    expect(JSON.stringify(failures)).not.toContain('rpc.example');
  });

  it('logs a fixed code and none of the entry when a line is too large to ship', () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(refuse(202));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = createLogger('info', {
      env: { BETTERSTACK_SOURCE_TOKEN: 'tok', BETTERSTACK_INGESTING_HOST: 's1.example.com' },
    });

    logger.info('live.flow', { blob: `${LEAK_URL} ${SECRET}`.repeat(40_000) });

    const failures = err.mock.calls
      .map((call) => parseLine(call[0]))
      .filter((line) => line.event === 'logship.error');
    expect(failures).toMatchObject([{ code: 'oversize' }]);
    expect(JSON.stringify(failures)).not.toContain(SECRET);
    expect(JSON.stringify(failures)).not.toContain('rpc.example');
  });
});

describe('createLogger viem-dlc wide events', () => {
  const FALLBACK_URL = `https://fallback.example/v3/${SECRET}`;
  const RESPONSE = 'response-body-canary';
  const PRICE_OF = [
    {
      type: 'function',
      name: 'priceOf',
      stateMutability: 'view',
      inputs: [{ name: 'oracle', type: 'address' }],
      outputs: [{ type: 'uint256' }],
    },
  ] as const;

  afterEach(() => vi.restoreAllMocks());

  it.each([
    [
      'answers with an error status',
      () => Promise.resolve(new Response(RESPONSE, { status: 500 })),
    ],
    [
      'throws a poisoned HttpRequestError',
      () =>
        Promise.reject(
          poisoned(
            new HttpRequestError({ url: LEAK_URL, body: {}, details: RESPONSE, status: 500 }),
          ),
        ),
    ],
  ])(
    'logs a failed lens read as a fixed code and no error text when each endpoint %s',
    async (_, respond) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(respond);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const logger = createLogger('info', { env: {} });
      const client = createDeploylessClient({
        chain: base,
        endpoints: rpcEndpoints(base, LEAK_URL, FALLBACK_URL),
        env: {},
      });

      const read = withLogging(
        () =>
          readDeploylessBatchLens({
            client,
            parameters: {
              abi: PRICE_OF,
              address: zeroAddress,
              factory: zeroAddress,
              factoryData: '0x',
              functionName: 'priceOf',
              args: [zeroAddress],
            },
            key: (oracle) => oracle,
            value: (_oracle, price) => price,
          }),
        { logger: logger.layer, lens: 'prices' },
      );
      await expect(read).rejects.toThrow();

      const output = err.mock.calls.map((call) => String(call[0])).join('\n');
      for (const leak of [SECRET, RESPONSE, 'rpc.example', 'fallback.example']) {
        expect(output).not.toContain(leak);
      }
      expect(output).toContain('rpc_failed');
    },
  );
});
