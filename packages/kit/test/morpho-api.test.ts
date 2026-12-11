import { describe, expect, it } from 'vitest';

import { InsecureMorphoApiUrlError } from '../src/errors';
import { morphoApiClientOptions } from '../src/morpho-api';

describe('morphoApiClientOptions', () => {
  it('sends the key as x-api-key and never follows a redirect', () => {
    expect(morphoApiClientOptions('https://api.example', 'k')).toStrictEqual({
      baseUrl: 'https://api.example',
      headers: { 'x-api-key': 'k' },
      redirect: 'manual',
    });
    expect(morphoApiClientOptions('https://api.example', undefined).headers).toStrictEqual({});
  });

  it('refuses a base that is not https', () => {
    expect(() => morphoApiClientOptions('http://api.example', 'k')).toThrow(
      InsecureMorphoApiUrlError,
    );
  });
});
