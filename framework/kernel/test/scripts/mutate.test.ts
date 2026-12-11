import { execFile } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const packageDir = path.resolve(import.meta.dirname, '../..');
const fixtures: string[] = [];
afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

const fixtureWith = (
  mutations: readonly { id: string; file?: string; find: string; replace: string }[],
) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kernel-mutate-fixture-'));
  fixtures.push(dir);
  const files = {
    'package.json': '{ "type": "module" }',
    'tsconfig.json': '{}',
    'vitest.config.ts': 'export default {}\n',
    'src/kernel.ts': 'export const answer = 1\n// spare\n',
    'test/answer.test.ts': [
      "import { expect, test } from 'vitest'",
      "import { answer } from '../src/kernel'",
      "test('answers one', () => expect(answer).toBe(1))",
      '',
    ].join('\n'),
    'scripts/mutations.ts': `export const MUTATIONS = ${JSON.stringify(mutations)}\n`,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  copyFileSync(path.join(packageDir, 'scripts/mutate.ts'), path.join(dir, 'scripts/mutate.ts'));
  symlinkSync(path.join(packageDir, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
};

const mutate = async (fixture: string, env: Record<string, string> = {}) => {
  try {
    const { stdout } = await promisify(execFile)(
      path.join(packageDir, 'node_modules/.bin/tsx'),
      [path.join(fixture, 'scripts/mutate.ts')],
      { env: { ...process.env, MUTATION: undefined, ...env } },
    );
    return { code: 0, output: stdout };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, output: stdout + stderr };
  }
};

describe('the mutation pass', { timeout: 60_000 }, () => {
  const answers = Array.from({ length: availableParallelism() + 1 }, (_, index) => index + 2);
  let healthy: string;
  beforeAll(() => {
    healthy = fixtureWith([
      ...answers.map((answer) => ({
        id: `sets the answer to ${answer}`,
        find: 'answer = 1',
        replace: `answer = ${answer}`,
      })),
      { id: 'rewrites a comment', find: '// spare', replace: '// changed' },
    ]);
  });

  test.concurrent('gives every queued mutation one verdict and fails on a late survivor', async () => {
    const { code, output } = await mutate(healthy);
    const verdicts = output
      .split('\n')
      .filter((line) => /^(caught|covered|SURVIVED|UNMATCHED) /.test(line));
    expect(verdicts.toSorted()).toEqual(
      [
        'SURVIVED rewrites a comment',
        ...answers.map((answer) => `caught   sets the answer to ${answer}`),
      ].toSorted(),
    );
    expect(output).toContain(
      `${answers.length} of ${answers.length + 1} mutations caught or covered`,
    );
    expect(code).toBe(1);
  });

  test.concurrent('passes when the chosen mutation is caught', async () => {
    const { code, output } = await mutate(healthy, { MUTATION: 'sets the answer to 2' });
    expect(output).toContain('1 of 1 mutations caught or covered');
    expect(code).toBe(0);
  });

  test.concurrent('fails, naming the mutation, and kills its worker when a run outlasts its deadline', async () => {
    const pidDir = mkdtempSync(path.join(tmpdir(), 'kernel-mutate-pid-'));
    fixtures.push(pidDir);
    const pidFile = path.join(pidDir, 'worker.pid');
    const hanging = fixtureWith([
      {
        id: 'never answers',
        find: 'answer = 1',
        replace: `answer = (() => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); for (;;); })()`,
      },
    ]);
    const { code, output } = await mutate(hanging);
    expect(output).toContain("mutation 'never answers' got no verdict");
    expect(output).toMatch(/the traces ran past the \d+ s deadline/);
    expect(code).not.toBe(0);
    const worker = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(worker, 0)).toThrow(), { timeout: 5000 });
  });

  test.concurrent('fails, naming the mutation, when a run ends without a failing test', async () => {
    const broken = fixtureWith([
      { id: 'breaks the source', find: 'answer = 1', replace: 'answer = (' },
    ]);
    const { code, output } = await mutate(broken);
    expect(output).toContain("mutation 'breaks the source' got no verdict");
    expect(output).toContain('the traces ended with code 1 without a failing test');
    expect(code).not.toBe(0);
  });

  test.concurrent('fails with vitest stderr when a run writes no report', async () => {
    const broken = fixtureWith([
      {
        id: 'breaks the vitest config',
        file: 'vitest.config.ts',
        find: 'export default {}',
        replace: 'export default {',
      },
    ]);
    const { code, output } = await mutate(broken);
    expect(output).toContain("mutation 'breaks the vitest config' got no verdict");
    expect(output).toMatch(/the traces ended with code 1 without a failing test: \S/);
    expect(code).not.toBe(0);
  });
});
