import type { AddressInfo } from 'node:net';
import type { Address, Hex } from 'viem';

import { setterRatifierAbi } from '@morpho-org/midnight-sdk';
import { blueAbi } from '@morpho-org/morpho-sdk/abis';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { BlueBuyCallbackFactoryAbi } from '@repo/contracts';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { bytesToHex, hexToBytes, keccak256, zeroHash } from 'viem';
import { base, mainnet } from 'viem/chains';
import { describe, expect, test, vi } from 'vitest';

import type { SupportedChainId } from '../../../src/config/supported-chains.utils';

import {
  SafeProviderError,
  ProviderReadError,
  ProviderResponseError,
  OfferGroupsReadError,
} from '../../../src/errors';
import { requestJson } from '../../../src/infrastructure/provider/http-json.utils';
import { executeProviderRead } from '../../../src/infrastructure/provider/provider-read.utils';
import { ViemSetupStateService } from '../../../src/infrastructure/setup-state/viem-setup-state.service';

// Provider retries back off for real seconds; the retry tests assert attempts, not wall time.
vi.mock('@repo/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/utils')>()),
  delay: async () => undefined,
}));

// bun's `Bun.serve` accepted a Web-standard fetch handler and exposed `.port`/`.stop()`. These tests
// only need a throwaway loopback server, so this keeps that shape over node:http.
const startFixtureServer = async (
  handler: () => Response | Promise<Response>,
): Promise<{ port: number; stop: () => Promise<void> }> => {
  // Node's request listener is void-returning; consume the promise here so a handler failure cannot
  // escape as an unhandled rejection.
  const server = createServer((_incoming, outgoing): void => {
    void (async () => {
      const response = await handler();
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    })().catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
};

const maker: Address = '0x1111111111111111111111111111111111111111';
const midnight: Address = '0x2222222222222222222222222222222222222222';
const loanAsset: Address = '0x3333333333333333333333333333333333333333';
const ratifier: Address = '0xd6e70365C8E8DDa9a4ca662C07bbE663b017755E';
const setterRatifier: Address = '0x800B5F12A61B8198a5a6EfD794Cac6699B294d63';
const marketId: Hex = `0x${'55'.repeat(32)}`;
const referenceMarketId: Hex = `0x${'88'.repeat(32)}`;
const loanCollateralOracle: Address = '0x4444444444444444444444444444444444444444';
const knownGroup: Hex = `0x${'66'.repeat(32)}`;
const unknownGroup: Hex = `0x${'77'.repeat(32)}`;

/** Fills the cap, consumption and fee fields the strict offer-group reader requires, when absent. */
const withGroupFields = (response: unknown) => {
  const page = response as { data?: unknown };
  if (typeof response !== 'object' || response === null || !Array.isArray(page.data))
    return response;
  return {
    ...page,
    data: page.data.map((group: Record<string, unknown>) =>
      typeof group !== 'object' || group === null || !Array.isArray(group.offers)
        ? group
        : {
            consumed: '0',
            max_assets: '0',
            max_units: '1000',
            ...group,
            offers: group.offers.map((offer: Record<string, unknown>) => ({
              continuous_fee_cap: '0',
              market: { maturity: 2_000 },
              ...offer,
            })),
          },
    ),
  };
};
const removedMarketId: Hex = `0x${'ab'.repeat(32)}`;
const authoritativeRatifierRuntime = (
  await readFile(new URL('../../fixtures/ecrecover-ratifier-base.hex', import.meta.url), 'utf8')
).trim() as Hex;
const authoritativeRatifierRuntimeHash =
  '0xcce1e0dd38ae831e81a9270627af2c24c208409ec03d5654a28a33ead53b1ac1';
const authoritativeSetterRatifierRuntime = (
  await readFile(new URL('../../fixtures/setter-ratifier-base.hex', import.meta.url), 'utf8')
).trim() as Hex;
const callbackFixture = async (name: string) =>
  (await readFile(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8')).trim() as Hex;
/** Created by each chain's registry factory on a fork, for owner `maker`. */
const baseCallbackRuntime = await callbackFixture('blue-buy-callback-base.hex');
const ethereumCallbackRuntime = await callbackFixture('blue-buy-callback-ethereum.hex');
const delegateAddress: Address = '0x9999999999999999999999999999999999999999';
const flipByte = (code: Hex, offset: number) => {
  const bytes = hexToBytes(code);
  bytes[offset] = (bytes[offset] ?? 0) ^ 0xff;
  return bytesToHex(bytes);
};
const replaceLast = (code: Hex, word: string, replacement: string) => {
  const index = code.lastIndexOf(word);
  return `${code.slice(0, index)}${replacement}${code.slice(index + word.length)}` as Hex;
};

/** Base's 200ms blocks: five share each second's timestamp. */
const REFERENCE_BLOCKS_PER_SECOND = 5n;

const createState = (
  responses: Record<string, unknown>,
  overrides: {
    code?: Hex;
    ratifierMidnight?: Address;
    rootCanceled?: unknown;
    rootRatified?: unknown;
    rejectRatifierReads?: boolean;
    missingReferenceMarket?: boolean;
    referenceLoanAsset?: Address;
    requestLimit?: number;
    requestTimeoutMs?: number;
    onRequest?: (url: string, timeoutMs: number | undefined) => unknown;
    marketIds?: readonly Hex[];
    v0OfferGroupIds?: readonly Hex[];
    readOnly?: boolean;
    persistedGroupIds?: readonly Hex[];
    withdrawnGroupIds?: readonly Hex[];
    readOwnedGroupIds?: () => Promise<readonly Hex[]>;
    bootstrapGroupIds?: readonly Hex[];
    ladderSellGroupIds?: readonly Hex[];
    referenceLookbackSeconds?: bigint;
    withdrawnReferenceMarket?: boolean;
    lossFactor?: unknown;
    market?: Record<string, unknown>;
    debt?: unknown;
    collateral?: unknown;
    oracleCode?: Hex;
    canIncreaseDebt?: unknown;
    chainId?: SupportedChainId;
    midnight?: Address;
    callbackRegistered?: unknown;
    callbackMarket?: unknown;
  } = {},
) => {
  const calls: string[] = [];
  const chainReadCalls: Record<string, unknown>[] = [];
  const requestBudgets: (number | undefined)[] = [];
  const referenceAbis: unknown[] = [];
  const fixedReads: Record<string, unknown> = {
    debt: overrides.debt ?? 0n,
    collateral: overrides.collateral ?? 0n,
    canIncreaseDebt: overrides.canIncreaseDebt ?? true,
    isBlueBuyCallback: overrides.callbackRegistered ?? true,
    market: overrides.callbackMarket ?? [5_000_000n, 4_000_000_000_000n, 1_000_000n, 0n, 900n, 0n],
  };
  const chain = {
    getChainId: async () => 8453,
    getCode: async ({ address }: { address: Address }) =>
      address === loanCollateralOracle
        ? overrides.oracleCode
        : (overrides.code ?? authoritativeRatifierRuntime),
    getBalance: async () => 10n,
    getBlock: async () => ({ number: 100n, timestamp: 1_000n }),
    readContract: async (parameters: Record<string, unknown>) => {
      chainReadCalls.push(parameters);
      const { functionName } = parameters;
      if (functionName === 'allowance') return 100n;
      if (functionName === 'isAuthorized') return true;
      if (functionName === 'MIDNIGHT') {
        if (overrides.rejectRatifierReads) throw new Error('undeployed ratifier');
        return overrides.ratifierMidnight ?? midnight;
      }
      if (functionName === 'isRootCanceled') {
        if (overrides.rejectRatifierReads) throw new Error('undeployed ratifier');
        return overrides.rootCanceled ?? false;
      }
      if (functionName === 'isRootRatified') {
        if (overrides.rejectRatifierReads) throw new Error('undeployed ratifier');
        return overrides.rootRatified ?? false;
      }
      if (functionName === 'toMarket') {
        return {
          chainId: 8453n,
          midnight,
          loanToken: loanAsset,
          collateralParams: [],
          maturity: 2_000n,
          rcfThreshold: 0n,
          enterGate: maker,
          liquidatorGate: maker,
          ...overrides.market,
        };
      }
      if (functionName === 'tickSpacing') return 4;
      if (functionName === 'lossFactor') return overrides.lossFactor ?? 0n;
      const fixedRead = fixedReads[String(functionName)];
      if (fixedRead !== undefined) return fixedRead;
      throw new Error(`unexpected ${String(functionName)}`);
    },
  };
  const reference = {
    getChainId: async () => base.id,
    getBlock: async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => {
      calls.push(blockTag ?? String(blockNumber));
      return blockTag === 'latest'
        ? { number: 100n, timestamp: 1_000n }
        : {
            number: blockNumber ?? null,
            timestamp: 1_000n - (100n - (blockNumber ?? 0n)) / REFERENCE_BLOCKS_PER_SECOND,
          };
    },
    readContract: async (parameters: Record<string, unknown>) => {
      const { functionName, args, blockNumber } = parameters;
      referenceAbis.push(parameters.abi);
      calls.push(
        `${String(functionName)}:${String((args as unknown[])[0])}:${String(blockNumber)}`,
      );
      if (functionName === 'idToMarketParams') {
        return [
          overrides.missingReferenceMarket
            ? '0x0000000000000000000000000000000000000000'
            : (overrides.referenceLoanAsset ?? loanAsset),
          maker,
          midnight,
          ratifier,
          860_000_000_000_000_000n,
        ];
      }
      if (functionName === 'market') {
        const drained = overrides.withdrawnReferenceMarket === true && blockNumber === 100n;
        return [
          1_000n,
          overrides.missingReferenceMarket || drained ? 0n : 1_000n,
          500n,
          500n,
          overrides.missingReferenceMarket ? 0n : 900n,
          0n,
        ];
      }
      throw new Error(`unexpected reference function ${String(functionName)}`);
    },
  };
  const request = async (url: string, _provider: unknown, timeoutMs?: number) => {
    calls.push(url);
    requestBudgets.push(timeoutMs);
    if (overrides.requestLimit !== undefined && calls.length > overrides.requestLimit) {
      throw new Error('test request limit reached');
    }
    if (overrides.onRequest) return withGroupFields(await overrides.onRequest(url, timeoutMs));
    const match = Object.entries(responses).find(([path]) => url.includes(path));
    if (match) return withGroupFields(match[1]);
    if (url.includes('/v0/midnight/markets')) {
      return {
        cursor: null,
        data: [
          {
            market_id: marketId,
            chain_id: 8453,
            listed: true,
            loan_token: loanAsset,
            maturity: 2_000,
          },
        ],
      };
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return {
    calls,
    chainReadCalls,
    requestBudgets,
    referenceAbis,
    state: new ViemSetupStateService(chain, reference, {
      request,
      options: {
        chainId: overrides.chainId ?? base.id,
        ...(overrides.readOnly
          ? { readOnly: true as const }
          : { readOnly: false as const, deriveSignerAddress: async () => maker }),
        midnight: overrides.midnight ?? midnight,
        loanAsset,
        morphoApiBaseUrl: 'https://api.example',
        marketIds: overrides.marketIds ?? [marketId],
        referenceMarketId,
        v0OfferGroupIds: overrides.v0OfferGroupIds ?? [knownGroup],
        readWithdrawnGroupIds: async () => overrides.withdrawnGroupIds ?? [],
        readOwnedGroupIds:
          overrides.readOwnedGroupIds ?? (async () => overrides.persistedGroupIds ?? []),
        readBootstrapGroupIds: async () => overrides.bootstrapGroupIds ?? [],
        readLadderSellGroupIds: async () => overrides.ladderSellGroupIds ?? [],
        referenceLookbackSeconds: overrides.referenceLookbackSeconds ?? 2n,
        requestTimeoutMs: overrides.requestTimeoutMs,
      },
    }),
  };
};

describe('ViemSetupStateService', () => {
  test('does not derive or retain a signer identity in read-only mode', async () => {
    const { state } = createState({}, { readOnly: true });

    expect(await state.getDerivedSigner()).toBeUndefined();
  });

  test.each([
    [
      'getChainId',
      {
        surface: 'chain-id',
        provider: 'rpc',
        operation: 'chain-id',
        run: (state: ViemSetupStateService) => state.getChainId(),
      },
    ],
    [
      'getCode',
      {
        surface: 'code',
        provider: 'rpc',
        operation: 'contract-code',
        run: (state: ViemSetupStateService) => state.getCode(ratifier),
      },
    ],
    [
      'getNativeBalance',
      {
        surface: 'balance',
        provider: 'rpc',
        operation: 'native-balance',
        run: (state: ViemSetupStateService) => state.getNativeBalance(maker),
      },
    ],
    [
      'getLoanAllowance',
      {
        surface: 'allowance',
        provider: 'rpc',
        operation: 'loan-allowance',
        run: (state: ViemSetupStateService) => state.getLoanAllowance(maker, loanAsset),
      },
    ],
    [
      'getRatifier compound reads',
      {
        surface: 'other-contract',
        provider: 'rpc',
        operation: 'ratifier-authorization',
        run: (state: ViemSetupStateService) => state.getRatifier(maker, ratifier),
      },
    ],
    [
      'getBook listing read',
      {
        surface: 'market-listing',
        provider: 'morpho-api',
        operation: 'market-listing',
        run: (state: ViemSetupStateService) => state.getBook(marketId),
      },
    ],
    [
      'checkReference compound reads',
      {
        surface: 'reference',
        provider: 'archive-rpc',
        operation: 'reference-latest-block',
        run: (state: ViemSetupStateService) => state.checkReference(),
      },
    ],
    [
      'inspectOffers compound reads',
      {
        surface: 'request',
        provider: 'morpho-api',
        operation: 'offer-groups',
        run: (state: ViemSetupStateService) => state.inspectOffers(maker),
      },
    ],
  ])(
    'sanitizes third-party rejection at %s boundary',
    async (_name, { surface, provider, operation, run }) => {
      const raw = new Error(
        'provider https://reader-user:reader-pass@rpc-secret.example/private?apiKey=credential-secret',
        { cause: new Error('nested-body-secret') },
      );
      const rejectAt = async <T>(selected: string, value: T) => {
        if (surface === selected) throw raw;
        return value;
      };
      const chain = {
        getChainId: () => rejectAt('chain-id', 8453),
        getCode: () => rejectAt('code', authoritativeRatifierRuntime),
        getBalance: () => rejectAt('balance', 10n),
        getBlock: () => rejectAt('latest', { number: 100n, timestamp: 1_000n }),
        readContract: ({ functionName }: { functionName?: unknown }) =>
          rejectAt(
            functionName === 'allowance' ? 'allowance' : 'other-contract',
            functionName === 'allowance' ? 100n : true,
          ),
      };
      const reference = {
        getChainId: async () => base.id,
        getBlock: () => rejectAt('reference', { number: 100n, timestamp: 1_000n }),
        readContract: () => rejectAt('reference-contract', {}),
      };
      const request = (url: string) =>
        url.includes('/v0/midnight/markets') && surface !== 'market-listing'
          ? Promise.resolve({ cursor: null, data: [] })
          : rejectAt(url.includes('/v0/midnight/markets') ? 'market-listing' : 'request', {
              cursor: null,
              data: [],
            });
      const state = new ViemSetupStateService(chain, reference, {
        request,
        options: {
          chainId: base.id,
          deriveSignerAddress: async () => maker,
          midnight,
          loanAsset,
          morphoApiBaseUrl: 'https://api.example',
          marketIds: [marketId],
          v0OfferGroupIds: [knownGroup],
          readOwnedGroupIds: async () => [],
          referenceMarketId,
          referenceLookbackSeconds: 2n,
        },
      });

      const error = await run(state).catch((value: unknown) => value);
      const serialized = JSON.stringify(error);

      expect(error).not.toBe(raw);
      expect(error).toBeInstanceOf(ProviderReadError);
      if (!(error instanceof ProviderReadError)) throw error;
      expect(error).toEqual(
        expect.objectContaining({
          name: 'ProviderReadError',
          provider,
          operation,
          code: 'PROVIDER_READ_FAILED',
        }),
      );
      expect(error.message).toBe('Provider read failed');
      expect(error).not.toHaveProperty('cause');
      for (const marker of [
        'reader-user',
        'reader-pass',
        'rpc-secret.example',
        '/private',
        'credential-secret',
        'nested-body-secret',
      ]) {
        expect(serialized).not.toContain(marker);
        expect(String(error)).not.toContain(marker);
      }
    },
  );

  test('preserves safe timeout metadata from a viem provider rejection', async () => {
    const raw = Object.assign(new Error('https://rpc.example/?key=private'), {
      name: 'TimeoutError',
      code: 'ETIMEDOUT',
    });
    const error = await executeProviderRead('rpc', 'chain-id', async () => {
      throw raw;
    }).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(ProviderReadError);
    expect(error).toMatchObject({
      failure: {
        kind: 'provider-error',
        provider: 'rpc',
        name: 'TimeoutError',
        code: 'ETIMEDOUT',
        context: 'read',
      },
    });
    expect(JSON.stringify(error)).not.toContain('rpc.example');
    expect(error).not.toHaveProperty('cause');
  });

  test('preserves safe numeric JSON-RPC server metadata from a viem provider rejection', async () => {
    const raw = Object.assign(new Error('https://rpc.example/?key=private'), {
      name: 'RpcRequestError',
      code: -32_005,
    });
    const error = await executeProviderRead('rpc', 'chain-id', async () => {
      throw raw;
    }).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(ProviderReadError);
    expect(error).toMatchObject({
      failure: {
        kind: 'provider-error',
        provider: 'rpc',
        name: 'ProviderError',
        code: -32_005,
        context: 'read',
      },
    });
    expect(JSON.stringify(error)).not.toContain('rpc.example');
    expect(error).not.toHaveProperty('cause');
  });

  test('does not preserve ambiguous JSON-RPC internal-error metadata from a viem rejection', async () => {
    const raw = Object.assign(new Error('execution reverted: private details'), {
      name: 'InternalRpcError',
      code: -32_603,
    });
    const error = await executeProviderRead('rpc', 'loan-allowance', async () => {
      throw raw;
    }).catch((value: unknown) => value);

    expect(error).toBeInstanceOf(ProviderReadError);
    expect(error).toMatchObject({
      failure: {
        kind: 'provider-error',
        provider: 'rpc',
        name: 'ProviderError',
        context: 'read',
      },
    });
    expect((error as ProviderReadError).failure).toMatchObject({
      code: 'PROVIDER_READ_FAILED',
    });
    expect(JSON.stringify(error)).not.toContain('execution reverted');
    expect(error).not.toHaveProperty('cause');
  });

  test('reports HTTP failures with a fixed provider id and no URL fields', async () => {
    const server = await startFixtureServer(() => new Response('private body', { status: 503 }));
    const secret = 'provider-api-key';

    try {
      const error = await requestJson(
        `http://localhost:${server.port}/private?apiKey=${secret}`,
        'router-api',
      ).catch((value) => value);
      const serialized = JSON.stringify(error);

      expect(error).toBeInstanceOf(SafeProviderError);
      expect((error as SafeProviderError).name).toBe('SafeProviderError');
      expect(error).toMatchObject({
        failure: {
          kind: 'provider-error',
          provider: 'router-api',
          name: 'HttpError',
          status: 503,
        },
      });
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('localhost');
      expect(serialized).not.toContain(String(server.port));
      expect(serialized).not.toContain('/private');
      expect(serialized).not.toContain('private body');
    } finally {
      await server.stop();
    }
  });

  test('retries a transient 5xx and returns the recovered payload', async () => {
    let requests = 0;
    const server = await startFixtureServer(() => {
      requests += 1;
      return requests < 3 ? new Response('flaky', { status: 503 }) : Response.json({ ok: true });
    });

    try {
      await expect(
        requestJson(`http://localhost:${server.port}/flaky`, 'router-api'),
      ).resolves.toEqual({ ok: true });
      expect(requests).toBe(3);
    } finally {
      await server.stop();
    }
  });

  test('does not retry a client error that is not a rate limit or request timeout', async () => {
    let requests = 0;
    const server = await startFixtureServer(() => {
      requests += 1;
      return new Response('bad request', { status: 400 });
    });

    try {
      const error = await requestJson(`http://localhost:${server.port}/bad`, 'morpho-api').catch(
        (value) => value,
      );

      expect(error).toBeInstanceOf(SafeProviderError);
      expect(error).toMatchObject({
        failure: { kind: 'provider-error', provider: 'morpho-api', name: 'HttpError', status: 400 },
      });
      expect(requests).toBe(1);
    } finally {
      await server.stop();
    }
  });

  test('classifies a bounded request timeout without exposing URL credentials', async () => {
    const server = await startFixtureServer(async () => {
      await sleep(100);
      return Response.json({ ok: true });
    });
    const secret = 'timeout-provider-key';

    try {
      const error = await requestJson(
        `http://localhost:${server.port}/slow?apiKey=${secret}`,
        'morpho-api',
        10,
      ).catch((value) => value);
      const serialized = JSON.stringify(error);

      expect(error).toMatchObject({
        failure: {
          kind: 'provider-error',
          provider: 'morpho-api',
          name: 'TimeoutError',
          code: 'REQUEST_TIMEOUT',
        },
      });
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('localhost');
      expect(serialized).not.toContain(String(server.port));
      expect(serialized).not.toContain('/slow');
    } finally {
      await server.stop();
    }
  });

  test('classifies a 1 ms budget the clock floors to zero as a sanitized timeout', async () => {
    const server = await startFixtureServer(async () => {
      await sleep(100);
      return Response.json({ ok: true });
    });
    let now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 0.5));

    try {
      const error = await requestJson(
        `http://localhost:${server.port}/slow`,
        'morpho-api',
        1,
      ).catch((value) => value);

      expect(error).toBeInstanceOf(SafeProviderError);
      expect(error).toMatchObject({
        failure: {
          kind: 'provider-error',
          provider: 'morpho-api',
          name: 'TimeoutError',
          code: 'REQUEST_TIMEOUT',
        },
      });
    } finally {
      clock.mockRestore();
      await server.stop();
    }
  });

  test('reads a configured book from the market registry and onchain state concurrently', async () => {
    const { state, calls } = createState({});

    expect(await state.getBook(marketId)).toEqual({
      id: marketId,
      allowlisted: true,
      active: true,
      loanAsset,
      tickSpacing: 4,
      maturity: 2_000n,
    });
    expect(calls).toContain(
      `https://api.example/v0/midnight/markets?chain_ids=8453&market_ids=${marketId}&limit=100`,
    );
    expect(calls.some((call) => call.includes('/v0/midnight/books'))).toBe(false);
  });

  test('reads a configured market that has already reached maturity', async () => {
    // Regression: setup facts came from the books endpoint, which documents that it excludes past
    // maturities even when specific IDs are requested, so every read of a matured configured
    // market failed the whole readiness gate.
    const { state } = createState({
      '/v0/midnight/markets': {
        cursor: null,
        data: [
          {
            market_id: marketId,
            chain_id: 8453,
            listed: true,
            loan_token: loanAsset,
            maturity: 2_000,
          },
        ],
      },
      '/v0/midnight/books': { cursor: null, data: [] },
    });

    expect(await state.getBook(marketId)).toEqual({
      id: marketId,
      allowlisted: true,
      active: true,
      loanAsset,
      tickSpacing: 4,
      maturity: 2_000n,
    });
  });

  test('reports an explicitly unlisted canonical market as not allowlisted', async () => {
    const { state } = createState({
      '/v0/midnight/markets': {
        cursor: null,
        data: [
          {
            market_id: marketId,
            chain_id: 8453,
            listed: false,
            loan_token: loanAsset,
            maturity: 2_000,
          },
        ],
      },
    });

    await expect(state.getBook(marketId)).resolves.toMatchObject({ allowlisted: false });
  });

  test('rejects a registry result that omits the requested canonical market', async () => {
    const { state } = createState({
      '/v0/midnight/markets': {
        cursor: null,
        data: [
          {
            market_id: removedMarketId,
            chain_id: 8453,
            listed: true,
            loan_token: loanAsset,
            maturity: 2_000,
          },
        ],
      },
    });

    await expect(state.getBook(marketId)).rejects.toMatchObject({
      name: 'ProviderResponseError',
      operation: 'market-count',
    });
  });

  test('accepts only the SDK-canonical Ecrecover ratifier without calling a registry endpoint', async () => {
    const { state, calls } = createState({});

    expect(await state.getRatifier(maker, ratifier)).toEqual({
      type: 'ecrecover',
      listed: true,
      deployed: true,
      midnightMatches: true,
      surfaceMatches: true,
      authorized: true,
    });
    expect(calls).toEqual([]);
    expect(
      await state.getRatifier(maker, '0x4444444444444444444444444444444444444444'),
    ).toMatchObject({ listed: false });
    expect(
      (await createState({}, { code: '0x' }).state.getRatifier(maker, ratifier)).deployed,
    ).toBe(false);
    expect(
      (await createState({}, { ratifierMidnight: maker }).state.getRatifier(maker, ratifier))
        .midnightMatches,
    ).toBe(false);
  });

  test('accepts the SDK-canonical Setter ratifier with its exact deployed interface', async () => {
    const { state } = createState({}, { code: authoritativeSetterRatifierRuntime });

    expect(await state.getRatifier(maker, setterRatifier)).toEqual({
      type: 'setter',
      listed: true,
      deployed: true,
      midnightMatches: true,
      surfaceMatches: true,
      authorized: true,
    });
  });

  test.each([false, true])(
    'checks the Setter root getter without treating rootRatified=%s as deployed surface state',
    async (rootRatified) => {
      const { state, chainReadCalls } = createState(
        {},
        {
          code: authoritativeSetterRatifierRuntime,
          rootRatified,
        },
      );

      const result = await state.getRatifier(maker, setterRatifier);

      expect(result.surfaceMatches).toBe(true);
      expect(chainReadCalls).toContainEqual({
        address: setterRatifier,
        abi: setterRatifierAbi,
        functionName: 'isRootRatified',
        args: [maker, zeroHash],
      });
    },
  );

  test('fails closed when the Setter root getter does not decode to a boolean', async () => {
    const { state } = createState(
      {},
      {
        code: authoritativeSetterRatifierRuntime,
        rootRatified: 'false',
      },
    );

    const error = await state.getRatifier(maker, setterRatifier).catch((value) => value);

    expect(error).toBeInstanceOf(ProviderResponseError);
    expect(error).toMatchObject({ provider: 'rpc', operation: 'ratifier-root' });
    expect(error.message).toBe('SetterRatifier isRootRatified response must be boolean');
  });

  test('rejects a non-canonical ratifier even when it has compatible runtime bytecode', async () => {
    const unknownRatifier: Address = '0x1111111111111111111111111111111111111111';
    const { state } = createState({}, { code: authoritativeRatifierRuntime });

    expect(await state.getRatifier(maker, unknownRatifier)).toMatchObject({
      listed: false,
      surfaceMatches: false,
    });
  });

  test('rejects arbitrary getter-compatible bytecode and accepts the authoritative Base runtime', async () => {
    expect(keccak256(authoritativeRatifierRuntime)).toBe(authoritativeRatifierRuntimeHash);
    expect(
      (await createState({}, { code: '0x1234' }).state.getRatifier(maker, ratifier)).surfaceMatches,
    ).toBe(false);
    expect((await createState({}).state.getRatifier(maker, ratifier)).surfaceMatches).toBe(true);
  });

  test('reports an undeployed ratifier without calling its ABI surface', async () => {
    const result = await createState(
      {},
      { code: '0x', rejectRatifierReads: true },
    ).state.getRatifier(maker, ratifier);

    expect(result).toMatchObject({
      deployed: false,
      midnightMatches: false,
      surfaceMatches: false,
    });
  });

  test('proves the exact configured Blue reference market is readable at the historical block', async () => {
    const { state, calls, referenceAbis } = createState({});

    expect(await state.checkReference()).toEqual({
      marketId: referenceMarketId,
      referenceReadable: true,
      archiveReadable: true,
    });
    expect(calls).toEqual([
      'latest',
      '90',
      `idToMarketParams:${referenceMarketId}:90`,
      `market:${referenceMarketId}:90`,
      `market:${referenceMarketId}:100`,
    ]);
    expect(referenceAbis).toEqual([blueAbi, blueAbi, blueAbi]);
  });

  test('probes the historical block implied by the configured window', async () => {
    const { state, calls } = createState({}, { referenceLookbackSeconds: 10n });

    await state.checkReference();

    expect(calls).toEqual([
      'latest',
      '50',
      `idToMarketParams:${referenceMarketId}:50`,
      `market:${referenceMarketId}:50`,
      `market:${referenceMarketId}:100`,
    ]);
  });

  test('fails closed when the archive holds no block as old as the configured window', async () => {
    const { state, calls } = createState({}, { referenceLookbackSeconds: 1_000n });

    const error = await state.checkReference().catch((value) => value);

    expect(error).toBeInstanceOf(ProviderResponseError);
    expect(error).toMatchObject({ provider: 'archive-rpc', operation: 'reference-history' });
    expect(calls).toEqual(['latest', '0']);
  });

  test('fails closed when the configured reference market has no historical state', async () => {
    const { state } = createState({}, { missingReferenceMarket: true });

    const error = await state.checkReference().catch((value) => value);
    expect(error).toBeInstanceOf(ProviderResponseError);
    expect(error).toMatchObject({
      name: 'ProviderResponseError',
      provider: 'archive-rpc',
      operation: 'reference-market',
    });
    expect(error.message).toBe(
      'configured reference market does not exist at the start of the configured window',
    );
  });

  test('rejects a reference market that has been fully withdrawn since the historical block', async () => {
    // Readiness previously validated only the historical checkpoint, so a market drained since then
    // reported ready and the first runtime rate read rejected it — a false green for the operator.
    const { state } = createState({}, { withdrawnReferenceMarket: true });

    const error = await state.checkReference().catch((value) => value);

    expect(error).toBeInstanceOf(ProviderResponseError);
    expect(error).toMatchObject({ provider: 'archive-rpc', operation: 'reference-latest-market' });
    expect(error.message).toBe('configured reference market currently has no supply shares');
  });

  test('rejects a reference market for a different loan asset', async () => {
    const { state } = createState({}, { referenceLoanAsset: maker });

    const error = await state.checkReference().catch((value) => value);

    expect(error).toBeInstanceOf(ProviderResponseError);
    expect(error).toMatchObject({ provider: 'archive-rpc', operation: 'reference-loan-asset' });
  });

  test('reports fresh non-takeable active offers from every offer-group page', async () => {
    const firstOffer = { market_id: marketId, maker, buy: true, tick: 20 };
    const secondOffer = { market_id: marketId, maker, buy: false, tick: 10 };
    const { state } = createState(
      {
        'cursor=next': {
          cursor: null,
          data: [{ id: unknownGroup, chain_id: 8453, offers: [secondOffer] }],
        },
        '/v0/midnight/users/': {
          cursor: 'next',
          data: [{ id: knownGroup, chain_id: 8453, offers: [firstOffer] }],
        },
      },
      { persistedGroupIds: [unknownGroup] },
    );

    expect(await state.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [],
      invertedMarketIds: [marketId],
    });
  });

  test('allows only the exact durably owned bootstrap-buy and ladder-sell overlap', async () => {
    const { state } = createState(
      {
        '/v0/midnight/users/': {
          cursor: null,
          data: [
            {
              id: knownGroup,
              chain_id: 8453,
              offers: [{ market_id: marketId, maker, buy: true, tick: 20 }],
            },
            {
              id: unknownGroup,
              chain_id: 8453,
              offers: [{ market_id: marketId, maker, buy: false, tick: 20 }],
            },
          ],
        },
      },
      {
        persistedGroupIds: [unknownGroup],
        bootstrapGroupIds: [knownGroup],
        ladderSellGroupIds: [unknownGroup],
      },
    );

    expect(await state.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [],
      invertedMarketIds: [],
    });
  });

  test('reads ownership after pagination so newly published groups are recognized', async () => {
    let providerReadCompleted = false;
    const { state } = createState(
      {},
      {
        onRequest: async (url) => {
          if (!url.includes('/v0/midnight/users/')) throw new Error('unexpected request');
          providerReadCompleted = true;
          return {
            cursor: null,
            data: [
              {
                id: unknownGroup,
                chain_id: 8453,
                offers: [{ market_id: marketId, maker, buy: true, tick: 20 }],
              },
            ],
          };
        },
        readOwnedGroupIds: async () => (providerReadCompleted ? [unknownGroup] : []),
      },
    );

    expect((await state.inspectOffers(maker)).unknownNamespaces).toEqual([]);
  });

  test('reads active offer groups from the Morpho API origin', async () => {
    const { state, calls } = createState({
      '/v0/midnight/users/': { cursor: null, data: [] },
    });

    await state.inspectOffers(maker);

    expect(calls).toContain(
      `https://api.example/v0/midnight/users/${maker}/offer-groups?chain_ids=8453&limit=100`,
    );
    expect(calls.some((call) => call.startsWith('https://router.example/v0/midnight/users/'))).toBe(
      false,
    );
  });

  test('requires persisted ownership for a published same-market group across invocations', async () => {
    const publishedGroup: Hex = `0x${'ef'.repeat(32)}`;
    const responses = {
      '/v0/midnight/users/': {
        cursor: null,
        data: [
          {
            id: publishedGroup,
            chain_id: 8453,
            offers: [{ market_id: marketId, maker, buy: true, tick: 20 }],
          },
        ],
      },
    };
    const { state: unknownState } = createState(responses);
    const { state: restartedState } = createState(responses, {
      persistedGroupIds: [publishedGroup],
    });

    expect(await unknownState.inspectOffers(maker)).toEqual({
      unknownNamespaces: [publishedGroup],
      unknownMarketIds: [],
      invertedMarketIds: [],
    });
    expect(await restartedState.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [],
      invertedMarketIds: [],
    });
  });

  test('fails readiness for a known group that remains active on a removed market', async () => {
    const { state } = createState({
      '/v0/midnight/users/': {
        cursor: null,
        data: [
          {
            id: knownGroup,
            chain_id: 8453,
            offers: [{ market_id: removedMarketId, maker, buy: true, tick: 20 }],
          },
        ],
      },
    });

    expect(await state.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [removedMarketId],
      invertedMarketIds: [],
    });
  });

  test('ignores a canceled removed-market group while the indexer still returns its tombstone', async () => {
    const { state } = createState(
      {
        '/v0/midnight/users/': {
          cursor: null,
          data: [
            {
              id: knownGroup,
              chain_id: 8453,
              offers: [{ market_id: removedMarketId, maker, buy: true, tick: 20 }],
            },
          ],
        },
      },
      { withdrawnGroupIds: [knownGroup] },
    );

    expect(await state.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [],
      invertedMarketIds: [],
    });
  });

  test('compares mixed-case market and group IDs by canonical bytes', async () => {
    const mixedMarket: Hex = `0x${'aB'.repeat(32)}`;
    const mixedGroup: Hex = `0x${'cD'.repeat(32)}`;
    const canonicalMarket = bytesToHex(hexToBytes(mixedMarket));
    const canonicalGroup = bytesToHex(hexToBytes(mixedGroup));
    const { state } = createState(
      {
        '/v0/midnight/users/': {
          cursor: null,
          data: [
            {
              id: mixedGroup,
              chain_id: 8453,
              offers: [
                { market_id: mixedMarket, maker, buy: true, tick: 20 },
                { market_id: canonicalMarket, maker, buy: false, tick: 10 },
              ],
            },
          ],
        },
      },
      { marketIds: [canonicalMarket], v0OfferGroupIds: [canonicalGroup] },
    );

    expect(await state.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [],
      invertedMarketIds: [canonicalMarket],
    });
  });

  test('keeps every page of a group the API repeats, so an unconfigured market is not hidden', async () => {
    const { state } = createState(
      {},
      {
        onRequest: (url) =>
          url.includes('cursor=next')
            ? {
                cursor: null,
                data: [
                  {
                    id: knownGroup,
                    chain_id: 8453,
                    offers: [{ market_id: marketId, maker, buy: true, tick: 20 }],
                  },
                ],
              }
            : {
                cursor: 'next',
                data: [
                  {
                    id: knownGroup,
                    chain_id: 8453,
                    offers: [{ market_id: removedMarketId, maker, buy: true, tick: 20 }],
                  },
                ],
              },
      },
    );

    expect((await state.inspectOffers(maker)).unknownMarketIds).toEqual([removedMarketId]);
  });

  test('fails closed when an active offer side is not boolean', async () => {
    const { state } = createState({
      '/v0/midnight/users/': {
        cursor: null,
        data: [
          {
            id: knownGroup,
            chain_id: 8453,
            offers: [{ market_id: marketId, maker, buy: 'true', tick: 20 }],
          },
        ],
      },
    });

    const error = await state.inspectOffers(maker).catch((value) => value);

    expect(error).toBeInstanceOf(OfferGroupsReadError);
    expect(error).toMatchObject({ provider: 'morpho-api', operation: 'offer-groups-response' });
  });

  test('ignores well-formed non-Base groups returned despite the Base filter', async () => {
    const { state } = createState({
      '/v0/midnight/users/': {
        cursor: null,
        data: [
          {
            id: unknownGroup,
            chain_id: 1,
            offers: [{ market_id: removedMarketId, maker, buy: true, tick: 20 }],
          },
        ],
      },
    });

    expect(await state.inspectOffers(maker)).toEqual({
      unknownNamespaces: [],
      unknownMarketIds: [],
      invertedMarketIds: [],
    });
  });

  test('fails safely when a returned offer group has malformed chain identity', async () => {
    const { state } = createState({
      '/v0/midnight/users/': {
        cursor: null,
        data: [{ id: knownGroup, chain_id: '8453', offers: [] }],
      },
    });

    const error = await state.inspectOffers(maker).catch((value) => value);
    expect(error).toBeInstanceOf(OfferGroupsReadError);
    expect(error).toMatchObject({ provider: 'morpho-api', operation: 'offer-groups-response' });
  });

  test('reads the maker debt and rejects a response that is not a uint128', async () => {
    expect(await createState({}, { debt: 7n }).state.getDebt(marketId, maker)).toBe(7n);
    const error = await createState({}, { debt: -1n })
      .state.getDebt(marketId, maker)
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ operation: 'position-debt' });
  });

  describe('getLoanCollateral', () => {
    const oracle = loanCollateralOracle;
    const loanSlotMarket = (enterGate: Address = '0x0000000000000000000000000000000000000000') => ({
      collateralParams: [
        {
          token: '0x0000000000000000000000000000000000000001',
          lltv: 860_000_000_000_000_000n,
          liquidationCursor: 0n,
          oracle: maker,
        },
        { token: loanAsset, lltv: 10n ** 18n, liquidationCursor: 0n, oracle },
      ],
      enterGate,
    });

    test('reads the slot whose token is the loan asset, at its own index and oracle', async () => {
      const { state, chainReadCalls } = createState(
        {},
        { market: loanSlotMarket(), collateral: 900n, oracleCode: '0x6001' },
      );

      expect(await state.getLoanCollateral(marketId, maker)).toEqual({
        assets: 900n,
        lltv: 10n ** 18n,
        oracleRuntimeHash: keccak256('0x6001'),
        enterGateOpen: true,
        matured: false,
      });
      expect(chainReadCalls.find((call) => call.functionName === 'collateral')?.args).toEqual([
        marketId,
        maker,
        1n,
      ]);
      expect(chainReadCalls.some((call) => call.functionName === 'canIncreaseDebt')).toBe(false);
    });

    test('asks a set enter gate whether the maker may borrow', async () => {
      const { state, chainReadCalls } = createState(
        {},
        { market: loanSlotMarket(midnight), canIncreaseDebt: false },
      );

      expect(await state.getLoanCollateral(marketId, maker)).toMatchObject({
        enterGateOpen: false,
      });
      expect(chainReadCalls.find((call) => call.functionName === 'canIncreaseDebt')).toMatchObject({
        address: midnight,
        args: [maker],
      });
    });

    test('reports no runtime hash for an oracle with no deployed code', async () => {
      const { state } = createState({}, { market: loanSlotMarket() });

      expect(await state.getLoanCollateral(marketId, maker)).toMatchObject({
        oracleRuntimeHash: undefined,
      });
    });

    test('reports a market past maturity', async () => {
      const { state } = createState({}, { market: { ...loanSlotMarket(), maturity: 999n } });

      expect(await state.getLoanCollateral(marketId, maker)).toMatchObject({ matured: true });
    });

    test('is undefined for a market that lists no loan-asset collateral', async () => {
      expect(await createState({}).state.getLoanCollateral(marketId, maker)).toBeUndefined();
    });
  });

  describe('getCallback', () => {
    const callback: Address = '0x7da7cE715569B032e47c2a395757f226c2C53055';
    const blueMarketId: Hex = `0x${'99'.repeat(32)}`;
    const baseMidnight = getChainAddress(base.id, 'midnight');
    const makerWord = `${'00'.repeat(12)}${maker.slice(2)}`;
    const ready = {
      registered: true,
      pinnedBuild: true,
      ownerMatches: true,
      midnightMatches: true,
      blueMatches: true,
      totalSupplyAssets: 5_000_000n,
      totalSupplyShares: 4_000_000_000_000n,
    };
    const notPinned = {
      pinnedBuild: false,
      ownerMatches: false,
      midnightMatches: false,
      blueMatches: false,
    };
    const readCallback = (code: Hex | undefined, chainId: SupportedChainId = base.id) =>
      createState(
        {},
        { chainId, code, midnight: getChainAddress(chainId, 'midnight') },
      ).state.getCallback(maker, callback, blueMarketId);

    test('reads the registration and market from the registry and the immutables from the code', async () => {
      const { state, chainReadCalls } = createState(
        {},
        { code: baseCallbackRuntime, midnight: baseMidnight },
      );

      expect(await state.getCallback(maker, callback, blueMarketId)).toEqual(ready);
      expect(chainReadCalls).toEqual([
        {
          address: getChainAddress(base.id, 'midnightBlueBuyCallbackFactory'),
          abi: BlueBuyCallbackFactoryAbi,
          functionName: 'isBlueBuyCallback',
          args: [callback],
        },
        {
          address: getChainAddress(base.id, 'morpho'),
          abi: blueAbi,
          functionName: 'market',
          args: [blueMarketId],
        },
      ]);
    });

    test("accepts the build Ethereum's factory deploys", async () => {
      expect(await readCallback(ethereumCallbackRuntime, mainnet.id)).toEqual(ready);
    });

    test("tells another owner's callback, and another Midnight's, from the pinned build", async () => {
      const { state } = createState({}, { code: baseCallbackRuntime, midnight: baseMidnight });
      expect(await state.getCallback(delegateAddress, callback, blueMarketId)).toEqual({
        ...ready,
        ownerMatches: false,
      });
      expect(await readCallback(baseCallbackRuntime, mainnet.id)).toEqual({
        ...ready,
        midnightMatches: false,
      });
    });

    test('reports the factory not registering the callback', async () => {
      const { state } = createState(
        {},
        { code: baseCallbackRuntime, midnight: baseMidnight, callbackRegistered: false },
      );

      expect(await state.getCallback(maker, callback, blueMarketId)).toEqual({
        ...ready,
        registered: false,
      });
    });

    test.each<[string, Hex | undefined]>([
      ['no code', undefined],
      ['a byte changed outside the immutables', flipByte(baseCallbackRuntime, 1_000)],
      ['a byte appended', `${baseCallbackRuntime}00`],
      [
        'one owner word changed',
        replaceLast(baseCallbackRuntime, makerWord, `${'00'.repeat(12)}${'22'.repeat(20)}`),
      ],
      [
        'owner words holding no address',
        baseCallbackRuntime.replaceAll(makerWord, `01${makerWord.slice(2)}`) as Hex,
      ],
    ])('refuses %s as the pinned build', async (_case, code) => {
      expect(await readCallback(code)).toEqual({ ...ready, ...notPinned });
    });

    test('fails closed on a malformed registration or market response', async () => {
      const read = (overrides: Parameters<typeof createState>[1]) =>
        createState({}, { code: baseCallbackRuntime, midnight: baseMidnight, ...overrides })
          .state.getCallback(maker, callback, blueMarketId)
          .catch((value) => value);

      expect(await read({ callbackRegistered: 'true' })).toMatchObject({
        name: 'ProviderResponseError',
        operation: 'callback-registry',
      });
      expect(await read({ callbackMarket: [-1n, 0n, 0n, 0n, 0n, 0n] })).toMatchObject({
        name: 'ProviderResponseError',
        operation: 'callback-market',
      });
    });
  });
});
