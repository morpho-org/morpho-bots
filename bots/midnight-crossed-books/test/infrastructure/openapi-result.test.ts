import { describe, expect, test } from 'vitest';

import { MorphoApiError } from '../../src/errors';
import { withOpenApiErrorBoundary } from '../../src/infrastructure/openapi/result';

const ENDPOINT = '/v0/midnight/markets';

describe('OpenAPI result boundary', () => {
  test('does not double-wrap a typed upstream error', async () => {
    const typed = new MorphoApiError({ endpoint: ENDPOINT, status: 500 });

    try {
      await withOpenApiErrorBoundary(ENDPOINT, MorphoApiError, async () => {
        throw typed;
      });
      throw new Error('expected boundary to throw');
    } catch (error) {
      expect(error).toBe(typed);
    }
  });
});
