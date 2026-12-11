import type { LogLayerTransport, LogLayerTransportParams } from 'loglayer';

import { BetterStackTransport } from '@loglayer/transport-betterstack';
import { HttpTransportError, LogSizeError, RateLimitError } from '@loglayer/transport-http';
import { BlankTransport, LogLayer } from 'loglayer';

import { rpcFailureCode } from './rpc-failure';
import { classifyShippingConfig } from './shipping-config';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type Logger = Record<LogLevel, (event: string, fields?: Record<string, unknown>) => void>;

/**
 * What {@link createLogger} returns: the event-shaped facade, plus the underlying `LogLayer` for the
 * one consumer that needs it — viem-dlc's `withLogging`, which emits its own wide events through a
 * logger you hand it rather than through our `(event, fields)` shape. The layer logs an error as its
 * {@link rpcFailureCode} under `code`, never the error's fields or text.
 *
 * Test doubles can stay plain {@link Logger}; only a caller reaching for `layer` needs this.
 */
export type BotLogger = Logger & { readonly layer: LogLayer };

/** How long a line waits to ship with others; it sets how far a live view trails the bot. */
const BATCH_SEND_TIMEOUT_MS = 1_000;

const LEVEL_RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Fields bound once and stamped onto every line — the wide-log context (e.g. bot, chainId). */
export type LogContext = Record<string, unknown>;

export type CreateLoggerOptions = {
  /** Persistent fields stamped onto every line (see {@link LogContext}). */
  context?: LogContext;
  /** Env source for the BetterStack opt-in vars; defaults to `process.env`. Injectable for tests. */
  env?: Record<string, string | undefined>;
};

// Both stderr and Better Stack JSON serialization reject raw bigints.
function toJsonSafe(fields: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(fields, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)),
  ) as Record<string, unknown>;
}

/**
 * `07-21 16:42:35` — UTC, stamped onto every stderr line so local runs and log viewers show a
 * scan-friendly event time.
 * Year deliberately omitted for line width; the shipped BetterStack record keeps its own full `dt`.
 */
function formatTime(date: Date) {
  const iso = date.toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 19)}`;
}

/** The live log's lines: only `tools/realtime-app` reads them, and from Better Stack. */
const LIVE_PREFIX = 'live.';

// Send all levels to stderr in the existing JSON envelope. Keep stdout for program output;
// the built-in console transport would reshape the event.
function stderrTransport(): LogLayerTransport {
  return new BlankTransport({
    id: 'stderr',
    shipToLogger: ({ logLevel, messages, data }: LogLayerTransportParams) => {
      const event = messages.map((part) => String(part)).join(' ');
      if (!event.startsWith(LIVE_PREFIX))
        console.error(
          JSON.stringify({ level: logLevel, time: formatTime(new Date()), event, ...data }),
        );
      return messages;
    },
  });
}

const logshipFailure = (error: unknown) => {
  if (error instanceof HttpTransportError) return { code: 'http_error', http_status: error.status };
  if (error instanceof RateLimitError) return { code: 'rate_limited' };
  if (error instanceof LogSizeError) return { code: 'oversize' };
  return { code: error instanceof TypeError ? 'request_failed' : 'unknown' };
};

// Shipping requires both opt-in variables. With only one set, log the missing name but
// don't ship or stop the bot. Write transport errors directly to stderr to avoid recursion.
// Batches may be dropped after retries or on exit; shipping stays off the tick path.
function betterStackTransport(
  env: Record<string, string | undefined>,
): BetterStackTransport | null {
  const sourceToken = env.BETTERSTACK_SOURCE_TOKEN?.trim();
  const host = env.BETTERSTACK_INGESTING_HOST?.trim();
  const config = classifyShippingConfig(env);
  if (config.state === 'disabled') return null;
  if (config.state === 'misconfigured') {
    console.error(
      JSON.stringify({
        level: 'error',
        time: formatTime(new Date()),
        event: 'logship.misconfigured',
        detail: `partial BetterStack config: ${config.missing} is unset — shipping nothing`,
      }),
    );
    return null;
  }
  if (!sourceToken || !host) return null;
  const url = /^https?:\/\//.test(host) ? host : `https://${host}`;
  return new BetterStackTransport({
    sourceToken,
    url,
    batchSendTimeout: BATCH_SEND_TIMEOUT_MS,
    onError: (error) => {
      console.error(
        JSON.stringify({
          level: 'error',
          time: formatTime(new Date()),
          event: 'logship.error',
          ...logshipFailure(error),
        }),
      );
    },
  });
}

/**
 * JSON-line structured logger. Each operator event emits a single
 * `{ level, time, event, ...context, ...fields }` line to stderr (`time` is `MM-DD HH:MM:SS` UTC).
 * Lines below `minLevel` are dropped before they reach any sink. When both `BETTERSTACK_SOURCE_TOKEN`
 * and `BETTERSTACK_INGESTING_HOST` are set, every line is ALSO shipped to BetterStack in-process
 * (best-effort, off the critical path); unset ⇒ no transport, no network. A live log's `live.*` line
 * goes to BetterStack only, so nowhere when shipping is off. Bind wide-log context (e.g.
 * `{ bot, chainId }`) via `options.context` so every line carries it.
 */
export function createLogger(
  minLevel: LogLevel = 'info',
  options: CreateLoggerOptions = {},
): BotLogger {
  const threshold = LEVEL_RANK[minLevel];
  const env = options.env ?? process.env;

  const betterStack = betterStackTransport(env);
  const transports: LogLayerTransport[] = betterStack
    ? [stderrTransport(), betterStack]
    : [stderrTransport()];

  const layer = new LogLayer({
    transport: transports,
    errorFieldName: 'code',
    errorSerializer: rpcFailureCode,
    // viem-dlc's failover records each failed branch's error name and message, which carry the
    // endpoint's URL and its response.
    plugins: [
      {
        onContextCalled: (context) =>
          Object.fromEntries(
            Object.entries(context).filter(([key]) => !key.endsWith('.branch_errors')),
          ),
      },
    ],
  });
  // The facade below enforces `minLevel` itself, but viem-dlc is handed the raw layer and calls
  // `.info()` on it directly — so the threshold has to live on the layer too, or wide events would
  // ignore LOG_LEVEL entirely.
  layer.setLevel(minLevel);
  if (options.context) layer.withContext(toJsonSafe(options.context));

  const emit =
    (level: LogLevel) =>
    (event: string, fields: Record<string, unknown> = {}) => {
      if (LEVEL_RANK[level] < threshold) return;
      layer.withMetadata(toJsonSafe(fields))[level](event);
    };

  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    layer,
  };
}
