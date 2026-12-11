import type { DurableEntry, KernelState } from '@repo/kernel';
import type { Address, Hex } from 'viem';

import { getChainAddress } from '@morpho-org/morpho-ts';
import { MidnightAbi } from '@repo/contracts';
import { midnightCommitmentId } from '@repo/validators';
import {
  encodeAbiParameters,
  encodeEventTopics,
  hexToNumber,
  numberToHex,
  TransactionReceiptNotFoundError,
} from 'viem';
import { describe, expect, test, vi } from 'vitest';

import type { FundingEvent } from '../../../src/infrastructure/engine/funding-acts';
import type { QuoterEngine, QuoterStop } from '../../../src/run';

import { ConfigService } from '../../../src/config/config.service';
import { ConfigValidationError, InflowReturnFailedError } from '../../../src/errors';
import { createInflowReturn } from '../../../src/infrastructure/invalidation/inflow-return';

const CHAIN = 8453;
const maker: Address = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const signer: Address = '0x2222222222222222222222222222222222222222';
const environment = {
  CHAIN_ID: String(CHAIN),
  RPC_URL: 'https://rpc.example',
  MAKER_ADDRESS: maker,
  MIDNIGHT_ADDRESS: '0x2222222222222222222222222222222222222223',
  LOAN_ASSET_ADDRESS: '0x3333333333333333333333333333333333333333',
  RATIFIER_ADDRESS: getChainAddress(CHAIN, 'ecrecoverRatifier'),
  MARKET_IDS: `0x${'55'.repeat(32)}`,
  NATIVE_RESERVE_WEI: '10',
  KEY_STORAGE_METHOD: 'aws',
  AWS_KMS_KEY_ID: 'alias/quoter',
  AWS_REGION: 'us-east-1',
  SIGNER_NATIVE_RESERVE_WEI: '10',
  MAX_FEE_GWEI: '100',
  MAX_TRANSACTION_SPEND_WEI: '100000000000000000',
  MAX_CONTINUOUS_FEE_CAP: '0',
  KERNEL_ENROLLMENT: 'enrolled',
  FINALITY: 'finalized',
  RETURN_INFLOWS_MINIMUM_ASSETS: '10',
  MAX_PUBLICATION_GAS: '5000000',
  MAX_PUBLICATION_DATA_BYTES: '65536',
  MAX_CANCELLATION_GAS: '100000',
  MAX_BATCH_CANCELLATION_GAS: '1000000',
  MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
  MORPHO_API_BASE_URL: 'https://api.example',
  ROUTER_API_BASE_URL: 'https://router.example',
};

/** The finalized block the preflight reads. */
const PREFLIGHT = 100;
const hashAt = (block: number) => numberToHex(block, { size: 32 });
const timestampAt = (block: number) => 1_700_000_000n + BigInt(block);

/**
 * What the run reads of the kernel: its lifecycle, nonces, head, finalized block, and the headers
 * it holds, every block to the head.
 */
const kernelAt = (state: Readonly<{ nonces?: number; head: number; finalized: number }>) =>
  ({
    lifecycle: { kind: 'running' },
    nextNonce: 0,
    entries: {},
    nonces: Object.fromEntries(Array.from({ length: state.nonces ?? 0 }, (_, n) => [n, {}])),
    plans: {},
    head: { number: state.head, hash: hashAt(state.head) },
    finalized: { number: state.finalized },
    headers: Object.fromEntries(Array.from({ length: state.head + 1 }, (_, n) => [n, hashAt(n)])),
  }) as unknown as KernelState;

/**
 * An engine whose kernel shows each of `states` for one look, then the last for good, and that
 * stops clean when asked, after `onStop`.
 */
const fakeEngine = (states: readonly KernelState[], onStop?: () => void) => {
  const calls: string[] = [];
  const stopped = Promise.withResolvers<QuoterStop>();
  let shown = 0;
  const engine = {
    stop: () => {
      calls.push('stop');
      onStop?.();
      stopped.resolve({ outcome: 'clean', reason: 'stop requested' });
    },
    stopped: stopped.promise,
    kernelState: () => states[Math.min(shown++, states.length - 1)],
  } as unknown as QuoterEngine;
  return { engine, calls };
};

type PinnedTag = Readonly<{ blockHash: Hex; requireCanonical: boolean }>;

/** The block a read names by hash; a read by number or tag throws. */
const pinnedBlock = (read: Readonly<{ blockNumber?: bigint; blockTag?: unknown }>) => {
  const tag = read.blockTag as PinnedTag | undefined;
  if (read.blockNumber !== undefined || tag?.requireCanonical !== true)
    throw new Error('a read not pinned by hash');
  return hexToNumber(tag.blockHash);
};

const applied = (assets: bigint): FundingEvent => ({
  type: 'ended',
  intentId: 'funding',
  notice: 'settled',
  report: {
    mode: 'return',
    status: 'applied',
    operation: 'return',
    amountAssets: assets,
    txHash: hashAt(Number(assets)),
  },
});

const REVOCATION: Hex = `0x${'ee'.repeat(32)}`;
/** The block the revocation was mined in, final at the preflight's finalized block. */
const REVOKED_AT = 90;
const midnight = getChainAddress(CHAIN, 'midnight');
const stranger: Address = '0x4444444444444444444444444444444444444444';

/** A log as Midnight writes it when `onBehalf` sets `authorized`'s authorization. */
const authorizationLog = ({
  address = midnight,
  authorized = signer,
  onBehalf = maker,
  newIsAuthorized = false,
}: Readonly<{
  address?: Address;
  authorized?: Address;
  onBehalf?: Address;
  newIsAuthorized?: boolean;
}> = {}) => ({
  address,
  topics: encodeEventTopics({
    abi: MidnightAbi,
    eventName: 'SetIsAuthorized',
    args: { caller: onBehalf, authorized, onBehalf },
  }),
  data: encodeAbiParameters([{ type: 'bool' }], [newIsAuthorized]),
});

type Receipt = Readonly<{
  blockNumber: bigint;
  blockHash: Hex;
  logs: readonly ReturnType<typeof authorizationLog>[];
}>;

const revocationReceipt = (receipt: Partial<Receipt> = {}): Receipt => ({
  blockNumber: BigInt(REVOKED_AT),
  blockHash: hashAt(REVOKED_AT),
  logs: [authorizationLog()],
  ...receipt,
});

const command = (
  options: Readonly<{
    engine?: QuoterEngine;
    balances?: Readonly<Record<number, bigint>>;
    authorized?: (at: 'finalized' | 'head') => Promise<boolean>;
    /** The revocation's receipt; `null` when no transaction has its hash. */
    receipt?: Receipt | null;
    /** The canonical block hash at the receipt's height, when another block holds it. */
    canonical?: Hex;
    /** The configured Market's loan token onchain, when not `LOAN_ASSET_ADDRESS`. */
    marketLoanToken?: Address;
    ledger?: Readonly<Record<string, DurableEntry>>;
    onStart?: (onFunding: (event: FundingEvent) => void) => void;
    readOnly?: boolean;
    environment?: Readonly<Record<string, string | undefined>>;
  }> = {},
) => {
  const config = ConfigService.from(
    { ...environment, ...options.environment },
    { readOnly: options.readOnly === true, returnInflows: true },
  );
  const starts: number[] = [];
  const reads: number[] = [];
  const funding: { observe?: (event: FundingEvent) => void } = {};
  const inflowReturn = createInflowReturn(config, {
    writer: {
      signer,
      ledger: async () => options.ledger ?? {},
      start: async ({ onFunding }) => {
        starts.push(starts.length);
        funding.observe = onFunding;
        options.onStart?.(onFunding);
        if (!options.engine) throw new Error('no engine');
        return options.engine;
      },
    },
    client: {
      getBlock: async (read: { blockTag?: string; blockHash?: Hex; blockNumber?: bigint }) => {
        if (read.blockTag === 'finalized')
          return {
            number: BigInt(PREFLIGHT),
            hash: hashAt(PREFLIGHT),
            timestamp: timestampAt(PREFLIGHT),
          };
        if (read.blockNumber !== undefined)
          return { hash: options.canonical ?? hashAt(Number(read.blockNumber)) };
        return { timestamp: timestampAt(hexToNumber(read.blockHash!)) };
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        expect(hash).toBe(REVOCATION);
        if (options.receipt === null) throw new TransactionReceiptNotFoundError({ hash });
        return options.receipt ?? revocationReceipt();
      },
      readContract: async (read: {
        address: Address;
        functionName: string;
        args: readonly Address[];
        blockTag?: unknown;
      }) => {
        if (read.functionName === 'isAuthorized') {
          const head = read.blockTag === 'latest';
          expect([read.address, head || pinnedBlock(read), ...read.args]).toEqual([
            midnight,
            head || PREFLIGHT,
            maker,
            signer,
          ]);
          return options.authorized?.(head ? 'head' : 'finalized') ?? false;
        }
        if (read.functionName === 'toMarket') {
          expect([read.address, ...read.args]).toEqual([midnight, environment.MARKET_IDS]);
          return {
            chainId: BigInt(CHAIN),
            midnight,
            loanToken: options.marketLoanToken ?? environment.LOAN_ASSET_ADDRESS,
            maturity: 1n,
          };
        }
        const block = pinnedBlock(read);
        reads.push(block);
        return options.balances?.[block] ?? 0n;
      },
    } as never,
  });
  return { inflowReturn, starts, reads, funding };
};

const failure = async (run: Promise<unknown>) =>
  ((await run.catch((value: unknown) => value)) as InflowReturnFailedError).report;

describe('createInflowReturn', () => {
  test.each([
    [
      'a local signer, which is the maker',
      {
        environment: {
          KEY_STORAGE_METHOD: undefined,
          AWS_KMS_KEY_ID: undefined,
          AWS_REGION: undefined,
          SIGNER_NATIVE_RESERVE_WEI: undefined,
          MAKER_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
          MAX_RATIFICATION_GAS: '100000',
        },
      },
    ],
    ['a read-only run, which has no signer', { readOnly: true }],
  ])('refuses %s', (_, options) => {
    expect(() => command(options)).toThrow(ConfigValidationError);
  });

  test.each([
    ['unset', undefined],
    ['safe', 'safe'],
    ['a block depth', '1'],
  ])('refuses FINALITY %s, since a key can be retired only on a finalized proof', (_, finality) => {
    expect(() => command({ environment: { FINALITY: finality } })).toThrow(
      /return-inflows needs FINALITY=finalized/,
    );
  });

  const REVOKE = /revoke the signer on Midnight, wait until the revocation is final/;
  test.each([
    { when: 'the maker still authorizes the signer', options: { authorized: async () => true } },
    {
      when: 'the maker authorized the signer again after the finalized block',
      options: { authorized: async (at: 'finalized' | 'head') => at === 'head' },
    },
    {
      when: 'the maker still authorizes the signer at the finalized block, though not at the head',
      options: { authorized: async (at: 'finalized' | 'head') => at === 'finalized' },
    },
    {
      when: 'the configured maker never revoked the signer',
      options: { receipt: revocationReceipt({ logs: [] }) },
    },
    {
      when: 'the revocation names another maker',
      options: { receipt: revocationReceipt({ logs: [authorizationLog({ onBehalf: stranger })] }) },
    },
    {
      when: 'the revocation names another signer',
      options: {
        receipt: revocationReceipt({ logs: [authorizationLog({ authorized: stranger })] }),
      },
    },
    {
      when: 'the transaction authorizes the signer rather than revoking it',
      options: {
        receipt: revocationReceipt({ logs: [authorizationLog({ newIsAuthorized: true })] }),
      },
    },
    {
      when: "the configured MIDNIGHT_ADDRESS, not the chain's Midnight, wrote the event",
      options: {
        receipt: revocationReceipt({
          logs: [authorizationLog({ address: environment.MIDNIGHT_ADDRESS as Address })],
        }),
      },
    },
    {
      when: 'the revocation is not final yet',
      options: {
        receipt: revocationReceipt({
          blockNumber: BigInt(PREFLIGHT + 1),
          blockHash: hashAt(PREFLIGHT + 1),
        }),
      },
    },
    {
      when: "the revocation's block is no longer canonical",
      options: { canonical: hashAt(REVOKED_AT + 1_000) },
    },
    { when: 'no transaction has that hash', options: { receipt: null } },
  ])('refuses, starting nothing, when $when', async ({ options }) => {
    const { inflowReturn, starts } = command(options);
    const error = await inflowReturn
      .run({ revocation: REVOCATION })
      .catch((value: unknown) => value);

    expect(error).toBeInstanceOf(InflowReturnFailedError);
    expect((error as Error).message).toMatch(REVOKE);
    expect((error as InflowReturnFailedError).report).toEqual({
      status: 'failed',
      reason: 'revocation-unproven',
      block: PREFLIGHT,
      signer,
      transfers: [],
    });
    expect(starts).toEqual([]);
  });

  test('refuses, starting nothing, and asks for another run when a read fails', async () => {
    const { inflowReturn, starts } = command({
      authorized: () => Promise.reject(new TypeError('boom')),
    });
    const error = await inflowReturn
      .run({ revocation: REVOCATION })
      .catch((value: unknown) => value);

    expect((error as Error).message).toMatch(/could not read .* run return-inflows again$/i);
    expect((error as InflowReturnFailedError).report).toEqual({
      status: 'failed',
      reason: 'revocation-unproven',
      errorName: 'TypeError',
      signer,
      transfers: [],
    });
    expect(starts).toEqual([]);
  });

  test("refuses, starting nothing, when LOAN_ASSET_ADDRESS isn't the configured market's loan token, though the signer holds the real one", async () => {
    const { engine } = fakeEngine([kernelAt({ head: 18, finalized: 12 })]);
    const { inflowReturn, starts } = command({ engine, marketLoanToken: stranger });

    expect(await failure(inflowReturn.run({ revocation: REVOCATION }))).toEqual({
      status: 'failed',
      reason: 'loan-asset-mismatch',
      signer,
      transfers: [],
    });
    expect(starts).toEqual([]);
  });

  test('refuses, starting nothing, while the ledger holds offers not expired at the finalized block, which a revoked signer cannot cancel', async () => {
    const entry = (group: Hex, expiry: bigint) =>
      [
        midnightCommitmentId(group),
        { state: 'live', spec: { id: midnightCommitmentId(group), expiry } },
      ] as const;
    const open: Hex = `0x${'aa'.repeat(32)}`;
    const expired: Hex = `0x${'bb'.repeat(32)}`;
    const { inflowReturn, starts } = command({
      ledger: Object.fromEntries([
        entry(open, timestampAt(PREFLIGHT)),
        entry(expired, timestampAt(PREFLIGHT) - 1n),
      ]) as never,
    });

    expect(await failure(inflowReturn.run({ revocation: REVOCATION }))).toEqual({
      status: 'failed',
      reason: 'ledger-open',
      openGroups: [open],
      signer,
      transfers: [],
    });
    expect(starts).toEqual([]);
  });

  test('stops clean, reporting each transfer, once a finalized read after every signer transaction is final shows the signer below the minimum', async () => {
    const { engine, calls } = fakeEngine([
      kernelAt({ nonces: 1, head: 10, finalized: 5 }),
      kernelAt({ head: 12, finalized: 8 }),
      kernelAt({ head: 14, finalized: 12 }),
      kernelAt({ head: 14, finalized: 12 }),
      kernelAt({ nonces: 1, head: 15, finalized: 13 }),
      kernelAt({ head: 18, finalized: 14 }),
      kernelAt({ head: 19, finalized: 18 }),
    ]);
    const { inflowReturn, reads } = command({
      engine,
      balances: { 12: 10n },
      onStart: (onFunding) => onFunding(applied(10n)),
    });

    expect(await inflowReturn.run({ revocation: REVOCATION })).toEqual({
      status: 'applied',
      signer,
      transfers: [{ assets: 10n, txHash: hashAt(10) }],
      signerBalance: { assets: 0n, block: 18, timestamp: timestampAt(18) },
    });
    expect(reads).toEqual([12, 18]);
    expect(calls).toEqual(['stop']);
  });

  test('fails for a rerun when a transfer is sent after the final read, which that read no longer proves', async () => {
    const funding: { observe?: (event: FundingEvent) => void } = {};
    const states = [kernelAt({ head: 18, finalized: 12 }), kernelAt({ head: 19, finalized: 18 })];
    const { engine } = fakeEngine(states, () =>
      funding.observe!({
        type: 'submitted',
        intentId: 'funding',
        act: { operation: 'return', assets: 12n, identity: 'return:12' },
      }),
    );
    const { inflowReturn } = command({
      engine,
      onStart: (onFunding) => (funding.observe = onFunding),
    });

    expect(await failure(inflowReturn.run({ revocation: REVOCATION }))).toEqual({
      status: 'failed',
      reason: 'return-incomplete',
      signer,
      transfers: [],
      signerBalance: { assets: 0n, block: 18, timestamp: timestampAt(18) },
    });
  });

  test('stops the kernel and reports the failure that first reached the limit, which no later funding event clears or replaces', async () => {
    const { engine, calls } = fakeEngine([kernelAt({ nonces: 1, head: 10, finalized: 5 })]);
    const { inflowReturn, funding } = command({ engine });
    const running = failure(inflowReturn.run({ revocation: REVOCATION }));
    await vi.waitFor(() => expect(funding.observe).toBeDefined());
    const refused: FundingEvent = {
      type: 'ended',
      intentId: 'funding',
      notice: 'refused',
      report: { mode: 'return', status: 'failed', operation: 'return', reason: 'refused' },
    };
    const unavailable: FundingEvent = {
      type: 'decided',
      report: { mode: 'return', status: 'unavailable', errorName: 'FundingReadError' },
    };
    for (let n = 0; n < 4; n += 1) funding.observe!(refused);
    funding.observe!(applied(5n));
    for (let n = 0; n < 5; n += 1) funding.observe!(refused);
    for (let n = 0; n < 5; n += 1) funding.observe!(unavailable);

    expect(await running).toEqual({
      status: 'failed',
      reason: 'funding-failed',
      fundingFailure: { status: 'failed', reason: 'refused' },
      signer,
      transfers: [{ assets: 5n, txHash: hashAt(5) }],
    });
    expect(calls).toEqual(['stop']);
  });
});
