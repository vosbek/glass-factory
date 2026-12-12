// The synth behind the AWS part of the runtime graph: `gf anchors build` and `check` synthesize the CDK app with the
// example deploy config (deploy.config.example.json, whose trees are the in-repo fixtures) into ANCHORS_CDK_OUT, a
// git-ignored directory of their own, emptied first. They never read infra/cdk.out: a real deploy writes its own prefix
// and tree names there, and those must never reach the committed graph. The synth makes no AWS call.
// @anchor support: synthesizes the example deployment for the anchors graph, never a real deploy's output
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ANCHORS_CDK_OUT } from './runtime-graph.ts';

/** Synthesizes the repo's CDK app into `outDir` (absolute, empty); throws when it cannot. */
export type Synth = (repo: string, outDir: string) => void;

/** The deploy config the anchors synth uses, relative to infra/: example values and in-repo trees only. */
export const ANCHORS_CONFIG = 'deploy.config.example.json';

/** The CDK app's arguments for the anchors synth (run from infra/ under tsx). */
export function synthArgs(outDir: string): string[] {
  return ['bin/app.ts', '--config', ANCHORS_CONFIG, '--out', outDir];
}

const tail = (e: unknown): string => {
  const stderr = (e as { stderr?: Buffer | string } | null)?.stderr;
  const text = stderr !== undefined && String(stderr).trim() !== '' ? String(stderr) : e instanceof Error ? e.message : String(e);
  return text.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400);
};

/**
 * The real synth: builds the agent-host bundle the stacks package (as `npm run synth -w @glass-factory/infra` does),
 * then runs the CDK app with ANCHORS_CONFIG. Failures throw `anchors.cdk-out`.
 */
export const cdkSynth: Synth = (repo, outDir) => {
  const quiet = { stdio: ['ignore', 'ignore', 'pipe'] as ['ignore', 'ignore', 'pipe'], env: { ...process.env, AWS_EC2_METADATA_DISABLED: 'true' } };
  try {
    execFileSync(process.execPath, ['build.mjs'], { ...quiet, cwd: path.join(repo, 'packages', 'agent-host') });
  } catch (e) {
    throw new Error(`anchors.cdk-out: the agent-host build failed: ${tail(e)}`);
  }
  const tsx = createRequire(import.meta.url).resolve('tsx/cli');
  try {
    execFileSync(process.execPath, [tsx, ...synthArgs(outDir)], { ...quiet, cwd: path.join(repo, 'infra') });
  } catch (e) {
    throw new Error(`anchors.cdk-out: the CDK app did not synthesize with ${ANCHORS_CONFIG}: ${tail(e)}`);
  }
};

/** Empties ANCHORS_CDK_OUT under `repo` and synthesizes into it; resolves to its absolute path. */
export function synthesizeForAnchors(repo: string, synth: Synth): string {
  const out = path.join(repo, ...ANCHORS_CDK_OUT.split('/'));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  try {
    synth(repo, out);
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    throw new Error(text.startsWith('anchors.cdk-out: ') ? text : `anchors.cdk-out: the synth failed: ${text}`);
  }
  return out;
}
