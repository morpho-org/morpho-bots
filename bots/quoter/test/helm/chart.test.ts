import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const readChartFile = (path: string) =>
  readFile(new URL(`../../helm/quoter-bot/${path}`, import.meta.url), 'utf8');
const chart = fileURLToPath(new URL('../../helm/quoter-bot/', import.meta.url));
const render = async (
  values: Record<string, unknown> = {},
  release = 'quoter-bot',
  ...flags: string[]
) => {
  const { stdout } = await promisify(execFile)('helm', [
    'template',
    release,
    chart,
    ...Object.entries(values).flatMap(([key, value]) => [
      '--set-json',
      `${key}=${JSON.stringify(value)}`,
    ]),
    ...flags,
  ]);
  return Object.fromEntries(
    parseAllDocuments(stdout).map((doc) => {
      if (doc.errors.length) throw doc.errors[0];
      return [doc.get('kind'), doc.toJS()];
    }),
  );
};
let defaults: Awaited<ReturnType<typeof render>>;
const externalSecret = { enabled: true, remoteKey: 'quoter/prd', region: 'eu-west-1' };
const serviceAccount = { create: true, annotations: { 'eks.amazonaws.com/role-arn': 'test-role' } };

describe('quoter-bot Helm chart', () => {
  beforeAll(async () => {
    defaults = await render();
  });

  it('mounts the config it passes on the command line', async () => {
    const { StatefulSet, Secret } = await render({ config: { chain: { id: 8453 } } });
    const pod = StatefulSet.spec.template.spec;
    const container = pod.containers[0];
    const path = '/repo/bots/quoter-bot/quoter-bot.yaml';
    expect(container.args).toEqual(['--config', path, 'start', '--verbose']);
    expect(container.volumeMounts).toContainEqual(
      expect.objectContaining({ name: 'config', mountPath: path, subPath: 'quoter-bot.yaml' }),
    );
    expect(pod.volumes).toContainEqual({
      name: 'config',
      secret: { secretName: Secret.metadata.name },
    });
    expect(Secret.data['quoter-bot.yaml']).toBeTypeOf('string');
  });

  it('keeps the maker key out of kubectl argv in the quickstart', async () => {
    const readme = await readChartFile('README.md');

    expect(readme).not.toContain('--from-literal=makerPrivateKey');
    expect(readme).toContain('read -rs MAKER_PRIVATE_KEY');
    expect(readme).toContain('--from-file=makerPrivateKey=/dev/stdin');
  });

  it('runs the singleton writer behind its portless headless Service', () => {
    expect(defaults.Deployment).toBeUndefined();
    expect(defaults.StatefulSet.spec.serviceName).toBe(defaults.Service.metadata.name);
    expect(defaults.Service.spec.clusterIP).toBe('None');
    expect(defaults.Service.spec.ports).toBeUndefined();
  });

  it('renders replicas 0 or 1 and rejects anything else', async () => {
    expect(defaults.StatefulSet.spec.replicas).toBe(1);
    expect((await render({ replicas: '0' })).StatefulSet.spec.replicas).toBe(0);
    for (const replicas of [2, '3e0', '1.0']) {
      await expect(render({ replicas })).rejects.toThrow('replicas must be 0 or 1');
    }
  });

  it('allows enough time for the configured markets to withdraw before shutdown', async () => {
    expect(defaults.StatefulSet.spec.template.spec.terminationGracePeriodSeconds).toBe(1020);
    for (const [config, seconds] of [
      [{ chain: { id: 8453 } }, 1020],
      [
        {
          setup: { transactionReceiptTimeoutMs: 900001 },
          bootstrap: [{}, {}],
          ladder: { rungCount: 3, markets: [{}, { groupMode: 'per-book' }] },
        },
        18140,
      ],
    ] as const) {
      const { StatefulSet } = await render({ config, terminationGracePeriodSeconds: 1 });
      expect(StatefulSet.spec.template.spec.terminationGracePeriodSeconds).toBe(seconds);
    }
  });

  it('keeps the managed state claim on upgrades unless an existing claim is selected', async () => {
    expect(await readChartFile('templates/pvc.yaml')).not.toContain('lookup');
    for (const retain of [true, false]) {
      const { PersistentVolumeClaim, StatefulSet } = await render(
        { persistence: { retain } },
        'quoter-bot',
        '--is-upgrade',
      );
      expect(PersistentVolumeClaim.metadata.name).toBe(
        defaults.PersistentVolumeClaim.metadata.name,
      );
      expect(StatefulSet.spec.template.spec.volumes).toContainEqual({
        name: 'state',
        persistentVolumeClaim: { claimName: PersistentVolumeClaim.metadata.name },
      });
    }
    const { PersistentVolumeClaim, StatefulSet } = await render({
      persistence: { existingClaim: 'existing-ledger' },
    });
    expect(PersistentVolumeClaim).toBeUndefined();
    expect(StatefulSet.spec.template.spec.volumes).toContainEqual({
      name: 'state',
      persistentVolumeClaim: { claimName: 'existing-ledger' },
    });
    const disabled = await render({ persistence: { enabled: false } });
    expect(disabled.PersistentVolumeClaim).toBeUndefined();
    expect(disabled.StatefulSet.spec.template.spec.volumes).toContainEqual({
      name: 'state',
      emptyDir: {},
    });
  });

  it('pins scheduling to the published image architecture', async () => {
    const { StatefulSet } = await render({
      nodeSelector: { 'kubernetes.io/arch': 'arm64', zone: 'west' },
    });
    expect(StatefulSet.spec.template.spec.nodeSelector).toEqual({
      'kubernetes.io/arch': 'amd64',
      zone: 'west',
    });
  });

  it('rolls the pod when chart-managed service-account annotations change', async () => {
    const checksum = async (role: string) =>
      (await render({ serviceAccount: { create: true, annotations: { role } } })).StatefulSet.spec
        .template.metadata.annotations['checksum/serviceaccount'];
    const first = await checksum('first');
    expect(first).toBeTypeOf('string');
    const second = await checksum('second');
    expect(second).toBeTypeOf('string');
    expect(second).not.toBe(first);
  });

  it('rejects upgrades that would rename the installed singleton', async () => {
    const { ConfigMap } = await render({ fullnameOverride: 'renamed-writer' });
    expect(defaults.ConfigMap.metadata.name).toBe('quoter-bot-19804c4c-quoter-bot-fullname');
    expect(ConfigMap.metadata.name).toBe(defaults.ConfigMap.metadata.name);
    expect(ConfigMap.data.fullname).toBe('renamed-writer');
    expect(defaults.ConfigMap.data.fullname).toBe('quoter-bot');
    const statefulSet = await readChartFile('templates/statefulset.yaml');

    const releaseFullname = await readChartFile('templates/release-fullname.yaml');

    expect(statefulSet).toContain(
      'lookup "v1" "ConfigMap" .Release.Namespace (include "quoter-bot.releaseFullnameConfigMapName" .)',
    );
    expect(statefulSet).not.toContain('lookup "apps/v1" "StatefulSet"');
    expect(statefulSet).toContain('{{- fail (printf');
    expect(statefulSet).toContain('helm uninstall --wait');
    expect(statefulSet).toContain('persistence.existingClaim');
    expect(releaseFullname).toContain(
      'name: {{ include "quoter-bot.releaseFullnameConfigMapName" . | quote }}',
    );
    expect(releaseFullname).toContain('fullname: {{ include "quoter-bot.fullname" . | quote }}');
  });

  it('pins one chain identity per release without changing immutable selectors', async () => {
    const label = 'quoter-bot.morpho.org/chain-id';
    expect(defaults.ConfigMap.data).not.toHaveProperty('chain-id');
    for (const values of [
      { config: { chain: { id: 1 } } },
      { existingConfigSecret: 'eth-config', instance: { chainId: '1' } },
    ]) {
      const { StatefulSet, ConfigMap } = await render(values);
      expect(ConfigMap.data['chain-id']).toBe('1');
      expect(StatefulSet.spec.template.metadata.labels[label]).toBe('1');
      expect(StatefulSet.spec.selector).toEqual(defaults.StatefulSet.spec.selector);
    }
    await expect(
      render({ instance: { chainId: 1 }, config: { chain: { id: 8453 } } }),
    ).rejects.toThrow('does not match config.chain.id');
    const template = await readChartFile('templates/statefulset.yaml');
    expect(template).toContain('dig "chain-id" $chainId');
    expect(template).toContain('Install a separate Helm release');
  });

  it('reserves the PVC retention annotation while retain is enabled', async () => {
    const { PersistentVolumeClaim } = await render({
      persistence: { annotations: { 'helm.sh/resource-policy': 'delete', team: 'operators' } },
    });
    expect(PersistentVolumeClaim.metadata.annotations).toEqual({
      'helm.sh/resource-policy': 'keep',
      team: 'operators',
    });
  });

  it('prevents custom env from detaching the ledger from its state volume', async () => {
    const { StatefulSet } = await render({
      env: [
        { name: 'XDG_STATE_HOME', value: '/other' },
        { name: 'OTHER', value: 'ok' },
      ],
    });
    const container = StatefulSet.spec.template.spec.containers[0];
    expect(
      container.env.filter((entry: { name: string }) => entry.name === 'XDG_STATE_HOME'),
    ).toEqual([{ name: 'XDG_STATE_HOME', value: '/state' }]);
    expect(container.volumeMounts).toContainEqual({ name: 'state', mountPath: '/state' });
    expect(container.env).toContainEqual({ name: 'OTHER', value: 'ok' });
  });

  it('grants only the init container the privileges needed to chown the state volume', async () => {
    const { StatefulSet } = await render({
      podSecurityContext: { runAsUser: 1002, runAsGroup: 2003 },
    });
    const pod = StatefulSet.spec.template.spec;
    expect(pod.securityContext).not.toHaveProperty('fsGroup');
    expect(pod.securityContext).not.toHaveProperty('fsGroupChangePolicy');
    const init = pod.initContainers[0];
    expect(init.command).toEqual(['/usr/bin/chown', '-R', '1002:2003', '/state']);
    expect(init.securityContext).toMatchObject({
      runAsUser: 0,
      allowPrivilegeEscalation: false,
      capabilities: { add: ['CHOWN', 'DAC_OVERRIDE'], drop: ['ALL'] },
    });
    expect(pod.securityContext.runAsNonRoot).toBe(true);
  });

  it('adds an upgrade restart annotation only when requested', async () => {
    const key = 'quoter-bot.morpho.org/restarted-at';
    const upgrade = await render({}, 'quoter-bot', '--is-upgrade');
    expect(upgrade.StatefulSet.spec.template.metadata.annotations?.[key]).toBeUndefined();
    const { StatefulSet } = await render(
      { forceRestartOnUpgrade: true },
      'quoter-bot',
      '--is-upgrade',
    );
    expect(StatefulSet.spec.template.metadata.annotations[key]).toBeTypeOf('string');
  });

  it('keeps selectors stable under a name override', async () => {
    const { StatefulSet, Service } = await render(
      { nameOverride: 'other', podLabels: { team: 'operators' } },
      'other-release',
    );
    const labels = {
      'app.kubernetes.io/name': 'quoter-bot',
      'app.kubernetes.io/instance': 'other-release',
    };
    expect(StatefulSet.spec.selector.matchLabels).toEqual(labels);
    expect(Service.spec.selector).toEqual(labels);
    expect(StatefulSet.spec.template.metadata.labels).toMatchObject({
      ...labels,
      team: 'operators',
    });
  });

  it('uses a dedicated service account only when enabled, without mounting its token', async () => {
    expect(defaults.ServiceAccount).toBeUndefined();
    const { StatefulSet, ServiceAccount } = await render({
      serviceAccount: { create: true, name: 'signer' },
    });
    expect(ServiceAccount.metadata.name).toBe('signer');
    expect(ServiceAccount.automountServiceAccountToken).toBe(false);
    expect(StatefulSet.spec.template.spec).toMatchObject({
      serviceAccountName: 'signer',
      automountServiceAccountToken: false,
    });
  });

  it('bounds suffixed names without merging resources with the same long prefix', async () => {
    const names = async (suffix: string) => {
      const docs = await render(
        {
          fullnameOverride: 'x'.repeat(62) + suffix,
          config: { chain: { id: 8453 } },
          externalSecret,
          serviceAccount,
        },
        'r'.repeat(52) + suffix,
      );
      return Object.fromEntries(
        ['ConfigMap', 'PersistentVolumeClaim', 'Secret', 'SecretStore', 'ExternalSecret'].map(
          (kind) => [kind, docs[kind].metadata.name],
        ),
      );
    };
    const first = await names('a');
    const second = await names('b');
    expect(first).toMatchObject({
      ConfigMap: 'rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-60248a74-quoter-bot-fullname',
      PersistentVolumeClaim: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-36a2af27-state',
    });
    for (const [kind, name] of Object.entries(first)) {
      expect(name).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
      expect(name).not.toBe(second[kind]);
    }
  });

  it('wires the runtime Secret from Secrets Manager only when enabled', async () => {
    expect(defaults.SecretStore).toBeUndefined();
    expect(defaults.ExternalSecret).toBeUndefined();
    expect(defaults.StatefulSet.spec.template.spec.containers[0].envFrom).toBeUndefined();
    const { StatefulSet, ExternalSecret, SecretStore } = await render({
      externalSecret,
      serviceAccount,
      envFrom: [{ configMapRef: { name: 'extra' } }],
    });
    const secret = ExternalSecret.spec.target.name;
    expect(secret).toBeTypeOf('string');
    expect(ExternalSecret.spec).toMatchObject({
      target: { deletionPolicy: 'Delete' },
      dataFrom: [{ extract: { key: externalSecret.remoteKey } }],
      secretStoreRef: { kind: 'SecretStore', name: SecretStore.metadata.name },
    });
    expect(SecretStore.spec.provider.aws).toMatchObject({
      service: 'SecretsManager',
      region: externalSecret.region,
      auth: {
        jwt: { serviceAccountRef: { name: StatefulSet.spec.template.spec.serviceAccountName } },
      },
    });
    expect(StatefulSet.spec.template.spec.containers[0].envFrom).toEqual([
      { configMapRef: { name: 'extra' } },
      { secretRef: { name: secret } },
    ]);
    expect(StatefulSet.metadata.annotations['secret.reloader.stakater.com/reload']).toBe(secret);
  });

  it.each([
    ['serviceAccount.create', { serviceAccount: { create: false } }],
    ['eks.amazonaws.com/role-arn', { serviceAccount: { create: true } }],
    ['externalSecret.remoteKey', { externalSecret: { ...externalSecret, remoteKey: '' } }],
    ['externalSecret.region', { externalSecret: { ...externalSecret, region: '' } }],
  ])('refuses to render an ExternalSecret without %s', async (field, overrides) => {
    await expect(render({ serviceAccount, externalSecret, ...overrides })).rejects.toThrow(field);
  });

  it('accepts a null envFrom override', async () => {
    const { StatefulSet } = await render({ envFrom: null });
    expect(StatefulSet.spec.template.spec.containers[0].envFrom).toBeUndefined();
  });

  it('keeps numeric-looking resource names and image tags as strings', async () => {
    const { StatefulSet } = await render({
      fullnameOverride: '1234',
      priorityClassName: '12',
      existingConfigSecret: '34',
      persistence: { existingClaim: '56' },
      image: { repository: 12345, tag: 67890 },
    });
    const pod = StatefulSet.spec.template.spec;
    expect(StatefulSet.metadata.name).toBe('1234');
    expect(pod.priorityClassName).toBe('12');
    expect(pod.volumes).toContainEqual({ name: 'config', secret: { secretName: '34' } });
    expect(pod.volumes).toContainEqual({
      name: 'state',
      persistentVolumeClaim: { claimName: '56' },
    });
    expect(pod.containers[0].image).toBe('12345:67890');
  });

  it('documents the force-deletion exception to the singleton guarantee', async () => {
    const [readme, notes] = await Promise.all([
      readChartFile('README.md'),
      readChartFile('templates/NOTES.txt'),
    ]);

    expect(readme).toContain('--grace-period=0');
    expect(notes).toContain('--grace-period=0');
  });

  it('protects the config checksum while preserving custom pod annotations', async () => {
    const config = { chain: { id: 8453 } };
    const annotations = (await render({ config })).StatefulSet.spec.template.metadata.annotations;
    const checksum = annotations['checksum/config'];
    expect(checksum).toBeTypeOf('string');
    expect(
      (await render({ config, podAnnotations: { 'checksum/config': 'forged', team: 'operators' } }))
        .StatefulSet.spec.template.metadata.annotations,
    ).toMatchObject({ 'checksum/config': checksum, team: 'operators' });
  });

  it('renders selector labels after custom pod labels so selectors cannot be overridden', async () => {
    const statefulSet = await readChartFile('templates/statefulset.yaml');

    expect(statefulSet).toContain(`      labels:
        {{- with .Values.podLabels }}
        {{- toYaml . | nindent 8 }}
        {{- end }}
        {{- include "quoter-bot.chainLabel" . | nindent 8 }}
        {{- include "quoter-bot.selectorLabels" . | nindent 8 }}`);
  });
});
