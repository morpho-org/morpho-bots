import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const scriptsDirectory = fileURLToPath(new URL('.', import.meta.url))

const readJson = async path => JSON.parse(await readFile(path, 'utf8'))

test('the root test command runs every Node playground suite after the Vitest unit suite', async () => {
  const [rootPackage, quoterBotPackage, scriptNames] = await Promise.all([
    readJson(join(root, 'package.json')),
    readJson(join(root, 'bots/quoter/package.json')),
    readdir(scriptsDirectory)
  ])

  assert.equal(rootPackage.scripts.test, 'vitest run && bun run --cwd bots/quoter playground:test')
  assert.equal(
    quoterBotPackage.scripts['playground:test'],
    'node --test scripts/playground-atomic-publish.test.mjs scripts/playground-build.test.mjs scripts/playground-process.test.mjs scripts/playground-serve.test.mjs scripts/playground-smoke-suite.test.mjs scripts/playground-smoke.test.mjs'
  )
  assert.equal(
    quoterBotPackage.scripts['playground:smoke:test'],
    'node --test scripts/playground-smoke.browser.mjs'
  )

  const nodeTests = scriptNames.filter(
    name => /\.test\.mjs$/.test(name) && name !== 'playground-smoke-suite.test.mjs'
  )
  for (const name of nodeTests)
    assert.ok(quoterBotPackage.scripts['playground:test'].includes(name))
  const nodeSources = await Promise.all(
    nodeTests.map(name => readFile(join(scriptsDirectory, name), 'utf8'))
  )
  for (const source of nodeSources) {
    assert.doesNotMatch(source, /after Chromium readiness/)
    assert.doesNotMatch(source, /two complete smoke runs/)
    assert.doesNotMatch(source, /test\.skip/)
  }

  const browserSource = await readFile(
    join(scriptsDirectory, 'playground-smoke.browser.mjs'),
    'utf8'
  )
  assert.match(browserSource, /from 'node:test'/)
  assert.match(browserSource, /\['SIGTERM', 'SIGINT'\]/)
  assert.match(browserSource, /\$\{signal\} after Chromium readiness/)
  assert.match(browserSource, /mobile Chromium smoke remains deployable/)
  assert.match(browserSource, /PLAYGROUND_SMOKE_VIEWPORT: 'mobile'/)
  assert.match(browserSource, /two complete smoke runs/)
})

test('browser lifecycle uses separate bounded build, startup, body, UI, CDP, and cleanup budgets', async () => {
  const [smokeSource, browserSource] = await Promise.all([
    readFile(join(scriptsDirectory, 'playground-smoke.mjs'), 'utf8'),
    readFile(join(scriptsDirectory, 'playground-smoke.browser.mjs'), 'utf8')
  ])

  assert.match(smokeSource, /smokeBudgets\(process\.env\)/)
  assert.match(smokeSource, /const ownedDirectories = new Set\(\)/)
  assert.match(smokeSource, /TMPDIR: runTemporaryRoot/)
  assert.doesNotMatch(smokeSource, /new Set\(\[join\(root, 'playground\/dist'\)\]\)/)
  assert.match(smokeSource, /runBounded\([\s\S]*fresh playground build/)
  assert.match(smokeSource, /const startupDeadline = performance\.now\(\) \+ startupTimeout/)
  assert.match(smokeSource, /disposeResult: openedSocket => openedSocket\.close\(\)/)
  assert.match(smokeSource, /createCdpClient\(socket/)
  assert.match(smokeSource, /Accessibility\.getFullAXTree/)
  assert.match(smokeSource, /\/json\/new\?about:blank/)
  assert.doesNotMatch(smokeSource, /\/json\/new\?http:\/\/127\.0\.0\.1/)
  assert.match(smokeSource, /phaseDeadline = performance\.now\(\) \+ bodyTimeout/)
  assert.match(smokeSource, /uiReadiness\('clipboard fallback status'\)/)
  assert.match(smokeSource, /description: 'smoke cleanup'/)
  assert.doesNotMatch(smokeSource, /browserReadiness\('clipboard fallback status'\)/)
  assert.match(browserSource, /smokeBudgets\(process\.env\)/)
  assert.match(browserSource, /timeoutMs: outerReadinessTimeout/)
  assert.match(browserSource, /timeout: browserTestTimeout/g)
  assert.match(browserSource, /signalSmokeEntrypoint\(run, 'SIGTERM'\)/)
  assert.doesNotMatch(browserSource, /smoke\.kill\('SIGKILL'\)/)
  assert.match(smokeSource, /const expectedPersistencePhases = Object\.freeze\(\[/)
  for (const phase of [
    'initial baseline',
    'collection edits',
    'invalid and valid edits',
    'preview edit',
    'share copy',
    'clipboard fallback',
    'runtime preview edits',
    'import',
    'export and before share navigation',
    'share document before reload',
    'share reload before malformed navigation',
    'malformed document before reload',
    'malformed reload before oversized navigation',
    'oversized document before reload',
    'final oversized reload'
  ]) {
    assert.equal(smokeSource.match(new RegExp(`'${phase}'`, 'g'))?.length, 2, phase)
  }
  assert.match(smokeSource, /const expectedPersistenceDocumentOrdinals = Object\.freeze\(\[/)
  assert.match(smokeSource, /assertPersistencePhaseContract\(documentSnapshots\)/)
  assert.match(smokeSource, /assertPersistencePhaseContract\(mutationProofs\)/)
  assert.match(smokeSource, /uiReadiness\('End-key tab selection'\)/)
  assert.match(smokeSource, /active: 'tab-ladder-string'/)
  assert.match(smokeSource, /selected: 'tab-ladder-string'/)
  assert.match(smokeSource, /panel: 'panel-ladder-string'/)
})

test('root JavaScript lint discovers authored modules and keeps the smoke unused-import check', async () => {
  const rootPackage = await readJson(join(root, 'package.json'))
  assert.match(rootPackage.scripts.lint, /bun run lint:javascript/)

  const cwd = await mkdtemp(join(tmpdir(), 'playground-smoke-lint-'))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const lint = () =>
    spawnSync('bun', ['run', 'lint:javascript'], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd) }
    })
  try {
    await mkdir(join(cwd, 'packages'))
    await symlink(
      join(root, 'packages/oxlint-plugin'),
      join(cwd, 'packages/oxlint-plugin'),
      'junction'
    )
    await writeFile(
      join(cwd, 'package.json'),
      JSON.stringify({ scripts: { 'lint:javascript': rootPackage.scripts['lint:javascript'] } })
    )

    assert.equal(lint().status, 128)
    git('init', '--quiet')
    await writeFile(join(cwd, '.gitignore'), 'ignored.mjs\n')
    const violatesBothRules = [
      '// First line of prose.',
      '// Second line of prose.',
      '// Third line of prose.',
      '// Fourth line of prose.',
      'export function total(a, b, c, d) { return a + b + c + d }'
    ].join('\n')
    await writeFile(join(cwd, 'ignored.mjs'), violatesBothRules)
    const empty = lint()
    assert.equal(empty.status, 0, empty.stderr)

    await copyFile(join(root, '.oxlintrc.javascript.json'), join(cwd, '.oxlintrc.javascript.json'))
    const smoke = 'playground-smoke-persistence.error.mjs'
    const cleanSource = await readFile(join(scriptsDirectory, smoke), 'utf8')
    await writeFile(join(cwd, smoke), cleanSource)
    git('add', '--', smoke)
    const clean = lint()
    assert.equal(clean.status, 0, clean.stderr)

    await writeFile(
      join(cwd, smoke),
      `import { readFile as deliberatelyUnusedReadFile } from 'node:fs/promises'\n${cleanSource}`
    )
    await writeFile(join(cwd, '-new module.mjs'), violatesBothRules)
    const invalid = lint()
    const output = invalid.stdout + invalid.stderr
    assert.equal(invalid.status, 1, output)
    assert.match(output, /bounded-comment-size[\s\S]*-new module\.mjs/)
    assert.match(output, /max-params[\s\S]*-new module\.mjs/)
    assert.match(output, /no-unused-vars[\s\S]*deliberatelyUnusedReadFile/)
    assert.doesNotMatch(output, /ignored\.mjs/)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('transition guards are live and cross-document diagnostics use the detecting phase', async () => {
  const smokeSource = await readFile(join(scriptsDirectory, 'playground-smoke.mjs'), 'utf8')

  assert.match(smokeSource, /history\.replaceState = \(\.\.\.args\) =>/)
  assert.match(smokeSource, /assertCleanBeforeTransition\('history\.replaceState'\)/)
  assert.doesNotMatch(smokeSource, /__assertPersistenceCleanBeforeTransition/)
  assert.doesNotMatch(smokeSource, /activityPhase/)
})

test('expected persistence failures use one isolated typed tooling error', async () => {
  const [smokeSource, errorSource] = await Promise.all([
    readFile(join(scriptsDirectory, 'playground-smoke.mjs'), 'utf8'),
    readFile(join(scriptsDirectory, 'playground-smoke-persistence.error.mjs'), 'utf8').catch(
      () => ''
    )
  ])

  assert.match(
    errorSource,
    /export class PlaygroundSmokePersistenceError extends Error[\s\S]*this\.name = 'PlaygroundSmokePersistenceError'/
  )
  assert.match(smokeSource, /import \{ PlaygroundSmokePersistenceError \}/)
  assert.match(smokeSource, /throw new PlaygroundSmokePersistenceError/g)
})
