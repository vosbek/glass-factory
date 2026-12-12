// The synth behind the AWS part of the runtime graph: `gf anchors build` and `check` synthesize the CDK app with the
// example deploy config (deploy.config.example.json, whose trees are the in-repo fixtures) into ANCHORS_CDK_OUT, a
// git-ignored directory of their own, emptied first (refused, deleting nothing, when it or .glass is a link). They
// never read infra/cdk.out: a real deploy writes its own prefix and tree names there, and those must never reach the
// committed graph. The synth makes no AWS call.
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

/**
 * The out dir, checked before anything is deleted: `.glass` and ANCHORS_CDK_OUT must be real directories of the repo,
 * not links (a symlink or a junction), and their real paths must sit inside the repo's. Throws `anchors.cdk-out`.
 */
function safeOutDir(repo: string): string {
  const root = fs.realpathSync(repo);
  const refuse = (why: string): never => {
    throw new Error(`anchors.cdk-out: ${why}; nothing was deleted. Make it a plain directory of the repo (or remove it) and run again`);
  };
  const segments = ANCHORS_CDK_OUT.split('/');
  let at = repo;
  let rel = '';
  for (const seg of segments) {
    at = path.join(at, seg);
    rel = rel === '' ? seg : `${rel}/${seg}`;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        fs.mkdirSync(at);
        st = fs.lstatSync(at);
      } else {
        throw e;
      }
    }
    if (st.isSymbolicLink()) refuse(`${rel} is a link (symlink or junction), which may lead outside the repo`);
    if (!st.isDirectory()) refuse(`${rel} is not a directory`);
    const real = fs.realpathSync(at);
    if (real !== path.join(root, ...rel.split('/'))) refuse(`${rel} resolves to ${real}, outside the repo's own ${rel}`);
  }
  return at;
}

/** Empties ANCHORS_CDK_OUT under `repo` (once it is known to be the repo's own) and synthesizes into it; returns its path. */
export function synthesizeForAnchors(repo: string, synth: Synth): string {
  const out = safeOutDir(repo);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out);
  try {
    synth(repo, out);
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    throw new Error(text.startsWith('anchors.cdk-out: ') ? text : `anchors.cdk-out: the synth failed: ${text}`);
  }
  return out;
}
