import { leaves, LEAK_URL, recordLogs, SECRET } from '@repo/kit/testing';
import { describe, expect, it } from 'vitest';

import { createReallocationPreparer } from '../src/prepare';
import { makeMarket, makeVaultData, VAULT } from './helpers';

describe('createReallocationPreparer', () => {
  it.each([
    {
      name: 'logs a reverted simulation without its reason',
      dryRun: false,
      level: 'warn',
      reason: 'reverted',
    },
    {
      name: 'reports the simulated vault in a dry run',
      dryRun: true,
      level: 'info',
      reason: 'dry_run',
    },
  ])('$name', async ({ dryRun, level, reason }) => {
    const { lines, logger } = recordLogs();
    const market = makeMarket({ utilization: 0n, vaultAssets: 1n });

    let beforeSimulation = 0;
    const outcome = await createReallocationPreparer({
      encode: () => '0x01',
      simulate: async () => {
        beforeSimulation = lines.length;
        return dryRun ? { status: 'ok' } : { status: 'revert', reason: `${LEAK_URL} ${SECRET}` };
      },
      dryRun,
      logger,
    })({
      id: 'request',
      key: VAULT,
      task: 'reallocate',
      seq: 0,
      version: 'v',
      input: {
        reading: { ...makeVaultData([market]), block: 1 },
        reallocation: {
          deallocations: [],
          allocations: [{ marketId: market.id, marketParams: market.params, assets: 1n }],
        },
      },
    });

    expect(outcome).toStrictEqual({ ok: false, reason, backoff: false });
    const logged = JSON.stringify(lines, (_key, value: unknown) =>
      typeof value === 'bigint' ? `${value}` : value,
    );
    const reported = lines.slice(beforeSimulation).filter((line) => line.level === level);
    expect(reported).toHaveLength(1);
    expect(leaves(reported)).toContain(VAULT);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain('rpc.example');
  });
});
