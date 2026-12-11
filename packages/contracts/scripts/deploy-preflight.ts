import type { Address, Client, Hex } from 'viem';

import { assertCurrentChain, formatGwei } from 'viem';
import {
  estimateFeesPerGas,
  estimateGas,
  getBalance,
  getChainId,
  getTransactionCount,
} from 'viem/actions';

type Shortfall = {
  account: Address;
  balance: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
  chainId: number;
};

/** A read behind the deploy's price failed; the message never carries the RPC's URL or reply. */
class UnpricedDeployError extends Error {
  constructor(account: Address) {
    super(`Could not price the deploy from ${account}: the deploy reverts or an RPC read failed`);
    this.name = 'UnpricedDeployError';
  }
}

/** The deployer cannot cover the deploy's gas limit at its fee cap, so nothing was broadcast. */
class UnderfundedDeployerError extends Error {
  constructor({ account, balance, gas, maxFeePerGas, chainId }: Shortfall) {
    super(
      `Deployer ${account} holds ${balance} wei, needs at least ${gas * maxFeePerGas} wei (${gas} gas at ${formatGwei(maxFeePerGas)} gwei) on chain ${chainId}`,
    );
    this.name = 'UnderfundedDeployerError';
  }
}

/**
 * Prices the deploy at its gas limit and fee cap, and throws before anything is broadcast when the RPC
 * serves another chain than the client's or the deployer holds less. The returned transaction is fully
 * specified, so sent as is it carries the gas and fees that were checked. Gas is estimated without a
 * fee cap: with one, an underfunded estimate fails as a bare revert on chains such as Arbitrum Orbit.
 * On OP Stack chains the L1 data fee comes on top, so there the check is a lower bound.
 */
export const preflightDeploy = async (
  client: Client,
  { account, to, data }: { account: Address; to: Address; data: Hex },
) => {
  const [gas, { maxFeePerGas, maxPriorityFeePerGas }, balance, nonce, chainId] = await Promise.all([
    estimateGas(client, { account, to, data }),
    estimateFeesPerGas(client),
    getBalance(client, { address: account }),
    getTransactionCount(client, { address: account, blockTag: 'pending' }),
    getChainId(client),
  ]).catch(() => {
    throw new UnpricedDeployError(account);
  });
  assertCurrentChain({ chain: client.chain, currentChainId: chainId });
  if (balance < gas * maxFeePerGas)
    throw new UnderfundedDeployerError({ account, balance, gas, maxFeePerGas, chainId });
  return { to, data, gas, maxFeePerGas, maxPriorityFeePerGas, nonce, chainId };
};
