import { LEAK_URL, poisoned, recordLogs, SECRET } from '@repo/kit/testing';
import { HttpRequestError } from 'viem';
import { describe, expect, it } from 'vitest';

import { readWorld } from '../src/sources';
import { VAULT } from './strategies/helpers';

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
    )({ number: 1, hash: `0x${'ab'.repeat(32)}` });

    expect(write.coverage === 'failed' && write.reason).toBe('rpc_failed');
    expect(JSON.stringify([write, lines])).not.toContain(SECRET);
    expect(JSON.stringify([write, lines])).not.toContain('rpc.example');
  });
});
