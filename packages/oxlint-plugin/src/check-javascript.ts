import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const lintJavaScript = () => {
  const listed = spawnSync(
    'git',
    ['ls-files', '-cz', '-o', '--exclude-standard', '--', '*.js', '*.jsx', '*.mjs', '*.cjs'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  if (listed.error) throw listed.error;
  if (listed.status !== 0) return listed.status ?? 1;

  const files = listed.stdout.split('\0').filter(Boolean);
  if (files.length === 0) return 0;

  const cli = fileURLToPath(new URL('./bin/oxlint', import.meta.resolve('oxlint/package.json')));
  const lint = spawnSync(
    process.execPath,
    [cli, '--config', '.oxlintrc.javascript.json', '--deny-warnings', '--', ...files],
    {
      stdio: 'inherit',
    },
  );
  if (lint.error) throw lint.error;
  return lint.status ?? 1;
};

process.exitCode = lintJavaScript();
