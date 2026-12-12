// Bundles the agent host into dist/ for both container images: dist/main.js and its chunks (esbuild, pinned 0.25.x),
// and the committed image/package.json and image/package-lock.json of the packages the bundle keeps external, which
// must name the exact versions this checkout uses (the runner image installs them with npm ci).
// The Claude Agent SDK stays external: it runs its own Claude Code binary from its platform package, which only an
// install for the image's platform provides; zod and the SDK's peers stay external with it, so the session driver's
// tool schemas and the SDK share one zod. The runner image installs them (renderRunnerDockerfile); the driver never
// loads them: the runner's wiring is a chunk of its own, imported only when GF_ROLE is runner.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, version } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(here, 'dist');
if (!version.startsWith('0.25.')) throw new Error(`build: esbuild ${version} is not the pinned 0.25.x`);

const image = join(here, 'image');
const manifest = JSON.parse(readFileSync(join(image, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(image, 'package-lock.json'), 'utf8'));
const EXTERNAL = Object.keys(manifest.dependencies);
const versionOf = (name) => JSON.parse(readFileSync(join(root, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version;
for (const name of EXTERNAL) {
  const want = versionOf(name);
  if (manifest.dependencies[name] !== want || lock.packages[`node_modules/${name}`]?.version !== want) {
    throw new Error(`build: image/package.json or its lockfile pins ${name} at ${manifest.dependencies[name]}, this checkout uses ${want}; regenerate the lockfile`);
  }
}
const pinned = /commit:\s*"([0-9a-f]{40})"/.exec(readFileSync(join(root, 'vendor', 'open-factory-spec', 'PINNED.yaml'), 'utf8'));
let head = 'unknown';
try {
  head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
} catch {
  // Not a git checkout: the bundle says so.
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: { main: join(here, 'src', 'main.ts') },
  outdir: out,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  legalComments: 'none',
  external: EXTERNAL,
  chunkNames: 'chunks/[name]-[hash]',
  // Bundled CommonJS packages (the AWS SDK's) call require; ESM has none of its own.
  banner: { js: "import { createRequire as __gfCreateRequire } from 'node:module'; const require = __gfCreateRequire(import.meta.url);" },
  define: { __GF_RUNTIME_COMMIT__: JSON.stringify(head), __GF_SPEC_COMMIT__: JSON.stringify(pinned ? pinned[1] : 'unknown') },
  logLevel: 'warning',
});
copyFileSync(join(image, 'package.json'), join(out, 'package.json'));
copyFileSync(join(image, 'package-lock.json'), join(out, 'package-lock.json'));
process.stdout.write(`agent-host bundle: ${out} (esbuild ${version}, runtime ${head.slice(0, 12)})\n`);
