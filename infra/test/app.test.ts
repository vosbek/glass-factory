import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Validations } from 'aws-cdk-lib';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import type { IConstruct } from 'constructs';
import { describe, expect, it } from 'vitest';
import { anchor, ANCHOR_TAG } from '../lib/anchors.ts';
import { buildApp, planFromConfig } from '../lib/app.ts';
import { DRIVER_DOCKERFILE, exampleConfig, fakeDist, minimalPlan, planOf, REPO, runtime, TEST_COMMITS } from './support.ts';

type Resource = { Type: string; Properties?: Record<string, unknown>; Metadata?: Record<string, unknown> };

/** A full app (all five stacks, cdk-nag on) for a plan with every network mode, a schedule and a webhook, synthesized into a fresh folder. */
function synthAll() {
  const outdir = mkdtempSync(join(tmpdir(), 'gf-cdk-'));
  const app = new App({ outdir, analyticsReporting: false, context: { 'aws:cdk:bundling-stacks': [] } });
  const plan = {
    ...planOf([
      ...minimalPlan().runtimes, runtime({ runner: 'open', policy: null, arch: 'x86_64' }), runtime({ runner: 'allow', policy: { allowedHosts: ['api.github.com'] } }),
      runtime({ runner: 'deny', policy: { deniedHosts: ['evil.example'] } }),
    ]),
    schedules: [{ tree: 'minimal', automation: 'nightly', schedule: null, cron: '0 3 * * *', timezone: 'UTC' }],
    webhooks: [{ tree: 'minimal', name: 'alerts', authMode: 'token', secretName: 'alerts-token', enabled: true }],
  };
  const stacks = buildApp(app, { config: exampleConfig(), plan, driverDockerfile: DRIVER_DOCKERFILE, agentHostDist: fakeDist(), nag: true, commits: TEST_COMMITS });
  return { app, outdir, stacks };
}
const all = (s: ReturnType<typeof synthAll>['stacks']) => [s.data, s.models, s.agents, s.carrier, s.api];

/** Every acknowledgement recorded under a construct, with its path. */
function acknowledgements(root: IConstruct): { path: string; id: string; reason: string }[] {
  return root.node.findAll().flatMap((c) =>
    c.node.metadata
      .filter((m) => m.type === Validations.ACKNOWLEDGED_RULES_METADATA_KEY)
      // Each acknowledgement is recorded as `{ <id>: <reason> }`.
      .flatMap((m) => Object.entries(m.data as Record<string, string>))
      .map(([id, reason]) => ({ path: c.node.path, id, reason })),
  );
}

describe('the app', () => {
  it('plans the config trees as gf infra-plan does: the example plans the minimal fixture; a folder holding another tree is refused', () => {
    const plan = planFromConfig(exampleConfig());
    expect(plan.refusals).toEqual([]);
    expect(plan.runtimes.map((r) => r.key)).toEqual(['minimal-light-44136fa3']);
    const config = exampleConfig();
    const dir = mkdtempSync(join(tmpdir(), 'gf-trees-'));
    cpSync(join(config.trees.dir, 'minimal'), join(dir, 'other-name'), { recursive: true });
    const wrong = planFromConfig({ ...config, trees: { dir, names: ['other-name'] } });
    expect(wrong.refusals.map((r) => r.rule)).toContain('config.tree-name');
    const outdir = mkdtempSync(join(tmpdir(), 'gf-cdk-'));
    expect(() => buildApp(new App({ outdir }), { config, plan: wrong, driverDockerfile: DRIVER_DOCKERFILE, agentHostDist: fakeDist() })).toThrow(/plan\.refused/);
  });

  it('a tree gf infra-plan refuses (L-16, L-3) is refused at synth too, naming each limit, and adds no stack', () => {
    const config = exampleConfig();
    const dir = mkdtempSync(join(tmpdir(), 'gf-trees-'));
    cpSync(join(config.trees.dir, 'minimal'), join(dir, 'minimal'), { recursive: true });
    const factory = join(dir, 'minimal', 'factory.yaml');
    writeFileSync(factory, readFileSync(factory, 'utf8')
      .replace('model: claude-haiku-5-5', 'model: claude-fable-5-2')
      .concat('cloudProviders:\n  gcp:\n    projectNumber: "123"\n    workloadIdentityFederationPoolId: p\n    workloadIdentityFederationProviderId: q\n'));
    const plan = planFromConfig({ ...config, trees: { dir, names: ['minimal'] } });
    expect(plan.refusals.map((r) => r.rule)).toEqual(expect.arrayContaining(['L-16', 'L-3']));
    const app = new App({ outdir: mkdtempSync(join(tmpdir(), 'gf-cdk-')) });
    expect(() => buildApp(app, { config, plan, driverDockerfile: DRIVER_DOCKERFILE, agentHostDist: fakeDist() }))
      .toThrow(/^plan\.refused: [\s\S]*\(limit L-3\)[\s\S]*$/);
    expect(() => buildApp(new App({ outdir: mkdtempSync(join(tmpdir(), 'gf-cdk-')) }), { config, plan, driverDockerfile: DRIVER_DOCKERFILE, agentHostDist: fakeDist() }))
      .toThrow(/claude-fable-5-2, which is not provisioned/);
    expect(app.node.children).toEqual([]);
  });


  it('every resource has a glass-factory:anchor tag', () => {
    const { app, outdir, stacks } = synthAll();
    app.synth();
    let count = 0;
    for (const stack of all(stacks)) {
      const t = JSON.parse(readFileSync(join(outdir, `${stack.stackName}.template.json`), 'utf8')) as { Resources: Record<string, Resource> };
      for (const [id, r] of Object.entries(t.Resources)) {
        count++;
        const anchor = r.Metadata?.[ANCHOR_TAG];
        expect(typeof anchor === 'string' && /^(support|([SDL]-\d+)( [SDL]-\d+)*)$/.test(anchor), `${stack.stackName}/${id} (${r.Type}) anchor ${String(anchor)}`).toBe(true);
        // Where the resource takes tags, the anchor is also a tag AWS shows.
        const tags = r.Properties?.Tags ?? r.Properties?.tags;
        if (Array.isArray(tags)) expect(tags, `${stack.stackName}/${id}`).toContainEqual({ Key: ANCHOR_TAG, Value: anchor });
        else if (tags !== undefined && typeof tags === 'object') expect((tags as Record<string, unknown>)[ANCHOR_TAG], `${stack.stackName}/${id}`).toBe(anchor);
      }
    }
    expect(count).toBeGreaterThan(100);
  });

  it('no cdk-nag error without an acknowledgement', () => {
    const { app, outdir, stacks } = synthAll();
    // Synthesis stops when a validation plugin reports a violation that is not acknowledged.
    expect(() => app.synth()).not.toThrow();
    const reports = readdirSync(outdir).filter((f) => f.includes('validation-report'));
    for (const f of reports) {
      const text = readFileSync(join(outdir, f), 'utf8');
      expect(text, f).not.toMatch(/"status":\s*"failure"/);
    }
    const acks = acknowledgements(app);
    expect(acks.length).toBeGreaterThan(0);
    for (const a of acks) {
      // Each acknowledgement names its own reason: no blank or catch-all reasons.
      expect(a.reason.length, `${a.path} ${a.id}`).toBeGreaterThan(40);
      expect(a.reason, `${a.path} ${a.id}`).not.toMatch(/^(n\/a|todo|not needed|false positive)\.?$/i);
    }
    // No stack-wide acknowledgement of IAM wildcards: each is on the resource that needs it.
    for (const stack of all(stacks)) {
      const own = acknowledgements(stack).filter((a) => a.path === stack.node.path);
      expect(own.filter((a) => a.id.includes('AwsSolutions-IAM5')), stack.stackName).toEqual([]);
    }
  });

  it('an unacknowledged finding stops synthesis (the checks are on)', () => {
    const { app, stacks } = synthAll();
    // A bucket with no encryption, logging or TLS policy, acknowledged nowhere.
    anchor(new Bucket(stacks.data, 'Unchecked'), 'support');
    expect(() => app.synth()).toThrow();
  });

  it('Lambdas bundle with the esbuild the repo pins (agent-host\'s), found where aws-cdk-lib looks for it', () => {
    const cdkRequire = createRequire(createRequire(import.meta.url).resolve('aws-cdk-lib'));
    const pinned = (JSON.parse(readFileSync(join(REPO, 'packages', 'agent-host', 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }).devDependencies.esbuild;
    const root = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }).devDependencies.esbuild;
    expect(root).toBe(pinned);
    expect((cdkRequire('esbuild/package.json') as { version: string }).version).toBe(pinned);
  });
});
