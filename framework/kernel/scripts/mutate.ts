import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';

import { MUTATIONS } from './mutations';

const packageDir = path.resolve(import.meta.dirname, '..');
const REDUCER = 'src/kernel.ts';
const REPORT = 'traces.json';
const STDERR_TAIL = 2000;
const DEADLINE_FACTOR = 10;
const DEADLINE_FLOOR_MS = 5000;

class MutationPassError extends Error {
  override name = 'MutationPassError';
}

const lanes: string[] = [];
const running = new Set<ChildProcess>();
let deadline: number | undefined;
const stop = (vitest: ChildProcess) => {
  try {
    process.kill(-vitest.pid!, 'SIGKILL');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    for (const vitest of running) stop(vitest);
    for (const dir of lanes) rmSync(dir, { recursive: true, force: true });
    process.kill(process.pid, signal);
  });
}

/** Resolves true when every trace passes and false when one fails; any other ending rejects. */
const runTraces = async (dir: string) => {
  const report = path.join(dir, REPORT);
  rmSync(report, { force: true });
  const vitest = spawn(
    path.join(packageDir, 'node_modules/.bin/vitest'),
    [
      'run',
      '--root',
      dir,
      '--bail=1',
      '--maxWorkers=1',
      '--reporter=json',
      `--outputFile=${report}`,
    ],
    { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  running.add(vitest);
  let late = false;
  const timer =
    deadline === undefined
      ? undefined
      : setTimeout(() => {
          late = stop(vitest);
        }, deadline);
  let stderr = '';
  vitest.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
  });
  const [code, signal] = (await once(vitest, 'close').finally(() => {
    clearTimeout(timer);
    running.delete(vitest);
  })) as [number | null, NodeJS.Signals | null];
  if (code === 0) return true;
  const { numFailedTests = 0, testResults = [] } = existsSync(report)
    ? (JSON.parse(readFileSync(report, 'utf8')) as {
        numFailedTests?: number;
        testResults?: { message?: string }[];
      })
    : {};
  if (code === 1 && numFailedTests > 0) return false;
  if (late)
    throw new MutationPassError(
      `the traces ran past the ${Math.round(deadline! / 1000)} s deadline`,
    );
  const reason = testResults.find(({ message }) => message)?.message ?? stderr.trim();
  throw new MutationPassError(
    `the traces ended ${signal ?? `with code ${code}`} without a failing test${reason ? `: ${reason}` : ''}`,
  );
};

const only = process.env.MUTATION;
const chosen = MUTATIONS.filter(({ id }) => only === undefined || id === only);
if (chosen.length === 0) throw new MutationPassError(`no mutation is named '${only}'`);
const queue = [...chosen];
const addLane = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kernel-mutate-'));
  lanes.push(dir);
  for (const entry of ['src', 'test', 'package.json', 'tsconfig.json', 'vitest.config.ts']) {
    cpSync(path.join(packageDir, entry), path.join(dir, entry), {
      recursive: true,
      filter: (source) => source !== path.join(packageDir, 'test/scripts'),
    });
  }
  symlinkSync(path.join(packageDir, 'node_modules'), path.join(dir, 'node_modules'));
};

const originals = new Map<string, string>();
const originalOf = (file: string) => {
  if (!originals.has(file)) originals.set(file, readFileSync(path.join(lanes[0]!, file), 'utf8'));
  return originals.get(file)!;
};
const apply = (text: string, edit: Readonly<{ find: string; replace: string }>) =>
  text.split(edit.find).length === 2 ? text.replace(edit.find, edit.replace) : undefined;
const caughtWith = async (dir: string, file: string, text: string) => {
  writeFileSync(path.join(dir, file), text);
  const caught = !(await runTraces(dir));
  writeFileSync(path.join(dir, file), originalOf(file));
  return caught;
};
const verdictOf = async (dir: string, mutation: (typeof MUTATIONS)[number]) => {
  const file = mutation.file ?? REDUCER;
  const mutated = apply(originalOf(file), mutation);
  const cover = mutation.coveredBy;
  const covered = cover && mutated !== undefined ? apply(mutated, cover) : undefined;
  if (mutated === undefined || (cover && covered === undefined)) return 'UNMATCHED';
  if (await caughtWith(dir, file, mutated)) return 'caught  ';
  if (covered !== undefined && (await caughtWith(dir, file, covered))) return 'covered ';
  return 'SURVIVED';
};

try {
  while (lanes.length < Math.min(availableParallelism(), chosen.length)) addLane();
  const started = performance.now();
  if (!(await runTraces(lanes[0]!)))
    throw new MutationPassError('the traces fail without any mutation');
  deadline = Math.max(DEADLINE_FACTOR * (performance.now() - started), DEADLINE_FLOOR_MS);
  let caught = 0;
  const settled = await Promise.allSettled(
    lanes.map(async (dir) => {
      try {
        for (let mutation = queue.shift(); mutation; mutation = queue.shift()) {
          const { id } = mutation;
          const verdict = await verdictOf(dir, mutation).catch((error: unknown) => {
            throw new MutationPassError(`mutation '${id}' got no verdict`, { cause: error });
          });
          console.log(`${verdict} ${id}`);
          if (verdict === 'caught  ' || verdict === 'covered ') caught += 1;
        }
      } catch (error) {
        queue.length = 0;
        throw error;
      }
    }),
  );
  const failure = settled.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  console.log(`${caught} of ${chosen.length} mutations caught or covered`);
  if (caught < chosen.length) process.exitCode = 1;
} finally {
  for (const dir of lanes) rmSync(dir, { recursive: true, force: true });
}
