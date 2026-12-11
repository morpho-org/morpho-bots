import type { JournalEntry, KeyRecord } from '@repo/engine';
import type { Block, KernelChain, KernelState, TxPayload } from '@repo/kernel';
import type { Logger } from '@repo/kit';
import type { Address, Hex } from 'viem';

import { Group, MarketUtils, midnightAbi, Offer, Tree } from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { createGraph, createRunner, describeGraph, keyRecord } from '@repo/engine';
import { replay } from '@repo/engine/replay';
import { available, createKernel } from '@repo/kernel';
import { MemoryStore } from '@repo/kernel/testing';
import { LIVE_PART_BYTES } from '@repo/kit';
import { journaledSteps, liveGraph, liveSteps } from '@repo/kit/testing';
import {
  midnightCancellation,
  midnightCommitmentGroup,
  midnightCommitmentId,
  midnightRedemption,
  midnightTreeWitness,
} from '@repo/validators';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeFunctionData, erc20Abi, size, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { WorldOwnership } from '../../src/application/engine/world';
import type { MonitoringEvent } from '../../src/application/monitoring/monitoring-event';
import type { SetupCheckReport } from '../../src/application/setup/setup-check.service';
import type { LadderQuoteSet } from '../../src/domain/ladder';
import type { ActEvent, Decided } from '../../src/infrastructure/engine/quoter-acts';
import type { QuoterReport } from '../../src/infrastructure/engine/quoter-polls';
import type { WorldReads } from '../../src/infrastructure/engine/world-reads';
import type { LadderAdapters } from '../../src/infrastructure/ladder/production-ladder';
import type {
  BlueReferenceReader,
  ReferenceRates,
} from '../../src/infrastructure/reference/reference-rates';
import type { QuoterEngine, StartupWithdrawal } from '../../src/run';

import { exposureSnapshot } from '../../src/application/engine/exposure';
import { SETUP_CHECK_MONITOR_INTERVAL_MS } from '../../src/application/setup/setup-check.service';
import { readinessVerdict } from '../../src/application/setup/setup-check.utils';
import { ConfigService } from '../../src/config/config.service';
import { ladderDeskKey } from '../../src/domain/ladder-desk';
import { MARKET_FAILURE_BUDGET_CYCLES } from '../../src/domain/market-failure-budget';
import { LadderAdapterError } from '../../src/errors';
import { declareQuoter } from '../../src/graph';
import { VALID_FOR_READS } from '../../src/infrastructure/engine/quoter-sources';
import { holdingsOf, liveViewOf } from '../../src/infrastructure/kernel/quoter-holdings';
import { kernelGroups } from '../../src/infrastructure/kernel/quoter-ownership';
import { durableLadderGroups } from '../../src/infrastructure/ladder/ladder-group-ownership.utils';
import { createReadClients } from '../../src/infrastructure/provider/read-clients';
import { createReferenceRates } from '../../src/infrastructure/reference/reference-rates';
import { dryHosting, quoterKernelConfig, quoterReceiptLogs } from '../../src/kernel';
import { startQuoterEngine } from '../../src/run';
import { marketParams } from '../application/engine/world.fixtures';

const CHAIN_ID = 8453;
const maker: Address = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const loanAsset: Address = '0x3333333333333333333333333333333333333333';
const setter = getChainAddress(CHAIN_ID, 'setterRatifier');
const market = {
  chainId: BigInt(CHAIN_ID),
  midnight: getChainAddress(CHAIN_ID, 'midnight'),
  loanToken: loanAsset,
  collateralParams: [
    {
      token: loanAsset,
      lltv: 1_000_000_000_000_000_000n,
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
const KEY = `ladder:${marketId.toLowerCase()}`;
/** A second market a shared lend budget quotes beside the first. */
const memberMarket = {
  ...market,
  collateralParams: [
    {
      ...market.collateralParams[0]!,
      oracle: '0x0000000000000000000000000000000000009000' as Address,
    },
  ],
};
const memberId = MarketUtils.toId(memberMarket);
const NOW = BigInt(Date.UTC(2026, 9, 1) / 1000);
/** Past the world read's validity: three polls of the ladder's one-second cadence. */
const PAST_A_READ = 5_000;
/** Less than a read holds, so each step finds the last read still valid. */
const A_READ_APART = 500;

const environment = {
  CHAIN_ID: String(CHAIN_ID),
  RPC_URL: 'https://rpc.example',
  REFERENCE_RPC_URL: 'https://archive.example',
  MAKER_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
  MAKER_ADDRESS: maker,
  MIDNIGHT_ADDRESS: getChainAddress(CHAIN_ID, 'midnight'),
  LOAN_ASSET_ADDRESS: loanAsset,
  RATIFIER_ADDRESS: setter,
  MARKET_IDS: marketId,
  REFERENCE_MARKET_ID: `0x${'77'.repeat(32)}`,
  NATIVE_RESERVE_WEI: '10',
  MAX_FEE_GWEI: '100',
  MAX_TRANSACTION_SPEND_WEI: '100000000000000000',
  MAX_CONTINUOUS_FEE_CAP: '0',
  KERNEL_ENROLLMENT: 'enrolling',
  MAX_PUBLICATION_GAS: '5000000',
  MAX_PUBLICATION_DATA_BYTES: '65536',
  MAX_CANCELLATION_GAS: '100000',
  MAX_BATCH_CANCELLATION_GAS: '1000000',
  MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
  MAX_RATIFICATION_GAS: '100000',
  MORPHO_API_BASE_URL: 'https://api.example',
  ROUTER_API_BASE_URL: 'https://router.example',
  TRANSACTION_RECEIPT_TIMEOUT_MS: '900000',
  LADDER_MARKETS: JSON.stringify([
    {
      marketId,
      quotePremiumBps: '0',
      spreadBps: '200',
      stepBps: '100',
      rungCount: '1',
      sizeSkewBps: '0',
      lowerRateBudgetAssets: '10',
      higherRateBudgetAssets: '10',
      targetMarketExposureAssets: '20',
      maximumTotalExposureAssets: '20',
      minimumOfferAssets: '1',
      groupMode: 'shared-rung',
      loopIntervalSeconds: '1',
      movementToleranceBps: '10',
      minimumRateBps: '100',
      maximumRateBps: '1000',
      targetRate: { strategy: 'hardcoded', hardcodedRateBps: '500' },
    },
  ]),
};

/** A Setter tree of one buy, a distinct group per `start`. */
const setterTree = (start: bigint, desired?: LadderQuoteSet, continuousFeeCap = 0n) =>
  Tree.create([
    Offer.create({
      market,
      buy: true,
      maker,
      start,
      expiry: market.maturity,
      ratifier: setter,
      tick: 6_000n,
      maxUnits: 10n,
      continuousFeeCap,
    }),
    ...(desired?.debtCapable && desired.lower.length > 0
      ? [
          Offer.create({
            market,
            buy: false,
            maker,
            start,
            expiry: market.maturity,
            ratifier: setter,
            tick: 5_800n,
            maxUnits: desired.lower.reduce((sum, rung) => sum + rung.assets, 0n),
            continuousFeeCap: 0n,
            reduceOnly: false,
            receiverIfMakerIsSeller: maker,
          }),
        ]
      : []),
  ]);

/** A chain whose transactions are included only when a trace mines them. */
class HeldChain implements KernelChain {
  height = 1;
  finalized = 0;
  readonly payloads = new Map<string, TxPayload>();
  readonly sent: string[] = [];
  readonly mined = new Map<string, { block: number; nonce: number }>();
  private readonly nonces = new Map<string, number>();

  /** The height from which blocks belong to the fork {@link reorgHead} last switched to. */
  private forkedAt = Number.POSITIVE_INFINITY;
  private forks = 0;
  private hashOf(number: number) {
    const fork = number >= this.forkedAt ? this.forks : 0;
    return `0x${fork.toString(16).padStart(8, '0')}${number.toString(16).padStart(56, '0')}`;
  }
  blockAt(number: number): Block {
    return {
      number,
      hash: this.hashOf(number),
      parentHash: this.hashOf(number - 1),
      timestamp: NOW + BigInt(number),
    };
  }
  /** Replaces the head with another block at the same height. */
  reorgHead() {
    this.forkedAt = this.height;
    this.forks += 1;
  }
  latest = async () => ({
    head: this.blockAt(this.height),
    finalized: { number: this.finalized, timestamp: NOW + BigInt(this.finalized) },
  });
  block = async (number: number) => {
    if (number > this.height) throw new Error(`no block ${number}`);
    return this.blockAt(number);
  };
  safe = async () => this.blockAt(this.finalized);
  nonceAt = async () => ({ latest: this.mined.size, pending: this.mined.size });
  accountCode = async () => '0x';
  private evidence(hash: string) {
    const found = this.mined.get(hash);
    if (!found) return null;
    return {
      block: found.block,
      blockHash: this.blockAt(found.block).hash,
      status: 'success' as const,
      logs: quoterReceiptLogs(maker)(this.payloads.get(hash)!),
    };
  }
  receipt = async (hash: string) => this.evidence(hash);
  nonceTx = async (nonce: number) => {
    const hash = [...this.mined].find(([, at]) => at.nonce === nonce)?.[0];
    const found = hash === undefined ? null : this.evidence(hash);
    return hash === undefined || found === null ? null : { hash, ...found };
  };
  commitment = async () => ({ consumed: 0n, neutralized: false });
  capacity = () => Promise.reject(new Error('the quoter observes no resource'));

  signed(payload: TxPayload, nonce: number, level: number) {
    const hash = `0x${nonce.toString(16).padStart(62, '0')}${level.toString(16).padStart(2, '0')}`;
    this.payloads.set(hash, payload);
    this.nonces.set(hash, nonce);
    return hash;
  }
  /** Includes every transaction sent and not yet mined, in one new block, and makes it final. */
  mine() {
    this.height += 1;
    for (const hash of this.sent)
      if (!this.mined.has(hash))
        this.mined.set(hash, { block: this.height, nonce: this.nonces.get(hash)! });
  }
  finalize() {
    this.height += 1;
    this.finalized = this.height;
  }
  sentTo(target: string) {
    return this.sent.filter(
      (hash) => this.payloads.get(hash)?.to.toLowerCase() === target.toLowerCase(),
    );
  }
}

const until = async (done: () => boolean, what: string, timeoutMs = 10_000) => {
  const deadline = vi.getRealSystemTime() + timeoutMs;
  while (!done()) {
    if (vi.getRealSystemTime() > deadline) throw new Error(`timed out waiting for ${what}`);
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5);
    else await sleep(5);
  }
};

const scheduled = async <T>(promise: Promise<T>, timeoutMs?: number) => {
  if (!vi.isFakeTimers()) return promise;
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await until(() => settled, 'the scheduled operation', timeoutMs);
  return promise;
};

/** World reads that hang once `held`, until it is released, counting each cash read. */
const reads = (
  held: {
    gate?: Promise<void>;
    cashFails?: boolean;
    cashReads?: number;
    positionsRead?: number;
    debt?: bigint;
    collateral?: bigint;
    credit?: bigint;
    withdrawable?: bigint;
    /** The one market `withdrawable` applies to; every market by default. */
    withdrawableIn?: Hex;
    /** The one market whose loss factor departs from the accepted one, halting its lending. */
    haltedIn?: Hex;
    maturity?: bigint;
    bookFails?: Hex;
  } = {},
): WorldReads => ({
  readLatestBlock: async () => ({ number: 1n, hash: `0x${'01'.repeat(32)}`, timestamp: NOW }),
  readMarket: async () => {
    throw new Error('these reads prepare nothing');
  },
  readGroups: async () => [],
  readBook: async (id) => {
    if (held.bookFails?.toLowerCase() === id.toLowerCase()) throw new TypeError('fetch failed');
    return [];
  },
  readPositions: async (ids) =>
    Promise.allSettled(
      ids.map(async (id) => {
        await held.gate;
        held.positionsRead = (held.positionsRead ?? 0) + 1;
        return {
          marketId: id,
          credit: held.credit ?? 0n,
          debt: held.debt ?? 0n,
          loanCollateral: { assets: held.collateral ?? 10n, lltv: 1_000_000_000_000_000_000n },
          lossFactor: held.haltedIn?.toLowerCase() === id.toLowerCase() ? 7n : 0n,
          maturity: held.maturity ?? market.maturity,
          tickSpacing: 4,
          continuousFee: 0,
          params: id.toLowerCase() === memberId.toLowerCase() ? memberMarket : market,
          withdrawable:
            held.withdrawableIn === undefined ||
            held.withdrawableIn.toLowerCase() === id.toLowerCase()
              ? (held.withdrawable ?? 0n)
              : 0n,
          redeemableCredit: held.credit ?? 0n,
        };
      }),
    ),
  readCash: async () => {
    held.cashReads = (held.cashReads ?? 0) + 1;
    if (held.cashFails) throw new TypeError('fetch failed');
    return { cashBalance: 100n, allowance: 100n };
  },
  readConsumed: async (groupIds) => groupIds.map(() => 0n),
});

/** A kernel on `chain` whose signer names each transaction by its nonce and fee level. */
const heldHosting = (
  config: ConfigService,
  chain: HeldChain,
  {
    store,
    simulate = () => true,
    signer = maker,
  }: {
    store: MemoryStore;
    simulate?: (payload: TxPayload) => boolean | Promise<boolean>;
    signer?: Address;
  },
): NonNullable<Parameters<typeof startQuoterEngine>[0]['kernel']> => ({
  config: quoterKernelConfig(config, signer),
  store,
  chain,
  effects: {
    materialize: () => Promise.reject(new LadderAdapterError('unsupported-ratifier')),
    simulate: async (payload) => simulate(payload),
    signTx: async (payload, { nonce, level, fee }) => {
      const hash = chain.signed(payload, nonce, level);
      return {
        hash,
        raw: hash,
        bid: { maxFeePerGas: fee, maxPriorityFeePerGas: fee, gas: 1n },
      };
    },
    signTyped: () => Promise.reject(new LadderAdapterError('unsupported-ratifier')),
    broadcast: async (raw) => {
      chain.sent.push(raw);
      return 'accepted';
    },
    release: () => Promise.reject(new LadderAdapterError('unsupported-ratifier')),
  },
  enrollment: store.text === null ? 'enrolling' : 'enrolled',
  pollMs: 5,
  effectTimeoutMs: 1_000,
  reorgDepth: 16,
  onError: () => {},
});

/** Every preparation's tree start, shared across restarts so no two quoters prepare one group. */
let prepared = 0;

/** Prepares a Setter tree per call, after `preparing` lets it. */
const setterPreparation =
  (
    borrowing: boolean,
    preparing?: (marketId: Hex) => Promise<void>,
    continuousFeeCap?: (marketId: Hex) => bigint,
  ): LadderAdapters['prepareReplacement'] =>
  async ({ desired, marketId: id }) => {
    await preparing?.(id);
    const tree = setterTree(
      BigInt(++prepared),
      borrowing ? desired : undefined,
      continuousFeeCap?.(id),
    );
    return {
      reconciliation: {
        preparedAtTimestamp: NOW,
        applied: true,
        bookCrossing: {
          lower: { crossed: false, clearable: false },
          higher: { crossed: false, clearable: false },
        },
      },
      publication: {
        quote: desired,
        groups: tree.offers.map((offer) => ({
          groupId: offer.group,
          side: offer.buy ? ('higher' as const) : ('lower' as const),
          rungIndexes: desired[offer.buy ? 'higher' : 'lower'].map((rung) => rung.index),
          ticks: [offer.tick],
        })),
        witness: midnightTreeWitness(tree),
      },
    };
  };

/** The quoter on a held chain, with a reference the trace moves and a tree per preparation. */
/** What a scenario run quotes: the ladder, or nothing in a run that only returns inflows. */
const runMode = (returnInflows?: true) =>
  returnInflows
    ? { strategies: { ladder: false, bootstrap: false }, returnInflows }
    : { strategies: { ladder: true, bootstrap: false } };

const scenarioConfig = async (
  scenario: Record<string, string>,
  { callback, returnInflows }: Readonly<{ callback?: true; returnInflows?: true }>,
) =>
  callback
    ? ConfigService.load(
        {
          ...scenario,
          CALLBACK_ADDRESS: '0x5555555555555555555555555555555555555555',
          CALLBACK_BLUE_MARKET_ID: `0x${'ab'.repeat(32)}`,
        },
        {
          cwd: await mkdtemp(join(tmpdir(), 'quoter-stages-')),
          readBlueMarketParams: async () => ({
            loanToken: loanAsset,
            collateralToken: zeroAddress,
            oracle: zeroAddress,
            irm: zeroAddress,
            lltv: 0n,
          }),
          returnInflows,
        },
      )
    : ConfigService.from(scenario, { returnInflows });

const quoter = async (
  overrides: Readonly<{
    store?: MemoryStore;
    chain?: HeldChain;
    clock?: { at: number };
    held?: {
      gate?: Promise<void>;
      cashFails?: boolean;
      referenceFails?: boolean;
      cashReads?: number;
      positionsRead?: number;
      debt?: bigint;
      collateral?: bigint;
      credit?: bigint;
      withdrawable?: bigint;
      withdrawableIn?: Hex;
      haltedIn?: Hex;
      maturity?: bigint;
      bookFails?: Hex;
    };
    /** Environment beside the scenario's own; `undefined` removes a key. */
    environment?: Readonly<Record<string, string | undefined>>;
    /** The kernel's account, when not the maker. */
    signer?: Address;
    signerCash?: Parameters<typeof startQuoterEngine>[0]['signerCash'];
    /** Whether a transaction simulates successfully; every one does by default. */
    simulate?: (payload: TxPayload) => boolean | Promise<boolean>;
    borrowing?: boolean;
    onEvent?: (event: ActEvent) => void;
    onStartupSent?: (hash: Hex) => void;
    onStartup?: (withdrawal: StartupWithdrawal) => void;
    setup?: Parameters<typeof startQuoterEngine>[0]['setup'];
    /** How often the world is polled, in seconds; one by default. */
    pollSeconds?: number;
    /** Awaited by each preparation before it answers. */
    preparing?: (marketId: Hex) => Promise<void>;
    /** Further ladder markets beside the default one, each a copy of it under another id. */
    others?: readonly Hex[];
    references?: ReferenceRates;
    liveLogger?: Logger;
    until?: 'settled';
    /** Whether the journal fails to finalize, as a full disk would make it. */
    finalizeFails?: boolean;
    /** The ladder's `maximumTotalExposureAssets`, raised so further markets fit beside the first. */
    totalExposure?: bigint;
    /** Quotes the default market and {@link memberMarket} under one shared lend budget. */
    shared?: true;
    /** Ladder fields replacing the defaults. */
    ladderFields?: Readonly<Record<string, string>>;
    /** The continuous fee cap each market's buy accepts; none by default. */
    continuousFeeCap?: (marketId: Hex) => bigint;
    /** A Blue callback every buy names, with the top-up off unless the environment sets it. */
    callback?: true;
    /** Quotes nothing and only returns the signer's inflows, as `return-inflows` runs. */
    returnInflows?: true;
  }> = {},
) => {
  const others = overrides.others ?? [];
  const ladder = environment.LADDER_MARKETS.replace(
    '"loopIntervalSeconds":"1"',
    `"loopIntervalSeconds":"${overrides.pollSeconds ?? 1}"`,
  ).replace(
    '"maximumTotalExposureAssets":"20"',
    `"maximumTotalExposureAssets":"${overrides.totalExposure ?? 20n}"`,
  );
  const markets = [
    JSON.parse(ladder)[0],
    ...others.map((id) => ({
      ...JSON.parse(ladder)[0],
      marketId: id,
    })),
  ]
    .map((item) => ({ ...item, ...overrides.ladderFields }))
    .map((item) =>
      overrides.borrowing
        ? { ...item, debt: { maximumDebtUnits: '10', stopBorrowingBeforeMaturitySeconds: '0' } }
        : item,
    );
  const { marketId: _, ...sharedFields } = markets[0];
  const scenario = {
    ...environment,
    ...overrides.environment,
    MARKET_IDS: [marketId, ...(overrides.shared ? [memberId] : []), ...others].join(','),
    LADDER_MARKETS: JSON.stringify(
      overrides.shared
        ? {
            ...sharedFields,
            sharedLendBudget: true,
            markets: [
              { marketId },
              { marketId: memberId },
              ...others.map((id) => ({ marketId: id, sharedLendBudget: false })),
            ],
          }
        : markets,
    ),
  };
  const config = await scenarioConfig(scenario, overrides);
  const chain = overrides.chain ?? new HeldChain();
  const store = overrides.store ?? new MemoryStore();
  const clock = overrides.clock ?? { at: Date.now() };
  let rate = 500n;
  const fixedReferences: ReferenceRates = async (markets) => {
    if (overrides.held?.referenceFails) throw new Error('reference unavailable');
    return markets.map(() => ({
      ok: true,
      value: { mode: 'static', rateBps: rate, observationId: 'hour:1' },
    }));
  };
  const references = overrides.references ?? fixedReferences;
  const prepare = vi.fn<LadderAdapters['prepareReplacement']>(
    setterPreparation(
      overrides.borrowing === true,
      overrides.preparing,
      overrides.continuousFeeCap,
    ),
  );
  const sharedPrepare = vi.fn<LadderAdapters['prepareSharedReplacement']>(async (request) => {
    await overrides.preparing?.(request.marketIds[0]!);
    const start = BigInt(++prepared);
    const paramsOf = (id: Hex) =>
      id.toLowerCase() === marketId.toLowerCase() ? market : memberMarket;
    const offer = (quote: LadderQuoteSet, buy: boolean, rung: { index: number; assets: bigint }) =>
      Offer.create({
        market: paramsOf(quote.marketId),
        buy,
        maker,
        start,
        expiry: market.maturity,
        ratifier: setter,
        tick: (buy ? 6_000n : 6_200n) - BigInt(rung.index) * 8n,
        maxUnits: rung.assets,
        continuousFeeCap: 0n,
        ...(buy ? {} : { reduceOnly: true, receiverIfMakerIsSeller: maker }),
      });
    const funded = Object.entries(request.components).flatMap(([componentId, quotes]) => {
      const buy = componentId === 'buys';
      if (buy) {
        const rungs = quotes[0]?.higher ?? [];
        return rungs.map((rung) => ({
          componentId,
          rung,
          group: Group.create(quotes.map((quote) => offer(quote, true, rung))),
        }));
      }
      return quotes.flatMap((quote) =>
        quote.lower.map((rung) => ({
          componentId,
          rung,
          group: Group.create([offer(quote, false, rung)]),
        })),
      );
    });
    if (funded.length === 0) return { preparedAtTimestamp: NOW };
    const tree = Tree.create(funded.map((item) => item.group));
    return {
      preparedAtTimestamp: NOW,
      publication: {
        components: Object.fromEntries(
          Object.entries(request.components).map(([componentId, quotes]) => [
            componentId,
            {
              quotes,
              funded: funded
                .filter((item) => item.componentId === componentId)
                .map(({ group, rung }) => ({
                  groupId: group.id,
                  side: componentId === 'buys' ? ('higher' as const) : ('lower' as const),
                  rungIndexes: [rung.index],
                  cap: rung.assets,
                  offers: group.offers.map((item) => ({
                    marketId: MarketUtils.toId(item.market),
                    tick: item.tick,
                  })),
                })),
            },
          ]),
        ),
        witness: midnightTreeWitness(tree),
      },
    };
  });
  const validated = vi.fn(async () => {});
  const run = runMode(overrides.returnInflows);
  const notices: { intentId: string; notice: string; reason?: string }[] = [];
  const advances: { intentId: string; stage: number; block: number }[] = [];
  const stops: MonitoringEvent[] = [];
  const setups: MonitoringEvent[] = [];
  const cycles: MonitoringEvent[] = [];
  const redemptions: MonitoringEvent[] = [];
  const funding: MonitoringEvent[] = [];
  const engine: QuoterEngine = await startQuoterEngine({
    config,
    clients: createReadClients(config),
    journal: {
      sink: {
        append: async () => {},
        finalize: async () => {
          if (overrides.finalizeFails) throw new Error('the disk is full');
        },
      },
      capacityBytes: 100_000_000,
    },
    ...run,
    kernel: heldHosting(config, chain, {
      store,
      simulate: overrides.simulate,
      ...(overrides.signer && { signer: overrides.signer }),
    }),
    ...(overrides.signerCash && { signerCash: overrides.signerCash }),
    world: reads(overrides.held),
    references,
    adapters: {
      ladder: () => ({
        prepareReplacement: prepare,
        prepareSharedReplacement: sharedPrepare,
        validateRatified: validated,
      }),
    },
    ...(overrides.onEvent && { onEvent: overrides.onEvent }),
    ...(overrides.onStartupSent && { onStartupSent: overrides.onStartupSent }),
    ...(overrides.onStartup && { onStartup: overrides.onStartup }),
    ...(overrides.setup && { setup: overrides.setup }),
    ...(overrides.liveLogger && { liveLogger: overrides.liveLogger }),
    ...(overrides.until && { until: overrides.until }),
    writeEvent: (event) => {
      if (event.event === 'kernel.notice') notices.push(event);
      if (event.event === 'kernel.advance') advances.push(event);
      if (event.event === 'kernel.stopped') stops.push(event);
      if (event.event === 'cycle.completed') cycles.push(event);
      if (event.event === 'position.redeemed') redemptions.push(event);
      if (event.event.startsWith('setup.')) setups.push(event);
      if (event.event.startsWith('funding.')) funding.push(event);
    },
    now: () => clock.at,
  });
  return {
    config,
    chain,
    store,
    clock,
    engine,
    prepare,
    sharedPrepare,
    validated,
    notices,
    advances,
    stops,
    setups,
    cycles,
    redemptions,
    funding,
    setRate: (next: bigint) => {
      rate = next;
    },
  };
};

const noticesOf = (run: Awaited<ReturnType<typeof quoter>>, intentId: string) =>
  run.notices.filter((notice) => notice.intentId === intentId).map((notice) => notice.notice);

let running: Pick<QuoterEngine, 'abandon'>[] = [];
const teardown = async () => {
  try {
    await scheduled(Promise.all(running.map((engine) => engine.abandon())), 5_000);
  } finally {
    running = [];
    vi.useRealTimers();
  }
};
afterEach(teardown);

test('restores real timers before a hung teardown reaches the hook deadline', async () => {
  vi.useFakeTimers();
  const started = vi.getRealSystemTime();
  const clock = vi.spyOn(vi, 'getRealSystemTime').mockReturnValue(started);
  running.push({ abandon: () => new Promise<void>(() => {}) });
  const cleaning = teardown();
  clock.mockReturnValue(started + 5_001);
  try {
    await expect(cleaning).rejects.toThrow('timed out waiting for the scheduled operation');
    expect(vi.isFakeTimers()).toBe(false);
  } finally {
    clock.mockRestore();
  }
}, 6_000);

/** A Setter workflow whose ratification is broadcast and held, not yet included. */
const ratifying = async (overrides: Parameters<typeof quoter>[0] = {}) => {
  const run = await scheduled(quoter(overrides));
  running.push(run.engine);
  await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
  const kernel = () => run.engine.kernelState()!;
  const plan = () =>
    Object.values(kernel().plans).find(
      (p) => p.recovery === undefined && p.intentId.startsWith(KEY),
    )!;
  return { ...run, kernel, plan };
};

describe('a Setter workflow across its stages', () => {
  test('survives its own ratification, and publishes only on fresh publication-stage evidence', async () => {
    const run = await ratifying();
    const intentId = run.plan().intentId;
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'))).toHaveLength(0);
    run.chain.mine();
    const ratifiedAt = run.chain.height;
    await published(run);
    const advance = run.advances.find((a) => a.intentId === intentId)!;
    expect(advance.stage).toBe(1);
    expect(advance.block).toBeGreaterThanOrEqual(ratifiedAt);
    expect(noticesOf(run, intentId)).toEqual(['admitted', 'advanced', 'settled']);
    expect(run.validated).toHaveBeenCalledTimes(1);
  });

  test('advances when its inclusion lands before its first stage deadline', async () => {
    const run = await ratifying();
    const intentId = run.plan().intentId;
    run.clock.at = run.plan().notAfter - 1;
    await sleep(50);
    run.chain.mine();
    await published(run);
    await until(() => noticesOf(run, intentId).includes('settled'), 'the publication');
    expect(noticesOf(run, intentId)).toEqual(['admitted', 'advanced', 'settled']);
  });

  test('advances on fresh evidence after its inclusion outlasts the first stage read', async () => {
    vi.useFakeTimers();
    const held: { cashReads?: number } = {};
    const run = await ratifying({ held });
    const intentId = run.plan().intentId;
    const stageOne = run.plan().notAfter;
    while (run.clock.at < stageOne + PAST_A_READ) {
      const reads = held.cashReads ?? 0;
      run.clock.at += A_READ_APART;
      await until(() => (held.cashReads ?? 0) > reads, 'a world read at the advanced clock');
    }
    expect(run.plan().notAfter).toBeGreaterThan(run.clock.at);
    run.chain.mine();
    await published(run);
    await until(() => noticesOf(run, intentId).includes('settled'), 'the publication');
    expect(noticesOf(run, intentId)).toEqual(['admitted', 'advanced', 'settled']);
  });

  test('ends when no read lands for longer than the first stage read holds during its inclusion', async () => {
    const run = await ratifying();
    const ratified = run.plan();
    run.clock.at = ratified.notAfter + PAST_A_READ;
    await sleep(50);
    run.chain.mine();
    await until(() => noticesOf(run, ratified.intentId).includes('compensating'), 'the deadline');
    expect(
      run.notices.find((n) => n.intentId === ratified.intentId && n.notice === 'compensating')
        ?.reason,
    ).toBe('evidence expired');
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'))).toHaveLength(0);
  });

  test('publishes when the reference moves within the band between the stages', async () => {
    const run = await ratifying();
    const intentId = run.plan().intentId;
    run.setRate(505n);
    run.chain.mine();
    await published(run);
    expect(noticesOf(run, intentId)).toEqual(['admitted', 'advanced', 'settled']);
    expect(new Set(run.notices.map((notice) => notice.intentId))).toEqual(new Set([intentId]));
  });

  test('never publishes once the reference moves past the band, and its obligations stay held until cancelled', async () => {
    const run = await ratifying();
    const ratified = run.plan();
    const group = midnightCommitmentId(groupOf(ratified));
    run.setRate(600n);
    run.chain.mine();
    await until(
      () => noticesOf(run, ratified.intentId).includes('compensating'),
      'the supersession',
    );
    const compensating = run.notices.find(
      (n) => n.intentId === ratified.intentId && n.notice === 'compensating',
    );
    expect(compensating?.reason).toMatch(/^superseded by /);
    expect(run.kernel().entries[group]).toMatchObject({ compensate: true });
    expect(['live', 'revoking']).toContain(run.kernel().entries[group]?.state);
    expect(
      Object.values(run.kernel().plans).filter((p) => p.recovery?.entry === group),
    ).toHaveLength(0);
    const config = quoterKernelConfig(run.config, maker);
    const loan = `loan:${loanAsset.toLowerCase()}`;
    expect(available(config, run.kernel(), loan)).toBeLessThan(config.caps[loan]! - 10n);

    await until(
      () => run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight')).length === 1,
      'the cancel',
    );
    run.chain.mine();
    await until(() => run.kernel().entries[group]?.state !== 'live', 'the cancel landing');
    run.chain.finalize();
    await until(
      () => noticesOf(run, ratified.intentId).includes('compensated'),
      'the compensation',
    );
    expect(run.advances.filter((a) => a.intentId === ratified.intentId)).toHaveLength(0);
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'))).toHaveLength(0);
  });

  test('prepares a replacement against the publication its run still holds', async () => {
    const run = await ratifying();
    const group = groupOf(run.plan()).toLowerCase();
    run.setRate(600n);
    run.chain.mine();
    await until(() => run.prepare.mock.calls.length > 1, 'the replacement preparation');
    const [{ ownership }] = run.prepare.mock.calls.at(-1)!;
    const held = durableLadderGroups(ownership.ladderPublications).map((reference) =>
      reference.groupId.toLowerCase(),
    );
    expect(held).toContain(group);
  });

  test('withdraws a ratified tree once its read stays unusable past its deadline between the stages', async () => {
    const held: { gate?: Promise<void> } = {};
    const run = await ratifying({ held });
    const ratified = run.plan();
    const group = midnightCommitmentId(groupOf(ratified));
    let release = () => {};
    held.gate = new Promise((resolve) => {
      release = resolve;
    });
    run.chain.mine();
    await until(() => run.plan()?.phase === 'awaiting-advance', 'the parked stage');
    await sleep(50);
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight'))).toHaveLength(0);
    run.clock.at = run.plan().notAfter;
    await until(
      () => run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight')).length > 0,
      'the withdrawal',
    );
    const ended = run.notices.find(
      (n) => n.intentId === ratified.intentId && n.notice === 'compensating',
    );
    expect(ended?.reason).toBe('evidence expired');
    run.chain.mine();
    run.chain.finalize();
    await until(() => run.kernel().entries[group]?.state === 'retired', 'the cancel landing');
    expect(run.advances).toHaveLength(0);
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'))).toHaveLength(0);
    release();
  });

  test('a restart between the stages withdraws the ratified tree instead of publishing it', async () => {
    const held: { gate?: Promise<void> } = {};
    const run = await ratifying({ held });
    const ratified = run.plan();
    const group = midnightCommitmentId(groupOf(ratified));
    let release = () => {};
    held.gate = new Promise((resolve) => {
      release = resolve;
    });
    run.chain.mine();
    await until(() => run.plan()?.phase === 'awaiting-advance', 'the parked publication');
    const abandoned = run.engine.abandon();
    release();
    await abandoned;
    running = [];

    const broadcast: Hex[] = [];
    const restarting = quoter({
      store: run.store,
      chain: run.chain,
      clock: run.clock,
      onStartupSent: (hash) => void broadcast.push(hash),
    });
    const midnight = getChainAddress(CHAIN_ID, 'midnight');
    await until(() => broadcast.length === 1, 'the startup withdrawal');
    expect(broadcast).toEqual(run.chain.sentTo(midnight));
    run.chain.mine();
    const restarted = await restarting;
    running.push(restarted.engine);
    const adopted = restarted.engine.kernelState()!.entries[group];
    expect(adopted).toMatchObject({ adopted: true, state: 'revoking' });
    expect(liveViewOf(restarted.engine.kernelState(), KEY).live).toHaveLength(0);
    expect(restarted.notices.filter((n) => n.intentId.startsWith('startup#'))).toMatchObject([
      { notice: 'admitted' },
      { notice: 'settled' },
    ]);
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'))).toHaveLength(0);
  });

  test('submits nothing before the startup withdrawal settles, then acts under a new run id', async () => {
    const run = await ratifying();
    run.chain.mine();
    await published(run);
    const earlier = Object.values(run.kernel().entries).map((entry) => entry.intentId);
    await run.engine.abandon();
    running = [];
    const sentBefore = run.chain.sent.length;

    const held: { cashReads?: number } = {};
    const submitted: string[] = [];
    const restarting = quoter({
      store: run.store,
      chain: run.chain,
      clock: run.clock,
      held,
      onEvent: (event) => {
        if (event.type === 'submitted') submitted.push(event.intentId);
      },
    });
    await until(() => run.chain.sent.length === sentBefore + 1, 'the startup withdrawal');
    const reads = held.cashReads ?? 0;
    for (let poll = 0; poll < 3; poll++) {
      run.chain.finalize();
      await sleep(1_100);
    }
    expect(held.cashReads ?? 0).toBeGreaterThan(reads);
    expect(submitted).toHaveLength(0);
    expect(run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight'))).toHaveLength(1);
    expect(run.chain.sentTo(setter)).toHaveLength(1);

    run.chain.mine();
    run.chain.finalize();
    const restarted = await restarting;
    running.push(restarted.engine);
    await until(() => submitted.length === 1, 'the first act after the gate');
    await until(() => restarted.notices.length === 3, 'its answer');
    expect(restarted.notices.map((n) => [n.intentId.split('#')[0], n.notice])).toEqual([
      ['startup', 'admitted'],
      ['startup', 'settled'],
      [KEY, 'admitted'],
    ]);
    expect(earlier).not.toContain(submitted[0]);
  }, 20_000);
});

describe('a redemption of withdrawable credit', () => {
  const midnight = getChainAddress(CHAIN_ID, 'midnight');
  const WITHDRAW = midnightRedemption(CHAIN_ID, maker, { market, units: 1n }).data.slice(0, 10);

  test('withdraws the credit at par before quoting, and reads the world again once it lands', async () => {
    const held = { credit: 40n, withdrawable: 100n, positionsRead: 0 };
    const run = await quoter({ held, pollSeconds: 3_600 });
    running.push(run.engine);
    await until(() => run.chain.sentTo(midnight).length === 1, 'the redemption');
    const [hash] = run.chain.sentTo(midnight);
    expect(run.chain.payloads.get(hash!)).toMatchObject(
      midnightRedemption(CHAIN_ID, maker, { market, units: 40n }),
    );
    expect(run.prepare).not.toHaveBeenCalled();
    const plan = Object.values(run.engine.kernelState()!.plans).find(
      (p) => p.decision?.kind === 'redeem',
    )!;
    expect(plan.conflicts?.writes).toStrictEqual(['quoter:book']);
    expect(plan.evidence?.map((fact) => fact.id)).toStrictEqual([`markets.desire/${KEY}`]);
    held.credit = 0n;
    const readBefore = held.positionsRead;
    run.chain.mine();
    await until(() => held.positionsRead > readBefore, 'a world read once the redemption lands');
    await until(() => run.prepare.mock.calls.length > 0, 'the quote after the redemption');
    expect(run.chain.sentTo(midnight)).toHaveLength(1);
  });

  test('quotes until the next poll after a redemption that reverts, and retries only then', async () => {
    const reverted: TxPayload[] = [];
    const run = await quoter({
      held: { credit: 40n, withdrawable: 100n },
      pollSeconds: 3_600,
      simulate: (payload) => {
        if (!payload.data.startsWith(WITHDRAW)) return true;
        reverted.push(payload);
        return false;
      },
    });
    running.push(run.engine);
    await until(() => run.prepare.mock.calls.length > 0, 'the quote after the reverted redemption');
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
    const attempts = reverted.length;
    expect(attempts).toBeGreaterThan(0);
    await sleep(200);
    expect(reverted).toHaveLength(attempts);
    expect(run.chain.sentTo(midnight)).toHaveLength(0);
  });

  test('retries a reverting redemption at each poll past maturity, and keeps running', async () => {
    let reverted = 0;
    const held = { credit: 40n, withdrawable: 100n, maturity: NOW };
    const run = await quoter({
      held,
      simulate: (payload) => {
        if (!payload.data.startsWith(WITHDRAW)) return true;
        reverted += 1;
        return false;
      },
    });
    running.push(run.engine);
    for (let poll = 0; poll < 2 * MARKET_FAILURE_BUDGET_CYCLES; poll += 1) {
      const before = reverted;
      held.credit += 1n;
      run.chain.mine();
      run.clock.at += A_READ_APART * 3;
      await until(() => reverted > before, 'a retried redemption at the next poll');
    }
    run.chain.mine();
    run.clock.at += A_READ_APART * 3;
    await sleep(200);
    expect(run.engine.kernelState()?.lifecycle).toEqual({ kind: 'running' });
    expect(run.stops).toHaveLength(0);
  });

  test("quotes a shared desk on a read after its member's redemption reverts, before it retries", async () => {
    const chain = new HeldChain();
    const mempool = getChainAddress(CHAIN_ID, 'midnightMempool');
    const publishedAtAttempt: number[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = await quoter({
      shared: true,
      chain,
      held: { credit: 4n, withdrawable: 100n, withdrawableIn: memberId },
      preparing: () => gate,
      simulate: (payload) => {
        if (!payload.data.startsWith(WITHDRAW)) return true;
        publishedAtAttempt.push(chain.sentTo(mempool).length);
        return false;
      },
    });
    running.push(run.engine);
    await until(() => publishedAtAttempt.length === 1, 'the reverted redemption');
    for (let poll = 0; poll < 15; poll += 1) {
      chain.mine();
      chain.finalize();
      run.clock.at += A_READ_APART * 3;
      await sleep(100);
    }
    expect(publishedAtAttempt).toEqual([0]);
    release();
    for (let poll = 0; publishedAtAttempt.length < 2; poll += 1) {
      if (poll === 50) throw new Error('timed out waiting for the retried redemption');
      chain.mine();
      chain.finalize();
      run.clock.at += A_READ_APART * 3;
      await sleep(100);
    }
    expect(publishedAtAttempt[1]).toBeGreaterThan(0);
  });

  test('redeems credit that turned withdrawable mid-publication only once the publication ends', async () => {
    const held: { credit: bigint; withdrawable: bigint; gate?: Promise<void> } = {
      credit: 40n,
      withdrawable: 0n,
    };
    const run = await ratifying({ held });
    let release = () => {};
    held.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    run.chain.mine();
    await sleep(100);
    held.withdrawable = 100n;
    held.gate = undefined;
    release();
    await published(run);
    await until(() => run.chain.sentTo(midnight).length === 1, 'the redemption after publication');
    const [publication] = run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'));
    const [redemption] = run.chain.sentTo(midnight);
    expect(run.chain.sent.indexOf(redemption!)).toBeGreaterThan(
      run.chain.sent.indexOf(publication!),
    );
    expect(run.chain.payloads.get(redemption!)).toMatchObject(
      midnightRedemption(CHAIN_ID, maker, { market, units: 40n }),
    );
  });

  test('lets a moved desire supersede its parked publication while credit turns withdrawable', async () => {
    const held: { credit: bigint; withdrawable: bigint; gate?: Promise<void> } = {
      credit: 40n,
      withdrawable: 0n,
    };
    const run = await ratifying({ held });
    const ratified = run.plan();
    let release = () => {};
    held.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    run.setRate(800n);
    run.chain.mine();
    await sleep(100);
    held.withdrawable = 100n;
    held.gate = undefined;
    release();
    await until(
      () => noticesOf(run, ratified.intentId).includes('compensating'),
      'the supersession',
    );
    const withdrawals = run.chain
      .sentTo(midnight)
      .filter((hash) => run.chain.payloads.get(hash)!.data.startsWith(WITHDRAW));
    expect(withdrawals).toHaveLength(0);
  });

  test('quotes without redeeming while REDEEM_WITHDRAWABLE is false', async () => {
    const run = await quoter({
      held: { credit: 40n, withdrawable: 100n },
      environment: { REDEEM_WITHDRAWABLE: 'false' },
    });
    running.push(run.engine);
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
    expect(run.chain.sentTo(midnight)).toHaveLength(0);
  });

  test("redeems a shared desk's member at par once another desk frees the book, withdrawing the desk's offers first", async () => {
    const other: Hex = `0x${'22'.repeat(32)}`;
    const rates = new Map<string, bigint>();
    const references: ReferenceRates = async (markets) =>
      markets.map((item) => ({
        ok: true,
        value: {
          mode: 'static',
          rateBps: rates.get(item.marketId.toLowerCase()) ?? 500n,
          observationId: 'hour:1',
        },
      }));
    const held = { credit: 4n, withdrawable: 0n, withdrawableIn: memberId };
    const events: ActEvent[] = [];
    const run = await quoter({
      shared: true,
      others: [other],
      totalExposure: 300n,
      references,
      held,
      onEvent: (event) => events.push(event),
    });
    running.push(run.engine);
    const desk = ladderDeskKey([marketId, memberId]);
    const settled = () => run.notices.filter((notice) => notice.notice === 'settled').length;
    const redemptions = () =>
      run.chain
        .sentTo(midnight)
        .filter((hash) => run.chain.payloads.get(hash)!.data.startsWith(WITHDRAW));
    const mining = setInterval(() => run.chain.mine(), 200);
    await until(() => settled() === 2, 'both desks live').finally(() => clearInterval(mining));
    const cancels = run.chain.sentTo(midnight).length;
    rates.set(other.toLowerCase(), 600n);
    run.engine.refresh();
    await until(() => run.chain.sentTo(midnight).length === cancels + 1, 'the other desk’s cancel');
    const sinceLive = events.length;
    held.withdrawable = 100n;
    run.engine.refresh();
    await until(
      () => run.chain.sentTo(midnight).length === cancels + 2,
      'the shared desk’s withdrawal while the other desk holds the book',
    );
    expect(
      events
        .slice(sinceLive)
        .flatMap((event) =>
          event.type === 'submitted' && event.key === desk ? [event.act.condition] : [],
        ),
    ).toEqual(['book-busy']);
    expect(redemptions()).toHaveLength(0);
    for (let block = 0; redemptions().length === 0; block += 1) {
      if (block === 50)
        throw new Error('timed out waiting for the redemption once the book is free');
      run.chain.mine();
      run.chain.finalize();
      await sleep(200);
    }
    expect(redemptions()).toHaveLength(1);
    expect(run.chain.payloads.get(redemptions()[0]!)).toMatchObject(
      midnightRedemption(CHAIN_ID, maker, { market: memberMarket, units: 4n }),
    );
    held.withdrawable = 0n;
    const freeing = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 200);
    try {
      await until(() => run.redemptions.length === 1, 'the settled redemption');
      expect(run.redemptions[0]).toMatchObject({
        workflow: 'ladder',
        marketId: memberId,
        deskId: desk,
        redeemedUnits: 4n,
        txHash: redemptions()[0],
      });
      await until(
        () => liveViewOf(run.engine.kernelState(), desk).live.length > 0,
        'the shared desk republished after the redemption',
      );
    } finally {
      clearInterval(freeing);
    }
    expect(redemptions()).toHaveLength(1);
    expect(run.notices.filter((notice) => notice.notice === 'refused')).toEqual([]);
    expect(run.engine.kernelState()?.lifecycle.kind).toBe('running');
  });

  test("redeems no member while another member's read fails, so the desk's failure budget still halts", async () => {
    vi.useFakeTimers();
    const clock = { at: Date.now() };
    const ticking = setInterval(() => (clock.at += 100), 100);
    const run = await scheduled(
      quoter({
        shared: true,
        held: { bookFails: marketId, credit: 4n, withdrawable: 100n, withdrawableIn: memberId },
        clock,
      }),
    );
    running.push(run.engine);
    const stopped = await scheduled(run.engine.stopped);
    clearInterval(ticking);
    expect(stopped).toMatchObject({ outcome: 'clean', halt: 'market-failure-budget: ladder' });
    expect(run.chain.sentTo(midnight)).toHaveLength(0);
  });

  test("withdraws a lend-halted member's shared buys before it redeems another member", async () => {
    const held: { credit: bigint; withdrawable: bigint; withdrawableIn: Hex; haltedIn?: Hex } = {
      credit: 4n,
      withdrawable: 0n,
      withdrawableIn: memberId,
    };
    const events: ActEvent[] = [];
    let published: readonly string[] = [];
    const retiredAtRedemption: boolean[] = [];
    const run = await quoter({
      shared: true,
      held,
      onEvent: (event) => {
        events.push(event);
        if (event.type !== 'submitted' || event.act.kind !== 'redeem') return;
        const { entries } = run.engine.kernelState()!;
        retiredAtRedemption.push(
          published.every((id) => {
            const entry = entries[id];
            return (
              entry === undefined || entry.state === 'retired' || entry.neutralizedAt !== undefined
            );
          }),
        );
      },
    });
    running.push(run.engine);
    const desk = ladderDeskKey([marketId, memberId]);
    const redemptions = () =>
      run.chain
        .sentTo(midnight)
        .filter((hash) => run.chain.payloads.get(hash)!.data.startsWith(WITHDRAW));
    const mining = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 200);
    try {
      await until(() => run.notices.some((notice) => notice.notice === 'settled'), 'the desk live');
      published = liveViewOf(run.engine.kernelState(), desk).live.flatMap((commitment) =>
        (commitment.detail as { buy: boolean }).buy ? [commitment.id] : [],
      );
      expect(published).not.toHaveLength(0);
      const sinceLive = events.length;
      held.haltedIn = marketId;
      held.withdrawable = 100n;
      run.engine.refresh();
      await until(() => redemptions().length === 1, 'the redemption');
      held.withdrawable = 0n;
      expect(retiredAtRedemption).toEqual([true]);
      const acts = events
        .slice(sinceLive)
        .flatMap((event) => (event.type === 'submitted' && event.key === desk ? [event.act] : []));
      expect(acts.map((act) => act.condition)).toEqual(['resize: buys', 'redeem: 4 units']);
      const { target } = acts[0]!.payload as { target: { buys: readonly LadderQuoteSet[] } };
      expect(target.buys.map((quote) => quote.marketId)).toEqual([memberId]);
    } finally {
      clearInterval(mining);
    }
  });
});

describe('a published book', () => {
  /** A market whose tree is ratified and published, with its book live. */
  const live = async (
    held: { gate?: Promise<void>; cashFails?: boolean; referenceFails?: boolean } = {},
  ) => {
    const run = await ratifying({ held });
    run.chain.mine();
    await published(run);
    const cancels = () => run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight'));
    expect(cancels()).toHaveLength(0);
    return { ...run, cancels };
  };

  test('is withdrawn once its market can no longer be read', async () => {
    const held: { cashFails?: boolean } = {};
    const run = await live(held);
    held.cashFails = true;
    run.chain.mine();
    run.chain.finalize();
    await until(() => run.cancels().length === 1, 'the withdrawal');
  });

  test('is withdrawn in-process once a bot effect throws, and the kernel stops cleanly', async () => {
    const run = await ratifying({
      onEvent: (event) => {
        if (event.type === 'ended') throw new Error('the hook failed');
      },
    });
    run.chain.mine();
    await published(run);
    const cancels = () => run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight'));
    await until(() => cancels().length === 1, 'the withdrawal');
    const finality = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 20);
    const stopped = await run.engine.stopped.finally(() => clearInterval(finality));
    expect(stopped).toMatchObject({
      outcome: 'clean',
      halt: 'quoter.report failed',
      error: new Error('the hook failed'),
    });
    expect(run.engine.held()).toStrictEqual([]);
  });

  test('withdraws its live book on a requested stop, and stops cleanly with nothing held', async () => {
    const run = await live();
    expect(run.engine.held()).toHaveLength(1);
    run.engine.stop();
    const finality = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 20);
    const stopped = await run.engine.stopped.finally(() => clearInterval(finality));
    expect(stopped).toEqual({ outcome: 'clean', reason: 'stop requested' });
    expect(run.cancels()).toHaveLength(1);
    expect(run.engine.held()).toStrictEqual([]);
  });

  test('halts on the first reference read that throws, withdrawing its book', async () => {
    const held: { referenceFails?: boolean } = {};
    const run = await live(held);
    held.referenceFails = true;
    const finality = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 20);
    const stopped = await run.engine.stopped.finally(() => clearInterval(finality));
    expect(stopped).toMatchObject({ outcome: 'clean', halt: 'reference-read-failed' });
    expect(run.cancels()).toHaveLength(1);
  });

  test('keeps quoting while the head stays within a second of the wall clock, and halts once it outruns it', async () => {
    const FORK = 1_784_589_348n;
    const WALL = FORK + 150n;
    /** The wall clock: `offset` seconds after the head, or frozen at `WALL`. */
    const run = async (clock: Readonly<{ offset: bigint }> | 'frozen') => {
      const head = { timestamp: WALL - 2n };
      const reader: BlueReferenceReader = {
        readLatest: async () => ({
          blockNumber: head.timestamp,
          timestamp: head.timestamp,
          supplyAssetsPerWadShares: 10n ** 18n + (10n ** 18n * 34n) / 1_000_000n,
        }),
        readAtOrBefore: async (target) => ({
          blockNumber: target,
          timestamp: target,
          supplyAssetsPerWadShares: 10n ** 18n,
        }),
      };
      const rates = createReferenceRates({
        targets: {
          ladder: new Map([[marketId, { strategy: 'variable_rate_avg' } as const]]),
          bootstrap: new Map(),
        },
        reader,
        lookbackSeconds: 21_600n,
        nowSeconds: () => (clock === 'frozen' ? WALL : head.timestamp + clock.offset),
      });
      const quoted = await ratifying({ held: {}, references: rates });
      quoted.chain.mine();
      await published(quoted);
      const cancels = () => quoted.chain.sentTo(getChainAddress(CHAIN_ID, 'midnight'));
      expect(cancels()).toHaveLength(0);
      const miner = setInterval(() => {
        head.timestamp += 1n;
        quoted.chain.mine();
        quoted.chain.finalize();
      }, 20);
      try {
        const stopped = await Promise.race([
          quoted.engine.stopped,
          sleep(1_500).then(() => 'running' as const),
        ]);
        return { stopped, cancels: cancels().length, head: head.timestamp };
      } finally {
        clearInterval(miner);
      }
    };
    for (const offset of [1n, -1n]) {
      const moving = await run({ offset });
      expect(moving.stopped, `wall clock ${offset} s from the head`).toBe('running');
      expect(moving.cancels).toBe(0);
    }
    const frozen = await run('frozen');
    expect(frozen.stopped).toMatchObject({ outcome: 'clean', halt: 'reference-read-failed' });
    expect(frozen.cancels).toBe(1);
    expect(frozen.head).toBeGreaterThan(WALL + 1n);
  }, 30_000);

  test('halts on a thrown reference read even while its market cannot be read', async () => {
    const run = await quoter({ held: { cashFails: true, referenceFails: true } });
    running.push(run.engine);
    expect(await run.engine.stopped).toMatchObject({
      outcome: 'clean',
      halt: 'reference-read-failed',
    });
  });

  test('is withdrawn once its reading outlives its validity', async () => {
    const run = await live();
    await sleep(50);
    run.clock.at += PAST_A_READ;
    await until(() => run.cancels().length === 1, 'the withdrawal');
  });

  test('halts the bot through its monitor once a market fails five polls in a row', async () => {
    vi.useFakeTimers();
    const clock = { at: Date.now() };
    const ticking = setInterval(() => (clock.at += 100), 100);
    const run = await scheduled(quoter({ held: { cashFails: true }, clock }));
    running.push(run.engine);
    const stopped = await scheduled(run.engine.stopped);
    clearInterval(ticking);
    expect(stopped).toMatchObject({ outcome: 'clean', halt: 'market-failure-budget: ladder' });
  });

  test('stays affirmed while each read still desires it', async () => {
    const run = await live();
    const affirmed = () =>
      Object.values(run.engine.kernelState()!.entries).map((entry) => entry.affirmedAt);
    const before = affirmed();
    run.clock.at += 1_000;
    run.chain.mine();
    run.chain.finalize();
    await until(() => affirmed().every((at, i) => at > before[i]!), 'the affirmation');
    expect(run.cancels()).toHaveLength(0);
  });
});

/** Waits for the publication to be sent, then includes it. */
const published = async (run: Awaited<ReturnType<typeof ratifying>>) => {
  await until(
    () => run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool')).length === 1,
    'the publication to be sent',
  );
  run.chain.mine();
  await until(
    () => noticesOf(run, run.advances[0]!.intentId).includes('settled'),
    'the settlement',
  );
};

/** The group the workflow ratified, from its ratification step's tree. */
const groupOf = (plan: KernelState['plans'][string]) =>
  Tree.create(plan.steps[0]!.witness as never).offers[0]!.group;

describe('the holdings a sizing decision reads', () => {
  test('reserve cash for revoking and adopted groups, but never count an adopted one as live', async () => {
    const tree = setterTree(9n);
    const offer = tree.offers[0]!;
    const config = await ConfigService.load(environment);
    const state = createKernel(quoterKernelConfig(config, maker)).initialState();
    const entry = (
      id: string,
      intentId: string,
      { entryState, adopted }: { entryState: 'revoking' | 'live'; adopted: boolean },
    ) => ({
      spec: {
        id,
        exposure: 'inclusion' as const,
        resources: { [`loan:${loanAsset.toLowerCase()}`]: 10n },
        expiry: market.maturity,
        cap: 10n,
        neutralizer: { kind: 'tx' as const, to: '0x', data: '0x', value: 0n },
      },
      state: entryState,
      intentId,
      validator: 'midnight-offers@3',
      creators: [],
      deadCreators: [],
      origin: {
        payload: { kind: 'tx' as const, to: setter, data: '0x', value: 0n },
        witness: midnightTreeWitness(tree),
      },
      consumedFinal: 0n,
      recoveryAttempts: 0,
      exhausted: false,
      compensate: false,
      affirmedAt: 0,
      ...(adopted ? { adopted: true as const } : {}),
    });
    const id = midnightCommitmentId(offer.group);
    for (const [entryState, adopted] of [
      ['revoking', false],
      ['live', true],
    ] as const) {
      const held = {
        ...state,
        entries: { [id]: entry(id, `${KEY}#earlier.0`, { entryState, adopted }) },
      };
      const ownership = holdingsOf(held, [], { v0GroupIds: [] });
      expect(ownership.heldBuyGroups.map((g) => g.groupId)).toEqual([offer.group.toLowerCase()]);
      const snapshot = exposureSnapshot(
        {
          strategy: 'ladder',
          marketId,
          block: 1,
          timestamp: NOW,
          ownership,
          view: liveViewOf(held, KEY),
          groups: { ok: true, value: [] },
          positions: {
            [marketId]: {
              ok: true,
              value: {
                marketId,
                credit: 0n,
                debt: 0n,
                lossFactor: 0n,
                maturity: market.maturity,
                tickSpacing: 4,
                continuousFee: 0,
                params: marketParams,
                withdrawable: 0n,
                redeemableCredit: 0n,
              },
            },
          },
          cash: { ok: true, value: { cashBalance: 100n, allowance: 100n } },
          consumed: { ok: true, value: { [offer.group.toLowerCase()]: 0n } },
        },
        { marketIds: [marketId] },
        LadderAdapterError,
      );
      expect(snapshot.groups).toMatchObject([
        { groupId: offer.group.toLowerCase(), remainingAssets: 10n },
      ]);
      expect(liveViewOf(held, KEY).live).toHaveLength(0);
    }
  });
});

describe('readiness monitoring', () => {
  const unreadyCheck = {
    name: 'ratifier',
    status: 'failed',
    observed: 'other',
    required: 'setter',
  } as const;
  /** Monitoring whose timer the test releases, on the run's fake clock. */
  const monitored = () => {
    const waits: { ms: number; release: () => void }[] = [];
    return {
      waits,
      wait: (ms: number, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          waits.push({ ms, release: resolve });
        }),
    };
  };

  test('runs in the graph against the holdings it publishes, and halts the kernel on a halting report', async () => {
    const unready: SetupCheckReport = {
      ready: false,
      checks: [{ name: 'ratifier', status: 'failed', observed: 'other', required: 'setter' }],
    };
    expect(readinessVerdict(0, unready).halting).toBe(true);
    let next: SetupCheckReport = { ready: true, checks: [] };
    const seen: WorldOwnership[] = [];
    const timer = monitored();
    const run = await ratifying({
      setup: {
        monitor: true,
        wait: timer.wait,
        create: (ownership) =>
          ({
            assertReady: async () => ({ ready: true, checks: [] }),
            cycle: async () => {
              seen.push(ownership.current());
              return next;
            },
          }) as never,
      },
    });
    await until(() => timer.waits.length === 1, 'the wake at the gate');
    timer.waits[0]!.release();
    await until(() => seen.length === 1, 'the first cycle at the gate');
    run.chain.mine();
    await published(run);
    next = unready;
    await until(() => timer.waits.length === 2, 'the wait for the second cycle');
    run.clock.at += timer.waits[1]!.ms;
    timer.waits[1]!.release();
    const finality = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 20);
    const stopped = await run.engine.stopped.finally(() => clearInterval(finality));
    expect(stopped).toMatchObject({ outcome: 'clean', halt: 'readiness: setup-failed' });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.ladderPublications).toHaveLength(1);
  });

  test.each([
    {
      name: 'a failed check',
      cycle: async () => ({ ready: false, checks: [unreadyCheck] }),
      reported: { setup: 'setup.check-failed', cycleErrorName: undefined },
    },
    {
      name: 'a cycle that throws',
      cycle: async (): Promise<SetupCheckReport> => {
        throw new TypeError('provider shape');
      },
      reported: { setup: undefined, cycleErrorName: 'TypeError' },
    },
  ])('reports $name that halts the kernel holding nothing', async ({ cycle, reported }) => {
    const timer = monitored();
    const run = await quoter({
      held: { cashFails: true },
      setup: {
        monitor: true,
        wait: timer.wait,
        create: () => ({ assertReady: async () => ({ ready: true, checks: [] }), cycle }) as never,
      },
    });
    running.push(run.engine);
    await until(() => timer.waits.length === 1, 'the wake at the gate');
    timer.waits[0]!.release();
    const stopped = await run.engine.stopped;
    expect(stopped).toMatchObject({ outcome: 'clean', halt: 'readiness: setup-failed' });
    expect(run.stops).toMatchObject([{ event: 'kernel.stopped', openEntries: 0 }]);
    expect(run.setups.find((event) => event.event === 'setup.check-failed')?.event).toBe(
      reported.setup,
    );
    expect(run.engine.reports.cycleErrorName()).toBe(reported.cycleErrorName);
  });

  test('starts each cycle exactly the monitor interval after the last one ended', async () => {
    const cycles: { started: number; ended: number }[] = [];
    const timer = monitored();
    const run = await quoter({
      setup: {
        monitor: true,
        wait: timer.wait,
        create: () =>
          ({
            assertReady: async () => ({ ready: true, checks: [] }),
            cycle: async () => {
              const started = run.clock.at;
              await sleep(5);
              run.clock.at += 7;
              cycles.push({ started, ended: run.clock.at });
              return { ready: true, checks: [] };
            },
          }) as never,
      },
    });
    running.push(run.engine);
    await until(() => timer.waits.length === 1, 'the wake at the gate');
    expect(timer.waits[0]!.ms).toBe(0);
    timer.waits[0]!.release();
    await until(() => timer.waits.length === 2, 'the wake after the first cycle');
    expect(timer.waits[1]!.ms).toBe(SETUP_CHECK_MONITOR_INTERVAL_MS);
    expect(cycles).toHaveLength(1);
    run.clock.at += timer.waits[1]!.ms;
    timer.waits[1]!.release();
    await until(() => cycles.length === 2, 'the second cycle');
    expect(cycles[1]!.started - cycles[0]!.ended).toBe(SETUP_CHECK_MONITOR_INTERVAL_MS);
  });

  test('halts on a cycle that throws, naming its error, and records how the kernel stopped', async () => {
    let cycles = 0;
    const timer = monitored();
    const run = await ratifying({
      setup: {
        monitor: true,
        wait: timer.wait,
        create: () =>
          ({
            assertReady: async () => ({ ready: true, checks: [] }),
            cycle: async () => {
              if (++cycles > 1) throw new TypeError('provider shape');
              return { ready: true, checks: [] };
            },
          }) as never,
      },
    });
    await until(() => timer.waits.length === 1, 'the wake at the gate');
    timer.waits[0]!.release();
    run.chain.mine();
    await published(run);
    await until(() => timer.waits.length === 2, 'the wait for the second cycle');
    run.clock.at += timer.waits[1]!.ms;
    timer.waits[1]!.release();
    const finality = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 20);
    const stopped = await run.engine.stopped.finally(() => clearInterval(finality));
    expect(stopped).toMatchObject({ outcome: 'clean', halt: 'readiness: setup-failed' });
    expect(run.engine.reports.cycleErrorName()).toBe('TypeError');
    expect(run.stops).toMatchObject([
      {
        event: 'kernel.stopped',
        outcome: 'clean',
        reason: 'readiness: setup-failed',
        openEntries: 0,
        openNonces: 0,
      },
    ]);
  });
});

describe('a preparation and the world reads around it', () => {
  /** Preparations that answer only once the test releases them, in the order they were asked. */
  const held = () => {
    const waiting: (() => void)[] = [];
    const inFlight = new Map<Hex, number>();
    let most = 0;
    return {
      waiting,
      /** The most preparations any one market had in flight at once. */
      most: () => most,
      preparing: (id: Hex) =>
        new Promise<void>((resolve) => {
          const count = (inFlight.get(id) ?? 0) + 1;
          inFlight.set(id, count);
          most = Math.max(most, count);
          waiting.push(() => {
            inFlight.set(id, inFlight.get(id)! - 1);
            resolve();
          });
        }),
      release: () => waiting.shift()!(),
    };
  };
  const POLL_SECONDS = 60;

  test('lands while the chain moves on, when no world read was asked for meanwhile', async () => {
    const preparations = held();
    const run = await quoter({ pollSeconds: POLL_SECONDS, preparing: preparations.preparing });
    running.push(run.engine);
    await until(() => preparations.waiting.length === 1, 'the preparation');
    for (let i = 0; i < 3; i++) {
      run.chain.mine();
      await sleep(30);
    }
    preparations.release();
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
    expect(run.prepare).toHaveBeenCalledTimes(1);
  });

  test('refuses a replacement whose read a same-height reorg orphaned while it prepared', async () => {
    const preparations = held();
    const run = await quoter({ pollSeconds: POLL_SECONDS, preparing: preparations.preparing });
    running.push(run.engine);
    await until(() => preparations.waiting.length === 1, 'the preparation');
    const readFrom = run.engine.kernelState()!.head!;
    run.chain.reorgHead();
    await until(
      () => run.engine.kernelState()!.head!.hash !== readFrom.hash,
      'the kernel to follow the reorg',
    );
    expect(run.engine.kernelState()!.head!.number).toBe(readFrom.number);
    preparations.release();
    await until(() => run.notices.some((n) => n.notice === 'refused'), 'the refusal');
    const refused = run.notices.find((n) => n.notice === 'refused')!;
    expect(run.notices.filter((n) => n.intentId === refused.intentId).map((n) => n.notice)).toEqual(
      ['refused'],
    );
    expect(run.chain.sentTo(setter)).toHaveLength(0);
    while (preparations.waiting.length > 0) preparations.release();
  });

  test('is set aside once a world read is asked for while it prepares', async () => {
    const preparations = held();
    const run = await quoter({ pollSeconds: POLL_SECONDS, preparing: preparations.preparing });
    running.push(run.engine);
    await until(() => preparations.waiting.length === 1, 'the first preparation');
    run.engine.refresh();
    preparations.release();
    await until(() => preparations.waiting.length === 1, 'the preparation from the new read');
    await sleep(100);
    expect(run.chain.sentTo(setter)).toHaveLength(0);
    preparations.release();
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
    expect(run.prepare).toHaveBeenCalledTimes(2);
  });

  test('waits for a world read asked for before it, even one still queued behind another', async () => {
    const preparations = held();
    const world: { gate?: Promise<void>; positionsRead?: number } = {};
    const run = await quoter({
      pollSeconds: POLL_SECONDS,
      preparing: preparations.preparing,
      held: world,
    });
    running.push(run.engine);
    await until(() => preparations.waiting.length === 1, 'the first preparation');
    let open = () => {};
    world.gate = new Promise((resolve) => {
      open = resolve;
    });
    run.engine.refresh();
    run.engine.refresh();
    preparations.release();
    await sleep(100);
    expect(run.chain.sentTo(setter)).toHaveLength(0);
    expect(world.positionsRead).toBe(1);

    open();
    const landed = () => world.positionsRead ?? 0;
    const releasing = setInterval(() => {
      while (preparations.waiting.length > 0) {
        expect(landed()).toBeGreaterThanOrEqual(2);
        preparations.release();
      }
    }, 5);
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification').finally(() =>
      clearInterval(releasing),
    );
    expect(landed()).toBe(3);
  });

  test('asks no preparation for a world read already overtaken, across markets', async () => {
    const preparations = held();
    const world: { gate?: Promise<void>; positionsRead?: number } = {};
    const others = [`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`] as const;
    const run = await quoter({
      pollSeconds: POLL_SECONDS,
      preparing: preparations.preparing,
      held: world,
      others,
    });
    running.push(run.engine);
    await until(() => preparations.waiting.length === 3, 'one preparation per market');
    const markets = () => new Set(run.prepare.mock.calls.map(([{ marketId: id }]) => id)).size;
    expect(markets()).toBe(3);
    let open = () => {};
    world.gate = new Promise((resolve) => {
      open = resolve;
    });
    for (let i = 0; i < 4; i++) run.engine.refresh();
    while (preparations.waiting.length > 0) preparations.release();
    const before = run.prepare.mock.calls.length;
    const readsBefore = world.positionsRead ?? 0;
    open();
    await until(
      () => (world.positionsRead ?? 0) - readsBefore === 4 * 3,
      'every overtaken read and the current one, for each market',
    );
    await until(() => run.prepare.mock.calls.length === before + 3, 'the current batch');
    await sleep(200);
    expect(run.prepare.mock.calls.length).toBe(before + 3);
    expect(new Set(run.prepare.mock.calls.slice(before).map(([{ marketId: id }]) => id)).size).toBe(
      3,
    );
    while (preparations.waiting.length > 0) preparations.release();
  });

  test('keeps one preparation per market in flight while current reads keep landing', async () => {
    const preparations = held();
    const world: { positionsRead?: number } = {};
    const others = [`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`] as const;
    const run = await quoter({
      pollSeconds: POLL_SECONDS,
      preparing: preparations.preparing,
      held: world,
      others,
    });
    running.push(run.engine);
    await until(() => preparations.waiting.length === 3, 'one preparation per market');
    for (let read = 0; read < 4; read++) {
      const landed = world.positionsRead ?? 0;
      run.engine.refresh();
      await until(() => (world.positionsRead ?? 0) - landed === 3, 'a current read');
      await sleep(20);
    }
    expect(run.prepare).toHaveBeenCalledTimes(3);
    expect(preparations.most()).toBe(1);

    while (preparations.waiting.length > 0) preparations.release();
    await until(() => preparations.waiting.length === 3, 'one preparation per market, current');
    expect(run.prepare).toHaveBeenCalledTimes(6);
    expect(preparations.most()).toBe(1);
    preparations.release();
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
    while (preparations.waiting.length > 0) preparations.release();
  });

  test('asks nothing from a read the gate’s own read overtakes', async () => {
    const world: { gate?: Promise<void>; positionsRead?: number } = {};
    let ready = () => {};
    const readiness = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const starting = quoter({
      pollSeconds: 2,
      held: world,
      setup: {
        monitor: false,
        create: () =>
          ({
            assertReady: async () => {
              await readiness;
              return { ready: true, checks: [] };
            },
          }) as never,
      },
    });
    await until(() => (world.positionsRead ?? 0) === 1, 'a world read before the gate');
    let open = () => {};
    world.gate = new Promise((resolve) => {
      open = resolve;
    });
    ready();
    const run = await starting;
    running.push(run.engine);
    await sleep(200);
    expect(run.prepare).not.toHaveBeenCalled();
    open();
    await until(() => run.prepare.mock.calls.length === 1, 'the preparation from the gate’s read');
  });

  test('that hangs past a poll frees its lane slot, and its market prepares again', async () => {
    const asked = new Set<Hex>();
    const run = await quoter({
      others: [
        `0x${'22'.repeat(32)}`,
        `0x${'33'.repeat(32)}`,
        `0x${'44'.repeat(32)}`,
        `0x${'55'.repeat(32)}`,
      ],
      preparing: (id) => {
        if (asked.has(id)) return Promise.resolve();
        asked.add(id);
        return new Promise(() => {});
      },
    });
    running.push(run.engine);
    await until(() => asked.size === 5, 'the market queued behind four hung preparations');
    await until(() => run.chain.sentTo(setter).length > 0, 'a ratification');
  });

  test('that hangs poll after poll counts as a failure until the budget halts', async () => {
    const clock = { at: Date.now() };
    const ticking = setInterval(() => (clock.at += 100), 100);
    const run = await quoter({ clock, preparing: () => new Promise(() => {}) });
    running.push(run.engine);
    const stop = await run.engine.stopped.finally(() => clearInterval(ticking));
    expect(stop.reason).toContain('market-failure-budget');
    expect(run.engine.reports.lastFailed()).toContainEqual(
      expect.objectContaining({ status: 'failed', stage: 'prepare', errorName: 'TimeoutError' }),
    );
  });

  test('counts no timeout while startup holds the gate', async () => {
    vi.useFakeTimers();
    const world: { positionsRead?: number } = {};
    const preparing = vi.fn(() => new Promise<void>(() => {}));
    let ready = () => {};
    const readiness = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const starting = quoter({
      held: world,
      preparing,
      setup: {
        monitor: false,
        create: () =>
          ({
            assertReady: async () => {
              await readiness;
              return { ready: true, checks: [] };
            },
          }) as never,
      },
    });
    await until(
      () => (world.positionsRead ?? 0) > MARKET_FAILURE_BUDGET_CYCLES + 1,
      'more reads before the gate than the failure budget allows',
    );
    expect(preparing).not.toHaveBeenCalled();
    ready();
    const run = await scheduled(starting);
    running.push(run.engine);
    await until(() => run.prepare.mock.calls.length === 1, 'the preparation from the gate’s read');
    expect(preparing).toHaveBeenCalledTimes(1);
  });

  test('that hangs never holds a clean stop', async () => {
    const run = await quoter({ pollSeconds: 60, preparing: () => new Promise(() => {}) });
    running.push(run.engine);
    await until(() => run.prepare.mock.calls.length === 1, 'the preparation');
    run.engine.stop();
    expect(await run.engine.stopped).toEqual({ outcome: 'clean', reason: 'stop requested' });
  });
});

describe('the decisions of a world read', () => {
  /**
   * The quoter's graph, journaled: over a dry kernel polled every 50 ms, or over a kernel on
   * `live.chain` polled every `live.everyMs`, quoting each of `live.others` beside the default
   * market.
   */
  const declared = async (
    world: WorldReads,
    live?: Readonly<{
      chain: HeldChain;
      everyMs: number;
      others?: readonly Hex[];
      /** Quotes the default market and {@link memberMarket} under one shared lend budget. */
      shared?: true;
      onPrepare?: () => void;
      prepare?: Parameters<typeof declareQuoter>[1]['prepare'];
    }>,
  ) => {
    const entry = {
      ...JSON.parse(environment.LADDER_MARKETS)[0],
      maximumTotalExposureAssets: '300',
    };
    const { marketId: _, ...sharedFields } = entry;
    const config = await ConfigService.load(
      live?.shared
        ? {
            ...environment,
            MARKET_IDS: `${marketId},${memberId}`,
            LADDER_MARKETS: JSON.stringify({
              ...sharedFields,
              sharedLendBudget: true,
              markets: [{ marketId }, { marketId: memberId }],
            }),
          }
        : live?.others
          ? {
              ...environment,
              MARKET_IDS: [marketId, ...live.others].join(','),
              LADDER_MARKETS: JSON.stringify([
                entry,
                ...live.others.map((id) => ({ ...entry, marketId: id })),
              ]),
            }
          : environment,
    );
    const reports: { at: number; report: QuoterReport }[] = [];
    const declare = () => {
      const g = createGraph('quoter');
      const graph = declareQuoter(g, {
        runId: 'run',
        ladder: config.ladder,
        bootstrap: [],
        accounting: {
          maker,
          marketIds: config.setup.marketIds,
          v0OfferGroupIds: config.v0OfferGroupIds,
        },
        redeemWithdrawable: true,
        signing: { chainId: CHAIN_ID, maker, signer: maker, ratifier: () => 'setter' },
        kernel: live
          ? heldHosting(config, live.chain, { store: new MemoryStore() })
          : dryHosting(config),
        dry: live === undefined,
        reads: world,
        rates: async (markets) =>
          markets.map(() => ({
            ok: true,
            value: { mode: 'static', rateBps: 500n, observationId: 'hour:1' },
          })),
        prepare:
          live?.prepare ??
          (async () => {
            live?.onPrepare?.();
            return { ok: false, errorName: 'PreparedNothing' };
          }),
        validate: async () => {},
        timing: {
          everyMs: live?.everyMs ?? 50,
          bootstrapEveryMs: 60_000,
          receiptTimeoutMs: 900_000,
        },
        now: Date.now,
        onReport: (report) => reports.push({ at: Date.now(), report }),
      });
      return { g, graph };
    };
    const { g, graph } = declare();
    const journal: JournalEntry[] = [];
    const runner = createRunner(g.build(), {
      journal: {
        sink: { append: async (entry) => void journal.push(entry), finalize: async () => {} },
        capacityBytes: 100_000_000,
      },
    });
    return {
      graph,
      runner,
      journal,
      reports,
      decision: () => {
        const decisions = runner.read(graph.decisions);
        return decisions && { coverage: decisions.coverage, fact: keyRecord(decisions, KEY) };
      },
      replayed: () => replay(declare().g.build(), journal),
      start: async () => {
        await graph.kernel.start(runner);
        if (live)
          await until(
            () => runner.read(graph.kernel.nodes.state)?.lifecycle.kind === 'running',
            'the kernel running',
          );
        runner.push(graph.gate, true);
      },
    };
  };

  const decided = (reports: readonly { report: QuoterReport }[]) =>
    reports.flatMap(({ report }) => (report.type === 'decided' ? report.decided : []));
  const midnight = getChainAddress(CHAIN_ID, 'midnight');
  const WITHDRAW = midnightRedemption(CHAIN_ID, maker, { market, units: 1n }).data.slice(0, 10);
  const withdrawals = (chain: HeldChain) =>
    chain.sentTo(midnight).filter((hash) => chain.payloads.get(hash)!.data.startsWith(WITHDRAW));

  test('logs a redemption on a read-only run, and sends nothing', async () => {
    const run = await declared(reads({ credit: 40n, withdrawable: 100n }));
    await run.start();
    const logged = () =>
      run.reports.flatMap(({ report }) =>
        report.type === 'outcome' && report.report.status === 'logged' ? [report.report] : [],
      );
    await until(() => logged().length > 0, 'the logged redemption');
    expect(logged()[0]).toMatchObject({ workflow: 'ladder', action: 'redeem', redeemedUnits: 40n });
    await until(() => {
      const last = decided(run.reports).at(-1);
      return last !== undefined && last.redeemedUnits === undefined;
    }, 'a decision that quotes after the logged redemption');
    await sleep(300);
    expect(logged()).toHaveLength(1);
    await run.runner.abandon();
  });

  test('quotes on a read after a redemption settles before it redeems again, however many polls pass, and holds while that quote fails', async () => {
    const chain = new HeldChain();
    const held: { credit: bigint; withdrawable: bigint; gate?: Promise<void> } = {
      credit: 40n,
      withdrawable: 100n,
    };
    const withdrawalsAtPrepare: number[] = [];
    const run = await declared(reads(held), {
      chain,
      everyMs: 200,
      onPrepare: () => withdrawalsAtPrepare.push(withdrawals(chain).length),
    });
    const mining = setInterval(() => {
      chain.mine();
      chain.finalize();
    }, 20);
    try {
      await run.start();
      await until(() => withdrawals(chain).length === 1, 'the redemption');
      held.credit = 30n;
      let release = () => {};
      held.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await sleep(600);
      release();
      await until(() => withdrawalsAtPrepare.length > 0, 'the quote after the redemption');
      expect(withdrawalsAtPrepare[0]).toBe(1);
      await sleep(600);
      expect(withdrawalsAtPrepare.length).toBeGreaterThan(1);
      expect(withdrawals(chain)).toHaveLength(1);
    } finally {
      clearInterval(mining);
    }
    await run.runner.abandon();
  });

  test("quotes a shared desk on a read after its member's redemption settles, and holds while that quote fails", async () => {
    const chain = new HeldChain();
    const held: {
      credit: bigint;
      withdrawable: bigint;
      withdrawableIn: Hex;
      gate?: Promise<void>;
    } = { credit: 40n, withdrawable: 100n, withdrawableIn: memberId };
    const withdrawalsAtPrepare: number[] = [];
    const run = await declared(reads(held), {
      chain,
      everyMs: 200,
      shared: true,
      onPrepare: () => withdrawalsAtPrepare.push(withdrawals(chain).length),
    });
    const mining = setInterval(() => {
      chain.mine();
      chain.finalize();
    }, 20);
    try {
      await run.start();
      await until(() => withdrawals(chain).length === 1, 'the redemption');
      held.credit = 30n;
      let release = () => {};
      held.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await sleep(600);
      release();
      await until(() => withdrawalsAtPrepare.length > 0, 'the quote after the redemption');
      expect(withdrawalsAtPrepare[0]).toBe(1);
      await sleep(600);
      expect(withdrawals(chain)).toHaveLength(1);
    } finally {
      clearInterval(mining);
    }
    await run.runner.abandon();
  });

  test("redeems again once its own replacement goes, though another market's preparation never answers", async () => {
    const other: Hex = `0x${'22'.repeat(32)}`;
    const chain = new HeldChain();
    const preparation = setterPreparation(false);
    const held = { credit: 40n, withdrawable: 100n, withdrawableIn: marketId };
    let otherPreparing = false;
    const run = await declared(reads(held), {
      chain,
      everyMs: 60_000,
      others: [other],
      prepare: async (_, params, { ownership }) => {
        if ((params as { marketId: Hex }).marketId.toLowerCase() !== other.toLowerCase())
          return {
            ok: true,
            value: await preparation({ ...(params as object), ownership } as never),
          };
        otherPreparing = true;
        return new Promise(() => {});
      },
    });
    const mining = setInterval(() => {
      chain.mine();
      chain.finalize();
    }, 20);
    try {
      await run.start();
      await until(() => withdrawals(chain).length === 1, 'the redemption');
      held.credit = 30n;
      await until(() => withdrawals(chain).length === 2, 'the second redemption', 20_000);
    } finally {
      clearInterval(mining);
    }
    expect(otherPreparing).toBe(true);
    const [, second] = withdrawals(chain);
    const [publication] = chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool'));
    expect(publication).toBeDefined();
    expect(chain.sent.indexOf(publication!)).toBeLessThan(chain.sent.indexOf(second!));
    await run.runner.abandon();
  }, 30_000);

  test('quotes on a read requested after the redemption settled, not on a recomputed older one', async () => {
    const chain = new HeldChain();
    const held: { credit: bigint; withdrawable: bigint; gate?: Promise<void> } = {
      credit: 40n,
      withdrawable: 0n,
    };
    let mining = true;
    const miner = setInterval(() => {
      if (!mining) return;
      chain.mine();
      chain.finalize();
    }, 20);
    const preparation = setterPreparation(false);
    const run = await declared(reads(held), {
      chain,
      everyMs: 200,
      prepare: async (_, params, { ownership }) => ({
        ok: true,
        value: await preparation({ ...(params as object), ownership } as never),
      }),
    });
    const mempool = getChainAddress(CHAIN_ID, 'midnightMempool');
    try {
      await run.start();
      await until(() => chain.sentTo(mempool).length === 1, 'the publication');
      held.withdrawable = 100n;
      await until(() => withdrawals(chain).length === 1, 'the redemption');
      mining = false;
      held.credit = 5n;
      let release = () => {};
      held.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ratified = chain.sentTo(setter).length;
      mining = true;
      await sleep(300);
      release();
      await until(() => withdrawals(chain).length === 2, 'the next redemption', 20_000);
      const resize = chain.sentTo(setter)[ratified];
      expect(resize).toBeDefined();
      expect(chain.sent.indexOf(resize!)).toBeLessThan(chain.sent.indexOf(withdrawals(chain)[1]!));
    } finally {
      clearInterval(miner);
    }
    await run.runner.abandon();
  }, 30_000);

  test('quotes on the newest read requested since the redemption settled, not on a superseded one', async () => {
    const chain = new HeldChain();
    let repaidFrom = Number.POSITIVE_INFINITY;
    const held = {
      withdrawable: 0n,
      positionsRead: 0,
      gate: undefined as Promise<void> | undefined,
      get credit() {
        return this.positionsRead >= repaidFrom ? 5n : 40n;
      },
    };
    let mining = true;
    const miner = setInterval(() => {
      if (!mining) return;
      chain.mine();
      chain.finalize();
    }, 20);
    const preparation = setterPreparation(false);
    const run = await declared(reads(held), {
      chain,
      everyMs: 60_000,
      prepare: async (_, params, { ownership }) => ({
        ok: true,
        value: await preparation({ ...(params as object), ownership } as never),
      }),
    });
    const mempool = getChainAddress(CHAIN_ID, 'midnightMempool');
    try {
      await run.start();
      await until(() => chain.sentTo(mempool).length === 1, 'the publication');
      await until(
        () => run.runner.read(run.graph.acts.state)?.steady === true,
        'the published book steady',
      );
      mining = false;
      held.withdrawable = 100n;
      run.runner.push(run.graph.gate, true);
      await until(() => withdrawals(chain).length === 1, 'the redemption');
      let release = () => {};
      held.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ratified = chain.sentTo(setter).length;
      repaidFrom = held.positionsRead + 3;
      chain.mine();
      await sleep(200);
      chain.finalize();
      await sleep(200);
      run.runner.push(run.graph.gate, true);
      await sleep(200);
      release();
      mining = true;
      await until(() => withdrawals(chain).length === 2, 'the next redemption', 20_000);
      const resize = chain.sentTo(setter)[ratified];
      expect(resize).toBeDefined();
      expect(chain.sent.indexOf(resize!)).toBeLessThan(chain.sent.indexOf(withdrawals(chain)[1]!));
    } finally {
      clearInterval(miner);
    }
    await run.runner.abandon();
  }, 30_000);

  test('knows nothing of a market before its first world read, and reports it unavailable', async () => {
    const held = { gate: new Promise<void>(() => {}) };
    const run = await declared(reads(held));
    await run.start();
    await until(() => run.decision() !== undefined, 'the first decision');
    expect(run.decision()).toStrictEqual({
      coverage: { status: 'unknown' },
      fact: { status: 'unknown' },
    });
    expect(decided(run.reports).at(-1)).toMatchObject({
      workflow: 'ladder',
      status: 'failed',
      errorName: 'QuoterReadingUnavailableError',
    });
    await run.runner.abandon();
    expect(run.replayed()).toMatchObject({ ok: true, steps: expect.any(Number) });
  });

  test('keeps a world read that throws failed, and reports its market unavailable', async () => {
    const run = await declared({ ...reads(), readGroups: async () => undefined as never });
    await run.start();
    await until(() => run.decision()?.coverage.status === 'failed', 'the failed read');
    expect(run.decision()!.fact).toStrictEqual({ status: 'unknown' });
    await until(() => decided(run.reports).at(-1)?.status === 'failed', 'the unavailable report');
    expect(decided(run.reports).at(-1)).toMatchObject({ errorName: 'TypeError' });
    await run.runner.abandon();
    expect(run.replayed()).toMatchObject({ ok: true, steps: expect.any(Number) });
  });

  test('decides each market at its read, and wakes its watchers when that read expires', async () => {
    const held: { gate?: Promise<void>; positionsRead?: number } = {};
    const run = await declared(reads(held));
    await run.start();
    await until(() => run.decision()?.fact.status === 'present', 'the first decision');
    let release = () => {};
    held.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await sleep(100);
    const fact = run.decision()!.fact as Extract<KeyRecord<Decided>, { status: 'present' }>;
    expect(fact.basis).toMatchObject({
      generation: expect.any(Number),
      readAt: expect.any(Number),
    });
    expect(fact.expiry).toBe((fact.basis as { readAt: number }).readAt + VALID_FOR_READS * 50);
    const expiry = fact.expiry!;
    const wokenAtExpiry = () =>
      run.journal.some(
        (entry) =>
          entry.kind === 'step' &&
          entry.stamp.at >= expiry &&
          entry.wakes?.includes('markets.decision') === true,
      );
    await until(wokenAtExpiry, 'the decision to wake its watchers at its expiry');
    expect(run.decision()!.fact).toStrictEqual(fact);
    release();
    await run.runner.abandon();
    expect(run.replayed()).toMatchObject({ ok: true, steps: expect.any(Number) });
  });
});

describe('borrowing books across cancellation and publication', () => {
  const liveBorrowing = async () => {
    const held = { debt: 0n, collateral: 10n };
    const run = await ratifying({ borrowing: true, held });
    run.chain.mine();
    await published(run);
    run.chain.finalize();
    await until(
      () => Object.values(run.kernel().nonces).every((n) => n.resolution !== undefined),
      'first book finality',
    );
    const debtResource = `debt:${marketId.toLowerCase()}`;
    expect(
      Object.values(run.kernel().entries).filter((e) => e.spec.resources[debtResource] === 10n),
    ).toHaveLength(1);
    run.setRate(600n);
    const midnight = getChainAddress(CHAIN_ID, 'midnight');
    await until(() => run.chain.sentTo(midnight).length === 1, 'replacement cancellation');
    const replacement = Object.values(run.kernel().plans).find(
      (p) =>
        p.status === 'executing' &&
        !p.recovery &&
        p.steps[0]?.payload?.kind === 'tx' &&
        p.steps[0].payload.to === midnight,
    )!;
    return { ...run, held, replacement, midnight, debtResource };
  };

  test('admits replacement at the full debt cap and advances only after cancellation', async () => {
    const run = await liveBorrowing();
    expect(run.replacement.status).toBe('executing');
    expect(run.notices.find((n) => n.intentId === run.replacement.intentId)?.notice).toBe(
      'admitted',
    );
    expect(run.chain.sentTo(setter)).toHaveLength(1);
    run.chain.mine();
    await until(() => run.chain.sentTo(setter).length === 2, 'new borrowing ratification');
    expect(run.advances.find((a) => a.intentId === run.replacement.intentId)).toMatchObject({
      stage: 1,
    });
    const witness = run.kernel().plans[run.replacement.intentId]!.steps[1]!.witness;
    expect(Tree.create(witness as never).offers.find((o) => !o.buy)).toMatchObject({
      maxUnits: 10n,
      reduceOnly: false,
    });
  });

  test.each(['fill', 'withdrawal'] as const)(
    'never advances the old tree after a %s reduces headroom during cancellation',
    async (change) => {
      const run = await liveBorrowing();
      if (change === 'fill') run.held.debt = 6n;
      else run.held.collateral = 4n;
      run.chain.mine();
      run.chain.finalize();
      await until(
        () =>
          run.notices.some(
            (n) =>
              n.intentId === run.replacement.intentId &&
              ['abandoned', 'compensated', 'failed'].includes(n.notice),
          ),
        'obsolete tree retirement',
      );
      expect(run.advances.filter((a) => a.intentId === run.replacement.intentId)).toEqual([]);
      await until(() => run.chain.sentTo(setter).length === 2, 'resized borrowing ratification');
      const ratified = Object.values(run.kernel().plans).find(
        (p) => p.status === 'executing' && !p.recovery && p.intentId !== run.replacement.intentId,
      )!;
      const index = ratified.steps.findIndex((step) => step.witness !== undefined);
      expect(
        Tree.create(ratified.steps[index]!.witness as never).offers.find((o) => !o.buy),
      ).toMatchObject({ maxUnits: 4n, reduceOnly: false });
    },
  );

  test('restart with debt mode removed still withdraws the prior borrowing tree', async () => {
    const run = await ratifying({ borrowing: true });
    run.chain.mine();
    await published(run);
    run.chain.finalize();
    await until(
      () => Object.values(run.kernel().nonces).every((n) => n.resolution !== undefined),
      'publication finality',
    );
    await run.engine.abandon();
    running = [];
    const restart = quoter({ store: run.store, chain: run.chain, clock: run.clock });
    const midnight = getChainAddress(CHAIN_ID, 'midnight');
    await until(() => run.chain.sentTo(midnight).length > 0, 'borrow-group recovery');
    run.chain.mine();
    run.chain.finalize();
    const restarted = await restart;
    running.push(restarted.engine);
    const adopted = Object.values(restarted.engine.kernelState()!.entries).filter((e) => e.adopted);
    expect(
      adopted.some((e) => Object.keys(e.spec.resources).some((r) => r.startsWith('debt:'))),
    ).toBe(true);
    expect(adopted.every((e) => e.state === 'retired' || e.state === 'revoking')).toBe(true);
    expect(restarted.engine.kernelState()!.lifecycle.kind).toBe('running');
  });

  test('a one-shot restart with debt mode removed and nothing to quote settles only once the kernel withdrew the prior borrowing tree', async () => {
    const run = await ratifying({ borrowing: true });
    run.chain.mine();
    await published(run);
    run.chain.finalize();
    await until(
      () => Object.values(run.kernel().nonces).every((n) => n.resolution !== undefined),
      'publication finality',
    );
    await run.engine.abandon();
    running = [];
    const midnight = getChainAddress(CHAIN_ID, 'midnight');
    const before = {
      withdrawals: run.chain.sentTo(midnight).length,
      ratifications: run.chain.sentTo(setter).length,
    };
    let simulating = false;
    const release = Promise.withResolvers<void>();
    let started = false;
    const restart = quoter({
      store: run.store,
      chain: run.chain,
      clock: run.clock,
      until: 'settled',
      held: { maturity: NOW },
      simulate: async (payload) => {
        if (payload.to.toLowerCase() === midnight.toLowerCase()) {
          simulating = true;
          await release.promise;
        }
        return true;
      },
    });
    void restart.then(() => (started = true));

    await until(() => simulating, "the kernel's withdrawal simulating");
    await sleep(300);
    expect(started).toBe(false);
    expect(run.chain.sentTo(midnight)).toHaveLength(before.withdrawals);
    release.resolve();
    await until(
      () => run.chain.sentTo(midnight).length > before.withdrawals,
      "the kernel's withdrawal",
    );
    run.chain.mine();
    const restarted = await restart;
    running.push(restarted.engine);
    await restarted.engine.settled;

    const adopted = Object.values(restarted.engine.kernelState()!.entries).filter((e) => e.adopted);
    expect(
      adopted.some((e) => Object.keys(e.spec.resources).some((r) => r.startsWith('debt:'))),
    ).toBe(true);
    expect(adopted.every((e) => e.state === 'retired' || e.neutralizedAt !== undefined)).toBe(true);
    expect(restarted.notices.filter((n) => n.intentId.startsWith('startup#'))).toEqual([]);
    expect(run.chain.sentTo(setter)).toHaveLength(before.ratifications);
  });
});

type LiveLine = Readonly<{ event: string; fields: Record<string, unknown> }>;

/** Records live lines, counting apart those logged while `late` holds. */
const recording = (late: () => boolean = () => false) => {
  const lines: LiveLine[] = [];
  let lateLines = 0;
  const log = (event: string, fields: Record<string, unknown> = {}) => {
    if (!event.startsWith('live.')) return;
    lines.push({ event, fields });
    if (late()) lateLines++;
  };
  const logger: Logger = { debug: log, info: log, warn: log, error: log };
  return { lines, logger, lateLines: () => lateLines };
};

describe('the live log', () => {
  test('logs live lines that hold no signed bytes, calldata, key or failure text, rebuild every journaled step, and its journal replays', async () => {
    const FAILURE = 'the canary group read is down';
    const config = await ConfigService.load(environment);
    const chain = new HeldChain();
    const account = privateKeyToAccount(environment.MAKER_PRIVATE_KEY as Hex);
    const signed = new Map<string, string>();
    const calldata: string[] = [];
    const held = heldHosting(config, chain, { store: new MemoryStore() });
    const hosting: typeof held = {
      ...held,
      effects: {
        ...held.effects,
        signTx: async (payload, bid, guard) => {
          const tx = await held.effects.signTx(payload, bid, guard);
          if (tx === 'capped') return tx;
          calldata.push(payload.data);
          const raw = await account.signTransaction({
            chainId: CHAIN_ID,
            type: 'eip1559',
            to: payload.to as Hex,
            data: payload.data as Hex,
            value: payload.value,
            nonce: bid.nonce,
            gas: 1_000_000n,
            maxFeePerGas: tx.bid.maxFeePerGas,
            maxPriorityFeePerGas: tx.bid.maxPriorityFeePerGas,
          });
          signed.set(raw, tx.raw);
          return { ...tx, raw };
        },
        broadcast: (raw, guard) => held.effects.broadcast(signed.get(raw) ?? raw, guard),
      },
    };
    let cashFails = true;
    const world: WorldReads = {
      ...reads(),
      readCash: async () => {
        if (cashFails) throw new Error(FAILURE);
        return { cashBalance: 100n, allowance: 100n };
      },
    };
    const preparation = setterPreparation(false);
    const { lines, logger } = recording();
    const declare = () => {
      const g = createGraph('quoter');
      const graph = declareQuoter(g, {
        runId: 'canary',
        ladder: config.ladder,
        bootstrap: [],
        accounting: {
          maker,
          marketIds: config.setup.marketIds,
          v0OfferGroupIds: config.v0OfferGroupIds,
        },
        redeemWithdrawable: true,
        signing: { chainId: CHAIN_ID, maker, signer: maker, ratifier: () => 'setter' },
        kernel: hosting,
        dry: false,
        reads: world,
        rates: async (markets) =>
          markets.map(() => ({
            ok: true,
            value: { mode: 'static', rateBps: 500n, observationId: 'hour:1' },
          })),
        prepare: async (_, params, { ownership }) => ({
          ok: true,
          value: await preparation({ ...(params as object), ownership } as never),
        }),
        validate: async () => {},
        timing: { everyMs: 1_000, bootstrapEveryMs: 60_000, receiptTimeoutMs: 900_000 },
        now: Date.now,
        liveLogger: logger,
      });
      return { g, graph };
    };
    const { g, graph } = declare();
    const journal: JournalEntry[] = [];
    const built = g.build();
    graph.live.describe(built);
    const runner = createRunner(built, {
      journal: {
        sink: { append: async (entry) => void journal.push(entry), finalize: async () => {} },
        capacityBytes: 100_000_000,
      },
      observe: graph.live.observe,
    });
    const kernel = () => runner.read(graph.kernel.nodes.state);
    await graph.kernel.start(runner);
    await until(() => kernel()?.lifecycle.kind === 'running', 'the kernel running');
    runner.push(graph.gate, true);
    const reported = () => {
      const decisions = runner.read(graph.decisions);
      const fact = decisions && keyRecord(decisions, KEY);
      return fact?.status === 'present' ? fact.value.decision.detail.status : undefined;
    };
    await until(() => reported() === 'failed', 'the failed read');
    cashFails = false;
    await until(() => chain.sentTo(setter).length === 1, 'the ratification');
    chain.mine();
    const mempool = getChainAddress(CHAIN_ID, 'midnightMempool');
    await until(() => chain.sentTo(mempool).length === 1, 'the publication');
    chain.mine();
    await until(() => runner.read(graph.acts.state)?.steady === true, 'the published book steady');
    runner.push(graph.kernel.nodes.requests, { type: 'Stop' });
    const finality = setInterval(() => {
      chain.mine();
      chain.finalize();
    }, 20);
    const stopped = await runner.stopped.finally(() => clearInterval(finality));
    expect(stopped).toMatchObject({ outcome: 'clean' });
    expect(kernel()?.lifecycle).toMatchObject({ reason: 'stop requested' });
    graph.live.flush();

    expect(signed.size).toBeGreaterThanOrEqual(2);
    const text = JSON.stringify(lines);
    const secrets = [
      ...[...signed.keys()].map((raw) => raw.slice(2)),
      ...calldata.map((data) => data.slice(10, 74)),
      environment.MAKER_PRIVATE_KEY.slice(2),
      FAILURE,
      'stop requested',
      'reason',
    ];
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of secrets) expect(text).not.toContain(secret);

    const described = liveGraph(lines);
    const expected = describeGraph(built);
    expect(described?.nodes.map((node) => node.id)).toStrictEqual(
      expected.nodes.map((node) => node.id),
    );
    expect(described?.effects.map(({ id, samples }) => ({ id, samples }))).toStrictEqual(
      expected.effects.map(({ id, samples }) => ({ id, samples: samples.map(({ node }) => node) })),
    );
    expect(described?.effects.some((effect) => effect.samples.includes('kernel.state'))).toBe(true);
    for (const part of lines.filter((line) => line.event === 'live.graph'))
      expect(Buffer.byteLength(JSON.stringify(part.fields))).toBeLessThanOrEqual(LIVE_PART_BYTES);
    expect(liveSteps(lines, described)).toStrictEqual(journaledSteps(journal));

    const journaled = JSON.stringify(journal, (_, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    for (const raw of signed.keys()) expect(journaled).toContain(raw.slice(2));
    const replayed = replay(declare().g.build(), journal);
    expect(replayed).toMatchObject({ ok: true });
    expect(replayed.ok && replayed.steps).toBeGreaterThan(20);
  }, 30_000);

  test.each([false, true])(
    'drains when the engine is abandoned, though its journal fails to finalize: %s',
    async (finalizeFails) => {
      const { lines, logger } = recording();
      const run = await ratifying({ liveLogger: logger, until: 'settled', finalizeFails });
      run.chain.mine();
      await published(run);
      await run.engine.settled;
      const before = lines.length;
      running = running.filter((engine) => engine !== run.engine);
      const abandoned = run.engine.abandon();
      if (finalizeFails)
        await expect(abandoned).rejects.toThrow('the journal sink refused an entry');
      else await abandoned;
      expect(lines.length).toBeGreaterThan(before);
    },
  );

  test('drains after the engine stops cleanly, once its runner can log nothing more', async () => {
    let stops: readonly unknown[] = [];
    const { logger, lateLines } = recording(() => stops.length > 0);
    const run = await ratifying({ liveLogger: logger });
    stops = run.stops;
    run.chain.mine();
    await published(run);
    run.engine.stop();
    const finality = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 20);
    const stopped = await run.engine.stopped.finally(() => clearInterval(finality));
    expect(stopped).toMatchObject({ outcome: 'clean' });
    expect(lateLines()).toBeGreaterThan(0);
  });
});

describe('replacements across markets', () => {
  test('take turns on the book instead of being refused beside each other, and each lands', async () => {
    const run = await quoter({
      others: [`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`],
      totalExposure: 30n,
    });
    running.push(run.engine);
    const mining = setInterval(() => run.chain.mine(), 300);
    await until(
      () => run.notices.filter((notice) => notice.notice === 'settled').length === 3,
      'every market settled',
    ).finally(() => clearInterval(mining));

    expect(run.notices.filter((notice) => notice.notice === 'refused')).toEqual([]);
    const settled = run.notices.filter((notice) => notice.notice === 'settled');
    expect(new Set(settled.map((notice) => notice.intentId.split('#')[0])).size).toBe(3);
  });
});

describe('the startup withdrawal of several adopted groups', () => {
  const OTHERS = [`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`] as const;
  const midnight = getChainAddress(CHAIN_ID, 'midnight');

  /** Three markets, each with one live group, left behind by a run that stopped without withdrawing. */
  const leftBehind = async (overrides: Parameters<typeof quoter>[0] = {}) => {
    const run = await quoter({ others: OTHERS, totalExposure: 30n, ...overrides });
    running.push(run.engine);
    const mining = setInterval(() => run.chain.mine(), 300);
    await until(
      () => run.notices.filter((notice) => notice.notice === 'settled').length === 3,
      'every market settled',
    ).finally(() => clearInterval(mining));
    run.chain.finalize();
    await until(
      () =>
        Object.values(run.engine.kernelState()!.nonces).every((n) => n.resolution !== undefined),
      'publication finality',
    );
    const groups = run.engine.held();
    expect(groups).toHaveLength(3);
    const entries = Object.values(run.engine.kernelState()!.entries);
    await run.engine.abandon();
    running = [];
    return { ...run, groups, entries };
  };

  /** The batch cancellation limit that fits exactly two groups. */
  const twoGroupBytes = (groups: readonly Hex[]) =>
    String(size(midnightCancellation(CHAIN_ID, maker, groups.slice(0, 2)).data as Hex));

  test('withdraws them in batches within the limits, and opens the gate only once every batch is included', async () => {
    const run = await leftBehind();
    const before = run.chain.sentTo(midnight).length;
    let started = false;
    const restarting = quoter({
      store: run.store,
      chain: run.chain,
      clock: run.clock,
      others: OTHERS,
      totalExposure: 30n,
      environment: { MAX_BATCH_CANCELLATION_DATA_BYTES: twoGroupBytes(run.groups) },
    });
    void restarting.then(() => (started = true));

    await until(() => run.chain.sentTo(midnight).length === before + 1, 'the first batch');
    run.chain.mine();
    await until(() => run.chain.sentTo(midnight).length === before + 2, 'the second batch');
    await sleep(200);
    expect(started).toBe(false);
    run.chain.mine();
    const restarted = await restarting;
    running.push(restarted.engine);

    const batches = run.chain
      .sentTo(midnight)
      .slice(before)
      .map((hash) => run.chain.payloads.get(hash)!.data as Hex);
    expect(
      batches.map((data) => decodeFunctionData({ abi: midnightAbi, data }).functionName),
    ).toEqual(['multicall', 'setConsumed']);
    expect(batches.map((data) => size(data))).toEqual([Number(twoGroupBytes(run.groups)), 100]);
    const adopted = Object.values(restarted.engine.kernelState()!.entries).filter((e) => e.adopted);
    expect(adopted).toHaveLength(3);
    expect(adopted.every((e) => e.state === 'revoking' || e.state === 'retired')).toBe(true);
    expect(
      restarted.notices.filter((n) => n.intentId.startsWith('startup#')).map((n) => n.notice),
    ).toEqual(['admitted', 'settled', 'admitted', 'settled']);
  }, 20_000);

  test('waits for the withdrawals an earlier run left in flight, and signs none of its own', async () => {
    const earlier = await quoter({ others: OTHERS, totalExposure: 30n });
    running.push(earlier.engine);
    const mining = setInterval(() => earlier.chain.mine(), 300);
    await until(
      () => earlier.notices.filter((notice) => notice.notice === 'settled').length === 3,
      'every market settled',
    ).finally(() => clearInterval(mining));
    earlier.chain.finalize();
    await until(
      () =>
        Object.values(earlier.engine.kernelState()!.nonces).every(
          (n) => n.resolution !== undefined,
        ),
      'publication finality',
    );
    const before = earlier.chain.sentTo(midnight).length;
    earlier.engine.stop();
    await until(() => earlier.engine.held().length === 0, 'the withdrawals in flight');
    const signed = new Set(
      Object.values(earlier.engine.kernelState()!.nonces).flatMap((record) =>
        record.candidates.map((candidate) => candidate.hash),
      ),
    );
    await earlier.engine.abandon();
    running = [];

    let started = false;
    const restarting = quoter({
      store: earlier.store,
      chain: earlier.chain,
      clock: earlier.clock,
      others: OTHERS,
      totalExposure: 30n,
    });
    void restarting.then(() => (started = true));
    await sleep(300);
    expect(started).toBe(false);
    earlier.chain.mine();
    const restarted = await restarting;
    running.push(restarted.engine);

    expect(
      earlier.chain
        .sentTo(midnight)
        .slice(before)
        .every((hash) => signed.has(hash)),
    ).toBe(true);
    expect(restarted.notices.filter((n) => n.intentId.startsWith('startup#'))).toEqual([]);
    const adopted = Object.values(restarted.engine.kernelState()!.entries).filter((e) => e.adopted);
    expect(adopted).toHaveLength(3);
    expect(adopted.every((e) => e.state === 'retired' || e.neutralizedAt !== undefined)).toBe(true);
  }, 20_000);

  /** The groups a cancellation's calldata cancels, sorted, or none for any other call. */
  const cancelledIn = (data: string) => {
    try {
      const call = decodeFunctionData({ abi: midnightAbi, data: data as Hex });
      const calls = call.functionName === 'multicall' ? call.args[0] : [data];
      return calls
        .map((inner) => {
          const { args } = decodeFunctionData({ abi: midnightAbi, data: inner as Hex });
          return (args as readonly Hex[])[0]!.toLowerCase();
        })
        .toSorted();
    } catch {
      return [];
    }
  };

  describe('after a restart that lowers the continuous fee cap', () => {
    const [refusedMarket] = OTHERS;
    const ABOVE_LOWERED_CAP = 5n;
    /** Past the kernel's recovery bound, so a recovery holding an exhausted entry stops unsafe. */
    const PAST_RECOVERY_BOUND = 16 * 60_000;
    /**
     * A receipt timeout well inside the kernel's recovery bound, so only startup's deadline ends a
     * wait. Both runs take it: the ledger rounds affirmations down by a quarter of the earlier run's
     * staleness bound, which a shorter one at restart would read as stale.
     */
    const RECEIPT_TIMEOUT = 60_000;
    const SHORT_RECEIPTS = { TRANSACTION_RECEIPT_TIMEOUT_MS: String(RECEIPT_TIMEOUT) };

    /**
     * What an earlier run left when one market signed above the cap the restart lowers back to
     * zero: adoption refuses that market's group alone, and the kernel withdraws it itself.
     */
    const leftAboveCap = async (environment: Readonly<Record<string, string>> = {}) => {
      const run = await leftBehind({
        environment: { MAX_CONTINUOUS_FEE_CAP: '10', ...environment },
        continuousFeeCap: (id) => (id === refusedMarket ? ABOVE_LOWERED_CAP : 0n),
      });
      const refused = run.entries.find((entry) =>
        entry.intentId.startsWith(`ladder:${refusedMarket}#`),
      )!;
      const group = midnightCommitmentGroup(refused.spec.id);
      return {
        ...run,
        refused: group,
        kept: run.groups.filter((id) => id !== group).toSorted(),
        isKernelWithdrawal: (data: string) => cancelledIn(data).join() === group,
      };
    };

    const restart = (
      run: Awaited<ReturnType<typeof leftAboveCap>>,
      overrides: Parameters<typeof quoter>[0] = {},
    ) =>
      quoter({
        store: run.store,
        chain: run.chain,
        clock: run.clock,
        others: OTHERS,
        totalExposure: 30n,
        ...overrides,
      });

    const startupNotices = (run: Awaited<ReturnType<typeof quoter>>) =>
      run.notices.filter((n) => n.intentId.startsWith('startup#')).map((n) => n.notice);

    test('leaves the refused group to the kernel, so a batch sent once the kernel withdrew it is not refused', async () => {
      const run = await leftAboveCap();
      const before = run.chain.sentTo(midnight).length;
      const batchSimulated = Promise.withResolvers<void>();
      const kernelWithdrew = Promise.withResolvers<void>();
      let startup: StartupWithdrawal | undefined;
      const restarting = restart(run, {
        simulate: async (payload) => {
          if (run.isKernelWithdrawal(payload.data)) await batchSimulated.promise;
          else {
            batchSimulated.resolve();
            await kernelWithdrew.promise;
          }
          return true;
        },
        onStartup: (withdrawal) => (startup = withdrawal),
      });

      await until(
        () => run.chain.sentTo(midnight).length === before + 1,
        "the kernel's withdrawal",
      );
      run.chain.mine();
      run.chain.finalize();
      await sleep(100);
      kernelWithdrew.resolve();
      await until(
        () => run.chain.sentTo(midnight).length === before + 2 || startup !== undefined,
        'the startup batch',
      );
      expect(startup).toBeUndefined();
      run.chain.mine();
      const restarted = await restarting;
      running.push(restarted.engine);

      const [withdrawal, batch] = run.chain.sentTo(midnight).slice(before);
      expect(cancelledIn(run.chain.payloads.get(withdrawal!)!.data)).toEqual([run.refused]);
      expect(cancelledIn(run.chain.payloads.get(batch!)!.data)).toEqual(run.kept);
      expect(restarted.notices.filter((n) => n.notice === 'refused')).toEqual([]);
      expect(startupNotices(restarted)).toEqual(['admitted', 'settled']);
      expect(startup).toMatchObject({
        settled: true,
        batches: [{ notice: 'settled', included: [{ hash: batch }] }],
      });
      expect(startup?.batches[0]?.groups.toSorted()).toEqual(run.kept);
      expect(startup?.kernel.map((withdrawn) => withdrawn.group)).toEqual([run.refused]);
    }, 20_000);

    test("holds the gate until the kernel's withdrawal lands after the batch", async () => {
      const run = await leftAboveCap();
      const before = run.chain.sentTo(midnight).length;
      const batchIncluded = Promise.withResolvers<void>();
      let started = false;
      let startup: StartupWithdrawal | undefined;
      const restarting = restart(run, {
        simulate: async (payload) => {
          if (run.isKernelWithdrawal(payload.data)) await batchIncluded.promise;
          return true;
        },
        onStartup: (withdrawal) => (startup = withdrawal),
      });
      void restarting.then(() => (started = true));

      await until(() => run.chain.sentTo(midnight).length === before + 1, 'the startup batch');
      run.chain.mine();
      batchIncluded.resolve();
      await until(
        () => run.chain.sentTo(midnight).length === before + 2,
        "the kernel's withdrawal",
      );
      await sleep(300);
      expect(started).toBe(false);
      run.chain.mine();
      const restarted = await restarting;
      running.push(restarted.engine);

      const [batch, withdrawal] = run.chain.sentTo(midnight).slice(before);
      expect(cancelledIn(run.chain.payloads.get(batch!)!.data)).toEqual(run.kept);
      expect(cancelledIn(run.chain.payloads.get(withdrawal!)!.data)).toEqual([run.refused]);
      expect(restarted.notices.filter((n) => n.notice === 'refused')).toEqual([]);
      expect(startupNotices(restarted)).toEqual(['admitted', 'settled']);
      expect(startup?.settled).toBe(true);
      expect(startup?.batches[0]?.groups.toSorted()).toEqual(run.kept);
      expect(startup?.kernel).toEqual([{ group: run.refused, hash: withdrawal }]);
    }, 20_000);

    test('fails startup when the kernel cannot withdraw the refused group', async () => {
      const run = await leftAboveCap();
      const before = run.chain.sentTo(midnight).length;
      const batchIncluded = Promise.withResolvers<void>();
      let startup: StartupWithdrawal | undefined;
      const restarting = restart(run, {
        simulate: async (payload) => {
          if (!run.isKernelWithdrawal(payload.data)) return true;
          await batchIncluded.promise;
          return false;
        },
        onStartup: (withdrawal) => (startup = withdrawal),
      });
      void restarting.catch(() => undefined);

      await until(() => run.chain.sentTo(midnight).length === before + 1, 'the startup batch');
      run.chain.mine();
      batchIncluded.resolve();
      await until(() => startup !== undefined, 'the startup report');
      run.clock.at += PAST_RECOVERY_BOUND;
      await expect(restarting).rejects.toMatchObject({
        name: 'QuoterStartError',
        cause: { name: 'KernelRefusedError', reason: 'adopted' },
        report: { outcome: 'unsafe' },
      });
      expect(startup).toMatchObject({
        settled: false,
        batches: [{ notice: 'settled' }],
        kernel: [],
      });
      expect(run.chain.sentTo(midnight)).toHaveLength(before + 1);
    }, 20_000);

    test("fails startup once the kernel's withdrawal stays unmined for a receipt timeout", async () => {
      const run = await leftAboveCap(SHORT_RECEIPTS);
      const before = run.chain.sentTo(midnight).length;
      const batchIncluded = Promise.withResolvers<void>();
      let startup: StartupWithdrawal | undefined;
      const restarting = restart(run, {
        environment: SHORT_RECEIPTS,
        simulate: async (payload) => {
          if (run.isKernelWithdrawal(payload.data)) await batchIncluded.promise;
          return true;
        },
        onStartup: (withdrawal) => (startup = withdrawal),
      });
      void restarting.catch(() => undefined);

      await until(() => run.chain.sentTo(midnight).length === before + 1, 'the startup batch');
      run.chain.mine();
      batchIncluded.resolve();
      await until(
        () => run.chain.sentTo(midnight).length === before + 2,
        "the kernel's withdrawal",
      );
      await sleep(300);
      expect(startup).toBeUndefined();
      run.clock.at += RECEIPT_TIMEOUT;
      await until(() => startup !== undefined, 'the startup report');
      expect(startup).toMatchObject({
        settled: false,
        batches: [{ notice: 'settled' }],
        kernel: [],
      });
      const mining = setInterval(() => {
        run.chain.mine();
        run.chain.finalize();
      }, 300);
      await expect(restarting)
        .rejects.toMatchObject({
          name: 'QuoterStartError',
          cause: { name: 'KernelRefusedError', reason: 'adopted' },
          report: { outcome: 'clean' },
        })
        .finally(() => clearInterval(mining));
    }, 20_000);

    test("holds the gate while a reorg orphans the kernel's withdrawal during the readiness check", async () => {
      const run = await leftAboveCap();
      const before = run.chain.sentTo(midnight).length;
      const batchIncluded = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      let checking = false;
      let started = false;
      const restarting = restart(run, {
        simulate: async (payload) => {
          if (run.isKernelWithdrawal(payload.data)) await batchIncluded.promise;
          return true;
        },
        setup: {
          monitor: false,
          create: () =>
            ({
              assertReady: async () => {
                checking = true;
                await ready.promise;
                return { ready: true, checks: [] };
              },
            }) as never,
        },
      });
      void restarting.then(() => (started = true));

      await until(() => run.chain.sentTo(midnight).length === before + 1, 'the startup batch');
      run.chain.mine();
      batchIncluded.resolve();
      await until(
        () => run.chain.sentTo(midnight).length === before + 2,
        "the kernel's withdrawal",
      );
      run.chain.mine();
      await until(() => checking, 'the readiness check');
      run.chain.mined.delete(run.chain.sentTo(midnight).at(-1)!);
      run.chain.reorgHead();
      await sleep(300);
      ready.resolve();
      await sleep(300);
      expect(started).toBe(false);
      run.chain.mine();
      const restarted = await restarting;
      running.push(restarted.engine);

      const refused = Object.values(restarted.engine.kernelState()!.entries).find(
        (entry) => midnightCommitmentGroup(entry.spec.id) === run.refused,
      );
      expect(refused).toMatchObject({ state: 'revoking', neutralizedAt: expect.anything() });
    }, 20_000);
  });

  test('refuses to start, sending no withdrawal, when one group alone exceeds the cancellation limit', async () => {
    const run = await leftBehind();
    const startupSent: Hex[] = [];
    const mining = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 300);
    await expect(
      quoter({
        store: run.store,
        chain: run.chain,
        clock: run.clock,
        others: OTHERS,
        totalExposure: 30n,
        environment: { MAX_CANCELLATION_GAS: '60000' },
        onStartupSent: (hash) => void startupSent.push(hash),
      }),
    )
      .rejects.toMatchObject({
        name: 'QuoterStartError',
        cause: { name: 'QuoterTransactionError', operation: 'oversized-cancellation' },
      })
      .finally(() => clearInterval(mining));
    expect(startupSent).toEqual([]);
  }, 20_000);
});

describe('a ladder replaced as one component', () => {
  test('rests on a publication that omitted a rung, rather than republishing it each poll', async () => {
    const run = await ratifying({ held: { credit: 5n } });
    const [{ desired }] = run.prepare.mock.calls[0]!;
    expect(desired.lower.length).toBeGreaterThan(0);
    run.chain.mine();
    await published(run);
    for (let poll = 0; poll < 3; poll += 1) {
      run.chain.mine();
      run.chain.finalize();
      run.engine.refresh();
      await until(() => run.engine.steady(), 'a steady poll');
    }
    expect(run.prepare).toHaveBeenCalledTimes(1);
    expect(run.chain.sentTo(setter)).toHaveLength(1);
  });
});

describe('a shared lend budget', () => {
  test('publishes one tree whose buys span both members, then rests on it', async () => {
    const run = await quoter({ shared: true, totalExposure: 40n });
    running.push(run.engine);
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification');
    const [request] = run.sharedPrepare.mock.calls[0]!;
    expect(request.marketIds).toHaveLength(2);
    expect(request.components.buys?.map((quote) => quote.marketId.toLowerCase())).toEqual(
      [marketId, memberId].map((id) => id.toLowerCase()),
    );
    run.chain.mine();
    await until(
      () => run.chain.sentTo(getChainAddress(CHAIN_ID, 'midnightMempool')).length === 1,
      'the publication to be sent',
    );
    run.chain.mine();
    await until(() => run.notices.some((notice) => notice.notice === 'settled'), 'the settlement');
    for (let poll = 0; poll < 3; poll += 1) {
      run.chain.mine();
      run.chain.finalize();
      run.engine.refresh();
      await until(() => run.engine.steady(), 'a steady poll');
    }
    expect(run.sharedPrepare).toHaveBeenCalledTimes(1);
    expect(run.prepare).not.toHaveBeenCalled();
    expect(run.engine.held()).toHaveLength(request.components.buys![0]!.higher.length);
  });
});

describe('a fill while a replacement cancels', () => {
  const midnight = getChainAddress(CHAIN_ID, 'midnight');
  /** Room enough that only the credit a fill adds can move the target. */
  const roomy = { targetMarketExposureAssets: '100', lowerRateBudgetAssets: '10' };

  /** A published book whose replacement, for a moved reference, has sent its cancellation. */
  const cancelling = async (parameters: { shared?: true; credit: bigint }) => {
    const held = { credit: parameters.credit };
    const run = await ratifying({
      held,
      totalExposure: 300n,
      ladderFields: roomy,
      ...(parameters.shared && { shared: true }),
    });
    run.chain.mine();
    await published(run);
    run.chain.finalize();
    await until(
      () => Object.values(run.kernel().nonces).every((n) => n.resolution !== undefined),
      'first book finality',
    );
    const prepared = () => run.prepare.mock.calls.length + run.sharedPrepare.mock.calls.length;
    const before = prepared();
    run.setRate(600n);
    await until(() => run.chain.sentTo(midnight).length === 1, 'the replacement cancellation');
    const replacement = Object.values(run.kernel().plans).find(
      (p) => p.status === 'executing' && !p.recovery && p.steps[0]?.payload?.kind === 'tx',
    )!;
    return { ...run, held, replacement, prepared, before };
  };

  const cancellationBlock = (run: Awaited<ReturnType<typeof cancelling>>) =>
    run.chain.mined.get(run.chain.sentTo(midnight)[0]!)!.block;

  test.each([{ shared: false }, { shared: true }] as const)(
    'advances on a fresh read when the fill leaves the target unchanged (shared: $shared)',
    async ({ shared }) => {
      const run = await cancelling({ credit: 15n, ...(shared && { shared: true }) });
      expect(run.prepared()).toBe(run.before + 1);
      run.held.credit = 20n;
      run.chain.mine();
      await until(() => run.chain.sentTo(setter).length === 2, 'the replacement ratification');
      const advance = run.advances.find((a) => a.intentId === run.replacement.intentId);
      expect(advance?.block).toBeGreaterThanOrEqual(cancellationBlock(run));
      expect(run.prepared()).toBe(run.before + 1);
    },
  );

  test.each([{ shared: false }, { shared: true }] as const)(
    'never advances the old tree, and prepares again from fresh capacity, when the fill moves the target (shared: $shared)',
    async ({ shared }) => {
      const run = await cancelling({ credit: 0n, ...(shared && { shared: true }) });
      run.held.credit = 95n;
      run.chain.mine();
      run.chain.finalize();
      await until(() => run.chain.sentTo(setter).length === 2, 'the resized ratification');
      expect(run.advances.filter((a) => a.intentId === run.replacement.intentId)).toEqual([]);
      expect(run.prepared()).toBeGreaterThan(run.before + 1);
      const buys = shared
        ? run.sharedPrepare.mock.calls.at(-1)![0].components.buys?.[0]?.higher
        : run.prepare.mock.calls.at(-1)![0].desired.higher;
      expect(buys?.reduce((sum, rung) => sum + rung.assets, 0n)).toBe(5n);
    },
  );
});

describe('a shared desk superseding its own operation', () => {
  test('carries every component its running tree publishes, withdrawing nothing it still wants', async () => {
    const rates = new Map([
      [marketId.toLowerCase(), 500n],
      [memberId.toLowerCase(), 500n],
    ]);
    const references: ReferenceRates = async (markets) =>
      markets.map((item) => ({
        ok: true,
        value: {
          mode: 'static',
          rateBps: rates.get(item.marketId.toLowerCase()) ?? 500n,
          observationId: 'hour:1',
        },
      }));
    const run = await ratifying({
      shared: true,
      held: { credit: 5n },
      totalExposure: 300n,
      references,
    });
    const [first] = run.sharedPrepare.mock.calls[0]!;
    expect(Object.keys(first.components).toSorted()).toEqual(
      ['buys', `sells:${marketId}`, `sells:${memberId}`].toSorted(),
    );
    rates.set(marketId.toLowerCase(), 600n);
    run.chain.mine();
    await until(() => run.sharedPrepare.mock.calls.length === 2, 'the successor preparation');
    const [successor] = run.sharedPrepare.mock.calls[1]!;
    expect(Object.keys(successor.components)).toContain(`sells:${memberId}`);
    const mining = setInterval(() => run.chain.mine(), 200);
    await until(
      () => run.notices.filter((notice) => notice.notice === 'settled').length === 1,
      'the successor settlement',
    ).finally(() => clearInterval(mining));
    run.chain.finalize();
    await until(() => run.engine.held().length === 3, 'every wanted component live');
    run.chain.finalize();
    await until(
      () => run.notices.some((notice) => notice.notice === 'compensated'),
      'the superseded tree set aside',
    );
    const counted = run.cycles.length;
    run.engine.refresh();
    await until(() => run.cycles.length > counted, 'a poll after the superseded tree ended');
    expect(
      run.cycles.filter((event) => (event as { status?: string }).status === 'failed'),
    ).toEqual([]);
    const live = kernelGroups(Object.values(run.engine.kernelState()!.entries)).filter(
      (group) => group.state === 'live' || group.state === 'exposed',
    );
    const sellsIn = (id: Hex) =>
      live.filter((group) =>
        group.offers.some(
          (offer) =>
            !offer.buy && MarketUtils.toId(offer.market).toLowerCase() === id.toLowerCase(),
        ),
      );
    expect(sellsIn(memberId)).toHaveLength(1);
    expect(sellsIn(marketId)).toHaveLength(1);
  });

  test('ends a parked operation at its stage deadline when no successor can be prepared, then recovers', async () => {
    const rates = new Map([[marketId.toLowerCase(), 500n]]);
    const references: ReferenceRates = async (markets) =>
      markets.map((item) => ({
        ok: true,
        value: {
          mode: 'static',
          rateBps: rates.get(item.marketId.toLowerCase()) ?? 500n,
          observationId: 'hour:1',
        },
      }));
    const failing = { now: false };
    const run = await ratifying({
      shared: true,
      held: { credit: 5n },
      totalExposure: 300n,
      references,
      preparing: async () => {
        if (failing.now) throw new LadderAdapterError('book-response');
      },
    });
    const parked = Object.values(run.kernel().plans).find(
      (plan) => plan.recovery === undefined && plan.status === 'executing',
    )!;
    failing.now = true;
    rates.set(marketId.toLowerCase(), 600n);
    run.chain.mine();
    await until(() => run.sharedPrepare.mock.calls.length >= 2, 'the failed successor preparation');
    run.clock.at = parked.notAfter + PAST_A_READ;
    await sleep(50);
    run.chain.mine();
    await until(() => noticesOf(run, parked.intentId).includes('compensating'), 'the deadline');
    expect(
      run.notices.find((n) => n.intentId === parked.intentId && n.notice === 'compensating')
        ?.reason,
    ).toBe('evidence expired');
    failing.now = false;
    const mining = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 200);
    await until(() => run.chain.sentTo(setter).length === 2, 'the recovered ratification').finally(
      () => clearInterval(mining),
    );
  });

  test('retires its whole running tree when a member read fails, then republishes what it wants', async () => {
    const held: { credit: bigint; bookFails?: Hex } = { credit: 5n };
    const run = await ratifying({ shared: true, held, totalExposure: 300n });
    held.bookFails = memberId;
    run.chain.mine();
    const midnight = getChainAddress(CHAIN_ID, 'midnight');
    await until(() => run.chain.sentTo(midnight).length === 1, 'the withdrawal');
    const withdrawal = Object.values(run.kernel().plans).find(
      (plan) => plan.steps[0]?.payload?.kind === 'tx' && plan.steps[0].payload.to === midnight,
    )!;
    const cancelled = (withdrawal.steps[0]!.payload as { data: Hex }).data;
    const exposed = kernelGroups(Object.values(run.kernel().entries));
    expect(exposed).toHaveLength(3);
    for (const group of exposed)
      expect(cancelled.toLowerCase()).toContain(group.groupId.slice(2).toLowerCase());
    held.bookFails = undefined;
    const mining = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 200);
    await until(
      () => run.notices.filter((notice) => notice.notice === 'settled').length >= 2,
      'the republication',
    ).finally(() => clearInterval(mining));
    await until(() => run.engine.held().length === 3, 'every wanted component live');
  });
});

describe('a desk that wants to replace while another desk writes the book', () => {
  const other: Hex = `0x${'22'.repeat(32)}`;
  const midnight = getChainAddress(CHAIN_ID, 'midnight');

  test('withdraws its offers at once, then publishes afresh once the book is free', async () => {
    const rates = new Map<string, bigint>();
    const references: ReferenceRates = async (markets) =>
      markets.map((item) => ({
        ok: true,
        value: {
          mode: 'static',
          rateBps: rates.get(item.marketId.toLowerCase()) ?? 500n,
          observationId: 'hour:1',
        },
      }));
    const run = await quoter({ others: [other], totalExposure: 30n, references });
    running.push(run.engine);
    const mining = setInterval(() => run.chain.mine(), 200);
    await until(
      () => run.notices.filter((notice) => notice.notice === 'settled').length === 2,
      'both desks live',
    ).finally(() => clearInterval(mining));
    const cancels = run.chain.sentTo(midnight).length;
    const ratifications = run.chain.sentTo(setter).length;
    rates.set(marketId.toLowerCase(), 600n);
    rates.set(other.toLowerCase(), 600n);
    run.engine.refresh();
    await until(
      () => run.chain.sentTo(midnight).length === cancels + 2,
      'the first desk’s cancel and the second desk’s withdrawal',
    );
    expect(run.chain.sentTo(setter)).toHaveLength(ratifications);
    const publishing = setInterval(() => {
      run.chain.mine();
      run.chain.finalize();
    }, 200);
    const settled = () => run.notices.filter((notice) => notice.notice === 'settled').length;
    await until(
      () => run.chain.sentTo(setter).length === ratifications + 2 && settled() === 5,
      'both desks republished: the first desk’s replacement, the second’s withdrawal and its replacement',
    );
    await until(() => run.engine.held().length === 2, 'one live book per desk').finally(() =>
      clearInterval(publishing),
    );
    for (const id of [marketId, other])
      expect(liveViewOf(run.engine.kernelState(), `ladder:${id.toLowerCase()}`).live).toHaveLength(
        1,
      );
    expect(run.notices.filter((notice) => notice.notice === 'refused')).toEqual([]);
    expect(
      run.cycles.filter((event) => (event as { status?: string }).status === 'failed'),
    ).toEqual([]);
    expect(run.engine.kernelState()?.lifecycle.kind).toBe('running');
  });
});

describe('the signer returning its inflows to the maker', () => {
  /** A kernel account apart from the maker, as a delegate signs; its key is never used here. */
  const signer: Address = '0x2222222222222222222222222222222222222222';
  const RETURNING = { RETURN_INFLOWS: 'true', RETURN_INFLOWS_MINIMUM_ASSETS: '1' };
  const transferred = (chain: HeldChain, hash: string) => {
    const { functionName, args } = decodeFunctionData({
      abi: erc20Abi,
      data: chain.payloads.get(hash)!.data as Hex,
    });
    expect(functionName).toBe('transfer');
    return args as readonly [Address, bigint];
  };
  /** The signer's balance: `inflows` less every transfer the chain mined. */
  const balance = (chain: HeldChain, inflows: { at: bigint }) => async () => ({
    cashBalance:
      inflows.at -
      chain
        .sentTo(loanAsset)
        .filter((hash) => chain.mined.has(hash))
        .reduce((sum, hash) => sum + transferred(chain, hash)[1], 0n),
  });
  const returning = async (
    inflows: { at: bigint },
    overrides: Readonly<{ simulate?: (payload: TxPayload) => boolean }> = {},
  ) => {
    const chain = new HeldChain();
    const run = await scheduled(
      quoter({
        ...overrides,
        chain,
        environment: RETURNING,
        signer,
        signerCash: balance(chain, inflows),
      }),
    );
    running.push(run.engine);
    return run;
  };

  test('refuses a one-shot run whose sells would pay the signer while the top-up is on', async () => {
    await expect(
      quoter({
        callback: true,
        environment: { CALLBACK_MINIMUM_SUPPLY_ASSETS: '1' },
        signer,
        until: 'settled',
      }),
    ).rejects.toMatchObject({
      field: 'CALLBACK_MINIMUM_SUPPLY_ASSETS',
      reason: 'conflict',
    });
  });

  test('returns the whole balance in one transfer at a time, while the book is published', async () => {
    const inflows = { at: 30n };
    const run = await returning(inflows);
    await until(() => run.chain.sentTo(loanAsset).length === 1, 'the return');
    expect(transferred(run.chain, run.chain.sentTo(loanAsset)[0]!)).toEqual([maker, 30n]);
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification beside it');
    const polled = run.cycles.length;
    await until(() => run.cycles.length >= polled + 3, 'three more polls');
    expect(run.chain.sentTo(loanAsset)).toHaveLength(1);

    run.chain.mine();
    await until(
      () => run.funding.some((event) => event.event === 'funding.act'),
      'the return to settle',
    );
    await until(
      () =>
        run.funding.some(
          (event) => event.event === 'funding.observed' && event.reason === 'nothing-to-return',
        ),
      'the empty balance',
    );

    inflows.at += 5n;
    await until(() => run.chain.sentTo(loanAsset).length === 2, 'the next return');
    expect(transferred(run.chain, run.chain.sentTo(loanAsset)[1]!)).toEqual([maker, 5n]);
    expect(run.engine.kernelState()!.lifecycle.kind).toBe('running');
  });

  test('builds no market and sends only the transfer to the maker in a run that only returns, though the top-up is set', async () => {
    const chain = new HeldChain();
    const run = await scheduled(
      quoter({
        chain,
        callback: true,
        environment: { CALLBACK_MINIMUM_SUPPLY_ASSETS: '1', RETURN_INFLOWS_MINIMUM_ASSETS: '1' },
        signer,
        signerCash: balance(chain, { at: 30n }),
        returnInflows: true,
      }),
    );
    running.push(run.engine);
    await until(() => run.chain.sentTo(loanAsset).length === 1, 'the return');
    run.chain.mine();
    await until(
      () =>
        run.funding.some(
          (event) => event.event === 'funding.observed' && event.reason === 'nothing-to-return',
        ),
      'the empty balance',
    );

    expect(transferred(run.chain, run.chain.sentTo(loanAsset)[0]!)).toEqual([maker, 30n]);
    expect([...run.chain.payloads.values()].map((payload) => payload.to)).toEqual([loanAsset]);
    expect(
      new Set(
        run.funding.flatMap((event) =>
          event.event === 'funding.observed' || event.event === 'funding.act' ? [event.mode] : [],
        ),
      ),
    ).toEqual(new Set(['return']));
    expect(run.prepare).not.toHaveBeenCalled();
    expect(run.sharedPrepare).not.toHaveBeenCalled();
    expect(run.cycles).toEqual([]);
  });

  test('refuses a run that only returns beside a strategy', async () => {
    const config = ConfigService.from({ ...environment, ...RETURNING });
    await expect(
      startQuoterEngine({
        config,
        clients: createReadClients(config),
        journal: { sink: { append: async () => {}, finalize: async () => {} }, capacityBytes: 1 },
        strategies: { ladder: true, bootstrap: false },
        returnInflows: true,
      }),
    ).rejects.toMatchObject({ name: 'QuoterTransactionError', operation: 'configuration' });
  });

  test('reports a transfer that fails, halts nothing, and decides again from the next read', async () => {
    const transfers = { allowed: false };
    const run = await returning(
      { at: 30n },
      {
        simulate: (payload) =>
          payload.to.toLowerCase() === loanAsset.toLowerCase() ? transfers.allowed : true,
      },
    );
    await until(
      () => run.funding.some((event) => event.event === 'funding.act' && event.status === 'failed'),
      'the failed return',
    );
    await until(() => run.chain.sentTo(setter).length === 1, 'the ratification beside it');
    expect(run.chain.sentTo(loanAsset)).toHaveLength(0);

    transfers.allowed = true;
    run.chain.mine();
    await until(() => run.chain.sentTo(loanAsset).length === 1, 'the return on a later read');
    expect(run.engine.kernelState()!.lifecycle.kind).toBe('running');
  });
});
