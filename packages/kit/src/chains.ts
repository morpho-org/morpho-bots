import type { Chain } from 'viem';

import { chainConfig, ethereumFacts } from '@morpho-org/viem-dlc/chains';
import { defineChain } from 'viem';
import { base as viemBase, mainnet as viemEthereum, robinhood as viemRobinhood } from 'viem/chains';

const rpcChain = <const chain extends Chain>(chain: chain, blockTime: number) =>
  defineChain({ ...chain, ...chainConfig, blockTime, viemDlc: ethereumFacts });

export const ethereum = rpcChain(viemEthereum, 12_000);
export const base = rpcChain(viemBase, 200);
export const robinhood = rpcChain(viemRobinhood, 100);

export type RpcChain = typeof ethereum | typeof base | typeof robinhood;
