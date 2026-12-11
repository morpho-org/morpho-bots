import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

const VIOLATES_BOTH_RULES = [
  '// First line of prose.',
  '// Second line of prose.',
  '// Third line of prose.',
  '// Fourth line of prose.',
  'export function total(a, b, c, d) { return a + b + c + d }',
].join('\n');
const CLEAN =
  "import { readFile } from 'node:fs/promises'\n\nexport const read = path => readFile(path, 'utf8')\n";

describe('lint:javascript', () => {
  let cwd: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const write = (file: string, source: string) => writeFileSync(join(cwd, file), source);
  const lint = () => {
    const { status, stdout, stderr } = spawnSync('bun', ['run', 'lint:javascript'], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: 'true', GIT_CEILING_DIRECTORIES: dirname(cwd) },
    });
    return { status, output: stdout + stderr };
  };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'check-javascript-'));
    mkdirSync(join(cwd, 'packages'));
    symlinkSync(
      join(root, 'packages/oxlint-plugin'),
      join(cwd, 'packages/oxlint-plugin'),
      'junction',
    );
    symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'junction');
    write(
      'package.json',
      JSON.stringify({ scripts: { 'lint:javascript': scripts['lint:javascript'] } }),
    );
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it('runs as part of the root lint', () => {
    expect(scripts.lint).toMatch(/bun run lint:javascript/);
  });

  it('fails outside a git checkout', () => {
    expect(lint().status).toBe(128);
  });

  it('passes without reading its config when every JavaScript file is ignored', () => {
    git('init', '--quiet');
    write('.gitignore', 'ignored.mjs\n');
    write('ignored.mjs', VIOLATES_BOTH_RULES);
    const { status, output } = lint();
    expect(status, output).toBe(0);
  });

  it(
    'reports each rule in tracked and untracked modules, and nothing in ignored ones',
    { timeout: 30_000 },
    () => {
      git('init', '--quiet');
      copyFileSync(join(root, '.oxlintrc.javascript.json'), join(cwd, '.oxlintrc.javascript.json'));
      write('.gitignore', 'ignored.mjs\n');
      write('ignored.mjs', VIOLATES_BOTH_RULES);
      write('tracked.mjs', CLEAN);
      git('add', '--', 'tracked.mjs');
      const clean = lint();
      expect(clean.status, clean.output).toBe(0);

      write(
        'tracked.mjs',
        `import { writeFile as deliberatelyUnused } from 'node:fs/promises'\n${CLEAN}`,
      );
      write('-new module.mjs', VIOLATES_BOTH_RULES);
      const { status, output } = lint();
      expect(status, output).toBe(1);
      expect(output).toMatch(/file=-new module\.mjs,.*title=repo\(bounded-comment-size\)/);
      expect(output).toMatch(/file=-new module\.mjs,.*title=eslint\(max-params\)/);
      expect(output).toMatch(
        /file=tracked\.mjs,.*title=eslint\(no-unused-vars\).*'deliberatelyUnused'/,
      );
      expect(output).not.toMatch(/ignored\.mjs/);
    },
  );
});
