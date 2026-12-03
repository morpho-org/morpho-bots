import type { ReportCommand } from '@repo/kernel'
import type { JournalRunCap, Logger } from '@repo/kit'
import type { Address } from 'viem'

import { runIdAt } from '@repo/controller'
import {
  assertContractDeployed,
  createBalanceMonitor,
  createDeploylessClient,
  createHeartbeatMonitor,
  createJournalFileSink,
  createLogger,
  runnerFailure,
  TRANSACTION_KERNEL_RESERVATIONS,
  simulateCall,
  startupErrorLine,
  withLogging
} from '@repo/kit'
import { tryCatch } from '@repo/utils'
import { join } from 'node:path'
import { getBalance, getBlockNumber } from 'viem/actions'

import { loadConfig } from './config'
import { encodeReallocation } from './encode'
import { InvalidConfigError, InvalidVaultError } from './errors'
import { reallocatorAccount, reallocatorKernel } from './kernel'
import { startReallocator } from './run'
import { createStrategy } from './strategies'
import { checkVaults } from './vault-checks'
import { fetchVaults } from './vault-data'

/** A failed or refused reallocation waits this many blocks, doubling, before it is prepared again. */
const BACKOFF = { baseBlocks: 20, maxBlocks: 600 }

const JOURNAL_CAPACITY_BYTES = 16 * 1024 * 1024
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const

async function superviseKernelBot(
  running: Readonly<{ stop: () => void; stopped: Promise<ReportCommand | undefined> }>,
  runCapReached: Promise<JournalRunCap>,
  logger: Logger
): Promise<0 | 1> {
  const shutdown = (signal: NodeJS.Signals) => {
    logger.info('shutdown', { signal })
    running.stop()
  }
  let settled = false
  for (const signal of STOP_SIGNALS) process.on(signal, shutdown)
  void runCapReached.then(cap => {
    if (settled) return
    logger.info('journal.capped', cap)
    running.stop()
  })
  const stopped = await tryCatch(running.stopped)
  settled = true
  for (const signal of STOP_SIGNALS) process.off(signal, shutdown)
  if (stopped.error) {
    logger.error('runner.failed', runnerFailure(stopped.error))
    return 1
  }
  if (!stopped.data) return 0
  const { outcome, reason, open } = stopped.data
  const level = outcome === 'clean' ? 'info' : 'error'
  logger[level]('kernel.stopped', { outcome, reason, open })
  return outcome === 'clean' ? 0 : 1
}

async function main() {
  const config = loadConfig()
  const logger = createLogger(config.logLevel, {
    context: { bot: 'vault-v2-reallocation', chainId: config.chainId }
  })

  // Every read goes through the deployless lens (one eth_call per pass), so the HTTP transport has
  // nothing to batch.
  const client = createDeploylessClient({
    chain: config.chain,
    rpcUrl: config.rpcUrl,
    rpcUrlFallback: config.rpcUrlFallback
  })

  const account = reallocatorAccount(config)
  const eoa = account.address
  const startupBlock = await getBlockNumber(client)

  const adapterByVault = await checkVaults(
    config.vaultWhitelist,
    {
      assertDeployed: vault =>
        assertContractDeployed(client, vault, { label: 'VAULT_WHITELIST entry' }),
      fetchVault: async vault => {
        const rows = await fetchVaults(client, [vault], {
          chainId: config.chainId,
          at: { blockNumber: startupBlock },
          eoa
        })
        const result = rows.get(vault.toLowerCase())
        if (!result) throw new InvalidVaultError(`lens returned no row for ${vault}`)
        if (result.error) throw result.error
        return result.data
      }
    },
    logger
  )

  logger.info('startup', {
    reallocator: eoa,
    vaults: config.vaultWhitelist,
    adapters: adapterByVault,
    strategy: config.strategy,
    intervalMs: config.reallocationIntervalMs,
    dryRun: config.dryRun
  })

  const balanceMonitor = createBalanceMonitor({
    address: eoa,
    read: () => getBalance(client, { address: eoa }),
    logger,
    chain: config.chain
  })
  using heartbeatMonitor = createHeartbeatMonitor({
    url: process.env.BETTERSTACK_HEARTBEAT_URL,
    logger
  })
  void heartbeatMonitor.start()
  const kernel = reallocatorKernel({ config, account, adapters: adapterByVault, logger })
  const journal = await createJournalFileSink({
    directory: join(config.kernel.stateDirectory, 'journal'),
    graph: 'vault-v2-reallocation',
    build: config.kernel.journal.build,
    capacityBytes: JOURNAL_CAPACITY_BYTES,
    runCapBytes: config.kernel.journal.runCapBytes
  })
  logger.info('journal.pruned', journal.pruned)
  const running = await startReallocator({
    journal: journal.journal,
    kernel: kernel.live,
    world: {
      vaults: config.vaultWhitelist,
      fetchVaults: (vaults: readonly Address[], blockHash) =>
        withLogging(
          () => fetchVaults(client, vaults, { chainId: config.chainId, at: { blockHash }, eoa }),
          { logger: logger.layer, lens: 'vault-v2-reallocation' }
        )
    },
    strategy: createStrategy(config),
    adapters: adapterByVault,
    prepare: {
      encode: encodeReallocation,
      // A revert here (role revoked, cap exceeded, insufficient idle, market no longer enabled)
      // means do not send; the kernel simulates the same bytes again at its own head before signing.
      simulate: (vault, data) => simulateCall(client, { eoa, to: vault, data }),
      dryRun: config.dryRun
    },
    intervalMs: config.reallocationIntervalMs,
    backoff: BACKOFF,
    runId: runIdAt(Date.now()),
    maxReservations: TRANSACTION_KERNEL_RESERVATIONS,
    onHead: head => void balanceMonitor.maybeLog(BigInt(head.number)),
    logger
  })

  process.exitCode = await superviseKernelBot(running, journal.runCapReached, logger)
}

main().catch(error => {
  console.error(
    startupErrorLine(error, [
      [InvalidConfigError, 'invalid_config'],
      [InvalidVaultError, 'invalid_vault']
    ])
  )
  process.exitCode = 1
})
