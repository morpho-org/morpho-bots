import { base, rpcEndpoint, rpcEndpoints } from '@repo/kit';
import { describe, expect, test } from 'vitest';

import { createReadClients } from '../../../src/infrastructure/provider/read-clients';

const rpcUrl = 'https://rpc.example/';
const requestTimeoutMs = 10_000;

describe('createReadClients', () => {
  test.each([undefined, rpcUrl])(
    'shares one client for chain and reference reads when the reference RPC is %s',
    (referenceRpcUrl) => {
      const clients = createReadClients({
        chainId: 8453,
        endpoints: rpcEndpoints(base, rpcUrl),
        referenceEndpoints:
          referenceRpcUrl === undefined ? undefined : [rpcEndpoint(base, referenceRpcUrl)],
        requestTimeoutMs,
      });

      expect(clients.reference).toBe(clients.chain);
      expect(clients.chain.transport.key).toBe('viem-dlc-deployless');
      expect(clients.chain.chain?.id).toBe(8453);
    },
  );

  test('gives a distinct reference RPC its own client of the same kind', () => {
    const clients = createReadClients({
      chainId: 8453,
      endpoints: rpcEndpoints(base, rpcUrl),
      referenceEndpoints: [rpcEndpoint(base, 'https://archive.example/')],
      requestTimeoutMs,
    });

    expect(clients.reference).not.toBe(clients.chain);
    expect(clients.reference.transport.key).toBe('viem-dlc-deployless');
  });

  test('keeps distinct auth identities on the same URL separate', () => {
    const clients = createReadClients({
      chainId: 8453,
      endpoints: [
        rpcEndpoint(base, rpcUrl, {
          request: { headers: { authorization: 'primary' } },
        }),
      ],
      referenceEndpoints: [
        rpcEndpoint(base, rpcUrl, {
          request: { headers: { authorization: 'reference' } },
        }),
      ],
      requestTimeoutMs,
    });

    expect(clients.reference).not.toBe(clients.chain);
  });

  test('keeps an explicit reference fallback even when its primary equals the chain endpoint', () => {
    const clients = createReadClients({
      chainId: 8453,
      endpoints: rpcEndpoints(base, rpcUrl),
      referenceEndpoints: [
        rpcEndpoint(base, rpcUrl),
        rpcEndpoint(base, 'https://archive.example/', { position: 'fallback' }),
      ],
      requestTimeoutMs,
    });

    expect(clients.reference).not.toBe(clients.chain);
  });

  test('shares the client when both ordered endpoint stacks are identical', () => {
    const endpoints = [
      rpcEndpoint(base, rpcUrl),
      rpcEndpoint(base, 'https://archive.example/', { position: 'fallback' }),
    ] as const;
    const clients = createReadClients({
      chainId: 8453,
      endpoints,
      referenceEndpoints: endpoints,
      requestTimeoutMs,
    });

    expect(clients.reference).toBe(clients.chain);
  });
});
