import type { ChildProcess } from 'node:child_process';
import type { Address, Hex } from 'viem';

import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  ChainMismatchError,
  concat,
  createPublicClient,
  createTestClient,
  formatGwei,
  getAddress,
  http,
  parseEther,
  publicActions,
  zeroHash,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base, foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CrossedBooksResolver, Executor } from '../dist/index.js';
import { preflightDeploy } from '../scripts/deploy-preflight';

// See docs/CONVENTIONS.md#anvil-ports.
const PORT = 8555;
const RPC = `http://127.0.0.1:${PORT}`;
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const MIDNIGHT = '0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A';

const EXECUTOR = { script: 'deploy-executor.ts', singleton: Executor.with() };
const RESOLVER = {
  script: 'deploy-crossed-books-resolver.ts',
  singleton: CrossedBooksResolver.with(MIDNIGHT),
};
const SCRIPTS = [EXECUTOR, RESOLVER];
type Singleton = (typeof SCRIPTS)[number]['singleton'];

const hasAnvil = spawnSync('anvil', ['--version']).status === 0;
const client = createTestClient({ chain: base, mode: 'anvil', transport: http(RPC) }).extend(
  publicActions,
);

const freshDeployer = () => {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
};

const priceOf = async (account: Address, { factory, factoryData }: Singleton) => {
  const [gas, { maxFeePerGas, maxPriorityFeePerGas }] = await Promise.all([
    client.estimateGas({ account, to: factory, data: factoryData }),
    client.estimateFeesPerGas(),
  ]);
  return { gas, maxFeePerGas, maxPriorityFeePerGas, cost: gas * maxFeePerGas };
};

const run = (script: string, key: Hex) =>
  spawnSync(process.execPath, ['--import', 'tsx', `scripts/${script}`], {
    cwd: PACKAGE_DIR,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, RPC_URL: RPC, DEPLOYER_PRIVATE_KEY: key, MIDNIGHT_ADDRESS: MIDNIGHT },
  });

describe.skipIf(!hasAnvil)('deploy scripts against a local chain', { timeout: 60_000 }, () => {
  let anvil: ChildProcess | undefined;

  beforeAll(async () => {
    // Base's chain id, which the resolver script targets, without the OP Stack L1 fee the preflight leaves out.
    anvil = spawn(
      'anvil',
      ['--port', String(PORT), '--chain-id', String(base.id), '--network', 'ethereum'],
      { stdio: 'ignore' },
    );
    const deadline = Date.now() + 20_000;
    const ready = () =>
      client.getChainId().then(
        () => true,
        () => false,
      );
    while (!(await ready())) {
      if (Date.now() > deadline) throw new Error('timed out waiting for anvil');
      await sleep(50);
    }
  }, 30_000);

  afterAll(() => {
    anvil?.kill('SIGKILL');
  });

  it.each(SCRIPTS)(
    '$script refuses a deployer one wei short, naming the shortfall, before broadcasting',
    async ({ script, singleton }) => {
      const { key, address } = freshDeployer();
      const { gas, maxFeePerGas, cost } = await priceOf(address, singleton);
      await client.setBalance({ address, value: cost - 1n });

      const { status, stderr } = run(script, key);

      expect(status).toBe(1);
      expect(stderr).toContain(
        `Deployer ${address} holds ${cost - 1n} wei, needs at least ${cost} wei (${gas} gas at ${formatGwei(maxFeePerGas)} gwei) on chain ${base.id}`,
      );
      expect(stderr).not.toContain(RPC);
      expect(await client.getTransactionCount({ address, blockTag: 'pending' })).toBe(0);
      expect(await client.getCode({ address: singleton.address })).toBeUndefined();
    },
  );

  it('deploys the Executor from a deployer holding exactly the checked cost, at the checked price', async () => {
    const { script, singleton } = EXECUTOR;
    const { key, address } = freshDeployer();
    const { gas, maxFeePerGas, maxPriorityFeePerGas, cost } = await priceOf(address, singleton);
    await client.setBalance({ address, value: cost });

    const { status, stderr } = run(script, key);

    expect(stderr).toBe('');
    expect(status).toBe(0);
    const { transactions } = await client.getBlock({ includeTransactions: true });
    expect(
      transactions.map((tx) => [
        getAddress(tx.from),
        tx.gas,
        tx.maxFeePerGas,
        tx.maxPriorityFeePerGas,
      ]),
    ).toEqual([[address, gas, maxFeePerGas, maxPriorityFeePerGas]]);
    expect(await client.getCode({ address: singleton.address })).toMatch(/^0x[\da-f]{2,}$/);
  });

  it('refuses a funded deployer when the RPC serves another chain than the client targets', async () => {
    const { address } = freshDeployer();
    await client.setBalance({ address, value: parseEther('1') });
    const { factory, factoryData } = RESOLVER.singleton;
    const elsewhere = createPublicClient({ chain: foundry, transport: http(RPC) });

    await expect(
      preflightDeploy(elsewhere, { account: address, to: factory, data: factoryData }),
    ).rejects.toThrow(ChainMismatchError);
  });

  it('reports a failed read without the RPC URL or its reply', async () => {
    const { address } = freshDeployer();
    const credentialed = createPublicClient({ chain: base, transport: http(`${RPC}/?key=secret`) });
    const reverting = concat([zeroHash, '0xfe']);

    await expect(
      preflightDeploy(credentialed, {
        account: address,
        to: EXECUTOR.singleton.factory,
        data: reverting,
      }),
    ).rejects.toHaveProperty(
      'message',
      `Could not price the deploy from ${address}: the deploy reverts or an RPC read failed`,
    );
  });
});
