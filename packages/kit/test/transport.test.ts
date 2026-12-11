import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Transport } from 'viem';

import { createServer } from 'node:http';
import { createPublicClient } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { base } from '../src/chains';
import { rpcEndpoint } from '../src/rpc-endpoint';

const calls = vi.hoisted(() => [] as Array<string | { deploylessGasLimit: number | undefined }>);

vi.mock('@morpho-org/viem-dlc/transports', () => ({
  rateLimiter: (transport: Transport) => {
    calls.push('rate');
    return transport;
  },
  deployless: (transport: Transport, options: { gasLimit?: number }) => {
    calls.push({ deploylessGasLimit: options.gasLimit });
    return transport;
  },
  failover: (transports: readonly Transport[]) => {
    calls.push('failover');
    return transports[0];
  },
}));

const { createDeploylessTransport, createHttpTransport, createSendTransport } =
  await import('../src/transport');

const endpoints = [
  rpcEndpoint(base, 'https://base.g.alchemy.com/v2/key'),
  rpcEndpoint(base, 'https://custom.example'),
] as const;

type Seen = Readonly<{ headers: IncomingHttpHeaders }>;
const servers: ReturnType<typeof createServer>[] = [];

const serve = async (handle: (request: IncomingMessage, response: ServerResponse) => void) => {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ headers: request.headers });
    handle(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
};

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('RPC role transports', () => {
  it('rate-limits and wraps every lens branch before failover', () => {
    calls.length = 0;
    createDeploylessTransport(endpoints);
    expect(calls).toEqual([
      'rate',
      { deploylessGasLimit: 550_000_000 },
      'rate',
      { deploylessGasLimit: undefined },
      'failover',
    ]);
  });

  it('builds plain failover without lens wrappers', () => {
    calls.length = 0;
    createHttpTransport(endpoints);
    expect(calls).toEqual(['failover']);
  });

  it('selects only the original primary for sends', () => {
    calls.length = 0;
    createSendTransport(endpoints);
    expect(calls).toEqual([]);
  });

  it('never forwards RPC authentication across an origin redirect', async () => {
    const secret = 'rpc-secret';
    const destination = await serve((_, response) =>
      response.end('{"jsonrpc":"2.0","id":1,"result":"0x2105"}'),
    );
    const source = await serve((_, response) => {
      response.statusCode = 307;
      response.setHeader('location', destination.url);
      response.end();
    });
    const client = createPublicClient({
      chain: base,
      transport: createHttpTransport([
        rpcEndpoint(base, source.url, { request: { headers: { 'X-Test-Secret': secret } } }),
      ]),
    });

    await expect(client.getChainId()).rejects.toThrow();
    expect(source.seen.length).toBeGreaterThan(0);
    expect(source.seen.every(({ headers }) => headers['x-test-secret'] === secret)).toBe(true);
    expect(destination.seen).toStrictEqual([]);
  });
});
