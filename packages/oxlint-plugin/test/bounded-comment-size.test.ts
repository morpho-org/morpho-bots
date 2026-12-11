import { boundedCommentSize } from '../src/bounded-comment-size';
import { ruleTester } from './rule-tester';

const block = (lines: number, opening = '/*') =>
  [opening, ...Array.from({ length: lines }, () => ' * Text here.'), ' */'].join('\n');

ruleTester.run('bounded-comment-size', boundedCommentSize, {
  valid: [
    '// First\n// Second\n// Third',
    '  // First\n\t// Second\n// Third\n\n// New group',
    'const x = 1 // Trailing\n// First\n// Second\n// Third',
    'const x = "// Not a comment"\n// First\n// Second\n// Third',
    '// First\n// Second\n// Third\n// @ts-expect-error deliberate fixture\nmissing()',
    '// First\n// Second\n// Third\n// @ts-expect-error: deliberate fixture\nmissing()',
    '// First\n// Second\n// Third\n/// @ts-ignore: deliberate fixture\nmissing()',
    '/* SPDX-License-Identifier: Apache-2.0\n * Notice one\n * Notice two\n * Notice three\n */',
    '/* Copyright (c) 2026 Morpho\n * Notice one\n * Notice two\n * Notice three\n */',
    block(3),
    block(45, '/**'),
    block(45, '/***'),
    [
      '/**',
      ' * Runs a read within the shared deadline.',
      ' * @param config - Provider identity and timeout.',
      ' * @param read - Deferred attempt.',
      ' * @returns The result without modification.',
      ' * @throws When the read fails or times out.',
      ' */',
      'export const load = (config, read) => read(config)',
    ].join('\n'),
  ],
  invalid: [
    {
      code: '// First\n// Second\n// Third\n// * @ts-expect-error: not a directive',
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    },
    ...['global allocation can go stale', 'oxlint does not type check this file'].map((first) => ({
      code: `// ${first}\n// Second\n// Third\n// Fourth`,
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    })),
    {
      code: '/* Copyright notices are written by the upstream project.\n * Second\n * Third\n * Fourth */',
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    },
    {
      code: '// First\n  // Second\n\t// Third\n// Fourth',
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    },
    {
      code: '// First\r\n// Second\r\n// Third\r\n// Fourth\r\nconst x = 1',
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    },
    {
      code: '// First\n// Second\n//\n// Still one group',
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    },
    {
      code: '// @generated\n// First\n// Second\n// Third\n// Fourth',
      errors: [{ messageId: 'tooLong', line: 2, endLine: 5 }],
    },
    {
      code: '// First\n// Second\n// Third\n// Fourth\n// oxlint-disable-next-line no-undef\nmissing()',
      errors: [{ messageId: 'tooLong', line: 1, endLine: 4 }],
    },
    {
      code: block(4),
      errors: [{ messageId: 'tooLong', line: 1, endLine: 6 }],
    },
    {
      code: block(46, '/**'),
      errors: [{ messageId: 'tooLong', line: 1, endLine: 48 }],
    },
  ],
});
