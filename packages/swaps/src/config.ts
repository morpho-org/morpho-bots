import { addressSchema } from '@repo/utils'
import { isAddress } from 'viem'
import { z } from 'zod'

// Operator tooling reads a chain-to-collateral routing map; the live bots infer venues
// from their environment. Keep API keys in environment variables, never in this map.

// Optional: the live quote path derives the min-out allowance from break-even
// (`QuoteRequest.minAcceptableAmountOut`), so no venue reads this. Retained so existing operator
// JSON keeps parsing.
const slippageBps = z.number().int().min(0).max(10_000).optional()

const uniswapV3Venue = z
  .object({
    venue: z.literal('uniswap-v3'),
    router: addressSchema,
    fee: z.number().int().positive(),
    slippageBps
  })
  .strict()
const zeroxVenue = z
  .object({ venue: z.literal('0x'), baseUrl: z.string().url().optional(), slippageBps })
  .strict()
const oneInchVenue = z
  .object({ venue: z.literal('1inch'), baseUrl: z.string().url().optional(), slippageBps })
  .strict()
const lifiVenue = z
  .object({ venue: z.literal('lifi'), baseUrl: z.string().url().optional(), slippageBps })
  .strict()
const liquidSwapVenue = z
  .object({ venue: z.literal('liquidswap'), baseUrl: z.string().url().optional(), slippageBps })
  .strict()
const rialtoVenue = z
  .object({ venue: z.literal('rialto'), baseUrl: z.string().url().optional(), slippageBps })
  .strict()

// A pre-venue entry ({ router, fee, slippageBps }, no `venue`) defaults to uniswap-v3, so existing
// configs keep parsing byte-identically.
const swapParamsSchema = z.preprocess(
  value =>
    value && typeof value === 'object' && !Array.isArray(value) && !('venue' in value)
      ? { venue: 'uniswap-v3', ...value }
      : value,
  z.discriminatedUnion('venue', [
    uniswapV3Venue,
    zeroxVenue,
    oneInchVenue,
    lifiVenue,
    liquidSwapVenue,
    rialtoVenue
  ])
)

/** One collateral's parsed venue entry — the discriminated union the adapters dispatch on. */
export type SwapConfigEntry = z.infer<typeof swapParamsSchema>

const swapConfigSchema = z.record(
  z.string().regex(/^\d+$/, 'Swap config keys must be numeric chain ids'),
  z.record(
    z
      .string()
      .refine(value => isAddress(value, { strict: false }), 'Invalid collateral token address'),
    swapParamsSchema
  )
)

/** The full parsed swap-routing file: chainId → collateral address → venue entry. */
export type SwapConfig = z.infer<typeof swapConfigSchema>

/**
 * Parses (and validates) the raw JSON swap-routing config. Throws a `ZodError` on any malformed
 * entry — a present-but-invalid file is operator error and must fail loud.
 */
export function parseSwapConfig(raw: unknown): SwapConfig {
  return swapConfigSchema.parse(raw)
}
