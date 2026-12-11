import { morphoApiClientOptions } from '@repo/kit';
import createClient from 'openapi-fetch';

import type { paths } from './generated/morpho-api.types';

export function createMorphoApiClient(baseUrl: string, apiKey: string | undefined) {
  return createClient<paths>(morphoApiClientOptions(baseUrl, apiKey));
}

export type MorphoApiClient = ReturnType<typeof createMorphoApiClient>;
