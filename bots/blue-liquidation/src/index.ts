import type { KernelHead } from '@repo/kernel';
import type { Venue } from '@repo/swaps';
import type { Hex } from 'viem';

import { runIdAt } from '@repo/controller';
import {
  assertContractDeployed,
  createBalanceMonitor,
  createDeploylessClient,
  createHeartbeatMonitor,
  createJournalFileSink,
  createLogger,
  simulateLiquidationExec,
  startupErrorLine,
  withLogging,
} from '@repo/kit';
import {
  createErc4626Unwrapper,
  createPendlePtUnwrapper,
  createRateLimitedClient,
  createVenueSelector,
  PENDLE_CHAIN_IDS,
  priceByVenue,
} from '@repo/swaps';
import { tryCatch } from '@repo/utils';
import { join } from 'node:path';
import { erc20Abi } from 'viem';
import { getBalance, readContract } from 'viem/actions';

import type { LensInput } from './state/lens.sol';

import { loadConfig } from './config';
import { createApiCandidateSource, discoverCandidates } from './discovery/borrowers';
import { CandidatesApiRefusedError, InvalidConfigError } from './errors';
import { describeFailure } from './failure';
import { LIQUIDATOR_GRAPH } from './graph';
import { liquidatorAccount, liquidatorKernel } from './kernel';
import { composeQuoting } from './quotes';
import { startLiquidator } from './run';
import { liquidatorSettings } from './settings';
import { readBlueLiquidationLens } from './state/lens.sol';
import { createMarketParamsResolver, multicallIdToMarketParams } from './state/market-params';
import { createTickStats } from './stats';
import { superviseKernelBot } from './supervise';

const JOURNAL_CAPACITY_BYTES = 16 * 1024 * 1024;
async function main() {
  const config = loadConfig();
  const { build, runCapBytes } = config.kernel.journal;
  const logger = createLogger(config.logLevel, {
    context: { bot: 'blue-liquidation', chainId: config.chainId, ...build },
  });

  const account = liquidatorAccount(config);
  const eoa = account.address;
  const settings = liquidatorSettings(config, { account: eoa, runId: runIdAt(Date.now()) });

  logger.info('startup', {
    chainId: config.chainId,
    liquidator: eoa,
    callback: config.executooorAddress,
    morpho: config.morpho,
  });

  const client = createDeploylessClient(config);
  await assertContractDeployed(client, config.executooorAddress, {
    label: 'EXECUTOOOR_ADDRESS',
    hint: 'deploy it with `bun run --filter @repo/contracts deploy:executor`',
  });
  await assertContractDeployed(client, config.morpho, { label: 'Morpho singleton' });

  // Enabled venues are inferred from which venue API keys are present (loadConfig already enforced
  // the no-key → detection-only opt-in). Keys are read HERE, at the point of use, and live only in
  // this closure — never on the (logged) Config object.
  const apiKeys: Partial<Record<Venue, string>> = {};
  if (process.env.ZEROX_API_KEY) apiKeys['0x'] = process.env.ZEROX_API_KEY;
  if (process.env.ONEINCH_API_KEY) apiKeys['1inch'] = process.env.ONEINCH_API_KEY;
  if (process.env.LIFI_API_KEY) apiKeys.lifi = process.env.LIFI_API_KEY;
  if (process.env.RIALTO_API_KEY) apiKeys.rialto = process.env.RIALTO_API_KEY;
  const venues = config.venues.enabled;
  if (venues.length === 0) {
    logger.warn('quoting.no_routes', {
      chainId: config.chainId,
      detail:
        'no venue API keys set — running detection-only (every liquidation is skipped, config.no_swap_path)',
    });
  } else {
    logger.info('quoting.startup', { chainId: config.chainId, venues });
  }
  const baseUrls: Partial<Record<Venue, string>> = {};
  if (config.venues.zeroxBaseUrl) baseUrls['0x'] = config.venues.zeroxBaseUrl;
  if (config.venues.oneinchBaseUrl) baseUrls['1inch'] = config.venues.oneinchBaseUrl;
  if (config.venues.lifiBaseUrl) baseUrls.lifi = config.venues.lifiBaseUrl;

  // Two rate-limited HTTP clients, each with its own per-venue token buckets: one for time-sensitive
  // FIRM quotes, and a separate, slower one for BACKGROUND probes — so a probe burst can never queue
  // ahead of a live liquidation's firm quote on the same venue's bucket.
  const httpClient = createRateLimitedClient({
    apiKeys,
    rps: config.quoting.httpRps,
    burst: config.quoting.httpBurst,
    maxRetries: config.quoting.httpMaxRetries,
    timeoutMs: config.quoting.quoteTimeoutMs,
  });
  const probeClient = createRateLimitedClient({
    apiKeys,
    rps: config.probe.httpRps,
    burst: config.probe.httpRps,
    maxRetries: config.quoting.httpMaxRetries,
    timeoutMs: config.quoting.quoteTimeoutMs,
  });

  // The probe ladder uses whole collateral tokens because this bot has no USD price source.
  // The selector memoizes decimals per discovered collateral.
  const venueSelector = createVenueSelector({
    venues,
    chainId: config.chainId,
    ladderSizes: config.probe.ladderSizes,
    getDecimals: (token) =>
      readContract(client, { address: token, abi: erc20Abi, functionName: 'decimals' }),
    indicativeQuote: (venue, params) => priceByVenue(probeClient, { venue, baseUrls, params }),
    staleMs: config.probe.staleMs,
    logger,
  });

  // Try the memoized ERC-4626 detection before consulting Pendle's markets list.
  // Construct Pendle only where deployed so an unsupported chain's cold-cache failure
  // can't block plain collateral. The unwrapper refreshes the list on its own TTL.
  const pendle = PENDLE_CHAIN_IDS.has(config.chainId)
    ? createPendlePtUnwrapper({
        client: httpClient,
        chainId: config.chainId,
        slippageBps: config.quoting.pendleSlippageBps,
        logger,
      })
    : null;
  const unwrappers = [createErc4626Unwrapper({ client, logger }), ...(pendle ? [pendle] : [])];
  const { quoteFor } = composeQuoting({
    httpClient,
    selector: venueSelector,
    chainId: config.chainId,
    executor: config.executooorAddress,
    venues,
    baseUrls,
    maxRouteImpactBps: config.quoting.maxRouteImpactBps,
    unwrappers,
    excludeCollaterals: config.venues.excludeCollaterals,
    logger,
  });

  // The listed-market API discovers candidate IDs and borrowers; it doesn't supply sizing data.
  // Recover immutable params from `idToMarketParams` and re-read positions in the lens.
  const fetchPage = createApiCandidateSource({
    url: config.discovery.apiUrl,
    apiKey: config.discovery.apiKey,
    chainId: config.chainId,
    healthFactorLte: config.discovery.healthFactorLte,
  });
  const resolveParams = createMarketParamsResolver(
    multicallIdToMarketParams(client, config.morpho),
  );
  const discover = () => discoverCandidates(fetchPage, resolveParams, { logger });

  // Startup discovery self-check: a refused request (bad key or URL) is fatal, since no retry fixes it
  // and the bot would otherwise run healthy while discovering nothing. Other failures retry per reading.
  {
    const probe = await tryCatch(discover());
    if (probe.error instanceof CandidatesApiRefusedError) throw probe.error;
    if (probe.error) {
      logger.warn('discovery.startup_error');
    } else {
      logger.info('discovery.startup', {
        chainId: config.chainId,
        candidates: probe.data.candidates.length,
        // A sample so the join's parsed MarketParams can be eyeballed (non-zero addresses/lltv).
        sample: probe.data.candidates[0] ?? null,
      });
    }
  }

  const balanceMonitor = createBalanceMonitor({
    address: eoa,
    read: () => getBalance(client, { address: eoa }),
    logger,
    chain: config.chain,
  });
  using heartbeatMonitor = createHeartbeatMonitor({
    url: process.env.BETTERSTACK_HEARTBEAT_URL,
    logger,
  });
  void heartbeatMonitor.start();

  // Scoped to the lens read: viem-dlc emits per outermost request inside the scope.
  const readLens = (pairs: readonly LensInput[], at: KernelHead) =>
    withLogging(
      () => readBlueLiquidationLens(client, config.morpho, { pairs, blockHash: at.hash as Hex }),
      {
        logger: logger.layer,
        lens: 'blue-liquidation',
      },
    );
  const kernel = liquidatorKernel(settings, { config, account, logger });
  const journal = await createJournalFileSink({
    directory: join(config.kernel.stateDirectory, 'journal'),
    graph: LIQUIDATOR_GRAPH,
    build,
    capacityBytes: JOURNAL_CAPACITY_BYTES,
    runCapBytes,
    runId: settings.runId,
    settings,
    describe: describeFailure,
  });
  logger.info('journal.pruned', journal.pruned);
  const running = await startLiquidator(settings, {
    journal: journal.journal,
    kernel: kernel.live,
    world: {
      discover,
      readLens,
      onHead: (head) => void balanceMonitor.maybeLog(BigInt(head.number)),
    },
    quoteFor,
    simulate: (data) =>
      simulateLiquidationExec(client, { executooor: config.executooorAddress, eoa, data }),
    stats: createTickStats(),
    logger,
  });

  process.exitCode = await superviseKernelBot(running, journal.runCapReached, {
    logger,
    shutdownFields: () => ({
      venues: venueSelector.snapshot(),
    }),
  });
}

main().catch((error) => {
  console.error(
    startupErrorLine(error, [
      [InvalidConfigError, 'invalid_config'],
      [CandidatesApiRefusedError, 'candidates_api_refused'],
    ]),
  );
  process.exitCode = 1;
});
