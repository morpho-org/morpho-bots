import type { Chain } from 'viem'

import { chainConfig, ethereumFacts } from '@morpho-org/viem-dlc/chains'
import { defineChain } from 'viem'

/**
 * Attaches the `viemDlc` facts viem-dlc needs about a chain: the frame an `eth_call` that leaves
 * `gas` unspecified runs in, what the node does with a `gas` above the cap, and the largest initcode
 * it accepts. Without them `deployless(...)` throws when the client is built.
 *
 * Every chain this repo runs on takes `ethereumFacts`, including Robinhood, an Arbitrum Orbit
 * chain. A chain whose `eth_call` behaves differently — Monad is upstream's worked example — needs
 * its own facts, not this helper.
 */
export function withDlcFacts<const chain extends Chain>(chain: chain) {
  return defineChain({ ...chain, ...chainConfig, viemDlc: ethereumFacts })
}
