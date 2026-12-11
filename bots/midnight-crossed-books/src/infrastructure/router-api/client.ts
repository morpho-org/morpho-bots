import { morphoApiClientOptions } from '@repo/kit';
import createClient from 'openapi-fetch';

import type { paths } from './generated/router-api.types';

export function createRouterApiClient(baseUrl: string, apiKey: string | undefined) {
  return createClient<paths>(morphoApiClientOptions(baseUrl, apiKey));
}

export type RouterApiClient = ReturnType<typeof createRouterApiClient>;
