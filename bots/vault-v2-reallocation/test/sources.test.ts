import { leaves, LEAK_URL, poisoned, recordLogs, SECRET } from '@repo/kit/testing';
import { getAddress, HttpRequestError } from 'viem';
import { describe, expect, it } from 'vitest';

import { InvalidVaultError } from '../src/errors';
import { readWorld } from '../src/sources';
import { VAULT } from './helpers';

const OTHER = getAddress('0x0000000000000000000000000000000000000003');
const HEAD = { number: 1, hash: `0x${'ab'.repeat(32)}` };

describe('readWorld', () => {
  it('fails a read that throws with its code alone', async () => {
    const { lines, logger } = recordLogs();

    const write = await readWorld(
      {
        vaults: [VAULT],
        fetchVaults: async () => {
          throw poisoned(new HttpRequestError({ url: LEAK_URL, details: `refused ${SECRET}` }));
        },
      },
      logger,
    )(HEAD);

    expect(write.coverage === 'failed' && write.reason).toBe('rpc_failed');
    expect(JSON.stringify([write, lines])).not.toContain(SECRET);
    expect(JSON.stringify([write, lines])).not.toContain('rpc.example');
  });

  it('logs each failed row by its code alone', async () => {
    const { lines, logger } = recordLogs();

    await readWorld(
      {
        vaults: [VAULT, OTHER],
        fetchVaults: async () =>
          new Map([
            [
              VAULT.toLowerCase(),
              { error: poisoned(new InvalidVaultError(`two adapters ${SECRET}`)) },
            ],
            [OTHER.toLowerCase(), { error: poisoned(new Error(`refused ${SECRET}`)) }],
          ]),
      },
      logger,
    )(HEAD);

    const errors = lines.filter(({ level }) => level === 'error').map((line) => leaves(line));
    expect(errors.filter((values) => values.includes(VAULT))).toEqual([
      expect.arrayContaining(['invalid_vault']),
    ]);
    expect(errors.filter((values) => !values.includes(VAULT))).toEqual([
      expect.arrayContaining([OTHER, 'lens_row_failed']),
    ]);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(JSON.stringify(lines)).not.toContain('rpc.example');
  });
});
