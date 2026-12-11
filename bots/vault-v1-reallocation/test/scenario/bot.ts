import type { Address, Hex } from 'viem';

import { MarketUtils } from '@morpho-org/blue-sdk';
import { MetaMorphoAction } from '@morpho-org/blue-sdk-viem';
import { discardingJournal } from '@repo/engine/testing';
import { FakeChain, MemoryStore } from '@repo/kernel/testing';
import { poisoned, recordLogs, scenarioHosting, SECRET } from '@repo/kit/testing';
import { vaultV1ReallocationValidator } from '@repo/validators';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddress, maxUint256, pad, zeroAddress } from 'viem';

import type { MarketAllocation, Strategy } from '../../src/strategies';
import type { VaultData } from '../../src/vault-data';

import { startReallocator } from '../../src/run';

const ACCOUNT = getAddress('0x4444444444444444444444444444444444444444');
const LOAN = getAddress('0x6666666666666666666666666666666666666666');
const COLLATERAL = getAddress('0x7777777777777777777777777777777777777777');
const HELD = 100n * 10n ** 18n;
const CAP = 10n ** 24n;

export const vaultAt = (index: number) =>
  getAddress(pad(`0x${(index + 0x100).toString(16)}`, { size: 20 }));

const lending = {
  loanToken: LOAN,
  collateralToken: COLLATERAL,
  oracle: ACCOUNT,
  irm: ACCOUNT,
  lltv: 86n * 10n ** 16n,
};
const idle = {
  loanToken: LOAN,
  collateralToken: zeroAddress,
  oracle: zeroAddress,
  irm: zeroAddress,
  lltv: 0n,
};

const marketData = (params: typeof lending, vaultAssets: bigint) => ({
  id: MarketUtils.getMarketId(params) as Hex,
  params,
  state: { totalSupplyAssets: 10n ** 21n, totalBorrowAssets: 9n * 10n ** 20n },
  cap: CAP,
  vaultAssets,
  rateAtTarget: 10n ** 9n,
  isAdaptiveCurve: true,
  isIdle: params.collateralToken === zeroAddress,
});

/** An unbalanced vault holds everything in its lending market; a balanced one holds half in idle. */
const vaultData = (vault: Address, roled: boolean, unbalanced: boolean): VaultData => ({
  vaultAddress: vault,
  owner: zeroAddress,
  curator: zeroAddress,
  isAllocator: roled,
  marketsData: unbalanced
    ? [marketData(lending, HELD), marketData(idle, 0n)]
    : [marketData(lending, HELD / 2n), marketData(idle, HELD / 2n)],
  nonAdaptiveCurveMarketIds: [],
});

/** Moves half the vault's lending position to its idle market. */
const rebalance: MarketAllocation[] = [
  { marketParams: lending, assets: HELD / 2n },
  { marketParams: idle, assets: maxUint256 },
];

/** Rebalances a vault whose read shows everything in its lending market, and nothing else. */
const strategy: Strategy = (data) =>
  data.marketsData[0]?.vaultAssets === HELD ? rebalance : undefined;

type Journal = Parameters<typeof startReallocator>[0]['journal'];

/**
 * The reallocator against a fake chain: `vaults` is the whitelist, a vault in `unbalanced` has a
 * reallocation its strategy wants, and a mined reallocation balances its vault.
 */
export const startBot = async (
  parameters: {
    vaults?: readonly Address[];
    chain?: FakeChain;
    store?: MemoryStore;
    unbalanced?: Set<Address>;
    intervalMs?: number;
    dryRun?: boolean;
    simulateReverts?: boolean;
    unroled?: readonly Address[];
    journal?: Journal;
    runId?: string;
    enrollment?: 'enrolling' | 'enrolled';
    /** The clock the kernel, the runner and preparations share. */
    now?: () => number;
  } = {},
) => {
  const chain = parameters.chain ?? new FakeChain();
  const store = parameters.store ?? new MemoryStore();
  const vaults = parameters.vaults ?? [vaultAt(1), vaultAt(2)];
  const unbalanced = parameters.unbalanced ?? new Set<Address>();
  const { lines, logger } = recordLogs();
  const world = {
    reads: 0,
    /** When each read reached the lens, by the wall clock. */
    readAt: [] as number[],
    /** How long each read takes, and the most reads that were ever in flight at once. */
    readDelayMs: 0,
    reading: 0,
    mostReading: 0,
    readFails: false,
    simulateReverts: parameters.simulateReverts ?? false,
    unserved: new Set<Address>(),
    unroled: new Set<Address>(parameters.unroled),
    /** What each simulation waits on before it answers, and how many have started. */
    simulateGate: Promise.resolve(),
    simulations: 0,
  };
  chain.onMined = (payload) => {
    const vault = getAddress(payload.to);
    if (!unbalanced.has(vault)) return 'reverted';
    unbalanced.delete(vault);
    return 'success';
  };
  const bot = await startReallocator({
    journal: parameters.journal ?? discardingJournal,
    kernel: scenarioHosting({
      chain,
      store,
      account: ACCOUNT,
      targets: vaults,
      validator: vaultV1ReallocationValidator({ vaults }),
      enrollment: parameters.enrollment,
    }),
    world: {
      vaults,
      fetchVaults: async (read, blockHash) => {
        world.reads += 1;
        world.readAt.push(Date.now());
        world.reading += 1;
        world.mostReading = Math.max(world.mostReading, world.reading);
        await sleep(world.readDelayMs);
        world.reading -= 1;
        if (world.readFails) throw poisoned(new Error(`the lens reverted ${SECRET}`));
        if (Number(blockHash) > chain.height) throw new Error('no block with that hash');
        return new Map(
          read
            .filter((vault) => !world.unserved.has(vault))
            .map((vault) => [
              vault.toLowerCase(),
              vaultData(vault, !world.unroled.has(vault), unbalanced.has(vault)),
            ]),
        );
      },
    },
    strategy,
    eoa: ACCOUNT,
    prepare: {
      encode: (allocations) => MetaMorphoAction.reallocate([...allocations]),
      simulate: async () => {
        world.simulations += 1;
        await world.simulateGate;
        return world.simulateReverts
          ? { status: 'revert', reason: 'SupplyCapExceeded' }
          : { status: 'ok' };
      },
      dryRun: parameters.dryRun ?? false,
    },
    intervalMs: parameters.intervalMs ?? 20,
    backoff: { baseBlocks: 1, maxBlocks: 4 },
    runId: parameters.runId ?? 'run',
    maxReservations: 4,
    logger,
    ...(parameters.now && { now: parameters.now }),
  });
  const state = () => bot.runner.read(bot.nodes.kernel.nodes.state)!;
  return {
    ...bot,
    chain,
    store,
    unbalanced,
    lines,
    world,
    state,
    mining: (on: boolean) => chain.mining(on),
    events: (event: string) => lines.filter((line) => line.event === event),
    shutdown: async () => {
      chain.mining(false);
      await bot.runner.abandon();
    },
  };
};
