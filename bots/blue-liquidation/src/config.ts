import type { KernelSettings, LogLevel } from '@repo/kit'
import type { Venue } from '@repo/swaps'
import type { Address, Chain, Hex } from 'viem'

import { Executor } from '@repo/contracts'
import { blocksFor, parseKernelSettings } from '@repo/kit'
import { RIALTO_ROUTER } from '@repo/swaps'
import { tryCatch } from '@repo/utils'
import { defineChain, getAddress, isAddress, isHex } from 'viem'
import { base } from 'viem/chains'

import { InvalidConfigError } from './errors'

// Enabled venues are inferred from which venue API keys are present in env. The venue quoting
// adapters + the venue selector live in `@repo/swaps`.
const ZEROX_API_KEY_ENV = 'ZEROX_API_KEY'
const ONEINCH_API_KEY_ENV = 'ONEINCH_API_KEY'
const LIFI_API_KEY_ENV = 'LIFI_API_KEY'
const RIALTO_API_KEY_ENV = 'RIALTO_API_KEY'

// Robinhood isn't in `viem/chains`. Its default RPC is the public endpoint for chain metadata;
// bot reads always use the operator's `RPC_URL`.
const robinhood = defineChain({
  id: 4663,
  name: 'Robinhood',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.mainnet.chain.robinhood.com'] } },
  blockTime: 100,
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } }
})

export type ChainConfig = {
  chain: Chain
  morpho: Address
  /** How long a world read authorizes acts: above this chain's slowest healthy read cadence. */
  worldValidMs: number
}

/** Twice the longest gap between landed world reads on Base or Robinhood in a day of production. */
const WORLD_VALID_MS = 30_000

// The Morpho Blue singleton differs by chain. The soltag lens also needs its baked-in
// CREATE2 factory deployed there. Startup verifies the Morpho and Executor addresses.
const CHAIN_MAP: Record<number, ChainConfig> = {
  [base.id]: {
    chain: base,
    morpho: getAddress('0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb'),
    worldValidMs: WORLD_VALID_MS
  },
  [robinhood.id]: {
    chain: robinhood,
    morpho: getAddress('0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010'),
    worldValidMs: WORLD_VALID_MS
  }
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const
const PRIVATE_KEY_HEX_LENGTH = 66 // '0x' + 32 bytes

// The Morpho partner API; it requires a key (`MORPHO_API_KEY`), which Morpho issues on request. The
// health-factor cutoff is intentionally tight — the lens re-checks everything onchain, so it only
// tunes coverage/volume.
const DEFAULT_CANDIDATES_API_URL =
  'https://private.api.morpho.org/liquidation-bot/blue/liquidation-candidates'
const DEFAULT_HEALTH_FACTOR_LTE = 1.02

// Quoting tunables, all optional with safe defaults.
const DEFAULT_QUOTE_TIMEOUT_MS = 2500
const DEFAULT_HTTP_RPS = 2 // per-venue token-bucket refill; 1inch free tier is 1 RPS — set HTTP_RPS=1
const DEFAULT_HTTP_BURST = 5
const DEFAULT_HTTP_MAX_RETRIES = 2
const DEFAULT_MAX_ROUTE_IMPACT_BPS = 500 // reject an aggregator route >5% below the oracle reference
// Slippage for the Pendle PT → underlying unwrap hop; a property of the unwrapper, not of any venue
// entry (the underlying's entry isn't known until after resolution). Keep well under
// MAX_ROUTE_IMPACT_BPS — it also haircuts the amount the downstream venue sells.
const DEFAULT_PENDLE_SLIPPAGE_BPS = 50
const BACKOFF_BASE_MS = 4_000
const BACKOFF_MAX_MS = 128_000

// Probe on a separate rate budget and refresh stale pairs only when touched by a liquidation.
// This TTL serves venue ranking, not absolute prices: the swap package bounds prediction
// age independently and falls back to two quotes. See the README's venue probing section.
const DEFAULT_PROBE_STALE_MS = 600_000
const DEFAULT_PROBE_HTTP_RPS = 1
const DEFAULT_PROBE_LADDER = ['0.01', '0.1', '1', '10', '100']

type Env = Record<string, string | undefined>

/** Offchain quoting and per-position failure-backoff tunables. */
export type QuotingConfig = {
  quoteTimeoutMs: number
  httpRps: number
  httpBurst: number
  httpMaxRetries: number
  maxRouteImpactBps: number
  /** Slippage (bps) for the Pendle PT → underlying unwrap hop (see the unwrapper). */
  pendleSlippageBps: number
  backoffBaseBlocks: bigint
  backoffMaxBlocks: bigint
}

/**
 * Borrower-candidate discovery: the Morpho API's blue liquidation-candidates endpoint and its
 * health-factor cutoff. Discovery is over-inclusive by design — the onchain lens is the source
 * of truth — so these only tune coverage/volume, never correctness.
 */
export type DiscoveryConfig = {
  /** Fully-qualified liquidation-candidates endpoint. Validated as a URL at load (fail-loud). */
  apiUrl: string
  /** Sent as `x-api-key`; the endpoint rejects requests without one. */
  apiKey: string
  /**
   * Health-factor cutoff sent as `health_factor_lte`: positions with HF at or below this are
   * returned. Min-bounded at 1.0 (throws below) so a misconfig can't drop soon-to-be-liquidatable
   * positions from the candidate set.
   */
  healthFactorLte: number
}

/**
 * Enabled swap venues + their optional host overrides. Venues are enabled by the PRESENCE of their API
 * key in env (secrets themselves are read at the point of use in index.ts, never stored here). There is
 * no slippage knob: the quoting layer derives each venue's allowance from the liquidation's break-even
 * output, so the min-out floor is economic rather than operator-chosen.
 */
export type VenueConfig = {
  enabled: Venue[]
  zeroxBaseUrl: string | undefined
  oneinchBaseUrl: string | undefined
  lifiBaseUrl: string | undefined
  /** Collaterals the operator refuses to seize/hold — skipped (no quote) even in a listed market. */
  excludeCollaterals: Address[]
}

/**
 * Venue-probing knobs. The probe fetches indicative quotes across enabled venues at each log-scaled
 * `ladderSizes` rung, caches the per-venue rate curve for the pair for `staleMs`, and runs on its own
 * `httpRps` budget (isolated from firm quotes). Sizes stay as raw strings until converted
 * per-collateral; with no USD price source wired they are read as whole collateral tokens.
 */
export type ProbeConfig = {
  staleMs: number
  httpRps: number
  ladderSizes: string[]
}

export type Config = {
  chainId: number
  chain: Chain
  morpho: Address
  worldValidMs: number
  rpcUrl: string
  rpcUrlFallback: string | undefined
  liquidatorPrivateKey: Hex
  executooorAddress: Address
  /** Borrower-candidate discovery (the Morpho API's blue liquidation-candidates endpoint). */
  discovery: DiscoveryConfig
  /** Enabled venues + global routing knobs. */
  venues: VenueConfig
  /** Venue-probing knobs. */
  probe: ProbeConfig
  quoting: QuotingConfig
  /** Spend bounds are the policy's default gas ceiling priced at `MAX_FEE_GWEI`. */
  kernel: KernelSettings
  logLevel: LogLevel
}

function required(env: Env, name: string): string {
  const value = env[name]
  if (value === undefined || value.trim() === '') {
    throw new InvalidConfigError(`Missing required env var: ${name}`)
  }
  return value
}

// Parses an optional non-negative integer env var, with a default and optional min/max bounds.
function intEnv(
  env: Env,
  name: string,
  { def, bounds = {} }: { def: number; bounds?: { min?: number; max?: number } }
): number {
  const raw = env[name]?.trim()
  if (!raw) return def
  if (!/^\d+$/.test(raw)) {
    throw new InvalidConfigError(`${name} must be a non-negative integer, got: ${env[name]}`)
  }
  const value = Number(raw)
  if (bounds.min !== undefined && value < bounds.min) {
    throw new InvalidConfigError(`${name} must be >= ${bounds.min}, got: ${env[name]}`)
  }
  if (bounds.max !== undefined && value > bounds.max) {
    throw new InvalidConfigError(`${name} must be <= ${bounds.max}, got: ${env[name]}`)
  }
  return value
}

// Parses an optional non-negative integer env var into a bigint, with a default.
function bigintEnv(env: Env, name: string, def: bigint): bigint {
  const raw = env[name]?.trim()
  if (!raw) return def
  if (!/^\d+$/.test(raw)) {
    throw new InvalidConfigError(`${name} must be a non-negative integer, got: ${env[name]}`)
  }
  return BigInt(raw)
}

// Parses an optional positive decimal env var, with a default and optional min bound. Decimal form
// only — rejects hex/exponent so it agrees with the other validators.
function numberEnv(
  env: Env,
  name: string,
  { def, bounds = {} }: { def: number; bounds?: { min?: number } }
): number {
  const raw = env[name]?.trim()
  if (!raw) return def
  if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
    throw new InvalidConfigError(`${name} must be a positive number, got: ${env[name]}`)
  }
  const value = Number(raw)
  if (bounds.min !== undefined && value < bounds.min) {
    throw new InvalidConfigError(`${name} must be >= ${bounds.min}, got: ${env[name]}`)
  }
  return value
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value)
}

// Parses an optional boolean env var (`true`/`false`, case-insensitive), with a default. Any other
// non-empty value is operator error and fails loud.
function boolEnv(env: Env, name: string, def: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw) return def
  if (raw !== 'true' && raw !== 'false') {
    throw new InvalidConfigError(`${name} must be "true" or "false", got: ${env[name]}`)
  }
  return raw === 'true'
}

// Reject invalid ladder elements rather than dropping a rung. Keep decimals as strings so
// `safeParseUnits` converts them to collateral base units without a Number round-trip.
function ladderEnv(env: Env, name: string, def: string[]): string[] {
  const raw = env[name]?.trim()
  if (!raw) return def
  const sizes = raw.split(',').map(part => part.trim())
  for (const size of sizes) {
    if (!/^\d+(\.\d+)?$/.test(size) || Number(size) <= 0) {
      throw new InvalidConfigError(
        `${name} must be comma-separated positive numbers, got: ${env[name]}`
      )
    }
  }
  return sizes
}

// Parses an optional comma-separated list of addresses into checksummed `Address`es, with `[]` as the
// default. Fails loud on any malformed element (operator error).
function addressListEnv(env: Env, name: string): Address[] {
  const raw = env[name]?.trim()
  if (!raw) return []
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .map(part => {
      if (!isAddress(part, { strict: false })) {
        throw new InvalidConfigError(`${name} contains an invalid address: ${part}`)
      }
      return getAddress(part)
    })
}

const parseHttpUrl = (raw: string) => {
  const parsed = tryCatch(() => new URL(raw))
  return parsed.data?.protocol === 'http:' || parsed.data?.protocol === 'https:'
    ? parsed.data
    : undefined
}

// Endpoint errors name the variable but never echo its value, which may embed a credential.
function urlEnv(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim()
  if (!raw) return undefined
  if (!parseHttpUrl(raw)) throw new InvalidConfigError(`${name} is not a valid http(s) URL`)
  return raw
}

/**
 * Reads the full env table into a typed, validated {@link Config}. Throws on any missing
 * required var, malformed value, or unknown `CHAIN_ID` — the bot must fail loud at startup
 * rather than run half-configured. Onchain checks (that `EXECUTOOOR_ADDRESS` and the Morpho
 * singleton hold code) are performed in `index.ts` once a public client exists.
 */
// oxlint-disable-next-line complexity
export function loadConfig(
  env: Env = process.env,
  deps: { chainMap?: Record<number, ChainConfig> } = {}
): Config {
  const chainMap = deps.chainMap ?? CHAIN_MAP

  const chainIdRaw = required(env, 'CHAIN_ID')
  if (!/^\d+$/.test(chainIdRaw)) {
    // Plain decimal only — reject hex (Number('0x1')) and exponent (Number('1e3')) forms.
    throw new InvalidConfigError(`CHAIN_ID must be a positive integer, got: ${chainIdRaw}`)
  }
  const chainId = Number(chainIdRaw)
  const chainConfig = chainMap[chainId]
  if (!chainConfig) {
    const supported = Object.keys(chainMap).join(', ') || '(none configured)'
    throw new InvalidConfigError(
      `Unsupported CHAIN_ID ${chainId}; supported chain ids: ${supported}`
    )
  }
  const rpcUrl = required(env, 'RPC_URL')

  const liquidatorPrivateKey = required(env, 'LIQUIDATOR_PRIVATE_KEY')
  if (
    !isHex(liquidatorPrivateKey, { strict: true }) ||
    liquidatorPrivateKey.length !== PRIVATE_KEY_HEX_LENGTH
  ) {
    throw new InvalidConfigError('LIQUIDATOR_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string')
  }

  // The lens and deploy script share soltag's derived CREATE2 address. Supply
  // `EXECUTOOOR_ADDRESS` only to use a different deployment.
  const executooorOverride = env.EXECUTOOOR_ADDRESS?.trim()
  if (executooorOverride && !isAddress(executooorOverride, { strict: false })) {
    throw new InvalidConfigError(`EXECUTOOOR_ADDRESS is not a valid address: ${executooorOverride}`)
  }
  const executooorAddress = executooorOverride
    ? getAddress(executooorOverride)
    : getAddress(Executor.with().address)

  const logLevel = env.LOG_LEVEL?.trim() || 'info'
  if (!isLogLevel(logLevel)) {
    throw new InvalidConfigError(
      `LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got: ${env.LOG_LEVEL}`
    )
  }

  // Blue cannot liquidate without a swap venue. Require `ALLOW_DETECTION_ONLY=true` to
  // accept that posture, so a missing or rotated key can't silently disable liquidations.
  const allowDetectionOnly = boolEnv(env, 'ALLOW_DETECTION_ONLY', false)
  const enabledVenues: Venue[] = []
  // LiFi leads the cold-cache order for coverage and can run keyless by opt-in.
  // 0x and 1inch require their own keys.
  const enableLifi = boolEnv(env, 'ENABLE_LIFI', false) || Boolean(env[LIFI_API_KEY_ENV]?.trim())
  if (enableLifi) enabledVenues.push('lifi')
  if (env[ZEROX_API_KEY_ENV]?.trim()) enabledVenues.push('0x')
  if (env[ONEINCH_API_KEY_ENV]?.trim()) enabledVenues.push('1inch')
  if (env[RIALTO_API_KEY_ENV]?.trim()) {
    // A venue that rejects every quote must not count toward the startup gate.
    if (RIALTO_ROUTER[chainId] === undefined) {
      throw new InvalidConfigError(
        `${RIALTO_API_KEY_ENV} is set, but Rialto does not quote on chain ${chainId}`
      )
    }
    enabledVenues.push('rialto')
  }
  if (enabledVenues.length === 0 && !allowDetectionOnly) {
    const keys = [LIFI_API_KEY_ENV, ZEROX_API_KEY_ENV, ONEINCH_API_KEY_ENV]
    if (RIALTO_ROUTER[chainId] !== undefined) keys.push(RIALTO_API_KEY_ENV)
    throw new InvalidConfigError(
      `No venues enabled (set ENABLE_LIFI=true or ${keys.join(' / ')}). Set at least one, or set ALLOW_DETECTION_ONLY=true to run detection-only.`
    )
  }
  const venues: VenueConfig = {
    enabled: enabledVenues,
    zeroxBaseUrl: urlEnv(env, 'ZEROX_BASE_URL'),
    oneinchBaseUrl: urlEnv(env, 'ONEINCH_BASE_URL'),
    lifiBaseUrl: urlEnv(env, 'LIFI_BASE_URL'),
    excludeCollaterals: addressListEnv(env, 'EXCLUDE_COLLATERALS')
  }

  const probe: ProbeConfig = {
    staleMs: intEnv(env, 'PROBE_STALE_MS', { def: DEFAULT_PROBE_STALE_MS, bounds: { min: 1 } }),
    httpRps: intEnv(env, 'PROBE_HTTP_RPS', { def: DEFAULT_PROBE_HTTP_RPS, bounds: { min: 1 } }),
    ladderSizes: ladderEnv(env, 'PROBE_LADDER', DEFAULT_PROBE_LADDER)
  }

  const quoting: QuotingConfig = {
    quoteTimeoutMs: intEnv(env, 'QUOTE_TIMEOUT_MS', {
      def: DEFAULT_QUOTE_TIMEOUT_MS,
      bounds: { min: 1 }
    }),
    httpRps: intEnv(env, 'HTTP_RPS', { def: DEFAULT_HTTP_RPS, bounds: { min: 1 } }),
    httpBurst: intEnv(env, 'HTTP_BURST', { def: DEFAULT_HTTP_BURST, bounds: { min: 1 } }),
    httpMaxRetries: intEnv(env, 'HTTP_MAX_RETRIES', {
      def: DEFAULT_HTTP_MAX_RETRIES,
      bounds: { min: 0 }
    }),
    maxRouteImpactBps: intEnv(env, 'MAX_ROUTE_IMPACT_BPS', {
      def: DEFAULT_MAX_ROUTE_IMPACT_BPS,
      bounds: {
        min: 0,
        max: 10_000
      }
    }),
    pendleSlippageBps: intEnv(env, 'PENDLE_SLIPPAGE_BPS', {
      def: DEFAULT_PENDLE_SLIPPAGE_BPS,
      bounds: {
        min: 0,
        max: 10_000
      }
    }),
    backoffBaseBlocks: bigintEnv(
      env,
      'BACKOFF_BASE_BLOCKS',
      BigInt(blocksFor(BACKOFF_BASE_MS, chainConfig.chain))
    ),
    backoffMaxBlocks: bigintEnv(
      env,
      'BACKOFF_MAX_BLOCKS',
      BigInt(blocksFor(BACKOFF_MAX_MS, chainConfig.chain))
    )
  }

  const apiUrl = urlEnv(env, 'LIQUIDATION_CANDIDATES_API_URL') ?? DEFAULT_CANDIDATES_API_URL
  // The request carries MORPHO_API_KEY, which must not cross the wire in plaintext.
  if (new URL(apiUrl).protocol !== 'https:') {
    throw new InvalidConfigError('LIQUIDATION_CANDIDATES_API_URL must use https')
  }
  const discovery: DiscoveryConfig = {
    apiUrl,
    apiKey: required(env, 'MORPHO_API_KEY').trim(),
    healthFactorLte: numberEnv(env, 'HEALTH_FACTOR_LTE', {
      def: DEFAULT_HEALTH_FACTOR_LTE,
      bounds: { min: 1 }
    })
  }

  if (env.POSITION_LIQUIDATION_COOLDOWN_MS?.trim()) {
    throw new InvalidConfigError(
      'POSITION_LIQUIDATION_COOLDOWN_MS is no longer supported; failed positions back off by block'
    )
  }

  return {
    chainId,
    chain: chainConfig.chain,
    morpho: chainConfig.morpho,
    worldValidMs: chainConfig.worldValidMs,
    rpcUrl,
    rpcUrlFallback: env.RPC_URL_FALLBACK?.trim() || undefined,
    liquidatorPrivateKey,
    executooorAddress,
    discovery,
    venues,
    probe,
    quoting,
    kernel: parseKernelSettings(env, chainConfig.chain, { spendBounds: 'fee-cap' }),
    logLevel
  }
}
