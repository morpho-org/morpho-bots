import type { SignedTx, TxBid, TxPayload, TypedPayload, Validator } from '@repo/kernel';
import type { Chain, Hex } from 'viem';

import { MemoryStore, startKernel } from '@repo/kernel/testing';
import { isDeepStrictEqual } from 'node:util';
import {
  createPublicClient,
  ExecutionRevertedError,
  HttpRequestError,
  InvalidAddressError,
  InvalidInputRpcError,
  InvalidParamsRpcError,
  LimitExceededRpcError,
  TimeoutError,
  custom,
  defineChain,
  http,
  keccak256,
  MethodNotFoundRpcError,
  numberToHex,
  parseTransaction,
  ResourceNotFoundRpcError,
  RpcRequestError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, mainnet, optimism } from 'viem/chains';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotLogger, LogLevel } from '../src/logger';
import type { TransactionKernelLimits } from '../src/transaction-kernel';

import {
  FeeLimitError,
  FinalityBeyondWindowError,
  MissingBlockTimeError,
  NoTypedSignerError,
  PolicyViolationError,
  PreparedTransactionError,
  SignerAccountError,
  SignWithdrawnError,
} from '../src/errors';
import { EXECUTOR_SELECTOR, NONCE_FILL_MAX_GAS } from '../src/policy';
import { rpcEndpoints } from '../src/rpc-endpoint';
import { LEAK_URL, leaves, poisoned, revoked, SECRET, wrapped } from '../src/testing';
import {
  kernelLedgerAccount,
  kernelLedgerName,
  transactionKernelConfig,
  transactionKernelSpec,
} from '../src/transaction-kernel';

// Throwaway well-known test key (anvil account #0) — never used to hold funds.
const account = privateKeyToAccount(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const EXECUTOR = `0x${'11'.repeat(20)}` as const;
const STRANGER = `0x${'22'.repeat(20)}` as const;
const RPC_URL = 'http://localhost:8545';
const GAS = 21_000n;

const LIMITS: TransactionKernelLimits = {
  chainId: base.id,
  targets: [EXECUTOR],
  selector: EXECUTOR_SELECTOR,
  maxFeePerGasWei: 100n,
  maxSpendWei: 50n * GAS,
  maxGasLimit: 1_000_000n,
  stuckMs: 10_000,
  maxEvidenceAgeBlocks: 64,
};
const SETTINGS = {
  maxFeePerGasWei: LIMITS.maxFeePerGasWei,
  maxSpendWei: LIMITS.maxSpendWei,
  maxGasLimit: LIMITS.maxGasLimit,
  finality: 'safe',
  stateDirectory: '/nonexistent',
  enrollment: 'enrolled',
} as const;
/** One bump under the 10 wei per gas `maxSpendWei` funds a nonce fill. */
const STEP_CAP = 9n;
const PADDED_GAS = (GAS * 120n) / 100n;

const validator = { id: 'test-validator' } as unknown as Validator;

function mockRpc(estimateGas: bigint = GAS) {
  const answers: Record<string, unknown> = {
    eth_chainId: `0x${base.id.toString(16)}`,
    eth_estimateGas: `0x${estimateGas.toString(16)}`,
    // A base fee high enough that a first bid is the whole per-gas ceiling.
    eth_getBlockByNumber: { baseFeePerGas: '0x3e8' },
    eth_feeHistory: {
      oldestBlock: '0x1',
      baseFeePerGas: ['0x3e8', '0x3e8'],
      gasUsedRatio: [0.5],
      reward: [['0x5']],
    },
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (
    _url: unknown,
    init?: { body?: string },
  ) => {
    const body = JSON.parse(init?.body ?? '{}') as { id: number; method: string };
    return body.method in answers
      ? Response.json({ jsonrpc: '2.0', id: body.id, result: answers[body.method] })
      : Response.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: MethodNotFoundRpcError.code, message: `unmocked ${body.method}` },
        });
  }) as unknown as typeof fetch);
}

function captureLogger() {
  const events: { level: LogLevel; event: string; fields?: Record<string, unknown> }[] = [];
  const make = (level: LogLevel) => (event: string, fields?: Record<string, unknown>) => {
    events.push({ level, event, fields });
  };
  const logger = {
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
  } as unknown as BotLogger;
  return { logger, events };
}

const spec = (limits: TransactionKernelLimits = LIMITS) => {
  const { logger, events } = captureLogger();
  const kernel = transactionKernelSpec({
    settings: { ...SETTINGS, ...limits },
    limits,
    validator,
    account,
    chain: base,
    client: createPublicClient({ chain: base, transport: http(RPC_URL, { retryCount: 0 }) }),
    endpoints: rpcEndpoints(base, RPC_URL),
    effectTimeoutMs: 1_000,
    logger,
  });
  return { ...kernel, events };
};

const guard = { signal: new AbortController().signal, mayAct: () => true };
const exec: Hex = `${EXECUTOR_SELECTOR}${'00'.repeat(64)}`;

const bid = (overrides: Partial<TxBid> = {}): TxBid => ({
  nonce: 3,
  level: 1,
  kind: 'step',
  fee: LIMITS.maxSpendWei,
  recoveryFee: LIMITS.maxSpendWei,
  ...overrides,
});

const signTx = async (
  kernel: ReturnType<typeof spec>,
  payload: { to: string; data: string },
  overrides: Partial<TxBid> = {},
) =>
  (await kernel.live.effects.signTx(
    { kind: 'tx', ...payload, value: 0n },
    bid(overrides),
    guard,
  )) as SignedTx;

describe('kernel ledger file names', () => {
  const account = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';

  it("reads back the account a ledger's name holds, on its own chain only", () => {
    const name = kernelLedgerName(8453, account);

    expect(name).toBe('kernel-8453-0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a.json');
    expect(kernelLedgerAccount(8453, name)).toBe(account);
    expect(kernelLedgerAccount(1, name)).toBeUndefined();
    expect(kernelLedgerAccount(8453, 'strategy-8453.json')).toBeUndefined();
  });

  it('refuses a name shaped as a ledger that names no address', () => {
    expect(() => kernelLedgerAccount(8453, 'kernel-8453-0x1234.json')).toThrow(InvalidAddressError);
  });
});

describe('transactionKernelConfig', () => {
  it('authorizes only its targets and caps native exposure at four spend ceilings', () => {
    const config = transactionKernelConfig(LIMITS, base, { account: account.address, validator });
    expect(config.chainId).toBe(base.id);
    expect(config.account).toBe(account.address);
    expect(config.validators).toStrictEqual([validator]);
    expect(config.policy).toStrictEqual({ targets: [EXECUTOR], recoveryTargets: [] });
    expect(config.caps).toStrictEqual({ native: 4n * LIMITS.maxSpendWei });
    expect(config.feeReserve).toBe(LIMITS.maxSpendWei);
    expect(config.stuckBlocks).toBe(50);
  });

  it('converts the latch bound per chain, so a fast chain gives recovery as long as Base', () => {
    const robinhood = { id: 4663 };
    const config = (chain: { id: number }) =>
      transactionKernelConfig({ ...LIMITS, stuckMs: 8_000 }, chain, {
        account: account.address,
        validator,
      });
    expect(
      [config(base), config(mainnet), config(robinhood)].map((c) => c.latchBoundBlocks),
    ).toEqual([1_000, 17, 2_000]);
    expect(config(base).stuckBlocks).toBe(40);
    expect(config(robinhood).stuckBlocks).toBe(80);
  });

  it('converts the simulation lag per chain, never under the three blocks mainnet keeps', () => {
    const robinhood = { id: 4663 };
    const config = (chain: { id: number }) =>
      transactionKernelConfig(LIMITS, chain, { account: account.address, validator });
    expect(
      [config(base), config(mainnet), config(robinhood)].map((c) => c.maxSimLagBlocks),
    ).toEqual([30, 3, 60]);
  });

  it('refuses a chain kit has no block time for, whatever viem declares', () => {
    expect(() =>
      transactionKernelConfig(LIMITS, optimism, { account: account.address, validator }),
    ).toThrow(MissingBlockTimeError);
  });
});

describe('transactionKernelSpec construction', () => {
  it('retains blocks for a reorg window in time, at least 128 blocks deep on mainnet', () => {
    const { logger } = captureLogger();
    const reorgDepth = (chain: Chain) =>
      transactionKernelSpec({
        settings: SETTINGS,
        limits: LIMITS,
        validator,
        account,
        chain,
        client: createPublicClient({ chain, transport: http(RPC_URL) }),
        endpoints: rpcEndpoints(chain, RPC_URL),
        effectTimeoutMs: 1_000,
        logger,
      }).live.reorgDepth;
    const robinhood = defineChain({ ...base, id: 4663 });
    expect([base, mainnet, robinhood].map(reorgDepth)).toEqual([3_000, 128, 6_000]);
  });

  it('refuses a finality depth its reorg window cannot reach, with the window to stay under', () => {
    const { logger } = captureLogger();
    const build = (depth: number) =>
      transactionKernelSpec({
        settings: { ...SETTINGS, finality: { depth } },
        limits: LIMITS,
        validator,
        account,
        chain: base,
        client: createPublicClient({ chain: base, transport: http(RPC_URL) }),
        endpoints: rpcEndpoints(base, RPC_URL),
        effectTimeoutMs: 1_000,
        logger,
      });
    expect(() => build(3_000)).toThrow(FinalityBeyondWindowError);
    expect(() => build(3_000)).toThrow('choose a depth below 3000');
    expect(build(2_999).live.reorgDepth).toBe(3_000);
  });

  it('refuses an invalid required finality rule at construction', () => {
    const { logger } = captureLogger();
    expect(() =>
      transactionKernelSpec({
        settings: { ...SETTINGS, finality: 'latest' as never },
        limits: LIMITS,
        validator,
        account,
        chain: base,
        client: createPublicClient({ chain: base, transport: http(RPC_URL) }),
        endpoints: rpcEndpoints(base, RPC_URL),
        effectTimeoutMs: 1_000,
        logger,
      }),
    ).toThrow('finality must be safe, finalized, or a non-negative integer depth');
  });

  it.each([
    [
      'a fee refusal',
      poisoned(new FeeLimitError('the fee ceiling cannot fund the estimated gas')),
      'fee_limit',
    ],
    [
      'a node-prepared transaction that fails the signer',
      poisoned(new PreparedTransactionError('the prepared transaction has no gas limit')),
      'prepared_transaction_invalid',
    ],
    ['a policy refusal', poisoned(new PolicyViolationError(SECRET, 'target')), 'policy_violation'],
    ['a withdrawn signature', poisoned(new SignWithdrawnError()), 'sign_withdrawn'],
    ['a typed sign refusal', poisoned(new NoTypedSignerError()), 'typed_sign_refused'],
    ['a signer failure', poisoned(new SignerAccountError('kms-sign')), 'signer_account'],
    ['a wrapped revert', wrapped(new ExecutionRevertedError({ message: SECRET })), 'reverted'],
    [
      'an RPC error that only says it reverted',
      poisoned(
        new InvalidParamsRpcError(
          poisoned(
            new RpcRequestError({
              body: {},
              url: LEAK_URL,
              error: { code: -32602, message: 'execution reverted' },
            }),
          ),
        ),
      ),
      'rpc_failed',
    ],
    [
      'a wrapped RPC timeout',
      wrapped(new TimeoutError({ body: {}, url: LEAK_URL })),
      'rpc_timeout',
    ],
    [
      'a wrapped throttled request',
      wrapped(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 429 })),
      'rpc_throttled',
    ],
    [
      'an RPC limit error',
      poisoned(
        new LimitExceededRpcError(
          poisoned(
            new RpcRequestError({
              body: {},
              url: LEAK_URL,
              error: { code: -32005, message: SECRET },
            }),
          ),
        ),
      ),
      'rpc_throttled',
    ],
    [
      'a wrapped RPC failure',
      wrapped(new HttpRequestError({ url: LEAK_URL, body: {}, details: SECRET, status: 500 })),
      'rpc_failed',
    ],
    ['any other error', poisoned(new Error(SECRET)), 'unknown'],
    ['a non-error', `${LEAK_URL} ${SECRET}`, 'unknown'],
    ['a value that throws when inspected', revoked(), 'unknown'],
  ])('logs a fixed code and no error text for %s', (_, error, code) => {
    const kernel = spec();
    kernel.live.onError('effect', error);
    expect(kernel.events).toHaveLength(1);
    expect(leaves(kernel.events)).toEqual(expect.arrayContaining(['warn', 'effect', code]));
    expect(JSON.stringify(kernel.events)).not.toContain(SECRET);
    expect(JSON.stringify(kernel.events)).not.toContain('rpc.example');
  });
});

describe('transactionKernelSpec nonce reads', () => {
  afterEach(() => vi.restoreAllMocks());

  const head = {
    number: 10,
    hash: `0x${'0a'.repeat(32)}`,
    parentHash: `0x${'09'.repeat(32)}`,
    timestamp: 1_010n,
  };

  /**
   * Reads the nonce twice from a node that finds `head` the first time and fails the second read
   * pinned to it with `code`, and logs that failure.
   */
  const failPinnedRead = async (code: number) => {
    let pinnedReads = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: unknown,
      init?: { body?: string },
    ) => {
      const body = JSON.parse(init?.body ?? '{}') as { id: number; params: unknown[] };
      const at = body.params[1];
      if (at === 'pending') return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x3' });
      if (!isDeepStrictEqual(at, { blockHash: head.hash, requireCanonical: true }))
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: MethodNotFoundRpcError.code, message: 'unpinned nonce read' },
        });
      pinnedReads += 1;
      return Response.json(
        pinnedReads === 1
          ? { jsonrpc: '2.0', id: body.id, result: '0x2' }
          : { jsonrpc: '2.0', id: body.id, error: { code, message: SECRET } },
      );
    }) as unknown as typeof fetch);
    const kernel = spec();
    expect(await kernel.live.chain.nonceAt(head)).toStrictEqual({ latest: 2, pending: 3 });
    await kernel.live.chain.nonceAt(head).then(
      () => expect.unreachable('the pinned read failed'),
      (error: unknown) => kernel.live.onError('nonceAt', error),
    );
    expect(JSON.stringify(kernel.events)).not.toContain(SECRET);
    return kernel.events;
  };

  it.each([
    ['has not seen', ResourceNotFoundRpcError.code],
    ['does not hold canonical', InvalidInputRpcError.code],
  ])('logs a nonce read at a block the node %s at debug, as a lagging node', async (_, code) => {
    const [line, ...rest] = await failPinnedRead(code);
    expect(rest).toStrictEqual([]);
    expect(line?.level).toBe('debug');
    expect(Object.values(line?.fields ?? {})).toEqual(
      expect.arrayContaining(['nonceAt', 'lagging_node']),
    );
  });

  it('logs any other failed nonce read at warn, as before', async () => {
    const [line, ...rest] = await failPinnedRead(InvalidParamsRpcError.code);
    expect(rest).toStrictEqual([]);
    expect(line?.level).toBe('warn');
    expect(Object.values(line?.fields ?? {})).toEqual(
      expect.arrayContaining(['nonceAt', 'rpc_failed']),
    );
  });
});

describe('transactionKernelSpec signer policy', () => {
  afterEach(() => vi.restoreAllMocks());

  it('signs an exec_606BaXt call to the Executor within its ceilings, and reports its bid', async () => {
    mockRpc();
    const kernel = spec();
    const signed = await signTx(kernel, { to: EXECUTOR, data: exec });

    const tx = parseTransaction(signed.raw as Hex);
    expect(signed.hash).toBe(keccak256(signed.raw as Hex));
    expect(tx.to).toBe(EXECUTOR);
    expect(tx.data).toBe(exec);
    expect(tx.gas).toBe(PADDED_GAS);
    expect(tx.maxFeePerGas).toBe(STEP_CAP);
    expect(signed.bid).toStrictEqual({
      maxFeePerGas: STEP_CAP,
      maxPriorityFeePerGas: 3n,
      gas: PADDED_GAS,
    });
  });

  it.each([
    { name: 'another target', to: STRANGER, data: exec, check: 'target' },
    {
      name: 'another selector',
      to: EXECUTOR,
      data: `0x12345678${'00'.repeat(64)}`,
      check: 'selector',
    },
    {
      name: 'calldata over 64 KiB',
      to: EXECUTOR,
      data: `${EXECUTOR_SELECTOR}${'00'.repeat(65_536)}`,
      check: 'maxDataBytes',
    },
  ])('refuses $name before signing', async ({ to, data, check }) => {
    mockRpc();
    const kernel = spec();
    const refusal = signTx(kernel, { to, data });
    await expect(refusal).rejects.toBeInstanceOf(PolicyViolationError);
    await expect(refusal).rejects.toMatchObject({ check });
    expect(kernel.events).toHaveLength(1);
    expect(leaves(kernel.events)).toEqual(expect.arrayContaining(['error', check]));
  });

  it('refuses a fee the kernel offers past the spend ceiling', async () => {
    mockRpc();
    await expect(
      signTx(
        spec(),
        { to: EXECUTOR, data: exec },
        {
          fee: LIMITS.maxFeePerGasWei * GAS,
          recoveryFee: LIMITS.maxFeePerGasWei * NONCE_FILL_MAX_GAS,
        },
      ),
    ).rejects.toMatchObject({ check: 'spend' });
  });

  it('refuses gas above the gas ceiling', async () => {
    mockRpc(LIMITS.maxGasLimit + 1n);
    await expect(
      signTx(spec(), { to: EXECUTOR, data: exec }, { fee: LIMITS.maxSpendWei * 1_000n }),
    ).rejects.toMatchObject({ check: 'gas' });
  });

  it('keeps the targets it was built with when the caller later changes its list', async () => {
    mockRpc();
    const targets = [EXECUTOR];
    const kernel = spec({ ...LIMITS, targets });
    targets.push(STRANGER);
    expect(kernel.live.config.policy.targets).toStrictEqual([EXECUTOR]);
    await expect(signTx(kernel, { to: STRANGER, data: exec })).rejects.toMatchObject({
      check: 'target',
    });
  });

  it('pins the configured selector', async () => {
    mockRpc();
    const selector = '0xabcdef01';
    const kernel = spec({ ...LIMITS, selector });
    await expect(signTx(kernel, { to: EXECUTOR, data: exec })).rejects.toMatchObject({
      check: 'selector',
    });
    const signed = await signTx(kernel, { to: EXECUTOR, data: `${selector}${'00'.repeat(4)}` });
    expect(parseTransaction(signed.raw as Hex).to).toBe(EXECUTOR);
  });

  it('refuses typed data before asking its guard, so the account signs transactions only', async () => {
    const signTypedData = vi.spyOn(account, 'signTypedData');
    const mayAct = vi.fn(() => true);
    const typed: TypedPayload = {
      kind: 'typed',
      domain: { chainId: BigInt(base.id) },
      types: { Root: [{ name: 'root', type: 'bytes32' }] },
      primaryType: 'Root',
      message: { root: `0x${'01'.repeat(32)}` },
    };
    await expect(spec().live.effects.signTyped(typed, { ...guard, mayAct })).rejects.toBeInstanceOf(
      NoTypedSignerError,
    );
    expect(mayAct).not.toHaveBeenCalled();
    expect(signTypedData).not.toHaveBeenCalled();
  });

  describe('nonce fill', () => {
    const fill: TxPayload = { kind: 'tx', to: account.address, data: '0x', value: 0n };
    const signFill = async (kernel: ReturnType<typeof spec>, payload = fill) =>
      (await kernel.live.effects.signTx(payload, bid({ kind: 'fill' }), guard)) as SignedTx;

    it.each([
      ['exec_606BaXt', LIMITS],
      ['a configured selector', { ...LIMITS, selector: '0xabcdef01' as const }],
    ])('signs the kernel fill for an Executor pinned to %s', async (_, limits) => {
      mockRpc();
      const signed = await signFill(spec(limits));
      const tx = parseTransaction(signed.raw as Hex);
      expect(tx.to).toBe(account.address.toLowerCase());
      expect(tx.value ?? 0n).toBe(0n);
      expect(tx.data ?? '0x').toBe('0x');
      expect(tx.gas).toBe(PADDED_GAS);
    });

    it.each([
      { name: 'calldata', payload: { ...fill, data: '0x00' }, gas: GAS, check: 'maxDataBytes' },
      { name: 'another target', payload: { ...fill, to: STRANGER }, gas: GAS, check: 'target' },
      {
        name: 'gas above the fill bound',
        payload: fill,
        gas: NONCE_FILL_MAX_GAS + 1n,
        check: 'gas',
      },
    ])('refuses a fill with $name', async ({ payload, gas, check }) => {
      mockRpc(gas);
      const kernel = spec();
      await expect(signFill(kernel, payload)).rejects.toMatchObject({
        constructor: PolicyViolationError,
        check,
      });
      expect(kernel.events).toHaveLength(1);
      expect(leaves(kernel.events)).toEqual(expect.arrayContaining(['error', check]));
    });

    it('refuses a fill carrying value before reaching the signer', async () => {
      mockRpc();
      await expect(signFill(spec(), { ...fill, value: 1n })).rejects.toThrow(/sends no value/);
    });
  });
});

describe('transactionKernelSpec against a node that does not serve its finality tag', () => {
  it('refuses to start, naming the tag, rather than retrying forever', async () => {
    const block = (n: number) => ({
      number: numberToHex(n),
      hash: `0x${n.toString(16).padStart(64, '0')}`,
      parentHash: `0x${(n - 1).toString(16).padStart(64, '0')}`,
      timestamp: numberToHex(n * 2),
      transactions: [],
    });
    const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === 'eth_getCode') return '0x';
      if (method === 'eth_getTransactionCount') return '0x0';
      if (method !== 'eth_getBlockByNumber') throw new Error(`unexpected ${method}`);
      const tag = params?.[0];
      if (tag === 'safe') throw Object.assign(new Error('invalid block tag'), { code: -32602 });
      return block(tag === 'latest' ? 10 : Number(BigInt(tag as string)));
    };
    const { logger } = captureLogger();
    const { live } = transactionKernelSpec({
      settings: { ...SETTINGS, enrollment: 'enrolling' },
      limits: LIMITS,
      validator,
      account,
      chain: base,
      client: createPublicClient({
        chain: base,
        transport: custom({ request }, { retryCount: 0 }),
      }),
      endpoints: rpcEndpoints(base, RPC_URL),
      effectTimeoutMs: 1_000,
      logger,
    });
    const { runner, nodes } = await startKernel({ ...live, store: new MemoryStore(), pollMs: 5 });
    const deadline = Date.now() + 5_000;
    while (runner.read(nodes.state)?.lifecycle.kind !== 'stopped' && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(runner.read(nodes.state)?.lifecycle).toMatchObject({
      kind: 'stopped',
      outcome: 'refused',
      reason: expect.stringContaining('does not serve the finality tag'),
    });
    await runner.abandon();
  });
});
