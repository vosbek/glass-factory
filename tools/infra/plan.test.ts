import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { policyKey, runtimeArnFor, runtimeKey } from '@glass-factory/aws';
import { sessionSpecFor } from '@glass-factory/runtime';
import { loadTree } from '@glass-factory/tree';
import { main } from '../gf.ts';
import '../commands.ts';
import { DEFAULT_RUNNER_IMAGE, planInfra } from './plan.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** A copy of the trees repo's `minimal` tree. */
const MINIMAL = path.join(HERE, 'fixtures', 'minimal');

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A tree written to a temp dir from `files` (path → text); factory.yaml defaults to a plain one named `name`. */
function writeTree(name: string, files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gf-infra-'));
  dirs.push(dir);
  const all = { 'factory.yaml': `schemaVersion: "0.1"\nname: ${name}\nrepositories:\n  - owner: example\n    name: x\n`, ...files };
  for (const [rel, text] of Object.entries(all)) {
    const file = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return dir;
}
const tree = (name: string, files: Record<string, string>) => loadTree(writeTree(name, files));
const worker = (meta: string, body = 'Work.') => `---\n${meta}\n---\n${body}\n`;
const linux = (image = 'node:22-bookworm-slim', extra = '') => `platform:\n  linux:\n    dockerImage: ${image}\n${extra}`;

async function gf(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const code = await main(argv);
  const text = (s: typeof out) => s.mock.calls.map((c) => String(c[0])).join('');
  const r = { code, out: text(out), err: text(err) };
  out.mockRestore();
  err.mockRestore();
  return r;
}

describe('planInfra', () => {
  it('minimal plans one deny-all runtime on light/aarch64', () => {
    const plan = planInfra([loadTree(MINIMAL)]);
    expect(plan.runtimes).toEqual([
      {
        key: runtimeKey('minimal', 'light', {}),
        tree: 'minimal',
        runner: 'light',
        workers: ['foreman', 'planner', 'reviewer', 'writer'],
        dockerImage: 'node:22-bookworm-slim',
        arch: 'aarch64',
        setupCommands: [],
        shape: null,
        policy: { key: policyKey({}), mode: 'deny-all', allowedHosts: [], deniedHosts: [] },
      },
    ]);
    expect(plan.models).toEqual(['claude-haiku-5-5']);
    expect(plan.refusals).toEqual([]);
    expect(plan.schedules).toEqual([]);
    expect(plan.webhooks).toEqual([]);
    expect(plan.secrets).toEqual([]);
  });

  it('two workers on one runner with different policies plan two runtimes', () => {
    const t = tree('pair', {
      'runners/box.yaml': linux(),
      'workers/boss/worker.md': worker('workerRole: foreman\nrunner: box\nnetworkPolicy: {}'),
      'workers/fetcher/worker.md': worker('runner: box\nnetworkPolicy:\n  allowedHosts: [registry.example.org]'),
      'workers/helper/worker.md': worker('runner: box\nnetworkPolicy: {}'),
    });
    const plan = planInfra([t]);
    expect(plan.runtimes.map((r) => [r.key, r.runner, r.policy.mode, r.workers])).toEqual(
      [
        [runtimeKey('pair', 'box', {}), 'box', 'deny-all', ['boss', 'helper']],
        [runtimeKey('pair', 'box', { allowedHosts: ['registry.example.org'] }), 'box', 'allow-list', ['fetcher']],
      ].sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1)),
    );
  });

  it('allowedHosts are kept literally, never normalised', () => {
    const hosts = ['API.Example.COM.', 'http://odd.example.net/path', '10.0.0.1', 'api.example.com'];
    const t = tree('lit', {
      'runners/box.yaml': linux(),
      'workers/boss/worker.md': worker(`workerRole: foreman\nrunner: box\nnetworkPolicy:\n  allowedHosts: ${JSON.stringify(hosts)}\n  deniedHosts: ["Bad.Example.ORG"]`),
      'workers/open/worker.md': worker('runner: box'),
      'workers/fence/worker.md': worker('runner: box\nnetworkPolicy:\n  deniedHosts: ["tracker.example.io"]'),
    });
    const byWorker = (w: string) => planInfra([t]).runtimes.find((r) => r.workers.includes(w))!.policy;
    expect(byWorker('boss')).toEqual({
      key: policyKey({ allowedHosts: hosts, deniedHosts: ['Bad.Example.ORG'] }), mode: 'allow-list', allowedHosts: hosts, deniedHosts: ['Bad.Example.ORG'],
    });
    // Omitted (and nothing inherited) allows egress (S-043); a denied list alone blocks only what it names.
    expect(byWorker('open')).toEqual({ key: policyKey(null), mode: 'open', allowedHosts: [], deniedHosts: [] });
    expect(byWorker('fence')).toMatchObject({ mode: 'deny-list', allowedHosts: [], deniedHosts: ['tracker.example.io'] });
  });

  it('a macOS runner is refused as L-6, computerUse as L-8, an oversized shape as L-13 and Fable as L-16', () => {
    const t = tree('limits', {
      'runners/mac.yaml': 'platform:\n  os: macos\n',
      'runners/win.yaml': 'platform:\n  os: windows\n',
      'runners/gui.yaml': `${linux()}capabilities:\n  computerUse: true\n`,
      'runners/huge.yaml': `${linux()}instanceShape:\n  vcpus: 16\n  memoryGb: 64\n`,
      'runners/fat.yaml': `${linux()}instanceShape:\n  vcpus: 8\n  memoryGb: 48\n`,
      'runners/fits.yaml': `${linux()}instanceShape:\n  vcpus: 8\n  memoryGb: 32\n`,
      'workers/boss/worker.md': worker('workerRole: foreman\nrunner: mac'),
      'workers/clicker/worker.md': worker('runner: gui'),
      'workers/cruncher/worker.md': worker('runner: huge'),
      'workers/fitter/worker.md': worker('runner: fits'),
      'workers/poet/worker.md': worker('model: claude-fable-5-2'),
    });
    const plan = planInfra([t]);
    expect(plan.refusals.map((r) => [r.rule, r.where])).toEqual([
      ['L-13', 'limits/runners/fat.yaml'],
      ['L-8', 'limits/runners/gui.yaml'],
      ['L-13', 'limits/runners/huge.yaml'],
      ['L-6', 'limits/runners/mac.yaml'],
      ['L-7', 'limits/runners/win.yaml'],
      ['L-16', 'limits/workers/poet/worker.md'],
    ]);
    const msg = (rule: string) => plan.refusals.find((r) => r.rule === rule)!.message;
    expect(msg('L-6')).toMatch(/runner "mac" asks for a macOS sandbox.*no macOS/);
    expect(msg('L-7')).toMatch(/runner "win" asks for a Windows sandbox/);
    expect(msg('L-8')).toMatch(/runner "gui" asks for computer-use/);
    expect(msg('L-13')).toMatch(/8 vCPU and 32 GB/);
    expect(msg('L-16')).toMatch(/worker "poet" uses model claude-fable-5-2, which is not provisioned in this deployment/);
    // A refused runner gets no runtime; the model still shows, and a shape within the limits is kept.
    expect(plan.runtimes.map((r) => r.runner).sort()).toEqual(['default', 'fits']);
    expect(plan.runtimes.find((r) => r.runner === 'fits')!.shape).toEqual({ vcpus: 8, memoryGb: 32 });
    expect(plan.models).toContain('claude-fable-5-2');
  });

  it('refuses a runner with registry credentials as L-14', () => {
    const t = tree('private', {
      'runners/vault.yaml': 'platform:\n  linux:\n    dockerImage: registry.example.org/team/image:1\n    registryCredentialSecretName: REGISTRY_LOGIN\n',
      'workers/boss/worker.md': worker('workerRole: foreman\nrunner: vault'),
    });
    const plan = planInfra([t]);
    expect(plan.refusals).toEqual([{
      rule: 'L-14', where: 'private/runners/vault.yaml',
      message: expect.stringMatching(/runner "vault" pulls a private registry image with credentials; private registry images need deploy-time credentials, not supported yet \(limit L-14\)/),
    }]);
    expect(plan.runtimes).toEqual([]);
  });

  it('plans a tree with cloudProviders.aws (S-046: its worker runs assume the role), and refuses cloudProviders.gcp as L-3', () => {
    const files = { 'workers/boss/worker.md': worker('workerRole: foreman') };
    const role = 'cloudProviders:\n  aws:\n    roleArn: "arn:aws:iam::111122223333:role/gf-worker-example"\n';
    const t = tree('federated', { ...files, 'factory.yaml': `schemaVersion: "0.1"\nname: federated\nrepositories:\n  - owner: example\n    name: x\n${role}` });
    const plan = planInfra([t]);
    expect(plan.refusals).toEqual([]);
    expect(plan.runtimes.map((r) => r.tree)).toEqual(['federated']);
    // A roleArn that is not one (an unresolved placeholder) is refused here, not at the first session.
    const ph = tree('placeholder', { ...files, 'factory.yaml': `schemaVersion: "0.1"\nname: placeholder\nrepositories:\n  - owner: example\n    name: x\ncloudProviders:\n  aws:\n    roleArn: "\${WORKER_ROLE_ARN}"\n` });
    expect(planInfra([ph]).refusals).toEqual([{ rule: 'cloudProviders.aws-role-arn', where: 'placeholder/factory.yaml', message: expect.stringContaining('is not an IAM role ARN') }]);
    // A name the gf-tree session tag would cut (over 256 characters) could share its tag with another tree: refused.
    const long = 'l'.repeat(257);
    const lt = tree(long, { ...files, 'factory.yaml': `schemaVersion: "0.1"\nname: ${long}\nrepositories:\n  - owner: example\n    name: x\n${role}` });
    expect(planInfra([lt]).refusals).toEqual([{ rule: 'cloudProviders.aws-tree-name', where: `${long}/factory.yaml`, message: expect.stringContaining('session tag gf-tree') }]);
    // GCP is not offered: refused, so no worker runs believing it holds GCP credentials (L-3).
    const gcp = 'cloudProviders:\n  gcp:\n    projectNumber: "123"\n    workloadIdentityFederationPoolId: p\n    workloadIdentityFederationProviderId: q\n';
    const g = tree('gcp', { ...files, 'factory.yaml': `schemaVersion: "0.1"\nname: gcp\nrepositories:\n  - owner: example\n    name: x\n${gcp}` });
    expect(planInfra([g]).refusals).toEqual([{
      rule: 'L-3', where: 'gcp/factory.yaml',
      message: expect.stringMatching(/^tree "gcp" declares cloudProviders\.gcp; .*\(limit L-3\)/),
    }]);
  });

  it('x86_64 is kept for platform V2', () => {
    const t = tree('arch', {
      'runners/intel.yaml': `platform:\n  arch: x86_64\n  linux:\n    dockerImage: ubuntu:24.04\nsetupCommands:\n  - apt-get update\n  - null\n  - apt-get install -y git\n`,
      'workers/boss/worker.md': worker('workerRole: foreman\nrunner: intel'),
    });
    const [rt] = planInfra([t]).runtimes;
    expect(rt).toMatchObject({ runner: 'intel', arch: 'x86_64', dockerImage: 'ubuntu:24.04', setupCommands: ['apt-get update', 'apt-get install -y git'] });
  });

  it('a worker with no runner gets the default runtime, keyed as the driver looks it up', () => {
    const t = tree('bare', { 'workers/boss/worker.md': worker('workerRole: foreman') });
    const [rt] = planInfra([t]).runtimes;
    expect(rt).toMatchObject({ key: runtimeKey('bare', null, null), runner: 'default', dockerImage: DEFAULT_RUNNER_IMAGE, arch: 'aarch64', policy: { mode: 'open' } });
  });

  it("every worker's sessions run on its runner's runtime: the driver finds each one by the plan's keys (S-093)", () => {
    const t = tree('every', {
      'runners/small.yaml': linux(),
      'runners/big.yaml': `${linux('ubuntu:24.04')}instanceShape:\n  vcpus: 4\n  memoryGb: 16\n`,
      'factory.yaml': 'schemaVersion: "0.1"\nname: every\nrepositories:\n  - owner: example\n    name: x\nworkerDefaults:\n  runner: small\nnetworkPolicy: {}\n',
      'workers/boss/worker.md': worker('workerRole: foreman'),
      'workers/builder/worker.md': worker('runner: big'),
      'workers/bare/worker.md': worker('runner: null'),
      // A worker-targeted automation's runner applies to the worker it targets (the foreman by default).
      'automations/nightly/automation.md': worker('runner: big\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      cron: "0 2 * * *"'),
    });
    const plan = planInfra([t]);
    const map = Object.fromEntries(plan.runtimes.map((r) => [r.key, `arn-${r.key}`]));
    for (const w of Object.keys(t.workers)) {
      expect(() => runtimeArnFor(map, 'every', sessionSpecFor(t, w))).not.toThrow();
    }
    expect(runtimeArnFor(map, 'every', sessionSpecFor(t, 'boss', 'nightly'))).toBe(`arn-${runtimeKey('every', 'big', {})}`);
    expect(plan.runtimes.map((r) => [r.runner, r.workers])).toEqual(
      expect.arrayContaining([['big', ['boss (automation nightly)', 'builder']], ['small', ['bare', 'boss']]]),
    );
  });

  it("a child-run worker with a different runner gets that runner's runtime (S-069)", () => {
    const t = tree('stages', {
      'factory.yaml': [
        'schemaVersion: "0.1"', 'name: stages', 'repositories:', '  - owner: example', '    name: x',
        'workerDefaults:', '  model: claude-haiku-5-5', '  runner: light',
        'blueprint:', '  worker: foreman', '  start:', '    to: build',
        '  stages:', '    build:', '      worker: builder', '      prompt: Build it.', '      to: check',
        '    check:', '      worker: checker', '      prompt: Check it.', '      to: end', '',
      ].join('\n'),
      'runners/light.yaml': linux(),
      'runners/heavy.yaml': `${linux('ubuntu:24.04')}instanceShape:\n  vcpus: 8\n  memoryGb: 16\n`,
      'workers/foreman/worker.md': worker('workerRole: foreman'),
      'workers/builder/worker.md': worker('runner: heavy\nmodel: claude-sonnet-5-5'),
      'workers/checker/worker.md': worker('description: checks'),
    });
    const plan = planInfra([t]);
    const of = (w: string) => plan.runtimes.find((r) => r.workers.includes(w))!;
    expect(of('builder')).toMatchObject({ key: runtimeKey('stages', 'heavy', null), runner: 'heavy', dockerImage: 'ubuntu:24.04', shape: { vcpus: 8, memoryGb: 16 } });
    expect(of('checker').key).toBe(runtimeKey('stages', 'light', null));
    expect(of('foreman').key).toBe(of('checker').key);
    expect(plan.models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
  });

  it('plans one schedule per cron trigger of an enabled automation, with its schedule name, and the webhooks and secrets', () => {
    const cron = (name: string | null, expr: string) => `  - provider: schedule\n    event: cron_fired\n    schedule:\n${name === null ? '' : `      name: ${name}\n`}      cron: "${expr}"\n`;
    const t = tree('clock', {
      'workers/boss/worker.md': worker('workerRole: foreman\nsecrets: [GH_TOKEN, NPM_TOKEN]'),
      'workers/sweeper/worker.md': worker('secrets: [GH_TOKEN]'),
      'automations/tidy/automation.md': worker(`worker: sweeper\nsecrets: [SWEEP_KEY]\ntriggers:\n${cron('weekly', '0 3 * * 1')}${cron(null, '@daily')}${cron('hourly', '0 * * * *')}`),
      'automations/off/automation.md': worker(`enabled: false\ntriggers:\n${cron(null, '0 0 * * *')}`),
      'automations/chat/automation.md': worker('triggers:\n  - provider: chat\n    event: command\n'),
      'webhooks/deploys.yaml': 'secretName: DEPLOY_HOOK\nauthMode: url-token\n',
      'webhooks/alerts.yaml': 'secretName: ALERT_HOOK\nenabled: false\n',
    });
    const plan = planInfra([t]);
    expect(plan.schedules).toEqual([
      { tree: 'clock', automation: 'tidy', schedule: null, cron: '@daily', timezone: 'UTC' },
      { tree: 'clock', automation: 'tidy', schedule: 'hourly', cron: '0 * * * *', timezone: 'UTC' },
      { tree: 'clock', automation: 'tidy', schedule: 'weekly', cron: '0 3 * * 1', timezone: 'UTC' },
    ]);
    expect(plan.webhooks).toEqual([
      { tree: 'clock', name: 'alerts', authMode: 'token', secretName: 'ALERT_HOOK', enabled: false },
      { tree: 'clock', name: 'deploys', authMode: 'url-token', secretName: 'DEPLOY_HOOK', enabled: true },
    ]);
    expect(plan.secrets).toEqual(['ALERT_HOOK', 'DEPLOY_HOOK', 'GH_TOKEN', 'NPM_TOKEN', 'SWEEP_KEY'].map((name) => ({ tree: 'clock', name })));
  });

  it('is sorted and the same whatever order the trees come in', () => {
    const a = loadTree(MINIMAL);
    const b = tree('alpha', { 'workers/boss/worker.md': worker('workerRole: foreman\nmodel: claude-opus-5-5') });
    const one = JSON.stringify(planInfra([a, b]));
    expect(JSON.stringify(planInfra([b, a]))).toBe(one);
    expect(JSON.parse(one).runtimes.map((r: { tree: string }) => r.tree)).toEqual(['alpha', 'minimal']);
  });

  it('refuses two runtimes that would share a key, and two trees of one name', () => {
    const t = tree('clash', {
      'runners/default.yaml': linux('ubuntu:24.04'),
      'workers/boss/worker.md': worker('workerRole: foreman'),
      'workers/other/worker.md': worker('runner: default'),
    });
    expect(planInfra([t]).refusals.map((r) => r.rule)).toEqual(['infra.runtime-key-clash']);
    const again = tree('clash', { 'workers/boss/worker.md': worker('workerRole: foreman') });
    expect(planInfra([again, loadTree(again.root)]).refusals.map((r) => r.rule)).toEqual(['infra.duplicate-tree']);
  });

  it('a worker policy of null inherits the factory {} (deny-all, the same key); x- keys alone deny all; an empty deniedHosts is open', () => {
    const t = tree('inherit', {
      'factory.yaml': 'schemaVersion: "0.1"\nname: inherit\nrepositories:\n  - owner: example\n    name: x\nnetworkPolicy: {}\n',
      'runners/box.yaml': linux(),
      'workers/boss/worker.md': worker('workerRole: foreman\nrunner: box\nnetworkPolicy: null'),
      'workers/noted/worker.md': worker('networkPolicy:\n  x-note: kept out of the key'),
      'workers/blank/worker.md': worker('runner: box\nnetworkPolicy:\n  deniedHosts: []'),
    });
    const of = (w: string) => planInfra([t]).runtimes.find((r) => r.workers.includes(w))!;
    expect(of('boss')).toMatchObject({ key: runtimeKey('inherit', 'box', {}), policy: { key: policyKey({}), mode: 'deny-all' } });
    expect(of('noted')).toMatchObject({ key: runtimeKey('inherit', null, {}), policy: { key: policyKey({}), mode: 'deny-all' } });
    expect(of('blank').policy).toEqual({ key: policyKey({ deniedHosts: [] }), mode: 'open', allowedHosts: [], deniedHosts: [] });
  });

  it('refuses harness credentials from a managed secret as L-1', () => {
    const t = tree('keyed', {
      'workers/boss/worker.md': worker('workerRole: foreman\nharness:\n  type: claude-code\n  model: claude-sonnet-5-5\n  auth:\n    source: secret\n    secretName: KEY'),
      'workers/plain/worker.md': worker('model: claude-haiku-5-5'),
    });
    expect(planInfra([t]).refusals).toEqual([{
      rule: 'L-1', where: 'keyed/workers/boss/worker.md',
      message: expect.stringMatching(/worker "boss" takes its harness credentials from a managed secret; this deployment reaches models through Bedrock with the runtime's role and offers no such secret \(limit L-1\)/),
    }]);
  });

  it('the default runtime image is pinned by the digest Dockerfile.driver builds on', () => {
    expect(DEFAULT_RUNNER_IMAGE).toContain('@sha256:');
    const driver = readFileSync(path.join(HERE, '..', '..', 'packages', 'agent-host', 'Dockerfile.driver'), 'utf8');
    expect(driver).toContain(`FROM --platform=linux/arm64 ${DEFAULT_RUNNER_IMAGE}\n`);
  });

  it('refuses a runner that the tree does not have', () => {
    const t = tree('lost', { 'workers/boss/worker.md': worker('workerRole: foreman\nrunner: ghost') });
    const plan = planInfra([t]);
    expect(plan.refusals).toEqual([{ rule: 'workers.runner-missing', where: 'lost/workers/boss/worker.md', message: expect.stringMatching(/runner "ghost".*no runners\/ghost\.yaml/) }]);
    expect(plan.runtimes).toEqual([]);
  });
});

describe('gf infra-plan', () => {
  it('prints the plan of minimal and exits 0', async () => {
    const r = await gf('infra-plan', '--trees', MINIMAL);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`runtimes (1)\n  ${runtimeKey('minimal', 'light', {})}`);
    expect(r.out).toContain('deny-all');
    expect(r.out).toContain('refusals (0)');
  });

  it('--json prints the plan as JSON, byte for byte the same on every run', async () => {
    const one = await gf('infra-plan', '--trees', MINIMAL, '--json');
    const two = await gf('infra-plan', '--json', '--trees', MINIMAL);
    expect(one.code).toBe(0);
    expect(two.out).toBe(one.out);
    expect(JSON.parse(one.out)).toEqual(planInfra([loadTree(MINIMAL)]));
  });

  it('refuses a tree that fails validation, naming each error, and exits 1', async () => {
    const nameless = writeTree('nameless', {
      'factory.yaml': 'schemaVersion: "0.1"\nrepositories:\n  - owner: example\n    name: x\n',
      'workers/boss/worker.md': worker('workerRole: foreman\nmodel: 42') });
    const r = await gf('infra-plan', '--trees', nameless, '--json');
    expect(r.code).toBe(1);
    const plan = JSON.parse(r.out) as { refusals: { rule: string; where: string; message: string }[] };
    expect(plan.refusals.length).toBeGreaterThan(0);
    expect(plan.refusals.every((x) => x.where.startsWith(`${path.basename(nameless)}/`))).toBe(true);
    expect(plan.refusals.some((x) => x.where.endsWith('/workers/boss/worker.md'))).toBe(true);
  });

  it('exits 1 when anything is refused, and 2 on a usage error or a folder that is no tree', async () => {
    const mac = writeTree('macs', {
      'factory.yaml': 'schemaVersion: "0.1"\nname: macs\nrepositories:\n  - owner: example\n    name: x\nworkerDefaults:\n  model: claude-haiku-5-5\n',
      'runners/mac.yaml': 'platform:\n  os: macos\n', 'workers/boss/worker.md': worker('workerRole: foreman\nrunner: mac') });
    const r = await gf('infra-plan', '--trees', mac, MINIMAL);
    expect(r.code).toBe(1);
    expect(r.out).toContain('refusals (1)\n  L-6 macs/runners/mac.yaml: ');
    expect((await gf('infra-plan')).code).toBe(2);
    const empty = mkdtempSync(path.join(tmpdir(), 'gf-infra-empty-'));
    dirs.push(empty);
    const bad = await gf('infra-plan', '--trees', empty);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('no factory.yaml');
  });
});
