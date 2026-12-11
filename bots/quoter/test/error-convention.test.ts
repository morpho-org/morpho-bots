import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

import { createApplication } from '../src/bootstrap';
import { CliUsageError } from '../src/errors';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const roots = [join(packageRoot, 'src'), join(packageRoot, 'scripts')];
const sourceFiles = roots.flatMap((root) => {
  const walk = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? walk(path) : extname(path) === '.ts' ? [path] : [];
    });
  return walk(root);
});
const plainErrorsIn = (file: string) => {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const plainErrors: number[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Error'
    ) {
      plainErrors.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return plainErrors;
};

describe('quoter-bot error convention', () => {
  test('uses named typed errors for every expected production failure path', () => {
    const failures = sourceFiles.flatMap((file) =>
      plainErrorsIn(file).map((line) => `${relative(packageRoot, file)}:${line}`),
    );
    expect(failures).toEqual([]);
  });

  test('does not attach rejected CLI input to usage errors', async () => {
    const marker = 'quoter-invalid-option-canary';
    const error = await createApplication({})
      .run([`--${marker}`])
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CliUsageError);
    expect(inspect(error, { showHidden: true, depth: null })).not.toContain(marker);
  });
});
