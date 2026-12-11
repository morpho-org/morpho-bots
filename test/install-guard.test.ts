import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const guard = fileURLToPath(new URL('../.github/actions/setup/check-install.mjs', import.meta.url));

describe('install guard', () => {
  let dir: string;
  const manifest = (directory: string, pkg: object) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg));
  };
  const link = (modules: string, name: string, directory: string) => {
    const target = join(modules, name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(directory, target, 'junction');
  };
  const install = (
    name: string,
    fields: object,
    {
      storeKey = `${name.replace('/', '+')}@1.16.0`,
      modules = join(dir, 'node_modules'),
    }: { storeKey?: string; modules?: string } = {},
  ) => {
    const directory = join(dir, 'node_modules', '.bun', storeKey, 'node_modules', name);
    manifest(directory, { name, version: '1.16.0', ...fields });
    link(modules, name, directory);
    return directory;
  };
  const check = (...args: string[]) =>
    spawnSync(process.execPath, [guard, ...args], { cwd: dir, encoding: 'utf8' });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'install-guard-'));
    manifest(dir, {
      name: 'fixture',
      engines: { node: '>=24 <25' },
      trustedDependencies: ['esbuild'],
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('accepts reviewed blocked hooks and ignores registry-only prepare scripts', () => {
    install('@swc/core', { scripts: { postinstall: 'node postinstall.js' } });
    install('registry-package', { scripts: { prepare: 'not run from a registry package' } });
    install('esbuild', { scripts: { postinstall: 'node install.js' } });
    const result = check();
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects unfamiliar hooks and changes to a previously reviewed hook', () => {
    install('@fixture/nested', { scripts: { postinstall: 'node install.js' } });
    install('@swc/core', { scripts: { postinstall: 'node changed.js' } });
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('@fixture/nested@1.16.0 has an unreviewed postinstall');
    expect(result.stderr).toContain('@swc/core@1.16.0 has an unreviewed postinstall');
  });

  it('rejects implicit node-gyp builds and non-registry sources', () => {
    const native = install('native', {});
    writeFileSync(join(native, 'binding.gyp'), '');
    install(
      'git-package',
      { scripts: { prepare: 'node build.js' } },
      { storeKey: 'git-package@github+abc' },
    );
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('native@1.16.0 has an unreviewed install');
    expect(result.stderr).toContain('git-package@1.16.0 is not a registry package');
  });

  it('checks linked dependencies until Bun removes their link, not stale files left behind', () => {
    const vendor = join(dir, 'vendor');
    manifest(vendor, { name: 'vendor', version: '1.0.0', engines: { node: '>=99' } });
    writeFileSync(
      join(dir, 'bunfig.toml'),
      '[install]\nlinker = "isolated"\nglobalStore = false\n',
    );
    const install = () =>
      spawnSync('bun', ['install', '--offline', '--ignore-scripts'], {
        cwd: dir,
        encoding: 'utf8',
      });
    manifest(dir, {
      name: 'fixture',
      engines: { node: '>=24' },
      dependencies: { vendor: 'file:./vendor' },
    });
    const first = install();
    expect(first.status, first.stderr).toBe(0);
    expect(check().stderr).toContain('vendor@1.0.0 requires Node ">=99"');
    manifest(dir, { name: 'fixture', engines: { node: '>=24' } });
    const second = install();
    expect(second.status, second.stderr).toBe(0);
    const result = check();
    expect(result.status, result.stderr).toBe(0);
  });

  it('rejects an incompatible root or transitive Node range', () => {
    manifest(dir, { name: 'fixture', engines: { node: '>=99' } });
    const direct = install('direct', {});
    install(
      '@fixture/nested',
      { engines: { node: '^25.0.0 || ^26.0.0' } },
      { storeKey: undefined, modules: dirname(direct) },
    );
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture requires Node ">=99"');
    expect(result.stderr).toContain('@fixture/nested@1.16.0 requires Node "^25.0.0 || ^26.0.0"');
  });

  it('checks workspace Node ranges without treating workspace hooks as dependency hooks', () => {
    manifest(dir, {
      name: 'fixture',
      engines: { node: '>=24' },
      workspaces: { packages: ['apps/*'] },
    });
    manifest(join(dir, 'apps/member'), {
      name: 'member',
      engines: { node: '>=99' },
      scripts: { postinstall: 'node prepare-workspace.js' },
    });
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(
      'member requires Node ">=99"; running ' + process.versions.node,
    );
  });

  it('checks only the CI workspace and its installed dependency graph in filtered mode', () => {
    manifest(dir, {
      name: 'fixture',
      engines: { node: '>=24' },
      workspaces: { packages: ['tools/*', 'packages/*', 'apps/*'] },
    });
    const ci = join(dir, 'tools/ci-scripts');
    const shared = join(dir, 'packages/shared');
    manifest(ci, { name: '@repo/ci-scripts', engines: { node: '>=24' } });
    manifest(shared, { name: '@repo/shared', engines: { node: '>=24' } });
    manifest(join(dir, 'apps/unrelated'), { name: 'unrelated-app', engines: { node: '>=99' } });
    const ciModules = join(ci, 'node_modules');
    link(ciModules, '@repo/shared', shared);
    const semver = dirname(fileURLToPath(import.meta.resolve('semver/package.json')));
    const semverStore = join(
      dir,
      'node_modules/.bun',
      basename(dirname(dirname(semver))),
      'node_modules/semver',
    );
    cpSync(semver, semverStore, { recursive: true });
    link(ciModules, 'semver', semverStore);
    install('root-only', { engines: { node: '>=98' } });

    const filtered = check('--ci-scripts');
    expect(filtered.status, filtered.stderr).toBe(0);
    const full = check();
    expect(full.status).toBe(1);
    expect(full.stderr).toContain('unrelated-app requires Node ">=99"');
    expect(full.stderr).toContain('root-only@1.16.0 requires Node ">=98"');

    manifest(ci, { name: '@repo/ci-scripts', engines: { node: '>=97' } });
    manifest(shared, { name: '@repo/shared', engines: { node: '>=96' } });
    install(
      'shared-dependency',
      { engines: { node: '>=95' } },
      { storeKey: undefined, modules: join(shared, 'node_modules') },
    );
    const incompatible = check('--ci-scripts');
    expect(incompatible.status).toBe(1);
    expect(incompatible.stderr).toContain('@repo/ci-scripts requires Node ">=97"');
    expect(incompatible.stderr).toContain('@repo/shared requires Node ">=96"');
    expect(incompatible.stderr).toContain('shared-dependency@1.16.0 requires Node ">=95"');
  });
});
