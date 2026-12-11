# RPC source configuration

Bots accept either explicit URLs or named providers. Both modes bind every endpoint to `CHAIN_ID`
(quoter uses `chain.id`) before any client is built. A process rejects configuration that combines
the modes.

## URL-compatible mode

Set `RPC_URL` and, where supported, `RPC_URL_FALLBACK`. This remains the default for production,
forks, local nodes, and custom providers. Quoter also accepts a distinct `REFERENCE_RPC_URL` for
archive reads. Its URL-compatible mode intentionally ignores `RPC_URL_FALLBACK`; ordered
`RPC_PROVIDERS` is the only way to give quoter a current-state fallback.

## Named-provider mode

Remove the URL variables and set an ordered provider list:

| Variable                  | Meaning                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| `RPC_PROVIDERS`           | Ordered, comma-separated `alchemy` and `erpc` sources.                                     |
| `ALCHEMY_API_KEY`         | Alchemy API key. Sent in an `Authorization: Bearer` header, never in the URL.              |
| `ERPC_BASE_URL`           | Explicit eRPC deployment base URL. There is no default.                                    |
| `ERPC_POOL`               | `cache`, `realtime`, or `experimental` pool for the main endpoint stack.                   |
| `ERPC_SECRET`             | eRPC client key. Sent in an `X-ERPC-Secret-Token` header, never in the URL.                |
| `REFERENCE_RPC_PROVIDERS` | Quoter-only ordered named sources for archive reference reads.                             |
| `REFERENCE_ERPC_POOL`     | Quoter-only eRPC pool for reference reads. Required when its reference list includes eRPC. |

Bundled single-chain Compose services use these names directly. Multi-chain Compose files suffix
every URL and named-source input with the chain ID, such as `RPC_PROVIDERS_8453` and
`ALCHEMY_API_KEY_8453`, then map it to the unsuffixed name inside that chain's container.

Alchemy is available for the bot chains below. The source factory owns the host mapping; config
cannot replace it.

| Chain     | ID   | Alchemy host                      |
| --------- | ---- | --------------------------------- |
| Ethereum  | 1    | `eth-mainnet.g.alchemy.com`       |
| Base      | 8453 | `base-mainnet.g.alchemy.com`      |
| Robinhood | 4663 | `robinhood-mainnet.g.alchemy.com` |

An eRPC URL is built as `<base>/<pool>/evm/<chain-id>`. The base URL must use HTTPS and contain no
credentials, query, or fragment. A named eRPC source is read-only: it can be a read fallback or a
quoter reference source, but it cannot be the primary endpoint for transaction relay. The pool name
identifies routing and authentication; it does not prove an archive guarantee, relay support, or a
measured gas cap.

For example, a relay-capable Alchemy primary with an eRPC read fallback uses:

```text
RPC_PROVIDERS=alchemy,erpc
ALCHEMY_API_KEY=<from-secret-store>
ERPC_BASE_URL=https://bots-rpc.example
ERPC_POOL=realtime
ERPC_SECRET=<from-secret-store>
```

Quoter can keep that current-state stack and configure separate archive reads:

```text
REFERENCE_RPC_PROVIDERS=erpc
REFERENCE_ERPC_POOL=cache
```

The reference stack reuses `ERPC_BASE_URL` and `ERPC_SECRET`. Omitting both reference variables
keeps quoter's existing behavior: it shares the current-state client. A reference URL equal to the
primary URL also shares that client only when its authentication and fallback list are identical.

To roll back, restore the original RPC URL settings and remove the named-provider settings before restarting the bot.
