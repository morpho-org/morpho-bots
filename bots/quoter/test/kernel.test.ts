import type {
  Command,
  DurableEntry,
  DurableLedger,
  KernelActivity,
  KernelEvent,
  KernelState,
} from '@repo/kernel';
import type { AddressInfo } from 'node:net';
import type { Address, Hex, PrivateKeyAccount, TransactionSerialized } from 'viem';

import {
  EcrecoverRatifierUtils,
  MarketUtils,
  midnightAbi,
  Offer,
  setterRatifierAbi,
  Tree,
} from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { createKernel, validateLedger } from '@repo/kernel';
import { FakeChain, MemoryStore, startKernel } from '@repo/kernel/testing';
import { NONCE_FILL_MAX_GAS } from '@repo/kit';
import {
  blueBuyCallbackData,
  midnightCancellation as cancellation,
  midnightCommitmentId,
  midnightPublicationPlan as publicationPlan,
  midnightRedemption,
} from '@repo/validators';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeFunctionData,
  getAbiItem,
  maxUint256,
  recoverTransactionAddress,
  size,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { MonitoringEvent } from '../src/application/monitoring/monitoring-event';

import { ConfigService } from '../src/config/config.service';
import { fundingSteps } from '../src/infrastructure/engine/quoter-plans';
import { createReadClients } from '../src/infrastructure/provider/read-clients';
import {
  cancellationBatches,
  cancellationFits,
  createKernelLog,
  dryHosting,
  loadQuoterSigner,
  quoterKernelConfig,
  quoterKernelSpec,
  signerFunding,
} from '../src/kernel';
import { localKms } from './fixtures/local-kms';

const CHAIN = 8453;
// Anvil's published development key: a throwaway maker that never holds funds.
const MAKER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const maker = privateKeyToAccount(MAKER_KEY);
const makerSigner = await loadQuoterSigner({
  readOnly: false,
  maker: maker.address,
  method: 'private-key',
  privateKey: MAKER_KEY,
});
const market = {
  chainId: BigInt(CHAIN),
  midnight: getChainAddress(CHAIN, 'midnight'),
  loanToken: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address,
  collateralParams: [
    {
      token: '0x4200000000000000000000000000000000000006' as Address,
      lltv: 770_000_000_000_000_000n,
      liquidationCursor: 250_000_000_000_000_000n,
      oracle: '0x0000000000000000000000000000000000008000' as Address,
    },
  ],
  maturity: BigInt(Date.UTC(2027, 0, 1, 15) / 1000),
  rcfThreshold: 0n,
  enterGate: zeroAddress,
  liquidatorGate: zeroAddress,
};
const marketId = MarketUtils.toId(market);
const NOW = BigInt(Date.UTC(2026, 9, 3) / 1000);

const environment = (ratifier: 'ecrecoverRatifier' | 'setterRatifier') => ({
  CHAIN_ID: String(CHAIN),
  RPC_URL: 'https://rpc.example',
  REFERENCE_RPC_URL: 'https://archive.example',
  MAKER_ADDRESS: maker.address,
  MAKER_PRIVATE_KEY: MAKER_KEY,
  MIDNIGHT_ADDRESS: getChainAddress(CHAIN, 'midnight'),
  LOAN_ASSET_ADDRESS: market.loanToken,
  RATIFIER_ADDRESS: getChainAddress(CHAIN, ratifier),
  MARKET_IDS: marketId,
  REFERENCE_MARKET_ID: marketId,
  NATIVE_RESERVE_WEI: '10',
  MAX_FEE_GWEI: '100',
  MAX_TRANSACTION_SPEND_WEI: '100000000000000000',
  MAX_PUBLICATION_GAS: '5000000',
  MAX_PUBLICATION_DATA_BYTES: '65536',
  MAX_CANCELLATION_GAS: '100000',
  MAX_BATCH_CANCELLATION_GAS: '1000000',
  MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
  MAX_RATIFICATION_GAS: '100000',
  MAX_CONTINUOUS_FEE_CAP: '0',
  KERNEL_ENROLLMENT: 'enrolling',
  MORPHO_API_BASE_URL: 'https://api.example',
  ROUTER_API_BASE_URL: 'https://router.example',
});

const offer = (
  ratifier: Address,
  buy: boolean,
  funding: Pick<Parameters<typeof Offer.create>[0], 'callback' | 'callbackData'> = {},
) => {
  const params: Parameters<typeof Offer.create>[0] = {
    ...funding,
    market,
    buy,
    maker: maker.address,
    start: NOW,
    expiry: market.maturity,
    ratifier,
    tick: 6_000n,
    maxUnits: 1_000_000n,
    continuousFeeCap: 0n,
    ...(buy ? {} : { reduceOnly: true, receiverIfMakerIsSeller: maker.address }),
  };
  return Offer.create(params);
};

/** Drives the real kernel and validator to `running`, as the driver would at start. */
const runningKernel = (config: ConfigService) => {
  const kernel = createKernel(quoterKernelConfig(config, maker.address));
  let state: KernelState = kernel.initialState();
  const commands: Command[] = [];
  const send = (event: KernelEvent) => {
    const result = kernel.reduce(state, event);
    state = result.state;
    commands.push(...result.commands);
    return result.commands;
  };
  const now = Number(NOW) * 1_000;
  send({ type: 'Start', ledger: null, enrollment: 'enrolling', now, accountCode: '0x' });
  const block = { number: 10, hash: `0x${'0a'.repeat(32)}`, timestamp: NOW };
  send({ type: 'Head', ...block, finalized: 8, finalizedTimestamp: NOW });
  send({ type: 'NonceAt', block: 10, blockHash: block.hash, latest: 0, pending: 0, safe: 0 });
  for (const command of commands.filter((command) => command.type === 'flush'))
    send({ type: 'Flushed', seq: command.seq });
  expect(state.lifecycle.kind).toBe('running');
  return { send, state: () => state, now, block };
};

const notices = (commands: readonly Command[]) =>
  commands.flatMap((command) => (command.type === 'notify' ? [command.notice] : []));

const submit = (
  harness: ReturnType<typeof runningKernel>,
  intentId: string,
  steps: Parameters<typeof publicationPlan>[0] extends never ? never : unknown,
) =>
  harness.send({
    type: 'Submit',
    plan: {
      intentId,
      steps: steps as never,
      notAfter: harness.now + 60_000,
      basisBlock: harness.block.number,
    },
  });

describe('quoter kernel reorg window', () => {
  test.each([
    [8453, 3_000],
    [1, 128],
  ])('retains ten minutes with a 128-block minimum for chain %i', (chainId, depth) => {
    const config = ConfigService.from({
      ...environment('ecrecoverRatifier'),
      CHAIN_ID: String(chainId),
      MIDNIGHT_ADDRESS: getChainAddress(chainId, 'midnight'),
      RATIFIER_ADDRESS: getChainAddress(chainId, 'ecrecoverRatifier'),
    });
    expect(
      quoterKernelSpec({ config, signer: makerSigner, client: createReadClients(config).chain })
        .hosting.reorgDepth,
    ).toBe(depth);
    expect(dryHosting(config).reorgDepth).toBe(depth);
  });

  test.each([
    [
      8453,
      {
        maxSimLagBlocks: 30,
        maxEvidenceAgeBlocks: 1_200,
        retiredRetentionBlocks: 1_200,
        stuckBlocks: 100,
        latchBoundBlocks: 1_000,
      },
    ],
    [
      1,
      {
        maxSimLagBlocks: 3,
        maxEvidenceAgeBlocks: 128,
        retiredRetentionBlocks: 128,
        stuckBlocks: 10,
        latchBoundBlocks: 100,
      },
    ],
  ])('converts each kernel window from a time for chain %i', (chainId, windows) => {
    const config = ConfigService.from({
      ...environment('ecrecoverRatifier'),
      CHAIN_ID: String(chainId),
      MIDNIGHT_ADDRESS: getChainAddress(chainId, 'midnight'),
      RATIFIER_ADDRESS: getChainAddress(chainId, 'ecrecoverRatifier'),
    });
    expect(quoterKernelConfig(config, maker.address)).toMatchObject(windows);
  });

  test.each([132, 154, 2_999, 3_000, 3_001])(
    'keeps the startup refusal boundary at lag %i',
    async (lag) => {
      const config = ConfigService.from(environment('ecrecoverRatifier'));
      const hosting = quoterKernelSpec({
        config,
        signer: makerSigner,
        client: createReadClients(config).chain,
      }).hosting;
      const chain = new FakeChain();
      chain.height = 5_000;
      chain.finalityLag = lag;
      const { runner, nodes, stopped } = await startKernel({
        ...hosting,
        chain,
        store: new MemoryStore(),
        effects: chain.effects,
        now: () => 0,
      });
      try {
        if (lag >= hosting.reorgDepth) {
          await expect(stopped).resolves.toMatchObject({
            outcome: 'refused',
            reason: `the finalized block lags the head by ${lag} blocks, past the 3000-block reorg window`,
          });
        } else {
          await vi.waitFor(() => expect(runner.read(nodes.state)?.lifecycle.kind).toBe('running'));
          expect(runner.read(nodes.state)?.finalized.number).toBe(chain.height - lag);
        }
      } finally {
        await runner.abandon();
      }
    },
  );
});

describe('quoter dry kernel', () => {
  afterEach(() => vi.restoreAllMocks());

  const NO_CALL = { kind: 'tx', to: zeroAddress, data: '0x', value: 0n } as const;
  const stored = (id: string, held: Partial<DurableEntry> = {}): DurableEntry => ({
    spec: { id, exposure: 'inclusion', resources: {}, cap: 0n, expiry: 0n, neutralizer: NO_CALL },
    state: 'live',
    intentId: 'ladder:publish:1',
    validator: 'test@1',
    creators: [4],
    deadCreators: [],
    origin: { payload: NO_CALL },
    consumedFinal: 5n,
    compensate: true,
    affirmedBy: 1_234,
    ...held,
  });

  test('starts from every stored entry as stored, and one being withdrawn handed back to its prior state, affirmed now', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(9_000_000);
    const config = ConfigService.from(environment('ecrecoverRatifier'));
    const live = stored('live', { prior: 'exposed' });
    const revoking = stored('revoking', {
      state: 'revoking',
      prior: 'live',
      neutralizing: { nonce: 3 },
    });

    const ledger = await dryHosting(config, { live, revoking }).store.read();

    expect(validateLedger(ledger, quoterKernelConfig(config, maker.address))).toBe(ledger);
    const { neutralizing: _, ...handedBack } = revoking;
    expect((ledger as DurableLedger).entries).toStrictEqual({
      live,
      revoking: { ...handedBack, state: 'live', affirmedBy: 9_000_000 },
    });
  });
});

describe('quoter kernel plans', () => {
  test('signs an Ecrecover ratification, then publishes through the validator to simulation', async () => {
    const config = ConfigService.from(environment('ecrecoverRatifier'));
    const tree = Tree.create([offer(getChainAddress(CHAIN, 'ecrecoverRatifier'), false)]);
    const plan = publicationPlan({
      chainId: CHAIN,
      maker: maker.address,
      signer: maker.address,
      tree,
      ratifier: 'ecrecover',
    });
    const harness = runningKernel(config);

    const admitted = submit(harness, 'ladder:publish', plan.steps);
    expect(notices(admitted)).toEqual(['admitted']);
    const sign = admitted.find((command) => command.type === 'sign');
    if (sign?.type !== 'sign' || sign.payload.kind !== 'typed')
      throw new Error('expected a typed signature');

    const typedData: Parameters<typeof maker.signTypedData>[0] = EcrecoverRatifierUtils.typedData({
      tree,
      chainId: CHAIN,
    });
    const signature = await maker.signTypedData(typedData);
    const afterSign = harness.send({ type: 'Signed', request: sign.request, signature });
    const materialize = afterSign.find((command) => command.type === 'materialize');
    if (materialize?.type !== 'materialize')
      throw new Error('expected the publication to be built');

    const built = await plan.materialize(materialize, new AbortController().signal);
    const afterBuild = harness.send({
      type: 'Materialized',
      request: materialize.request,
      ...built,
    });
    expect(notices(afterBuild)).toEqual([]);
    expect(afterBuild.map((command) => command.type)).toContain('simulate');
    expect(harness.state().entries[midnightCommitmentId(tree.offers[0]!.group)]?.state).toBe(
      'signed',
    );
  });

  test('ratifies a Setter root, then validates the exact publication before building it', async () => {
    const config = ConfigService.from(environment('setterRatifier'));
    const tree = Tree.create([offer(getChainAddress(CHAIN, 'setterRatifier'), false)]);
    const validated: Hex[] = [];
    const plan = publicationPlan({
      chainId: CHAIN,
      maker: maker.address,
      signer: maker.address,
      tree,
      ratifier: 'setter',
      validate: async (publication) => void validated.push(publication),
    });
    const harness = runningKernel(config);

    const admitted = submit(harness, 'bootstrap:publish', plan.steps);
    expect(notices(admitted)).toEqual(['admitted']);
    expect(admitted.map((command) => command.type)).toContain('simulate');

    const built = await plan.materialize(
      { type: 'materialize', request: 0, intentId: 'bootstrap:publish', step: 1, signatures: [] },
      new AbortController().signal,
    );
    expect(validated).toEqual([built.payload.kind === 'tx' ? built.payload.data : undefined]);
  });

  test('refuses a buy beyond the configured loan cap, and a cancel of a group it does not hold', () => {
    const config = ConfigService.from(environment('ecrecoverRatifier'));
    const tree = Tree.create([offer(getChainAddress(CHAIN, 'ecrecoverRatifier'), true)]);
    const harness = runningKernel(config);
    const plan = publicationPlan({
      chainId: CHAIN,
      maker: maker.address,
      signer: maker.address,
      tree,
      ratifier: 'ecrecover',
    });
    expect(notices(submit(harness, 'ladder:buy', plan.steps))).toEqual(['refused']);

    const foreign: Hex = `0x${'99'.repeat(32)}`;
    expect(
      notices(
        submit(harness, 'invalidation:cancel', [
          { kind: 'tx', payload: cancellation(CHAIN, maker.address, [foreign]) },
        ]),
      ),
    ).toEqual(['refused']);
  });

  test('keeps the loan cap with a Blue callback, and reads every buy against it', async () => {
    const blueMarket = {
      loanToken: market.loanToken,
      collateralToken: market.collateralParams[0]!.token,
      oracle: market.collateralParams[0]!.oracle,
      irm: '0x8888888888888888888888888888888888888888' as Address,
      lltv: 860_000_000_000_000_000n,
    };
    const callback: Address = '0x9999999999999999999999999999999999999999';
    const funded = await ConfigService.load(
      {
        ...environment('ecrecoverRatifier'),
        CALLBACK_ADDRESS: callback,
        CALLBACK_BLUE_MARKET_ID: `0x${'ab'.repeat(32)}`,
      },
      {
        cwd: await mkdtemp(join(tmpdir(), 'quoter-kernel-')),
        readBlueMarketParams: async () => blueMarket,
      },
    );
    const kernelConfig = quoterKernelConfig(funded, maker.address);
    expect(kernelConfig.caps).toEqual(
      quoterKernelConfig(ConfigService.from(environment('ecrecoverRatifier')), maker.address).caps,
    );

    const ecrecover = getChainAddress(CHAIN, 'ecrecoverRatifier');
    const read = (tree: Tree) => {
      const [sign] = publicationPlan({
        chainId: CHAIN,
        maker: maker.address,
        signer: maker.address,
        tree,
        ratifier: 'ecrecover',
      }).steps;
      return kernelConfig.validators[0]!.read(sign!.payload!, sign!.witness, {
        account: maker.address,
        chainId: CHAIN,
      });
    };
    const fundedBuy = offer(ecrecover, true, {
      callback,
      callbackData: blueBuyCallbackData(blueMarket),
    });
    expect(read(Tree.create([fundedBuy]))).toMatchObject({ ok: true });
    expect(read(Tree.create([offer(ecrecover, true)]))).toMatchObject({
      ok: false,
      reason: 'buy offer does not name the configured callback',
    });
  });

  test('bounds the kernel from configuration alone', () => {
    const config = ConfigService.from(environment('ecrecoverRatifier'));
    const kernelConfig = quoterKernelConfig(config, maker.address);
    expect(kernelConfig.account).toBe(maker.address);
    expect(kernelConfig.feeReserve).toBe(config.writePolicy!.maxTransactionSpendWei);
    expect(kernelConfig.caps).toEqual({
      [`loan:${market.loanToken.toLowerCase()}`]: 2n * config.setup.requiredAllowance,
      native: 16n * config.writePolicy!.maxTransactionSpendWei,
    });
    expect(kernelConfig.policy.recoveryTargets).toEqual([getChainAddress(CHAIN, 'midnight')]);
    expect(
      kernelConfig.validators.map((v) => ({ id: `${v.id}@${v.version}`, accepts: v.accepts })),
    ).toEqual([{ id: 'midnight-offers@6', accepts: [2, 3, 4, 5] }]);
    expect(cancellation(CHAIN, maker.address, [`0x${'11'.repeat(32)}`]).to).toBe(
      kernelConfig.policy.recoveryTargets[0],
    );
  });
});

/** Answers the signer's RPC reads, estimating `gas` for every transaction. */
const stubRpc = (gas: bigint) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const { id, method } = JSON.parse(init.body) as { id: number; method: string };
      const results: Record<string, unknown> = {
        eth_chainId: `0x${CHAIN.toString(16)}`,
        eth_estimateGas: `0x${gas.toString(16)}`,
        eth_getBlockByNumber: {
          number: '0xa',
          hash: `0x${'0a'.repeat(32)}`,
          parentHash: `0x${'09'.repeat(32)}`,
          timestamp: `0x${NOW.toString(16)}`,
          baseFeePerGas: '0x3b9aca00',
          gasLimit: '0x1c9c380',
          gasUsed: '0x0',
          transactions: [],
        },
      };
      if (method === 'eth_fillTransaction')
        return Response.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32_601, message: 'not found' },
        });
      if (!(method in results)) throw new Error(`unexpected RPC ${method}`);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }));
    }),
  );

const signTx = (
  config: ConfigService,
  to: Address,
  { data, writeEvent }: { data: Hex; writeEvent?: (event: MonitoringEvent) => void },
) =>
  quoterKernelSpec({
    config,
    signer: makerSigner,
    client: createReadClients(config).chain,
    ...(writeEvent && { writeEvent }),
  }).hosting.effects.signTx(
    { kind: 'tx', to, data, value: 0n },
    { nonce: 0, level: 1, kind: 'step', fee: 10n ** 17n, recoveryFee: 10n ** 17n },
    { signal: new AbortController().signal, mayAct: () => true },
  );

const setConsumed = encodeFunctionData({
  abi: midnightAbi,
  functionName: 'setConsumed',
  args: [`0x${'11'.repeat(32)}`, 1n, maker.address],
});

describe('quoter signing policy', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Distinct per-operation calldata caps, so a rule that reads another operation's cap fails.
  const setter = () =>
    ConfigService.from({
      ...environment('setterRatifier'),
      MAX_PUBLICATION_DATA_BYTES: '4096',
      MAX_BATCH_CANCELLATION_DATA_BYTES: '2048',
    });
  const midnight = getChainAddress(CHAIN, 'midnight');

  test('signs a cancellation within its own gas and calldata ceilings', async () => {
    stubRpc(100_000n);
    await expect(signTx(setter(), midnight, { data: setConsumed })).resolves.toMatchObject({
      hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    });
  });

  test('signs the kernel nonce fill, and refuses one above its gas bound', async () => {
    stubRpc(21_000n);
    await expect(signTx(setter(), maker.address, { data: '0x' })).resolves.toMatchObject({
      hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    });
    stubRpc(NONCE_FILL_MAX_GAS + 1n);
    const events: MonitoringEvent[] = [];
    await expect(
      signTx(setter(), maker.address, { data: '0x', writeEvent: (event) => events.push(event) }),
    ).rejects.toMatchObject({ name: 'PolicyViolationError', check: 'gas' });
    expect(events).toEqual([
      {
        event: 'signer.policy_violation',
        check: 'gas',
        reason: expect.any(String),
        to: maker.address,
        nonce: 0,
      },
    ]);
  });

  /** Calldata of exactly `bytes` bytes, led by `selector` when the operation has one. */
  const sized = (bytes: number, selector = '0x') =>
    `${selector}${'01'.repeat(bytes - (selector.length - 2) / 2)}` as Hex;
  const multicall = toFunctionSelector('multicall(bytes[])');
  const ratify = toFunctionSelector('setIsRootRatified(address,bytes32,bool)');
  const mempool = () => getChainAddress(CHAIN, 'midnightMempool');
  const setterRatifier = () => getChainAddress(CHAIN, 'setterRatifier');

  test.each([
    { name: 'a batch cancellation', to: () => midnight, bytes: 2048, selector: multicall },
    { name: 'a publication', to: mempool, bytes: 4096, selector: '0x' },
    { name: 'a ratification', to: setterRatifier, bytes: 100, selector: ratify },
  ])('signs $name at exactly its own calldata cap', async ({ to, bytes, selector }) => {
    stubRpc(50_000n);
    await expect(signTx(setter(), to(), { data: sized(bytes, selector) })).resolves.toMatchObject({
      hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    });
  });

  test.each([
    {
      name: 'a batch cancellation one byte over its own cap, though under the publication cap',
      to: () => midnight,
      bytes: 2049,
      selector: multicall,
    },
    { name: 'a publication one byte over its cap', to: mempool, bytes: 4097, selector: '0x' },
    {
      name: 'a ratification one byte over its cap',
      to: setterRatifier,
      bytes: 101,
      selector: ratify,
    },
  ])('refuses to sign $name', async ({ to, bytes, selector }) => {
    stubRpc(50_000n);
    await expect(signTx(setter(), to(), { data: sized(bytes, selector) })).rejects.toMatchObject({
      name: 'PolicyViolationError',
      check: 'maxDataBytes',
    });
  });

  test.each([
    {
      name: 'a cancellation above MAX_CANCELLATION_GAS',
      gas: 100_001n,
      to: () => midnight,
      data: setConsumed,
      check: 'gas',
    },
    {
      name: 'a cancellation carrying more calldata than one call',
      gas: 50_000n,
      to: () => midnight,
      data: `${setConsumed}${'00'.repeat(32)}` as Hex,
      check: 'maxDataBytes',
    },
    {
      name: 'a batch cancellation above MAX_BATCH_CANCELLATION_GAS',
      gas: 1_000_001n,
      to: () => midnight,
      data: encodeFunctionData({ abi: midnightAbi, functionName: 'multicall', args: [[]] }),
      check: 'gas',
    },
    {
      name: 'a Midnight call no rule names',
      gas: 50_000n,
      to: () => midnight,
      data: '0xdeadbeef' as Hex,
      check: 'selector',
    },
    {
      name: 'a publication above MAX_PUBLICATION_GAS',
      gas: 5_000_001n,
      to: () => getChainAddress(CHAIN, 'midnightMempool'),
      data: '0x01' as Hex,
      check: 'gas',
    },
    {
      name: 'a ratification above MAX_RATIFICATION_GAS',
      gas: 100_001n,
      to: () => getChainAddress(CHAIN, 'setterRatifier'),
      data: encodeFunctionData({
        abi: setterRatifierAbi,
        functionName: 'setIsRootRatified',
        args: [maker.address, `0x${'22'.repeat(32)}`, true],
      }),
      check: 'gas',
    },
    {
      name: 'a nonce fill carrying calldata',
      gas: 21_000n,
      to: () => maker.address,
      data: '0x00' as Hex,
      check: 'maxDataBytes',
    },
    {
      name: 'a target outside the configured contracts',
      gas: 21_000n,
      to: () => market.loanToken,
      data: '0x' as Hex,
      check: 'target',
    },
  ])('refuses to sign $name', async ({ gas, to, data, check }) => {
    stubRpc(gas);
    await expect(signTx(setter(), to(), { data })).rejects.toMatchObject({
      name: 'PolicyViolationError',
      check,
    });
  });
});

describe('quoter redemption signing policy', () => {
  afterEach(() => vi.unstubAllGlobals());

  const midnight = getChainAddress(CHAIN, 'midnight');
  const withdraw = toFunctionSelector(getAbiItem({ abi: midnightAbi, name: 'withdraw' }));
  const redemption = midnightRedemption(CHAIN, maker.address, { market, units: 1_000n })
    .data as Hex;
  const redeeming = () => ConfigService.from(environment('setterRatifier'));
  /** `MAX_REDEMPTION_GAS` in `src/kernel.ts`. */
  const maxRedemptionGas = 600_000n;
  /** A `withdraw` naming a market with Midnight's maximum of 128 collaterals. */
  const widestRedemption = 4 + 32 * 13 + 32 * 4 * 128;

  test('signs a redemption at MAX_REDEMPTION_GAS, and at its widest market', async () => {
    stubRpc(maxRedemptionGas);
    await expect(signTx(redeeming(), midnight, { data: redemption })).resolves.toMatchObject({
      hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    });
    await expect(
      signTx(redeeming(), midnight, {
        data: `${withdraw}${'01'.repeat(widestRedemption - 4)}` as Hex,
      }),
    ).resolves.toMatchObject({ hash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
  });

  test('signs a redemption with its gas headroom under its own ceiling, not the smallest rule', async () => {
    stubRpc(200_000n);
    await expect(signTx(redeeming(), midnight, { data: redemption })).resolves.toMatchObject({
      bid: { gas: 240_000n },
    });
    stubRpc(1_000_000n);
    await expect(
      signTx(redeeming(), getChainAddress(CHAIN, 'midnightMempool'), { data: '0x01' }),
    ).resolves.toMatchObject({ bid: { gas: 1_200_000n } });
  });

  test.each([
    {
      name: 'a redemption above MAX_REDEMPTION_GAS',
      gas: maxRedemptionGas + 1n,
      data: redemption,
      check: 'gas',
    },
    {
      name: 'a redemption wider than any market Midnight accepts',
      gas: 50_000n,
      data: `${withdraw}${'01'.repeat(widestRedemption - 3)}` as Hex,
      check: 'maxDataBytes',
    },
  ])('refuses to sign $name', async ({ gas, data, check }) => {
    stubRpc(gas);
    await expect(signTx(redeeming(), midnight, { data })).rejects.toMatchObject({
      name: 'PolicyViolationError',
      check,
    });
  });
});

describe('quoter kernel identity', () => {
  const strangerKey = `0x${'22'.repeat(32)}` as const;
  const stranger = privateKeyToAccount(strangerKey);
  const kmsConfig = () =>
    ConfigService.from({
      ...environment('ecrecoverRatifier'),
      MAKER_PRIVATE_KEY: undefined,
      MAX_RATIFICATION_GAS: undefined,
      KEY_STORAGE_METHOD: 'aws',
      AWS_KMS_KEY_ID: 'alias/quoter',
      AWS_REGION: 'eu-west-1',
      SIGNER_NATIVE_RESERVE_WEI: '10',
    });
  const kmsSigner = (key: PrivateKeyAccount) =>
    loadQuoterSigner(
      {
        readOnly: false,
        maker: maker.address,
        method: 'aws',
        keyId: 'alias/quoter',
        region: 'eu-west-1',
      },
      { kms: localKms(key) },
    );

  test('refuses a local signer that is not the configured maker', async () => {
    const signer = await loadQuoterSigner({
      readOnly: false,
      maker: stranger.address,
      method: 'private-key',
      privateKey: strangerKey,
    });
    const config = ConfigService.from(environment('setterRatifier'));
    expect(() =>
      quoterKernelSpec({ config, signer, client: createReadClients(config).chain }),
    ).toThrow(expect.objectContaining({ operation: 'signer-identity-mismatch' }));
  });

  test('refuses a local signer under a KMS configuration, and accepts a KMS delegate', async () => {
    const config = kmsConfig();
    expect(() =>
      quoterKernelSpec({ config, signer: makerSigner, client: createReadClients(config).chain }),
    ).toThrow(expect.objectContaining({ operation: 'signer-identity-mismatch' }));
    const delegate = await kmsSigner(stranger);
    expect(
      quoterKernelSpec({ config, signer: delegate, client: createReadClients(config).chain })
        .signer,
    ).toBe(stranger.address);
  });

  test('refuses a signer it did not load', () => {
    const config = ConfigService.from(environment('setterRatifier'));
    const forged = { address: maker.address } as Parameters<typeof quoterKernelSpec>[0]['signer'];
    expect(() =>
      quoterKernelSpec({ config, signer: forged, client: createReadClients(config).chain }),
    ).toThrow(expect.objectContaining({ operation: 'configuration' }));
  });

  test('refuses a read-only configuration', () => {
    const config = ConfigService.from(environment('setterRatifier'), { readOnly: true });
    expect(() =>
      quoterKernelSpec({ config, signer: makerSigner, client: createReadClients(config).chain }),
    ).toThrow(expect.objectContaining({ operation: 'configuration' }));
  });

  test('signs with the delegate KMS key', async () => {
    stubRpc(100_000n);
    try {
      const signed = await quoterKernelSpec({
        config: kmsConfig(),
        signer: await kmsSigner(stranger),
        client: createReadClients(kmsConfig()).chain,
      }).hosting.effects.signTx(
        { kind: 'tx', to: getChainAddress(CHAIN, 'midnight'), data: setConsumed, value: 0n },
        { nonce: 0, level: 1, kind: 'step', fee: 10n ** 17n, recoveryFee: 10n ** 17n },
        { signal: new AbortController().signal, mayAct: () => true },
      );
      if (signed === 'capped') throw new Error('capped');
      expect(
        await recoverTransactionAddress({
          serializedTransaction: signed.raw as TransactionSerialized,
        }),
      ).toBe(stranger.address);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('quoter signer', () => {
  const privateKey = `0x${'11'.repeat(32)}` as const;
  const keyMaker = privateKeyToAccount(privateKey);
  const stranger = privateKeyToAccount(`0x${'22'.repeat(32)}`).address;

  test('exposes only its address, never the account it signs with', async () => {
    const signer = await loadQuoterSigner({
      readOnly: false,
      maker: keyMaker.address,
      method: 'private-key',
      privateKey,
    });
    expect(signer).toStrictEqual({ address: keyMaker.address });
    expect(Object.getOwnPropertySymbols(signer)).toHaveLength(0);
    expect(Object.isFrozen(signer)).toBe(true);
  });

  test('rejects a local private key that does not derive the configured maker', async () => {
    await expect(
      loadQuoterSigner({ readOnly: false, maker: stranger, method: 'private-key', privateKey }),
    ).rejects.toMatchObject({ operation: 'signer-address' });
  });

  test('rejects a decrypted keystore that does not derive the configured maker', async () => {
    await expect(
      loadQuoterSigner(
        {
          readOnly: false,
          maker: stranger,
          method: 'keystore',
          path: '/secure/maker.json',
          password: 'not-reported',
        },
        { readFile: async () => '{}', decryptKeystore: async () => privateKey },
      ),
    ).rejects.toMatchObject({ operation: 'signer-address' });
  });

  test('rejects an AWS KMS key that derives the funded maker', async () => {
    await expect(
      loadQuoterSigner(
        {
          readOnly: false,
          maker: keyMaker.address,
          method: 'aws',
          keyId: 'alias/quoter',
          region: 'eu-west-1',
        },
        { kms: localKms(keyMaker) },
      ),
    ).rejects.toMatchObject({ operation: 'signer-address' });
  });
});

describe('quoter kernel log', () => {
  test('writes one record per resolved winner when nonces resolve and prune in one transition', () => {
    const events: MonitoringEvent[] = [];
    const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
    const resolved = (nonce: number, success: boolean): KernelActivity[] => [
      {
        type: 'resolved',
        nonce,
        block: 10,
        blockHash: hash(10),
        winner: hash(nonce),
        success,
        confirmed: success,
      },
      { type: 'final', nonce, hashes: [hash(nonce)] },
    ];

    createKernelLog((event) => void events.push(event))([
      ...resolved(7, true),
      ...resolved(8, false),
    ]);

    expect(events).toHaveLength(2);
  });
});

/** A JSON-RPC endpoint serving one block at every tag, and `balance` for `eth_getBalance`. */
const rpcServing = async (balance: () => Hex) => {
  const block = {
    number: '0x64',
    hash: `0x${'ab'.repeat(32)}`,
    parentHash: `0x${'cd'.repeat(32)}`,
    timestamp: '0x6900f000',
    transactions: [],
  };
  const server = createServer((incoming, outgoing) => {
    let body = '';
    incoming.on('data', (chunk) => (body += chunk));
    incoming.on('end', () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      const reply = (fields: object) => {
        outgoing.writeHead(200, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ jsonrpc: '2.0', id, ...fields }));
      };
      if (method !== 'eth_getBalance') return reply({ result: block });
      try {
        reply({ result: balance() });
      } catch (error) {
        reply({ error: { code: -32000, message: (error as Error).message } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    [Symbol.asyncDispose]: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

describe("the signer's balance", () => {
  const polledHead = async (rpcUrl: string) => {
    const events: MonitoringEvent[] = [];
    const config = ConfigService.from({ ...environment('ecrecoverRatifier'), RPC_URL: rpcUrl });
    const { hosting } = quoterKernelSpec({
      config,
      signer: makerSigner,
      client: createReadClients(config).chain,
      writeEvent: (event) => void events.push(event),
    });
    await hosting.chain.latest();
    return events;
  };

  test('is reported on a polled head', async () => {
    await using rpc = await rpcServing(() => '0x14d1120d7b160000');
    const events = await polledHead(rpc.url);

    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'signer.balance',
          address: maker.address,
          balanceEth: 1.5,
        }),
      ),
    );
  });

  test('is reported as failed without the read error', async () => {
    await using rpc = await rpcServing(() => {
      throw new Error('upstream https://secret.example/key refused');
    });
    const events = await polledHead(rpc.url);

    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'signer.balance_failed', status: 'failed' }),
      ),
    );
    expect(
      JSON.stringify(events, (_, v: unknown) => (typeof v === 'bigint' ? `${v}` : v)),
    ).not.toContain('secret');
  });
});

describe('cancellation batches', () => {
  const groups = Array.from(
    { length: 5 },
    (_, i): Hex => `0x${(i + 1).toString(16).padStart(64, '0')}`,
  );
  const limited = (limits: Record<string, string>) =>
    ConfigService.from({ ...environment('setterRatifier'), ...limits });

  test.each<{ name: string; limits: Record<string, string> }>([
    {
      name: 'calldata',
      limits: {
        MAX_BATCH_CANCELLATION_DATA_BYTES: String(
          size(cancellation(CHAIN, maker.address, groups.slice(0, 2)).data as Hex),
        ),
      },
    },
    { name: 'gas', limits: { MAX_BATCH_CANCELLATION_GAS: '200000' } },
  ])('split in order into the fewest that each fit the $name limit', ({ limits }) => {
    const config = limited(limits);
    const batches = cancellationBatches(config, groups);
    expect(batches.flat()).toEqual(groups);
    expect(batches.length).toBeGreaterThan(1);
    for (const [index, batch] of batches.entries()) {
      expect(cancellationFits(config, batch)).toBe(true);
      const next = batches[index + 1]?.[0];
      if (next) expect(cancellationFits(config, [...batch, next])).toBe(false);
    }
  });

  test('keep every group in one cancellation when they all fit', () => {
    expect(cancellationBatches(limited({}), groups)).toEqual([groups]);
  });

  test('refuse a group that alone exceeds the cancellation limit', () => {
    expect(() => cancellationBatches(limited({ MAX_CANCELLATION_GAS: '60000' }), groups)).toThrow(
      expect.objectContaining({
        name: 'QuoterTransactionError',
        operation: 'oversized-cancellation',
      }),
    );
  });
});

describe('the signer funding the callback', () => {
  afterEach(() => vi.unstubAllGlobals());

  const strangerKey = `0x${'22'.repeat(32)}` as const;
  const stranger = privateKeyToAccount(strangerKey);
  const blue = getChainAddress(CHAIN, 'morpho');
  const callback: Address = '0x9999999999999999999999999999999999999999';
  const blueMarket = {
    loanToken: market.loanToken,
    collateralToken: market.collateralParams[0]!.token,
    oracle: market.collateralParams[0]!.oracle,
    irm: '0x8888888888888888888888888888888888888888' as Address,
    lltv: 860_000_000_000_000_000n,
  };
  const kms = {
    MAKER_PRIVATE_KEY: undefined,
    MAX_RATIFICATION_GAS: undefined,
    KEY_STORAGE_METHOD: 'aws',
    AWS_KMS_KEY_ID: 'alias/quoter',
    AWS_REGION: 'eu-west-1',
    SIGNER_NATIVE_RESERVE_WEI: '10',
  };
  const configured = async (funding: Record<string, string | undefined>) =>
    ConfigService.load(
      {
        ...environment('ecrecoverRatifier'),
        CALLBACK_ADDRESS: callback,
        CALLBACK_BLUE_MARKET_ID: `0x${'ab'.repeat(32)}`,
        ...funding,
      },
      {
        cwd: await mkdtemp(join(tmpdir(), 'quoter-kernel-')),
        readBlueMarketParams: async () => blueMarket,
      },
    );
  const SUPPLY = { CALLBACK_MINIMUM_SUPPLY_ASSETS: '100000000' };
  const RETURN = { RETURN_INFLOWS: 'true', RETURN_INFLOWS_MINIMUM_ASSETS: '5' };
  const sell = (receiver: Address) =>
    Offer.create({
      market,
      buy: false,
      maker: maker.address,
      start: NOW,
      expiry: market.maturity,
      ratifier: getChainAddress(CHAIN, 'ecrecoverRatifier'),
      tick: 6_000n,
      maxUnits: 1_000_000n,
      continuousFeeCap: 0n,
      reduceOnly: true,
      receiverIfMakerIsSeller: receiver,
    });
  const readSell = (config: ConfigService, signer: Address, receiver: Address) => {
    const [sign] = publicationPlan({
      chainId: CHAIN,
      maker: maker.address,
      signer,
      tree: Tree.create([sell(receiver)]),
      ratifier: 'ecrecover',
    }).steps;
    return quoterKernelConfig(config, signer).validators[0]!.read(sign!.payload!, sign!.witness, {
      account: signer,
      chainId: CHAIN,
    });
  };
  const readFunding = (
    config: ConfigService,
    signer: Address,
    step: ReturnType<typeof fundingSteps>[number],
  ) =>
    quoterKernelConfig(config, signer)
      .validators.find((validator) => validator.id === 'blue-funding')!
      .read(step.payload!, undefined, { account: signer, chainId: CHAIN });

  test('pays a separate signer the inflows it supplies, and lets it only approve and supply', async () => {
    const config = await configured({ ...kms, ...SUPPLY });
    const funding = signerFunding(config, stranger.address);
    expect(funding).toStrictEqual({
      policy: { mode: 'supply', minimumSupplyAssets: 100_000_000n, signerIsMaker: false },
      targets: { mode: 'supply', chainId: CHAIN, callback, market: blueMarket },
      receiver: stranger.address,
    });
    const kernelConfig = quoterKernelConfig(config, stranger.address);
    expect(kernelConfig.validators.map((validator) => validator.id)).toEqual([
      'midnight-offers',
      'blue-funding',
    ]);
    expect(kernelConfig.policy.targets).toEqual(expect.arrayContaining([blue, market.loanToken]));
    expect(readSell(config, stranger.address, stranger.address)).toMatchObject({ ok: true });
    expect(readSell(config, stranger.address, maker.address)).toMatchObject({
      ok: false,
      reason: 'reduce-only sell must pay the signer',
    });
    for (const act of [
      { operation: 'approve' as const, assets: maxUint256, identity: 'approve' },
      { operation: 'supply' as const, assets: 100_000_000n, identity: 'supply' },
    ])
      expect(
        readFunding(config, stranger.address, fundingSteps(funding!.targets, act)[0]!),
      ).toMatchObject({
        ok: true,
      });
  });

  test('keeps a local signer, the maker, as the receiver, supplying its own balance', async () => {
    const config = await configured(SUPPLY);
    expect(signerFunding(config, maker.address)).toStrictEqual({
      policy: { mode: 'supply', minimumSupplyAssets: 100_000_000n, signerIsMaker: true },
      targets: { mode: 'supply', chainId: CHAIN, callback, market: blueMarket },
    });
    expect(readSell(config, maker.address, maker.address)).toMatchObject({ ok: true });
  });

  test("returns a separate signer's balance to the maker, and plans nothing for a local one", async () => {
    const remote = await configured({ ...kms, ...RETURN });
    const funding = signerFunding(remote, stranger.address);
    expect(funding).toStrictEqual({
      policy: { mode: 'return', minimumReturnAssets: 5n },
      targets: {
        mode: 'return',
        chainId: CHAIN,
        maker: maker.address,
        loanToken: market.loanToken,
      },
    });
    expect(readSell(remote, stranger.address, maker.address)).toMatchObject({ ok: true });
    const [transfer] = fundingSteps(funding!.targets, {
      operation: 'return',
      assets: 5n,
      identity: 'return',
    });
    expect(readFunding(remote, stranger.address, transfer!)).toMatchObject({ ok: true });
    expect(quoterKernelConfig(remote, stranger.address).policy.targets).not.toContain(blue);

    const local = await configured(RETURN);
    expect(signerFunding(local, maker.address)).toBeUndefined();
    expect(quoterKernelConfig(local, maker.address).validators.map((v) => v.id)).toEqual([
      'midnight-offers',
    ]);
  });

  /** `MAX_APPROVE_GAS`, `MAX_SUPPLY_GAS` and `MAX_TRANSFER_GAS` in `src/kernel.ts`. */
  test.each([
    { mode: SUPPLY, operation: 'approve' as const, ceiling: 120_000n },
    { mode: SUPPLY, operation: 'supply' as const, ceiling: 400_000n },
    { mode: RETURN, operation: 'return' as const, ceiling: 150_000n },
  ])(
    'signs a funding $operation up to its own gas ceiling, and no further',
    async ({ mode, operation, ceiling }) => {
      const config = await configured({ ...kms, ...mode });
      const signer = await loadQuoterSigner(
        {
          readOnly: false,
          maker: maker.address,
          method: 'aws',
          keyId: 'alias/quoter',
          region: 'eu-west-1',
        },
        { kms: localKms(stranger) },
      );
      const [step] = fundingSteps(signerFunding(config, stranger.address)!.targets, {
        operation,
        assets: operation === 'approve' ? maxUint256 : 100_000_000n,
        identity: operation,
      });
      const sign = () =>
        quoterKernelSpec({
          config,
          signer,
          client: createReadClients(config).chain,
        }).hosting.effects.signTx(
          step!.payload as never,
          { nonce: 0, level: 1, kind: 'step', fee: 10n ** 9n, recoveryFee: 10n ** 9n },
          { signal: new AbortController().signal, mayAct: () => true },
        );
      stubRpc((ceiling * 5n) / 6n);
      await expect(sign()).resolves.toMatchObject({
        hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      });
      stubRpc(ceiling + 1n);
      await expect(sign()).rejects.toMatchObject({ name: 'PolicyViolationError', check: 'gas' });
    },
  );
});
