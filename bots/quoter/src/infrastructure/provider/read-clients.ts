import type { RpcEndpoints } from '@repo/kit';

import { createDeploylessClient, isRpcEndpointEqual } from '@repo/kit';
import { publicActions } from 'viem';

import type { ConfigService } from '../../config/config.service';

import { type SupportedChainId, supportedChain } from '../../config/supported-chains.utils';

const createReadClient = (chainId: SupportedChainId, endpoints: RpcEndpoints, timeoutMs: number) =>
  createDeploylessClient({ chain: supportedChain(chainId), endpoints, timeoutMs }).extend(
    publicActions,
  );

const isEndpointStackEqual = (left: RpcEndpoints, right: RpcEndpoints) =>
  left.length === right.length &&
  left.every((endpoint, index) => {
    const other = right[index];
    return other !== undefined && isRpcEndpointEqual(endpoint, other);
  });

/** A read client over kit's deployless transport, with viem's public actions. */
export type ReadClient = ReturnType<typeof createReadClient>;

/**
 * The read clients one process shares: every chain read, the kernel's included, goes through
 * `chain`, and the Blue reference reads through `reference`, the same client unless
 * `REFERENCE_RPC_URL` names another endpoint.
 */
export type ReadClients = Readonly<{ chain: ReadClient; reference: ReadClient }>;

/**
 * Builds the process's read clients from validated config.
 * @param config - The chain, RPC URLs, and the per-request timeout.
 * @returns The shared clients; no request is made until one is used.
 */
export const createReadClients = (
  config: Pick<ConfigService, 'chainId' | 'endpoints' | 'referenceEndpoints' | 'requestTimeoutMs'>,
): ReadClients => {
  const read = (endpoints: RpcEndpoints) =>
    createReadClient(config.chainId, endpoints, config.requestTimeoutMs);
  const chain = read(config.endpoints);
  const { referenceEndpoints } = config;
  return {
    chain,
    reference:
      referenceEndpoints === undefined || isEndpointStackEqual(referenceEndpoints, config.endpoints)
        ? chain
        : read(referenceEndpoints),
  };
};
