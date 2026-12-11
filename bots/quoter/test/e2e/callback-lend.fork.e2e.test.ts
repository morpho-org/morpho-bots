import type { Address, Hex } from 'viem';

import {
  EcrecoverRatifierUtils,
  MAX_CONTINUOUS_FEE,
  midnightAbi,
  OfferUtils,
  Payload,
  type Tree,
} from '@morpho-org/midnight-sdk';
import { morphoViemExtension } from '@morpho-org/morpho-sdk';
import { blueAbi } from '@morpho-org/morpho-sdk/abis';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { decodeLedger, type KernelState } from '@repo/kernel';
import { kernelLedgerName, rpcEndpoint, rpcEndpoints } from '@repo/kit';
import { blueFundingValidator } from '@repo/validators';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  http,
  isAddressEqual,
  maxUint256,
  publicActions,
  zeroAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import type { FundingAct, FundingPolicy } from '../../src/application/engine/funding';
import type { WorldCash } from '../../src/application/engine/world';
import type { MonitoringEvent } from '../../src/application/monitoring/monitoring-event';
import type { FundingTargets } from '../../src/infrastructure/engine/quoter-plans';
import type { RouterApiHandle } from './router-api';

import { decideFunding } from '../../src/application/engine/funding';
import { createApplication } from '../../src/bootstrap';
import { ConfigService } from '../../src/config/config.service';
import { InflowReturnFailedError } from '../../src/errors';
import { fundingSteps } from '../../src/infrastructure/engine/quoter-plans';
import {
  createSignerCashRead,
  createWorldReads,
} from '../../src/infrastructure/engine/world-reads';
import { buildLadderTree } from '../../src/infrastructure/ladder/ladder-offer.utils';
import { readBlueMarketParams } from '../../src/infrastructure/provider/blue-market-params';
import { createReadClients } from '../../src/infrastructure/provider/read-clients';
import { strategyStateDirectory } from '../../src/infrastructure/strategy-state/strategy-state-file.utils';
import { loadQuoterSigner } from '../../src/kernel';
import { startQuoterEngine, type QuoterEngine } from '../../src/run';
import { localKms } from '../fixtures/local-kms';
import { type AnvilHandle, startAnvil, stopAnvil } from './anvil';
import {
  ANVIL_BORROWER_ACCOUNT,
  ANVIL_DEFAULT_ACCOUNT,
  ANVIL_TAKER_ACCOUNT,
  CBBTC,
  ECRECOVER_RATIFIER,
  MIDNIGHT,
  NATIVE_RESERVE,
  REFERENCE_MARKET_ID,
  USDC,
} from './constants';
import { createBlueBuyCallback, setTokenBalance } from './fork-actions';
import { discardingJournal, followHead, until, whileMining } from './kernel-harness';
import { startRouterApi, stopRouterApi } from './router-api';

/** After Base's `midnightBlueBuyCallbackFactory` deployed, with both markets below still open. */
const FORK_BLOCK = 57_600_000n;
const ANVIL_PORT = 8556;
/** USDC lent against cbBTC, maturing 25 December 2026. */
const LENT_MARKET_ID: Hex = '0x9593c3a6dba45b6106af8dc8b45ba8c505d90d3d68a3d33f7c278dd921b637da';
const PARKED = 5_000_000_000n;
const UNPARKED = 1_000_000_000n;
const TAKEN = 100_000_000n;
const TAKER_COLLATERAL = 100_000_000n;
const maker = ANVIL_DEFAULT_ACCOUNT;
/** A signer apart from the maker, as a KMS delegate is, whose inflows top up the callback. */
const signer = ANVIL_BORROWER_ACCOUNT;
/** A lender apart from the maker, the signer and the borrower, who takes the maker's sells. */
const lender = privateKeyToAccount(
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
);
/** The KMS delegate the quoter's own engine signs as, apart from the maker and the signer above. */
const delegate = privateKeyToAccount(
  '0xd43607e31c14c8fe7ab64fc49e3f3e03ca83ce0ed1bc4a2dea12bb2357728a36',
);
const MINIMUM_SUPPLY = 25_000_000n;
const INFLOW = 250_000_000n;
const LEFTOVER = 7_000_000n;
const SELL_CAP = 80_000_000n;
const SOLD = 40_000_000n;
const RETURNED = 4_000_000n;
const REPAID = 30_000_000n;
/** Blocks one `anvil_mine` call adds while the test waits for finality; a fork mines slowly. */
const FINALITY_MINING_BATCH = 8;
/** `MAX_APPROVE_GAS`, `MAX_SUPPLY_GAS` and `MAX_TRANSFER_GAS` in `src/kernel.ts`. */
const GAS_CEILINGS = { approve: 120_000n, supply: 400_000n, return: 150_000n };

const wallet = (anvil: AnvilHandle, account: typeof maker) =>
  createWalletClient({ account, chain: base, transport: http(anvil.rpcUrl) })
    .extend(publicActions)
    .extend(morphoViemExtension({ supportSignature: true, supportDeployless: true }));

const send = async (
  client: ReturnType<typeof wallet>,
  transaction: { to: Address; data: Hex; value?: bigint },
  what: string,
) => {
  const hash = await client.sendTransaction(transaction);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new TypeError(`${what} reverted`);
  return receipt;
};

const parkedOf = (cash: WorldCash) => {
  if (!('parked' in cash)) throw new TypeError('expected a parked position');
  return cash.parked;
};

/** A JSON replacer that writes a bigint as its decimal text. */
const bigintText = (_: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value;

/** Settles as `work` does, or fails once `ms` pass, without mining. */
const within = async <T>(work: Promise<T>, ms: number, what: string) => {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
};

describe('lend offers funded by a Blue callback on a pinned Base fork', () => {
  let anvil: AnvilHandle | undefined;
  let callback: Address | undefined;
  let blueMarket: Awaited<ReturnType<typeof readBlueMarketParams>> | undefined;

  const client = () =>
    createReadClients({
      chainId: base.id,
      endpoints: rpcEndpoints(base, anvil!.rpcUrl),
      referenceEndpoints: undefined,
      requestTimeoutMs: 30_000,
    }).chain;
  const callbackConfig = () => ({
    address: callback!,
    blueMarketId: REFERENCE_MARKET_ID,
    marketParams: blueMarket!,
  });
  const worldReads = () =>
    createWorldReads(
      {
        chainId: base.id,
        identity: { maker: maker.address },
        setup: { loanAsset: USDC, midnight: MIDNIGHT },
        callback: callbackConfig(),
      } as unknown as ConfigService,
      client(),
    );
  const readCash = async () => {
    const reads = worldReads();
    return reads.readCash(await reads.readLatestBlock());
  };
  const cashOf = (account: Address) =>
    anvil!.client.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account],
    });

  /** Reads the signer at the latest block and decides, as the funding key does each poll. */
  const decide = async (policy: FundingPolicy) => {
    const read = createSignerCashRead(
      {
        chainId: base.id,
        setup: { loanAsset: USDC },
        funding: policy,
        callback: callbackConfig(),
      } as unknown as ConfigService,
      client(),
      signer.address,
    );
    return decideFunding(
      {
        cash: { ok: true, value: await read(await worldReads().readLatestBlock()) },
        startupPending: false,
      },
      policy,
    );
  };
  /** Sends one funding act from the signer, once its validator allows it, within half its ceiling. */
  const fund = async (targets: FundingTargets, act: FundingAct) => {
    const [step] = fundingSteps(targets, act);
    const payload = step!.payload as { to: Address; data: Hex; value: bigint };
    expect(
      blueFundingValidator({ ...targets, signer: signer.address }).read(
        payload as never,
        undefined,
        {
          account: signer.address,
          chainId: base.id,
        },
      ),
    ).toMatchObject({ ok: true });
    const receipt = await send(wallet(anvil!, signer), payload, `Funding ${act.operation}`);
    expect(receipt.gasUsed).toBeLessThanOrEqual(GAS_CEILINGS[act.operation] / 2n);
  };
  const supply: FundingPolicy = {
    mode: 'supply',
    minimumSupplyAssets: MINIMUM_SUPPLY,
    signerIsMaker: false,
  };
  const supplying = (): FundingTargets => ({
    mode: 'supply',
    chainId: base.id,
    callback: callback!,
    market: blueMarket!,
  });
  const returning: FundingTargets = {
    mode: 'return',
    chainId: base.id,
    maker: maker.address,
    loanToken: USDC,
  };
  /** Signs `tree` as the maker and publishes it; returns its ratified offers. */
  const publish = async (tree: Tree) => {
    const typedData: Parameters<typeof maker.signTypedData>[0] = EcrecoverRatifierUtils.typedData({
      tree,
      chainId: base.id,
    });
    const items = await EcrecoverRatifierUtils.ratify({
      tree,
      account: maker.address,
      signature: await maker.signTypedData(typedData),
    });
    await send(
      wallet(anvil!, maker),
      { to: getChainAddress(base.id, 'midnightMempool'), data: await Payload.encode(items) },
      'Offer publication',
    );
    return items;
  };
  /** Funds and approves the lender's take of `assets` from `sell`; returns its sender. */
  const prepareSellTake = async (
    sell: Readonly<{
      offer: Parameters<typeof OfferUtils.toStruct>[0]['offer'];
      ratifierData: Hex;
    }>,
    assets: bigint,
  ) => {
    const lenderWallet = wallet(anvil!, lender);
    const midnight = lenderWallet.morpho.midnight(base.id);
    const offer = OfferUtils.toStruct({ offer: sell.offer });
    const consumed = await anvil!.client.readContract({
      address: MIDNIGHT,
      abi: midnightAbi,
      functionName: 'consumed',
      args: [maker.address, offer.group],
    });
    await setTokenBalance(anvil!, { token: USDC, account: lender.address, amount: assets });
    const take = midnight.takeLend({
      accountAddress: lender.address,
      marketData: await midnight.getMarketData(LENT_MARKET_ID),
      assets,
      minUnits: 0n,
      takeableOffers: [
        { units: offer.maxUnits - consumed, offer, ratifierData: sell.ratifierData },
      ],
      deadline: maxUint256,
    });
    for (const requirement of await take.getRequirements()) {
      if ('sign' in requirement) throw new TypeError('Unexpected signing requirement for a take');
      await send(lenderWallet, requirement, 'Take requirement');
    }
    return () => send(lenderWallet, take.buildTx(), 'Sell take');
  };

  beforeAll(async () => {
    anvil = await startAnvil(ANVIL_PORT, FORK_BLOCK);
    callback = await createBlueBuyCallback(anvil, maker.address);
    blueMarket = await readBlueMarketParams({
      chainId: base.id,
      endpoints: [rpcEndpoint(base, anvil.rpcUrl)] as const,
      requestTimeoutMs: 30_000,
      marketId: REFERENCE_MARKET_ID,
    });
    const makerWallet = wallet(anvil, maker);
    const blue = getChainAddress(base.id, 'morpho');
    await setTokenBalance(anvil, {
      token: USDC,
      account: maker.address,
      amount: PARKED + UNPARKED,
    });
    const confirm = async (hash: Hex) =>
      expect((await makerWallet.waitForTransactionReceipt({ hash })).status).toBe('success');
    await confirm(
      await makerWallet.writeContract({
        address: USDC,
        abi: erc20Abi,
        functionName: 'approve',
        args: [blue, PARKED],
      }),
    );
    await confirm(
      await makerWallet.writeContract({
        address: blue,
        abi: blueAbi,
        functionName: 'supply',
        args: [blueMarket, PARKED, 0n, callback, '0x'],
      }),
    );
    await confirm(
      await makerWallet.writeContract({
        address: MIDNIGHT,
        abi: midnightAbi,
        functionName: 'setIsAuthorized',
        args: [ECRECOVER_RATIFIER, true, maker.address],
      }),
    );
  }, 120_000);

  afterAll(async () => {
    await stopAnvil(anvil);
  });

  test('lets a stranger take the callback-funded buy, paid from the parked position alone', async () => {
    const takerWallet = wallet(anvil!, ANVIL_TAKER_ACCOUNT);
    const midnight = takerWallet.morpho.midnight(base.id);
    const before = parkedOf(await readCash()).assets;
    const { timestamp } = await anvil!.client.getBlock({ blockTag: 'latest' });
    const market = await midnight.getMarketData(LENT_MARKET_ID);
    const { tree } = buildLadderTree({
      quote: {
        marketId: LENT_MARKET_ID,
        centerRateBps: 500n,
        groupMode: 'shared-rung',
        lower: [],
        higher: [{ index: 0, rateBps: 800n, assets: 1_000_000_000n }],
      },
      market,
      maker: maker.address,
      ratifier: ECRECOVER_RATIFIER,
      now: timestamp,
      minimumRateBps: 1n,
      maximumRateBps: 100_000n,
      callback: { address: callback!, marketParams: blueMarket! },
      inflowReceiver: signer.address,
    });
    const items = await publish(tree);

    const item = items.find((candidate) => OfferUtils.toStruct({ offer: candidate.offer }).buy)!;
    const offer = OfferUtils.toStruct({ offer: item.offer });
    expect(offer.callback).toBe(callback);
    await setTokenBalance(anvil!, {
      token: CBBTC,
      account: ANVIL_TAKER_ACCOUNT.address,
      amount: TAKER_COLLATERAL,
    });
    const take = midnight.supplyCollateralTakeBorrow({
      accountAddress: ANVIL_TAKER_ACCOUNT.address,
      marketData: market,
      collateralIndex: BigInt(
        market.params.collateralParams.findIndex((collateral) =>
          isAddressEqual(collateral.token, CBBTC),
        ),
      ),
      collateralAssets: TAKER_COLLATERAL,
      loanAssets: TAKEN,
      maxUnits: TAKEN * 2n,
      takeableOffers: [{ units: TAKEN * 2n, offer, ratifierData: item.ratifierData }],
      deadline: maxUint256,
    });
    for (const requirement of await take.getRequirements()) {
      if ('sign' in requirement) throw new TypeError('Unexpected signing requirement for a take');
      await send(takerWallet, requirement, 'Take requirement');
    }
    await send(takerWallet, take.buildTx(), 'Callback-funded take');
    expect(
      await anvil!.client.readContract({
        address: MIDNIGHT,
        abi: midnightAbi,
        functionName: 'consumed',
        args: [maker.address, offer.group],
      }),
    ).toBeGreaterThan(0n);

    const after = await readCash();
    const drawn = before - parkedOf(after).assets;
    expect(after.cashBalance).toBe(UNPARKED);
    expect(drawn).toBeGreaterThanOrEqual(TAKEN - 1_000_000n);
    expect(drawn).toBeLessThanOrEqual(TAKEN + 2n);
  }, 120_000);

  test("supplies a separate signer's inflows to the callback, then returns its balance to the maker, each within half its gas ceiling", async () => {
    await setTokenBalance(anvil!, { token: USDC, account: signer.address, amount: INFLOW });
    const approval = await decide(supply);
    expect(approval.act).toMatchObject({ operation: 'approve', assets: maxUint256 });
    await fund(supplying(), approval.act!);
    const supplied = await decide(supply);
    expect(supplied.act).toMatchObject({ operation: 'supply', assets: INFLOW });
    await fund(supplying(), supplied.act!);

    await setTokenBalance(anvil!, { token: USDC, account: signer.address, amount: LEFTOVER });
    const makerBefore = (await readCash()).cashBalance;
    const returned = await decide({ mode: 'return', minimumReturnAssets: 1n });
    expect(returned.act).toMatchObject({ operation: 'return', assets: LEFTOVER });
    await fund(returning, returned.act!);
    expect((await readCash()).cashBalance - makerBefore).toBe(LEFTOVER);
  }, 120_000);

  describe("through the quoter's own engine, signing as a KMS delegate", () => {
    let api: RouterApiHandle | undefined;
    let stateDirectory: string | undefined;
    const originalStateHome = process.env.XDG_STATE_HOME;
    /** Every event the engines report, oldest first. */
    const events: MonitoringEvent[] = [];
    const engines: QuoterEngine[] = [];

    /** One ladder market whose buys name the callback, with `funding` choosing the top-up's mode. */
    const environment = (funding: Readonly<Record<string, string>>) => ({
      CHAIN_ID: String(base.id),
      RPC_URL: anvil!.rpcUrl,
      MAKER_ADDRESS: maker.address,
      KEY_STORAGE_METHOD: 'aws',
      AWS_KMS_KEY_ID: 'alias/fork-delegated-signer',
      AWS_REGION: 'us-east-1',
      MIDNIGHT_ADDRESS: MIDNIGHT,
      LOAN_ASSET_ADDRESS: USDC,
      RATIFIER_ADDRESS: ECRECOVER_RATIFIER,
      MARKET_IDS: LENT_MARKET_ID,
      NATIVE_RESERVE_WEI: String(NATIVE_RESERVE),
      SIGNER_NATIVE_RESERVE_WEI: String(NATIVE_RESERVE),
      MAX_FEE_GWEI: '100',
      MAX_TRANSACTION_SPEND_WEI: '100000000000000000',
      MAX_CONTINUOUS_FEE_CAP: String(MAX_CONTINUOUS_FEE),
      KERNEL_ENROLLMENT: 'enrolling',
      FINALITY: '1',
      MAX_PUBLICATION_GAS: '5000000',
      MAX_PUBLICATION_DATA_BYTES: '65536',
      MAX_CANCELLATION_GAS: '100000',
      MAX_BATCH_CANCELLATION_GAS: '1000000',
      MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
      MORPHO_API_BASE_URL: api!.baseUrl,
      ROUTER_API_BASE_URL: api!.baseUrl,
      REQUEST_TIMEOUT_MS: '30000',
      REDEEM_WITHDRAWABLE: 'true',
      LADDER_MARKETS: JSON.stringify([
        {
          marketId: LENT_MARKET_ID,
          targetRate: { strategy: 'hardcoded', hardcodedRateBps: '500' },
          quotePremiumBps: '0',
          spreadBps: '200',
          stepBps: '100',
          rungCount: '1',
          sizeSkewBps: '0',
          lowerRateBudgetAssets: String(SELL_CAP),
          higherRateBudgetAssets: '100000000',
          targetMarketExposureAssets: '500000000',
          maximumTotalExposureAssets: '1000000000',
          minimumOfferAssets: '1',
          groupMode: 'shared-rung',
          loopIntervalSeconds: '3600',
          movementToleranceBps: '10',
          minimumRateBps: '1',
          maximumRateBps: '100000',
        },
      ]),
      CALLBACK_ADDRESS: callback!,
      CALLBACK_BLUE_MARKET_ID: REFERENCE_MARKET_ID,
      ...funding,
    });
    /** Starts the engine a writer process runs, as composition does, signing as {@link delegate}. */
    const start = async (funding: Readonly<Record<string, string>>) => {
      const config = await ConfigService.load(environment(funding), {
        cwd: stateDirectory,
        readBlueMarketParams,
      });
      const identity = config.identity;
      if (identity.readOnly) throw new TypeError('a writer needs a signing identity');
      const engine = await whileMining(
        anvil!,
        startQuoterEngine({
          config,
          clients: createReadClients(config),
          journal: discardingJournal,
          strategies: { ladder: true, bootstrap: false },
          signer: await loadQuoterSigner(identity, { kms: localKms(delegate) }),
          writeEvent: (event) => {
            events.push(event);
          },
        }),
        { what: 'the kernel to start' },
      );
      engines.push(engine);
      return engine;
    };
    /** Mines until `done`, since the kernel sees an inclusion final only a block later. */
    const mineUntil = (done: () => boolean, what: string) =>
      whileMining(anvil!, until(done, what), { what });
    /** The funding acts reported since event `since`, as an operator reads them. */
    const fundingActs = (since: number) =>
      events.slice(since).flatMap((event) =>
        event.event === 'funding.act'
          ? [
              {
                operation: event.operation,
                status: event.status,
                amountAssets: event.amountAssets,
              },
            ]
          : [],
      );
    /** Reads the world again once the kernel sees `block`, a change the engine did not make. */
    const rereadAfter = async (engine: QuoterEngine, block: bigint) => {
      await mineUntil(
        () => (engine.kernelState()?.head?.number ?? 0) >= Number(block),
        'the kernel to see the change',
      );
      engine.refresh();
    };
    const funded = (since: number, operation: string) => () =>
      fundingActs(since).some((act) => act.operation === operation);
    /** What the kernel holds, as a failure prints it. */
    const kernelSummary = (state: KernelState | undefined) =>
      state && {
        lifecycle: state.lifecycle,
        head: state.head?.number,
        finalized: state.finalized.number,
        nextNonce: state.nextNonce,
        entries: Object.values(state.entries).map((entry) => [entry.spec.id, entry.state]),
        nonces: Object.keys(state.nonces),
        plans: Object.values(state.plans).flatMap((plan) =>
          plan.status === 'executing' ? [[plan.intentId, plan.phase, plan.notAfter]] : [],
        ),
      };
    /**
     * Where a return-inflows run stood: the chain, the stopped writers' kernels, the delegate's
     * ledger on disk, which the command's own kernel flushes, and the events since `since`.
     */
    const inflowReturnDiagnosis = async (since: number, writers: readonly QuoterEngine[]) => {
      const chain = anvil!.client;
      const [latest, finalized] = await Promise.all([
        chain.getBlock({ blockTag: 'latest' }),
        chain.getBlock({ blockTag: 'finalized' }),
      ]);
      const authorizedAt = (blockNumber: bigint) =>
        chain.readContract({
          address: MIDNIGHT,
          abi: midnightAbi,
          functionName: 'isAuthorized',
          args: [maker.address, delegate.address],
          blockNumber,
        });
      const ledger = await readFile(
        join(strategyStateDirectory(), kernelLedgerName(base.id, delegate.address)),
        'utf8',
      ).then(
        (text) => {
          const { header, nextNonce, entries, nonces } = decodeLedger(text);
          return {
            header,
            nextNonce,
            entries: Object.values(entries).map((entry) => [entry.spec.id, entry.state]),
            nonces: Object.keys(nonces),
          };
        },
        (error: unknown) => String(error),
      );
      return {
        chain: {
          latest: latest.number,
          finalized: finalized.number,
          delegateNonce: await chain.getTransactionCount({ address: delegate.address }),
          delegateCash: await cashOf(delegate.address),
          authorized: {
            latest: await authorizedAt(latest.number),
            finalized: await authorizedAt(finalized.number),
          },
        },
        writers: writers.map((engine) => kernelSummary(engine.kernelState())),
        ledger,
        events: events.slice(since).slice(-200),
      };
    };
    /** The engine's live sell paying the delegate, as the router indexes its publications. */
    const delegateSell = async () => {
      const sells = (await api!.activeOffers()).filter((item) => {
        const offer = OfferUtils.toStruct({ offer: item.offer });
        return !offer.buy && isAddressEqual(offer.receiverIfMakerIsSeller, delegate.address);
      });
      expect(sells).toHaveLength(1);
      return sells[0]!;
    };

    beforeAll(async () => {
      stateDirectory = await mkdtemp(join(tmpdir(), 'quoter-callback-e2e-state-'));
      process.env.XDG_STATE_HOME = stateDirectory;
      // Automine reuses a timestamp within one wall-clock second, so a republished offer could hash
      // to a cancelled group; a real chain's timestamps strictly increase.
      await anvil!.client.setBlockTimestampInterval({ interval: 1 });
      const { params } = await wallet(anvil!, maker)
        .morpho.midnight(base.id)
        .getMarketData(LENT_MARKET_ID);
      api = await startRouterApi(anvil!.rpcUrl, {
        indexedAfter: await anvil!.client.getBlockNumber({ cacheTime: 0 }),
        market: {
          id: LENT_MARKET_ID,
          chainId: base.id,
          midnight: MIDNIGHT,
          loanToken: USDC,
          collaterals: params.collateralParams.map((collateral) => ({
            token: collateral.token,
            lltv: String(collateral.lltv),
            liquidation_cursor: String(collateral.liquidationCursor),
            oracle: collateral.oracle,
          })),
          maturity: Number(params.maturity),
          rcfThreshold: String(params.rcfThreshold),
          enterGate: params.enterGate,
          liquidatorGate: params.liquidatorGate,
        },
      });
      await anvil!.client.setBalance({ address: delegate.address, value: 2n * NATIVE_RESERVE });
      await send(
        wallet(anvil!, maker),
        {
          to: MIDNIGHT,
          data: encodeFunctionData({
            abi: midnightAbi,
            functionName: 'setIsAuthorized',
            args: [delegate.address, true, maker.address],
          }),
        },
        'Delegate authorization',
      );
      await followHead(anvil!);
    }, 120_000);

    afterAll(async () => {
      await Promise.all(engines.splice(0).map((engine) => engine.abandon()));
      await stopRouterApi(api);
      vi.useRealTimers();
      if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = originalStateHome;
      if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
    });

    test('publishes a reduce-only sell that pays the signer, and approves and supplies what a stranger pays for it', async () => {
      const engine = await start({ CALLBACK_MINIMUM_SUPPLY_ASSETS: String(MINIMUM_SUPPLY) });
      await mineUntil(() => engine.steady(), 'the ladder to settle');
      const sell = await delegateSell();
      expect(OfferUtils.toStruct({ offer: sell.offer })).toMatchObject({
        reduceOnly: true,
        callback: zeroAddress,
      });
      const before = await readCash();
      const since = events.length;

      const { blockNumber } = await (await prepareSellTake(sell, SOLD))();
      await rereadAfter(engine, blockNumber);
      await mineUntil(funded(since, 'supply'), 'the proceeds to be supplied');
      expect(fundingActs(since)).toEqual([
        { operation: 'approve', status: 'applied', amountAssets: maxUint256 },
        { operation: 'supply', status: 'applied', amountAssets: SOLD },
      ]);
      const after = await readCash();
      expect(await cashOf(delegate.address)).toBe(0n);
      expect(after.cashBalance).toBe(before.cashBalance);
      const parked = parkedOf(after).assets - parkedOf(before).assets;
      expect(parked).toBeGreaterThanOrEqual(SOLD - 1n);
      expect(parked).toBeLessThanOrEqual(SOLD + 100_000n);
    }, 300_000);

    test("redeems the maker's credit to the signer, and supplies it on its next funding act", async () => {
      const engine = engines.at(-1)!;
      const borrowerWallet = wallet(anvil!, ANVIL_TAKER_ACCOUNT);
      const midnight = borrowerWallet.morpho.midnight(base.id);
      await setTokenBalance(anvil!, {
        token: USDC,
        account: ANVIL_TAKER_ACCOUNT.address,
        amount: REPAID,
      });
      const repayment = midnight.repayWithdrawCollateral({
        accountAddress: ANVIL_TAKER_ACCOUNT.address,
        marketData: await midnight.getMarketData(LENT_MARKET_ID),
        repayAssets: REPAID,
        withdrawCollateralAssets: 0n,
        deadline: maxUint256,
      });
      for (const requirement of await repayment.getRequirements()) {
        if ('sign' in requirement)
          throw new TypeError('Unexpected signing requirement for a repayment');
        await send(borrowerWallet, requirement, 'Repayment requirement');
      }
      const before = await readCash();
      const since = events.length;

      const { blockNumber } = await send(borrowerWallet, repayment.buildTx(), 'Repayment');
      await rereadAfter(engine, blockNumber);
      await mineUntil(funded(since, 'supply'), 'the redemption to be supplied');
      const redemptions = events
        .slice(since)
        .flatMap((event) => (event.event === 'position.redeemed' ? [event.redeemedUnits] : []));
      expect(redemptions).toHaveLength(1);
      expect(redemptions[0]).toBeGreaterThan(0n);
      expect(fundingActs(since)).toEqual([
        { operation: 'supply', status: 'applied', amountAssets: redemptions[0] },
      ]);
      const after = await readCash();
      expect(await cashOf(delegate.address)).toBe(0n);
      expect(after.cashBalance).toBe(before.cashBalance);
      const parked = parkedOf(after).assets - parkedOf(before).assets;
      expect(parked).toBeGreaterThanOrEqual(redemptions[0]! - 1n);
      expect(parked).toBeLessThanOrEqual(redemptions[0]! + 100_000n);
    }, 300_000);

    test("refuses until the maker's revocation is final, then returns the signer's balance to the maker in one transfer", async ({
      onTestFailed,
    }) => {
      const since = events.length;
      const writers = engines.splice(0);
      onTestFailed(async () => {
        console.error(
          `return-inflows diagnosis: ${JSON.stringify(await inflowReturnDiagnosis(since, writers), bigintText, 2)}`,
        );
      });
      await mineUntil(() => writers.every((engine) => engine.steady()), 'the writer to settle');
      const stops = await whileMining(
        anvil!,
        Promise.all(
          writers.map(async (engine) => {
            engine.stop();
            return engine.stopped;
          }),
        ),
        { what: 'the writer to stop clean' },
      );
      for (const stop of stops) expect(stop.outcome).toBe('clean');
      await setTokenBalance(anvil!, { token: USDC, account: delegate.address, amount: RETURNED });
      const {
        CALLBACK_ADDRESS: _address,
        CALLBACK_BLUE_MARKET_ID: _market,
        ...withoutCallback
      } = environment({
        KERNEL_ENROLLMENT: 'enrolled',
        FINALITY: 'finalized',
        RETURN_INFLOWS_MINIMUM_ASSETS: '1',
      });
      const returnInflows = (revocation: Hex) =>
        createApplication(withoutCallback, { cwd: stateDirectory, kms: localKms(delegate) }).run(
          ['return-inflows', '--revocation', revocation],
          { writeEvent: (event) => void events.push(event as MonitoringEvent) },
        );
      const { transactionHash: revocation, blockNumber: revokedAt } = await send(
        wallet(anvil!, maker),
        {
          to: MIDNIGHT,
          data: encodeFunctionData({
            abi: midnightAbi,
            functionName: 'setIsAuthorized',
            args: [delegate.address, false, maker.address],
          }),
        },
        'Delegate revocation',
      );

      const refused = await within(
        returnInflows(revocation).catch((error: unknown) => error),
        30_000,
        'the refusal before the revocation is final',
      );
      expect(refused).toBeInstanceOf(InflowReturnFailedError);
      expect((refused as InflowReturnFailedError).report).toMatchObject({
        reason: 'revocation-unproven',
      });

      while ((await anvil!.client.getBlock({ blockTag: 'finalized' })).number < revokedAt)
        await anvil!.client.mine({ blocks: FINALITY_MINING_BATCH });
      await followHead(anvil!);
      const makerCash = await cashOf(maker.address);
      const first = await anvil!.client.getBlockNumber({ cacheTime: 0 });

      const report = await whileMining(anvil!, returnInflows(revocation), {
        what: 'the return to be final',
        ms: 240_000,
      });

      expect(report).toMatchObject({
        status: 'applied',
        signer: delegate.address,
        transfers: [{ assets: RETURNED }],
        signerBalance: { assets: 0n },
      });
      expect((await cashOf(maker.address)) - makerCash).toBe(RETURNED);
      const last = await anvil!.client.getBlockNumber({ cacheTime: 0 });
      const sent: { to: Address | null; input: Hex }[] = [];
      for (let number = first + 1n; number <= last; number += 1n) {
        const { transactions } = await anvil!.client.getBlock({
          blockNumber: number,
          includeTransactions: true,
        });
        sent.push(...transactions.filter(({ from }) => isAddressEqual(from, delegate.address)));
      }
      expect(sent).toHaveLength(1);
      expect(isAddressEqual(sent[0]!.to!, USDC)).toBe(true);
      expect(decodeFunctionData({ abi: erc20Abi, data: sent[0]!.input })).toMatchObject({
        functionName: 'transfer',
        args: [maker.address, RETURNED],
      });
    }, 300_000);
  });
});
