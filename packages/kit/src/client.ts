import type { BatchLensTransportType } from '@repo/utils';
import type { Address, Chain, Client, Transport } from 'viem';

import { chainFacts } from '@morpho-org/viem-dlc/chains';
import { createPublicClient } from 'viem';
import { getCode } from 'viem/actions';

import type { RpcEndpoints } from './rpc-endpoint';

import { ContractNotDeployedError, InvalidBatchSizeError } from './errors';
import { assertRpcEndpointsChain } from './rpc-endpoint';
import { createDeploylessTransport } from './transport';

/**
 * Caps the bytes of one chunk's `eth_call` data, below whatever the provider itself accepts. Only
 * set it when an endpoint rejects large requests; the chain's initcode limit and the frame's gas
 * already bound a chunk.
 *
 * Fails loud on anything it cannot read exactly: `parseInt` would take `100kb` as 100 and quietly
 * chunk every lens read to 100 bytes, and a value past 2^53 would lose precision rather than being
 * rejected.
 */
function maxBatchSize(env: Record<string, string | undefined>): number | undefined {
  const raw = env.MAX_DEPLOYLESS_BATCH_SIZE?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidBatchSizeError();
  }
  return value;
}

/**
 * Builds the read-only viem client a bot's lens and simulate paths share: one `deployless` transport
 * per endpoint behind viem-dlc `failover`, so each provider states its own `eth_call` gas cap.
 * Plain reads carry no `policy` sentinel and pass straight through. The chain must already carry
 * viem-dlc facts; this boundary refuses one that does not.
 */
export function createDeploylessClient(options: {
  chain: Chain;
  endpoints: RpcEndpoints;
  timeoutMs?: number | undefined;
  env?: Record<string, string | undefined>;
}): Client<Transport<BatchLensTransportType>> {
  const { chain, endpoints } = options;
  if (chainFacts(chain) === undefined) {
    throw new Error(`RPC chain ${chain.id} is missing viem-dlc chain facts`);
  }
  assertRpcEndpointsChain(chain, endpoints);
  return createPublicClient({
    chain,
    transport: createDeploylessTransport(endpoints, {
      timeoutMs: options.timeoutMs,
      batchSize: maxBatchSize(options.env ?? process.env),
    }),
  });
}

/**
 * Fatal startup liveness gate: throws unless `address` holds non-empty bytecode on this chain. This
 * proves the address is *something* onchain (catching a typo or a not-yet-deployed address) — it
 * is NOT an identity check: a 7702-delegated EOA or a proxy also returns non-empty code. Confirming
 * it is the expected contract is the operator's responsibility.
 */
export async function assertContractDeployed(
  client: Client,
  address: Address,
  { label, hint }: { label: string; hint?: string },
): Promise<void> {
  const code = await getCode(client, { address });
  // viem's getCode maps '0x' → undefined; the explicit '0x' check is belt-and-suspenders against a
  // non-standard transport that returns the bare empty value.
  if (code === undefined || code === '0x') {
    throw new ContractNotDeployedError(label, address, hint);
  }
}
