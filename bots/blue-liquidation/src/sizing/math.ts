// Match Blue's MathLib and SharesMathLib, including rounding and virtual offsets.
// Native bigint division by zero throws like the EVM.

import { mulDivDown, mulDivUp } from '@repo/utils'

import { VIRTUAL_ASSETS, VIRTUAL_SHARES, WAD } from '../constants'

// The generic fixed-point primitives (MathLib.mulDivDown/mulDivUp, UtilsLib.min) live in
// @repo/utils; re-exported here so this module stays the one documented surface for Blue's math.
export { mulDivDown, mulDivUp, bigintMin as min } from '@repo/utils'

/** Floor of `x * y / WAD` (MathLib.wMulDown). */
export function wMulDown(x: bigint, y: bigint): bigint {
  return mulDivDown(x, y, WAD)
}

/** Floor of `x * WAD / y` (MathLib.wDivDown). */
export function wDivDown(x: bigint, y: bigint): bigint {
  return mulDivDown(x, WAD, y)
}

/** Ceil of `x * WAD / y` (MathLib.wDivUp). */
export function wDivUp(x: bigint, y: bigint): bigint {
  return mulDivUp(x, WAD, y)
}

/**
 * First three non-zero terms of `e^(nx) - 1` (MathLib.wTaylorCompounded); `x` is a per-second WAD
 * rate, `n` the elapsed seconds. Each term floors independently and in this exact order — a fused
 * formula diverges by a few wei.
 */
export function wTaylorCompounded(x: bigint, n: bigint): bigint {
  const firstTerm = x * n
  const secondTerm = mulDivDown(firstTerm, firstTerm, 2n * WAD)
  const thirdTerm = mulDivDown(secondTerm, firstTerm, 3n * WAD)
  return firstTerm + secondTerm + thirdTerm
}

/** assets → shares, rounding down (SharesMathLib.toSharesDown). */
export function toSharesDown(assets: bigint, totalAssets: bigint, totalShares: bigint): bigint {
  return mulDivDown(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS)
}

/** assets → shares, rounding up (SharesMathLib.toSharesUp). */
export function toSharesUp(assets: bigint, totalAssets: bigint, totalShares: bigint): bigint {
  return mulDivUp(assets, totalShares + VIRTUAL_SHARES, totalAssets + VIRTUAL_ASSETS)
}

/** shares → assets, rounding down (SharesMathLib.toAssetsDown). */
export function toAssetsDown(shares: bigint, totalAssets: bigint, totalShares: bigint): bigint {
  return mulDivDown(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES)
}

/** shares → assets, rounding up (SharesMathLib.toAssetsUp). */
export function toAssetsUp(shares: bigint, totalAssets: bigint, totalShares: bigint): bigint {
  return mulDivUp(shares, totalAssets + VIRTUAL_ASSETS, totalShares + VIRTUAL_SHARES)
}
