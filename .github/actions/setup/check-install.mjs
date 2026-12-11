import fs, { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';

const STORE = resolve('node_modules/.bun');
const CI_SCRIPTS = resolve('tools/ci-scripts');
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'];
const REVIEWED_BLOCKED = new Map([['@swc/core@1.16.0:postinstall', 'node postinstall.js']]);

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const directories = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.'),
    )
    .map((entry) => entry.name);

const root = readManifest('.');
const mode = process.argv[2];
const filtered = mode === '--ci-scripts';
const { satisfies } = filtered
  ? createRequire(join(CI_SCRIPTS, 'package.json'))('semver')
  : (await import('semver')).default;
const failures = new Set();
let packages = 0;
let engines = 0;
let reviewedBlocked = 0;

function checkEngine(identity, range) {
  if (typeof range !== 'string' || !satisfies(process.versions.node, range)) {
    failures.add(
      `${identity} requires Node ${JSON.stringify(range)}; running ${process.versions.node}`,
    );
  }
}

checkEngine(root.name, root.engines?.node);
if (failures.size && !fs.globSync) {
  console.error([...failures].join('\n'));
  process.exit(1);
}
const workspaces = new Set(
  (root.workspaces?.packages ?? []).flatMap((pattern) =>
    fs.globSync(`${pattern}/package.json`).map((file) => realpathSync(dirname(file))),
  ),
);
const pending = new Set(filtered ? [] : [resolve('node_modules')]);
const seen = new Set();

function checkWorkspace(workspace) {
  if (seen.has(workspace)) return;
  seen.add(workspace);
  const { name, engines } = readManifest(workspace);
  if (engines?.node !== undefined) checkEngine(name, engines.node);
  pending.add(join(workspace, 'node_modules'));
}

for (const workspace of filtered ? [realpathSync(CI_SCRIPTS)] : workspaces)
  checkWorkspace(workspace);
for (const modules of pending) {
  if (!existsSync(modules)) continue;
  const installed = directories(modules).flatMap((name) =>
    name.startsWith('@')
      ? directories(join(modules, name)).map((dependency) => join(name, dependency))
      : [name],
  );
  for (const dependency of installed) {
    const dir = realpathSync(join(modules, dependency));
    if (workspaces.has(dir)) {
      checkWorkspace(dir);
      continue;
    }
    if (seen.has(dir)) continue;
    seen.add(dir);

    const { name, version, engines: requirements, scripts = {}, gypfile } = readManifest(dir);
    const identity = `${name}@${version}`;
    packages++;
    if (requirements?.node !== undefined) {
      engines++;
      checkEngine(identity, requirements.node);
    }

    const [entry, storeModules, ...parts] = relative(STORE, dir).split(sep);
    const inStore = storeModules === 'node_modules' && entry !== '..';
    if (inStore) pending.add(join(STORE, entry, storeModules));
    pending.add(join(dir, 'node_modules'));
    if (inStore && parts.includes('node_modules')) continue;

    const registryKey = identity.replace('/', '+');
    const registry =
      inStore && (entry === registryKey || entry.replace(/\+[a-f0-9]{16}$/, '') === registryKey);
    if (!registry) {
      failures.add(`${identity} is not a registry package in Bun's isolated store`);
    }
    const hooks = INSTALL_HOOKS.flatMap((hook) => (scripts[hook] ? [[hook, scripts[hook]]] : []));
    if (
      !scripts.preinstall &&
      !scripts.install &&
      gypfile !== false &&
      existsSync(join(dir, 'binding.gyp'))
    ) {
      hooks.push(['install', 'node-gyp rebuild']);
    }
    if (registry && root.trustedDependencies?.includes(name)) continue;
    for (const [hook, command] of hooks) {
      if (registry && REVIEWED_BLOCKED.get(`${identity}:${hook}`) === command) {
        reviewedBlocked++;
      } else {
        failures.add(`${identity} has an unreviewed ${hook} script; review it without enabling it`);
      }
    }
  }
}

if (failures.size > 0) {
  console.error([...failures].sort().join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    `Install checked: ${packages} packages, ${engines} dependency Node ranges, blocked hooks reviewed: ${reviewedBlocked}`,
  );
  if (mode === '--prepare' && existsSync('node_modules/husky')) {
    const { default: installHusky } = await import('husky');
    const result = installHusky();
    if (result) console.log(result);
  }
}
