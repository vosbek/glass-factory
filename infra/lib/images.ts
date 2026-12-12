// The build contexts of the agent images, staged under the cloud assembly folder (cdk.out): the driver's from
// packages/agent-host/Dockerfile.driver, each runner's from the Dockerfile renderRunnerDockerfile generates for it.
// Each context holds its Dockerfile and the agent-host bundle as dist/ (main.js, its chunks, and the package.json and
// package-lock.json the runner image installs with npm ci). Claude Code's managed settings are written by the runner
// Dockerfile itself, so they travel in the context with it.
// @anchor support: stages the driver and runner image build contexts under the cloud assembly folder
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderRunnerDockerfile } from '@glass-factory/agent-host';
import type { RunnerImage } from '@glass-factory/agent-host';

/** The files every image copies from the bundle; a bundle without them was not built (`npm run build -w @glass-factory/agent-host`). */
export const BUNDLE_FILES: readonly string[] = ['main.js', 'package.json', 'package-lock.json'];

export function checkBundle(dist: string): void {
  const missing = BUNDLE_FILES.filter((f) => !existsSync(join(dist, f)));
  if (missing.length > 0) {
    throw new Error(`images: the agent-host bundle at ${dist} has no ${missing.join(', ')}; run npm run build -w @glass-factory/agent-host first`);
  }
}

/** A fresh `<outdir>/gf-images/<name>/` holding the bundle as dist/. */
function context(outdir: string, name: string, dist: string): string {
  checkBundle(dist);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`images: "${name}" is not a context folder name`);
  const dir = join(outdir, 'gf-images', name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(dist, join(dir, 'dist'), { recursive: true });
  return dir;
}

/** The driver's context: Dockerfile.driver, byte for byte, and the bundle. Its file name stays `Dockerfile.driver`. */
export function stageDriverContext(outdir: string, dockerfile: string, dist: string): string {
  const dir = context(outdir, 'driver', dist);
  copyFileSync(dockerfile, join(dir, 'Dockerfile.driver'));
  return dir;
}

/** A runner's context: the Dockerfile generated for its image, arch and setup commands, and the bundle. */
export function stageRunnerContext(outdir: string, name: string, runner: RunnerImage, dist: string): string {
  const dir = context(outdir, name, dist);
  writeFileSync(join(dir, 'Dockerfile'), renderRunnerDockerfile(runner));
  return dir;
}
