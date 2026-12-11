import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { parse, parseAllDocuments } from 'yaml';

const chartPath = fileURLToPath(new URL('../../helm/midnight-liquidation/', import.meta.url));

const renderAs = async (release: string, ...extra: string[]) => {
  const { stdout } = await promisify(execFile)('helm', [
    'template',
    release,
    chartPath,
    '--set',
    'image.repository=example/midnight-liquidation',
    '--set',
    'image.tag=deadbeef',
    '--set',
    'serviceAccount.name=midnight-liquidation',
    '--set',
    'serviceAccount.roleArn=arn:aws:iam::000000000000:role/midnight-liquidation',
    '--set',
    'runtimeSecret.key=midnight-liquidation/runtime',
    ...extra,
  ]);
  return stdout;
};

const render = (...extra: string[]) => renderAs('bot-8453', ...extra);

const claimNameOf = async (release: string, ...extra: string[]) =>
  parse(await renderAs(release, '--show-only', 'templates/pvc.yaml', ...extra)).metadata
    .name as string;

const renderStatefulSet = (...extra: string[]) =>
  render('--show-only', 'templates/statefulset.yaml', ...extra);

describe('midnight-liquidation Helm chart', () => {
  it('bounds the state claim name to 63 characters without merging long releases', async () => {
    const long = 'a'.repeat(50);
    const [short, first, second] = await Promise.all([
      claimNameOf('bot-8453'),
      claimNameOf(long),
      claimNameOf(`${long.slice(1)}b`),
    ]);

    expect(short).toBe('bot-8453-midnight-liquidation-state');
    expect(first).toBe(`${'a'.repeat(48)}-879339c0-state`);
    expect(second?.length).toBe(63);
    expect(second).not.toBe(first);
  }, 30_000);

  it('renders replicas 0 or 1 and rejects anything else', async () => {
    await expect(renderStatefulSet()).resolves.toContain('  replicas: 1\n');
    await expect(renderStatefulSet('--set-string', 'replicas=0')).resolves.toContain(
      '  replicas: 0\n',
    );
    for (const flag of [
      ['--set', 'replicas=2'],
      ['--set-string', 'replicas=3e0'],
      ['--set-string', 'replicas=1.0'],
    ]) {
      await expect(renderStatefulSet(...flag)).rejects.toThrow(
        'midnight-liquidation: replicas must be 0 or 1',
      );
    }
  }, 30_000);

  it('gives a stopping pod two minutes to settle what the kernel holds', async () => {
    const grace = async (...args: string[]) =>
      parse(await renderStatefulSet(...args)).spec.template.spec.terminationGracePeriodSeconds;
    expect(await grace()).toBe(120);
    expect(await grace('--set', 'terminationGracePeriodSeconds=150')).toBe(150);
  }, 30_000);

  it('keeps its state claim name whatever names an operator overrides', async () => {
    expect(
      await claimNameOf(
        'bot-8453',
        '--set',
        'nameOverride=other',
        '--set',
        'fullnameOverride=other',
      ),
    ).toBe('bot-8453-midnight-liquidation-state');
  }, 30_000);

  it('keeps the ordered StatefulSet and avoids Deployments', async () => {
    const resources = parseAllDocuments(await render()).map((document) => document.toJS());
    expect(resources.find((resource) => resource.kind === 'StatefulSet')).toMatchObject({
      metadata: { name: 'bot-8453-midnight-liquidation' },
      spec: { podManagementPolicy: 'OrderedReady' },
    });
    expect(resources.some((resource) => resource.kind === 'Deployment')).toBe(false);
  }, 30_000);

  it('keeps the kernel ledger on a standalone claim that outlives the release', async () => {
    const resources = parseAllDocuments(await render()).map((document) => document.toJS());
    const pvc = resources.find((resource) => resource.kind === 'PersistentVolumeClaim');
    expect(pvc).toMatchObject({
      metadata: {
        name: 'bot-8453-midnight-liquidation-state',
        annotations: {
          'helm.sh/resource-policy': 'keep',
          'argocd.argoproj.io/sync-options': 'Delete=false,Prune=false',
        },
      },
      spec: { storageClassName: 'tools-gp3', resources: { requests: { storage: '10Gi' } } },
    });
    const statefulSet = resources.find((resource) => resource.kind === 'StatefulSet');
    expect(statefulSet.spec.volumeClaimTemplates).toBeUndefined();
    expect(statefulSet.spec.template.spec.volumes).toContainEqual(
      expect.objectContaining({
        name: 'state',
        persistentVolumeClaim: { claimName: pvc.metadata.name },
      }),
    );
    const overridden = parse(
      await render(
        '--show-only',
        'templates/pvc.yaml',
        '--set',
        'state.storageClass=other,state.size=20Gi',
      ),
    );
    expect(overridden.spec).toMatchObject({
      storageClassName: 'other',
      resources: { requests: { storage: '20Gi' } },
    });
    await expect(render('--set', 'state.storageClass=null')).rejects.toThrow(
      'state.storageClass is required',
    );
    await expect(render('--set', 'state.size=null')).rejects.toThrow('state.size is required');
  }, 30_000);

  it('mounts the state volume where KERNEL_STATE_DIR points, writable by the bot', async () => {
    const pod = parse(await renderStatefulSet()).spec.template.spec;
    const container = pod.containers.find(
      ({ name }: { name: string }) => name === 'midnight-liquidation',
    );
    const state = container.volumeMounts.find(({ name }: { name: string }) => name === 'state');
    expect(state.mountPath).toMatch(/^\//);
    expect(state.readOnly ?? false).toBe(false);
    expect(container.env).toContainEqual({ name: 'KERNEL_STATE_DIR', value: state.mountPath });
    expect(pod.securityContext).toMatchObject({
      runAsGroup: 1000,
      fsGroup: 1000,
      fsGroupChangePolicy: 'OnRootMismatch',
    });
    await expect(
      renderStatefulSet(
        '--set',
        'env[0].name=KERNEL_STATE_DIR',
        '--set',
        'env[0].value=/elsewhere',
      ),
    ).rejects.toThrow('env must not set KERNEL_STATE_DIR');
  }, 30_000);

  it('sets the journal run cap from the state values, and refuses one set in env', async () => {
    const [rendered, raised] = await Promise.all([
      renderStatefulSet(),
      renderStatefulSet('--set-string', 'state.journalRunCapBytes=2147483648'),
    ]);

    expect(rendered).toContain(
      '            - name: JOURNAL_RUN_CAP_BYTES\n              value: "1073741824"\n',
    );
    expect(raised).toContain('value: "2147483648"');
    await expect(
      renderStatefulSet('--set', 'env[0].name=JOURNAL_RUN_CAP_BYTES', '--set', 'env[0].value=1'),
    ).rejects.toThrow('env must not set JOURNAL_RUN_CAP_BYTES');
    await expect(renderStatefulSet('--set', 'state.journalRunCapBytes=null')).rejects.toThrow(
      'state.journalRunCapBytes is required',
    );
    for (const invalid of [
      '--set-json=state.journalRunCapBytes=67108864.5',
      '--set=state.journalRunCapBytes=1073741824',
      '--set-string=state.journalRunCapBytes=1Gi',
    ])
      await expect(renderStatefulSet(invalid)).rejects.toThrow(
        'state.journalRunCapBytes must be a quoted whole number of bytes',
      );
  }, 30_000);
});
