import type { Abi, DecodeFunctionDataReturnType, EncodeFunctionDataParameters, Hex } from 'viem';

import { decodeFunctionData, encodeFunctionData } from 'viem';

import { UnreadableCallError } from './errors';

/**
 * Decodes `data` with `abi` and requires it to re-encode byte for byte, so no bytes ride along.
 * @throws `UnreadableCallError` when it does not re-encode exactly, and viem's own error when `data`
 * is not one of `abi`'s functions.
 */
export const decodeExact = <const abi extends Abi>(
  abi: abi,
  data: Hex,
): DecodeFunctionDataReturnType<abi> => {
  const decoded = decodeFunctionData({ abi, data });
  const encoded = encodeFunctionData({
    abi,
    functionName: decoded.functionName,
    args: decoded.args,
  } as unknown as EncodeFunctionDataParameters);
  if (encoded.toLowerCase() !== data.toLowerCase())
    throw new UnreadableCallError('calldata is not canonical');
  return decoded;
};
