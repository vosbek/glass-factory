// `gf surface serve | invite | seed | shots | scan-artifacts`: the surface on this machine (shots is in shots.ts,
// scan-artifacts in artifact-scan.ts). `serve` checks each tree and the spec pin, builds the read-once data (graphs,
// versions, source snapshot, code index, revision watch), and serves the API and the app on loopback unless told
// otherwise. One server per state directory: the room's message order relies on it, so a lock file holds the
// directory while a server runs. An invite link is printed only for a demo, or for the first owner of a room that has
// none; once an owner exists, no first-owner link is left usable (ruling T2-4). With `--api <url>` (and `--profile`,
// `--region`, as `gf smoke` takes them) the room shows and drives that deployment's runs through its signed API, with
// the operator's credentials; the surface itself still runs here (L-21, ruling T6-1).
// @anchor deviation L-21: the gf surface serve (local, or driving a deployment with --api), invite, seed and shots commands, the one-server-per-state-dir lock and the first-owner link
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { defaultCredentials, regionOfApi } from '@glass-factory/aws/sigv4';
import type { CredentialsProvider, Fetch } from '@glass-factory/aws/sigv4';
import { DEFAULT_LIMITS, FileLedgerStore } from '@glass-factory/runtime';
import { activePeople, FileCollection, fileStores, makeAuth, Room } from '@glass-factory/surface';
import type { Person, Role, RoomMessage, RunLauncher, RunReader, SurfaceStores } from '@glass-factory/surface';
import { checkTree, loadVocabulary } from '@glass-factory/tree';
import type { Finding } from '@glass-factory/tree';
import { register } from '../gf.ts';
import { treeCommitOf, walkLayout } from '../run/tree-pin.ts';
import { checkIntegrity } from '../spec/integrity.ts';
import { architectureData } from './architecture.ts';
import { DeploymentApi } from './aws-api.ts';
import { AwsLauncher } from './aws-launcher.ts';
import { AwsReader } from './aws-reader.ts';
import { AwsTailer } from './aws-tailer.ts';
import { createCodeIndex } from './code-index.ts';
import { FileRunReader } from './file-reader.ts';
import { gateAnswers, LAUNCHER_COPY, LocalLauncher } from './local-launcher.ts';
import { GraphReferenceResolver } from './references.ts';
import { RevisionWatch } from './revision.ts';
import { DEMO_STATE, demoSetup, seedDemo } from './seed.ts';
import { createSurfaceServer, DEFAULT_BIND } from './server.ts';
import type { LoadedTree, RunFileSource, SurfaceTailer } from './server.ts';
import { sourceSnapshot } from './sources.ts';
import { localGit, PIN_PATH, REPORT_NAME, REPORTS, RUNTIME_GRAPH, SPEC_GRAPH, versions } from './versions.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_STATE = '.glass';
const LOCK = 'serve.lock';

export const HOST_WARNING = 'Listening beyond this machine: anyone who can reach it can try invite links.';

/** The plain copy of the commands' own messages. */
export const SURFACE_COPY = {
  failed: LAUNCHER_COPY.failed,
  busy: (dir: string) => `Another surface is already using ${dir}.`,
  publicUrl: 'Listening on every address needs --public-url: the address people will open.',
  noOwner: 'This room has no owner yet. Start it with gf surface serve to get the first owner link.',
  noApp: 'The app is not built yet: the API answers, the pages do not. Build packages/surface-app to see them.',
  apiDemo: '--api and --demo cannot be used together',
  apiScript: '--script plays local runs: with --api the deployment runs its own published trees',
  apiHttps: '--api must be an https URL (the ApiUrl output of the api stack)',
  noRegion: "no region: pass --region, or use the API's execute-api URL",
  badRegion: (region: string) => `--region is not a region: ${region}`,
} as const;

const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;

/** How `--api` reaches the deployment: the transport, the credential chain and the environment (a test's fakes). */
export interface DeploymentHooks {
  transport?: Fetch;
  credentials?: (profile?: string) => CredentialsProvider;
  env?: Record<string, string | undefined>;
}

const SERVE_USAGE =
  'usage: gf surface serve [--state-dir .glass] [--tree <dir> ...] [--script <tree>/<automation>[@<answer>]=<file> ...] [--port 4317] [--host 127.0.0.1] [--public-url <url>] [--demo]\n'
  + '       gf surface serve --api <url> [--profile <name>] [--region <region>] [--tree <dir> ...] [--state-dir .glass] [--port 4317] [--host 127.0.0.1] [--public-url <url>]\n';
const INVITE_USAGE = 'usage: gf surface invite [--role member|owner] [--state-dir .glass] [--public-url <url>]\n';
const SEED_USAGE = `usage: gf surface seed [--state-dir ${DEMO_STATE}] [--public-url <url>]\n`;
const SHOTS_USAGE = 'usage: gf surface shots [--demo] [--out .glass/shots]\n';
const SCAN_USAGE = 'usage: gf surface scan-artifacts <dir>\n';

/** Where the commands print: stdout and stderr, or a test's capture. */
export interface ServeIo {
  out(text: string): void;
  err(text: string): void;
}
const processIo: ServeIo = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) };

/** A running surface. */
export interface Surface {
  url: string;
  stateDir: string;
  close(): Promise<void>;
}

const LOOPBACK = (host: string): boolean => host === 'localhost' || host === '::1' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
const WILDCARD = (host: string): boolean => host === '' || host === '0.0.0.0' || host === '::' || host === '[::]';
const surfaceDir = (stateDir: string): string => path.join(stateDir, 'surface');
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------------------------------------------
// The lock: one server per state directory

/** Whether a process with this id is running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes `<stateDir>/surface/serve.lock` for this process, recording its public URL; the function returned gives it back.
 * A lock left by a process that is no longer running is taken over. Null when a running process holds it.
 */
function lock(stateDir: string, publicUrl: string): (() => void) | null {
  const file = path.join(surfaceDir(stateDir), LOCK);
  mkdirSync(surfaceDir(stateDir), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, `${JSON.stringify({ pid: process.pid, publicUrl })}\n`, { flag: 'wx' });
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let pid = NaN;
    try {
      pid = Number((JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown }).pid);
    } catch {
      // unreadable: a lock half-written by a process that stopped
    }
    if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) return null;
    rmSync(file, { force: true });
  }
  return null;
}

/** The public URL the running (or last) server recorded in its lock, if any. */
function recordedUrl(stateDir: string): string | null {
  try {
    const url = (JSON.parse(readFileSync(path.join(surfaceDir(stateDir), LOCK), 'utf8')) as { publicUrl?: unknown }).publicUrl;
    return typeof url === 'string' ? url : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Owners and links

/** The owner the command line acts as: the earliest active owner, or null. */
async function cliOwner(stores: SurfaceStores): Promise<Person | null> {
  const owners = activePeople(await stores.people.list()).filter((p) => p.role === 'owner');
  return owners.sort((a, b) => a.joinedAt.localeCompare(b.joinedAt) || a.id.localeCompare(b.id))[0] ?? null;
}

/** Deletes every first-owner invite not yet used, so none outlives the link printed now, or an owner (ruling T2-4). */
async function retireFirstOwnerLinks(stores: SurfaceStores): Promise<void> {
  for (const inv of await stores.invites.list()) if (inv.createdBy === null && !inv.usedAt) await stores.invites.delete(inv.id);
}

// ---------------------------------------------------------------------------------------------------------------
// serve

const formatFinding = (f: Finding): string => `${f.level} ${f.rule} ${f.file}${f.path !== undefined ? `[${f.path}]` : ''}: ${f.message} (${f.spec})`;

/** `<tree>/<automation>[@<answer>]=<file>`, or null. */
function parseScript(arg: string): [string, string] | null {
  const at = arg.indexOf('=');
  if (at < 0) return null;
  const key = arg.slice(0, at);
  const file = arg.slice(at + 1);
  return /^[^/@=\s]+\/[^/@=\s]+(@[^/=]+)?$/.test(key) && file !== '' ? [key, file] : null;
}

/** A file's path as the source snapshot names it: relative to the repository with `/`, or absolute outside it. */
function inRepo(file: string): string {
  const rel = path.relative(ROOT, file);
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
}

/**
 * Starts the surface as `args` say. Returns the running surface, or the exit code after saying why it could not start
 * (2: the command line is wrong; 1: the state directory is busy or the server could not listen). `opts.appDir` is the
 * built app (default: packages/surface-app/dist when it exists); `opts.bindHost` is where to listen instead of
 * `--host`, so a test can ask for a wide host and still listen on loopback.
 */
export async function serve(
  args: string[], io: ServeIo = processIo, opts: { appDir?: string | null; bindHost?: string; deployment?: DeploymentHooks } = {},
): Promise<Surface | number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        'state-dir': { type: 'string' }, tree: { type: 'string', multiple: true }, script: { type: 'string', multiple: true }, port: { type: 'string' },
        host: { type: 'string' }, 'public-url': { type: 'string' }, demo: { type: 'boolean' }, api: { type: 'string' }, profile: { type: 'string' },
        region: { type: 'string' },
      },
    }));
  } catch (e) {
    io.err(`${message(e)}\n${SERVE_USAGE}`);
    return 2;
  }
  const demo = values.demo === true;
  // The deployment to drive, if any: its API, the region to sign for, and the credentials (as gf smoke takes them).
  let deployment: { api: URL; region: string; profile: string | undefined } | null = null;
  if (values.api !== undefined) {
    if (demo) {
      io.err(`${SURFACE_COPY.apiDemo}\n${SERVE_USAGE}`);
      return 2;
    }
    if ((values.script ?? []).length > 0) {
      io.err(`${SURFACE_COPY.apiScript}\n${SERVE_USAGE}`);
      return 2;
    }
    let api: URL;
    try {
      api = new URL(values.api.endsWith('/') ? values.api : `${values.api}/`);
    } catch {
      io.err(`${SURFACE_COPY.apiHttps}\n${SERVE_USAGE}`);
      return 2;
    }
    if (api.protocol !== 'https:' || api.username !== '' || api.password !== '' || api.search !== '' || api.hash !== '') {
      io.err(`${SURFACE_COPY.apiHttps}\n${SERVE_USAGE}`);
      return 2;
    }
    const env = opts.deployment?.env ?? process.env;
    const region = values.region ?? regionOfApi(api.href) ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
    if (region === undefined || region === '') {
      io.err(`${SURFACE_COPY.noRegion}\n${SERVE_USAGE}`);
      return 2;
    }
    if (!REGION.test(region)) {
      io.err(`${SURFACE_COPY.badRegion(region)}\n${SERVE_USAGE}`);
      return 2;
    }
    deployment = { api, region, profile: values.profile };
  } else if (values.profile !== undefined || values.region !== undefined) {
    io.err(`--profile and --region sign requests to a deployment: give --api too\n${SERVE_USAGE}`);
    return 2;
  }
  const stateArg = values['state-dir'] ?? (demo ? DEMO_STATE : DEFAULT_STATE);
  const stateDir = path.resolve(stateArg);
  const host = values.host ?? DEFAULT_BIND.host;
  const port = values.port === undefined ? DEFAULT_BIND.port : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    io.err(`--port must be a port number from 1 to 65535\n${SERVE_USAGE}`);
    return 2;
  }
  if (WILDCARD(host) && values['public-url'] === undefined) {
    io.err(`${SURFACE_COPY.publicUrl}\n`);
    return 2;
  }
  let publicUrl: string;
  try {
    const url = new URL(values['public-url'] ?? `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('not http');
    publicUrl = url.origin;
  } catch {
    io.err(`--public-url must be an http or https URL\n${SERVE_USAGE}`);
    return 2;
  }

  // Trees and scripts: the demo's (also when no tree is given, unless a deployment is driven), then any given.
  const base = demo || ((values.tree ?? []).length === 0 && deployment === null) ? demoSetup(ROOT) : { trees: {}, scripts: {} };
  const dirs: Record<string, string> = { ...base.trees };
  const scripts: Record<string, string> = { ...base.scripts };
  for (const arg of values.script ?? []) {
    const parsed = parseScript(arg);
    if (!parsed) {
      io.err(`bad --script ${arg}: give <tree>/<automation>[@<answer>]=<file>\n${SERVE_USAGE}`);
      return 2;
    }
    const file = path.resolve(parsed[1]);
    if (!existsSync(file)) {
      io.err(`no script file ${parsed[1]}\n`);
      return 2;
    }
    scripts[parsed[0]] = file;
  }

  const release = lock(stateDir, publicUrl);
  if (!release) {
    io.err(`${SURFACE_COPY.busy(stateArg)}\n`);
    return 1;
  }
  let closeServer: (() => Promise<void>) | null = null;
  try {
    // Every tree is checked, and the spec pin: a tree that fails is loaded, listed with its findings, and refused.
    const vocabulary = loadVocabulary(path.join(ROOT, 'conformance', 'vocabulary.yaml'));
    const integrity = checkIntegrity(path.join(ROOT, 'vendor', 'open-factory-spec')).map(formatFinding);
    for (const f of integrity) io.err(`spec pin: ${f}\n`);
    const trees: Record<string, LoadedTree> = {};
    const checked = [...Object.values(dirs), ...(values.tree ?? []).map((d) => path.resolve(d))];
    for (const dir of [...new Set(checked)]) {
      let result: ReturnType<typeof checkTree>;
      try {
        result = checkTree(dir, vocabulary);
      } catch (e) {
        io.err(`cannot load tree ${dir}: ${message(e)}\n`);
        release();
        return 2;
      }
      const name = result.tree.name;
      if (Object.hasOwn(trees, name)) {
        io.err(`two trees are named ${name}: ${trees[name]!.dir} and ${dir}\n`);
        release();
        return 2;
      }
      const findings = [...result.findings.filter((f) => f.level === 'error').map(formatFinding), ...integrity];
      trees[name] = { dir, tree: result.tree, commit: treeCommitOf(dir), check: { ok: findings.length === 0, findings } };
      if (findings.length > 0) io.err(`tree ${name} failed local checks; its commands are refused (see Factory)\n`);
    }
    const failed = Object.keys(trees).filter((name) => !trees[name]!.check.ok);

    const stores = fileStores(surfaceDir(stateDir));
    // A name equal to a gate answer would turn that answer into a handle in the room: such names are refused at join.
    const answers = Object.values(trees).flatMap((t) => gateAnswers(t.tree));
    const auth = makeAuth({ stores, publicUrl, reserved: () => answers });
    let link: string | null = null;
    if (demo) {
      const seeded = await seedDemo(stateDir, ROOT, { publicUrl });
      if (seeded) link = seeded.inviteLink;
      else {
        const owner = await cliOwner(stores);
        // The link printed now is the only demo owner link that works: the unused ones the command line printed before
        // (the demo owner never signs in, so every invite of theirs came from here or from gf surface invite) are dropped.
        if (owner) for (const inv of await stores.invites.list()) if (inv.createdBy === owner.id && inv.role === 'owner' && !inv.usedAt) await stores.invites.delete(inv.id);
        const made = owner ? await auth.createInvite(owner, 'owner') : null;
        if (made && 'link' in made) link = made.link;
      }
    }
    if ((await cliOwner(stores)) === null) {
      await retireFirstOwnerLinks(stores);
      const made = await auth.createFirstOwnerInvite();
      if ('link' in made) {
        io.out(`This room has no owner yet. Open this link to become its owner (one use, 7 days):\n${made.link}\n`);
      }
    } else {
      await retireFirstOwnerLinks(stores);
      if (link !== null) io.out(`Open this link to sign in as an owner of the demo room (one use, 7 days):\n${link}\n`);
    }

    // The read-once data.
    const architecture = architectureData(ROOT);
    const git = localGit(ROOT);
    const treeDirs = Object.fromEntries(Object.entries(trees).map(([name, t]) => [name, t.dir]));
    let reports: string[] = [];
    try {
      reports = readdirSync(path.join(ROOT, REPORTS)).filter((f) => REPORT_NAME.test(f)).map((f) => `${REPORTS}/${f}`);
    } catch {
      reports = [];
    }
    const named = Object.fromEntries(Object.entries(scripts).map(([key, file]) => [key, inRepo(file)]));
    const sources = sourceSnapshot(ROOT, { spec: architecture.spec, runtime: architecture.runtime }, reports, Object.values(named));
    const codeIndex = createCodeIndex(ROOT, architecture.runtime, sources);
    // The stale notice watches files, never directories: each tree's layout files, the graphs, the pin, the scripts and the snapshot.
    const watched = [
      ...Object.values(trees).flatMap((t) => walkLayout(t.dir).files.map((f) => path.join(t.dir, ...f.split('/')))),
      SPEC_GRAPH, RUNTIME_GRAPH, PIN_PATH, ...Object.values(scripts), ...sources.files(),
    ];
    const revision = new RevisionWatch(git, ROOT, watched);
    let reader: RunReader;
    let launcher: RunLauncher;
    let tailer: SurfaceTailer | undefined;
    let files: RunFileSource | undefined;
    if (deployment !== null) {
      // The deployment's runs, read and driven through its signed API: nothing of them is kept on this machine.
      const hooks = opts.deployment ?? {};
      const api = new DeploymentApi({
        api: deployment.api.href, region: deployment.region, credentials: (hooks.credentials ?? defaultCredentials)(deployment.profile),
        ...(hooks.transport ? { transport: hooks.transport } : {}),
      });
      const aws = new AwsReader(api);
      reader = aws;
      files = aws;
      tailer = new AwsTailer(aws);
      launcher = new AwsLauncher({ api, trees: Object.fromEntries(Object.entries(trees).map(([name, t]) => [name, t.tree])), onStarted: (runs) => runs.forEach((r) => aws.note(r)), failed });
    } else {
      reader = new FileRunReader(stateDir);
      launcher = new LocalLauncher({ stateDir, trees: treeDirs, scripts, failed });
    }
    const room = new Room({
      messages: new FileCollection<RoomMessage>(path.join(surfaceDir(stateDir), 'room.json')),
      people: stores.people,
      launcher,
      references: new GraphReferenceResolver({ architecture, reader, codeIndex }),
    });
    const built = path.join(ROOT, 'packages', 'surface-app', 'dist');
    const appDir = opts.appDir !== undefined ? opts.appDir : existsSync(path.join(built, 'index.html')) ? built : null;
    if (appDir === null) io.err(`${SURFACE_COPY.noApp}\n`);

    const surface = createSurfaceServer({
      stateDir, appDir, publicUrl, room, auth, people: stores.people, launcher, reader, trees, scripts: named,
      ledger: new FileLedgerStore(path.join(stateDir, 'ledger.json')), limits: DEFAULT_LIMITS, architecture,
      versions: versions(ROOT, git, treeDirs), refreshVersions: () => versions(ROOT, git, treeDirs), sources, codeIndex, revision,
      ...(tailer ? { tailer } : {}), ...(files ? { files } : {}),
    });
    closeServer = surface.close;
    if (!LOOPBACK(host)) io.err(`${HOST_WARNING}\n`);
    await new Promise<void>((resolve, reject) => {
      surface.server.once('error', reject);
      surface.server.listen(port, opts.bindHost ?? (host.startsWith('[') ? host.slice(1, -1) : host), () => {
        surface.server.off('error', reject);
        resolve();
      });
    });
    io.out(`Glass Factory surface at ${publicUrl} (state: ${stateArg}${deployment ? `; deployment: ${deployment.api.host}` : ''})\n`);

    let closing: Promise<void> | null = null;
    return {
      url: publicUrl,
      stateDir,
      close: () =>
        (closing ??= (async () => {
          try {
            await surface.close();
          } finally {
            release();
          }
        })()),
    };
  } catch (e) {
    io.err(`the surface could not start: ${message(e)}\n`);
    await closeServer?.().catch(() => undefined);
    release();
    return 1;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// invite and seed

/**
 * `gf surface invite`: a one-time link for a new member (or owner), made as the room's owner. Prints the link. It may run
 * beside a server on the same state directory: `FileCollection` re-reads the file on every call and takes the lock
 * file `<file>.lock` for every change, so this process and the server take turns and neither loses the other's
 * invite (store.ts names the residual gap, a holder stalled past the stale limit). The lock that keeps a second
 * server out is a different one, and does not cover this command.
 */
export async function invite(args: string[], io: ServeIo = processIo): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { role: { type: 'string' }, 'state-dir': { type: 'string' }, 'public-url': { type: 'string' } } }));
  } catch (e) {
    io.err(`${message(e)}\n${INVITE_USAGE}`);
    return 2;
  }
  const role = (values.role ?? 'member') as Role;
  if (role !== 'member' && role !== 'owner') {
    io.err(`--role is member or owner\n${INVITE_USAGE}`);
    return 2;
  }
  const stateDir = path.resolve(values['state-dir'] ?? DEFAULT_STATE);
  const stores = fileStores(surfaceDir(stateDir));
  const owner = await cliOwner(stores);
  if (!owner) {
    io.err(`${SURFACE_COPY.noOwner}\n`);
    return 1;
  }
  const publicUrl = values['public-url'] ?? recordedUrl(stateDir) ?? `http://${DEFAULT_BIND.host}:${DEFAULT_BIND.port}`;
  const made = await makeAuth({ stores, publicUrl }).createInvite(owner, role);
  if (!('link' in made)) {
    io.err(`${made.message}\n`);
    return 1;
  }
  io.out(`${made.link}\n`);
  return 0;
}

/** `gf surface seed`: seeds the demo state directory, unless it is seeded already. Prints no link. */
export async function seed(args: string[], io: ServeIo = processIo): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { 'state-dir': { type: 'string' }, 'public-url': { type: 'string' } } }));
  } catch (e) {
    io.err(`${message(e)}\n${SEED_USAGE}`);
    return 2;
  }
  const stateArg = values['state-dir'] ?? DEMO_STATE;
  const stateDir = path.resolve(stateArg);
  const publicUrl = values['public-url'] ?? `http://${DEFAULT_BIND.host}:${DEFAULT_BIND.port}`;
  const release = lock(stateDir, publicUrl);
  if (!release) {
    io.err(`${SURFACE_COPY.busy(stateArg)}\n`);
    return 1;
  }
  try {
    const seeded = await seedDemo(stateDir, ROOT, { publicUrl });
    if (seeded) await retireFirstOwnerLinks(fileStores(surfaceDir(stateDir)));
    io.out(seeded ? `Seeded the demo in ${stateArg}. Start it with gf surface serve --demo --state-dir ${stateArg}.\n` : `${stateArg} is seeded already; nothing changed.\n`);
    return 0;
  } finally {
    release();
  }
}

register('surface', async (args) => {
  const [sub, ...rest] = args;
  if (sub === 'invite') return invite(rest);
  if (sub === 'seed') return seed(rest);
  // Loaded only when asked for: it brings in the browser.
  if (sub === 'shots') return (await import('./shots.ts')).shots(rest);
  if (sub === 'scan-artifacts') return (await import('./artifact-scan.ts')).scanCommand(rest);
  if (sub !== 'serve') {
    process.stderr.write(`${SERVE_USAGE}${INVITE_USAGE}${SEED_USAGE}${SHOTS_USAGE}${SCAN_USAGE}`);
    return 2;
  }
  const surface = await serve(rest);
  if (typeof surface === 'number') return surface;
  await new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
  await surface.close();
  return 0;
});
