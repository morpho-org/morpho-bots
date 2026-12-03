import type { Hex } from 'viem'

import {
  MarketParams,
  MarketUtils,
  MAX_CONTINUOUS_FEE,
  midnightAbi
} from '@morpho-org/midnight-sdk'
import { getChainAddress } from '@morpho-org/morpho-ts'
import { createClient, custom, encodeAbiParameters, getAbiItem, zeroAddress } from 'viem'
import { base } from 'viem/chains'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { ConfigService } from '../../../src/config/config.service'

import { createWorldReads } from '../../../src/infrastructure/engine/world-reads'
import {
  createReadClients,
  type ReadClient
} from '../../../src/infrastructure/provider/read-clients'

const CHAIN_ID = 8453
const maker: Hex = '0x1111111111111111111111111111111111111111'
const marketId: Hex = `0x${'11'.repeat(32)}`
const group: Hex = `0x${'22'.repeat(32)}`
const HELD: Hex = `0x${'aa'.repeat(32)}`
const REORGED: Hex = `0x${'bb'.repeat(32)}`
const blockOf = (hash: Hex) => ({ number: 7n, hash, timestamp: 1_000n })

const config = {
  chainId: CHAIN_ID,
  rpcUrl: 'https://rpc.example',
  requestTimeoutMs: 1_000,
  morphoApiBaseUrl: 'https://api.example',
  identity: { maker },
  setup: {
    loanAsset: '0x3333333333333333333333333333333333333333',
    midnight: getChainAddress(CHAIN_ID, 'midnight')
  }
} as unknown as ConfigService

type RpcRequest = Readonly<{ id: number; method: string; params: readonly unknown[] }>

/**
 * A node that holds only the block `HELD` at height 7, as after a reorg replaced `REORGED`: a call
 * pinned to a hash it does not hold fails, as EIP-1898 requires, and every call's block parameter
 * is recorded.
 */
const node = () => {
  const blocks: unknown[] = []
  const answer = (request: RpcRequest) => {
    if (request.method === 'eth_chainId') return { result: `0x${CHAIN_ID.toString(16)}` }
    if (request.method !== 'eth_call') return { error: { code: -32601, message: 'unsupported' } }
    const block = request.params[1]
    blocks.push(block)
    if ((block as { blockHash?: Hex } | undefined)?.blockHash !== HELD)
      return { error: { code: -32000, message: 'header not found' } }
    return { result: encodeAbiParameters([{ type: 'uint256' }], [42n]) }
  }
  vi.stubGlobal('fetch', async (_: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as RpcRequest | RpcRequest[]
    const reply = (request: RpcRequest) => ({ jsonrpc: '2.0', id: request.id, ...answer(request) })
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(reply) : reply(body)), {
      headers: { 'content-type': 'application/json' }
    })
  })
  return blocks
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const [marketTuple] = getAbiItem({ abi: midnightAbi, name: 'toMarket' }).outputs

/** The batched lens read's answer, `(Output[] results, uint256[] skipped)`, as viem decodes it. */
const lensAnswer = [
  {
    type: 'tuple[]',
    components: [
      { ...marketTuple, name: 'market' },
      {
        name: 'state',
        type: 'tuple',
        components: getAbiItem({ abi: midnightAbi, name: 'marketState' }).outputs
      },
      {
        name: 'position',
        type: 'tuple',
        components: getAbiItem({ abi: midnightAbi, name: 'position' }).outputs
      },
      { name: 'collateral', type: 'uint128[]' }
    ]
  },
  { type: 'uint256[]' }
] as const

const lensParams = {
  chainId: BigInt(CHAIN_ID),
  midnight: config.setup.midnight,
  loanToken: config.setup.loanAsset,
  collateralParams: [
    {
      token: '0x4200000000000000000000000000000000000006',
      lltv: 860_000_000_000_000_000n,
      liquidationCursor: 300_000_000_000_000_000n,
      oracle: '0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9'
    }
  ],
  maturity: 2_000n,
  rcfThreshold: 0n,
  enterGate: zeroAddress,
  liquidatorGate: zeroAddress
} as const
const lensMarketId = MarketUtils.toId(new MarketParams(lensParams))

const lensRead = (continuousFee: number) =>
  encodeAbiParameters(lensAnswer, [
    [
      {
        market: lensParams,
        state: {
          totalUnits: 0n,
          lossFactor: 0n,
          withdrawable: 0n,
          continuousFeeCredit: 0n,
          settlementFeeCbp0: 0,
          settlementFeeCbp1: 0,
          settlementFeeCbp2: 0,
          settlementFeeCbp3: 0,
          settlementFeeCbp4: 0,
          settlementFeeCbp5: 0,
          settlementFeeCbp6: 0,
          continuousFee,
          tickSpacing: 1
        },
        position: {
          credit: 0n,
          pendingFee: 0n,
          lastLossFactor: 0n,
          lastAccrual: 1_000n,
          debt: 0n,
          collateralBitmap: 0n
        },
        collateral: [0n]
      }
    ],
    []
  ])

describe('the production world reads', () => {
  test('read each chain value at the block they are pinned to by hash', async () => {
    const blocks = node()
    const reads = createWorldReads(config, createReadClients(config).chain)

    expect(await reads.readCash(blockOf(HELD))).toEqual({ cashBalance: 42n, allowance: 42n })
    expect(blocks).toEqual([
      { blockHash: HELD, requireCanonical: true },
      { blockHash: HELD, requireCanonical: true }
    ])
  })

  test('fail every chain read at a block the node no longer holds, never reading by number', async () => {
    const blocks = node()
    const reads = createWorldReads(config, createReadClients(config).chain)
    const block = blockOf(REORGED)

    await expect(reads.readCash(block)).rejects.toThrow()
    await expect(reads.readConsumed([group], block)).rejects.toThrow()
    await expect(reads.readMarket(marketId, block)).rejects.toThrow()
    const positions = await reads
      .readPositions([marketId], block, block.timestamp)
      .catch((error: unknown) => [{ status: 'rejected' as const, reason: error }])
    expect(positions.map(position => position.status)).toEqual(['rejected'])
    expect(blocks.length).toBeGreaterThanOrEqual(5)
    for (const pinned of blocks)
      expect(pinned).toEqual({ blockHash: REORGED, requireCanonical: true })
  })

  test('refuse an encoded continuous fee Midnight cannot hold, for the market and its position', async () => {
    const answer = lensRead(Number(MAX_CONTINUOUS_FEE) + 1)
    const client = createClient({
      chain: base,
      transport: custom({ request: async () => answer })
    }) as unknown as ReadClient
    const reads = createWorldReads(config, client)
    const block = blockOf(HELD)
    const refused = expect.objectContaining({
      name: 'LadderAdapterError',
      operation: 'market-continuous-fee'
    })

    await expect(reads.readMarket(lensMarketId, block)).rejects.toThrow(refused)
    expect(await reads.readPositions([lensMarketId], block, block.timestamp)).toEqual([
      { status: 'rejected', reason: refused }
    ])
  })
})
