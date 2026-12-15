// The Versions view's data: the spec pins this repository has adopted (newest first, each compared with the one before
// and linked to its impact report), the spec-watch schedule, whether the spec graph matches the pin, what the latest
// runtime graph commit changed, recent application commits, local changes, the loaded trees' commits, and the vendored
// files that differ from the pin. History comes from local git only (R-4, extended by Task 5b): never the GitHub API.
// Git is called with fixed arguments: a subcommand, constant flags, and paths and object ids this module chose or read
// from git's own output. Nothing a request carries reaches it.
// @anchor support: the Versions view's spec pins, graph changes, application commits and vendored-file check from local git
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { commitBody } from '@glass-factory/surface';
import type { GraphLike } from '@glass-factory/surface';
import YAML from 'yaml';
import { checkIntegrity } from '../spec/integrity.ts';

/** Runs git with these arguments and returns its standard output. */
export type Git = (...args: string[]) => string;

/** At most this many pins and application commits are listed. */
export const MAX_ROWS = 12;
export const PIN_PATH = 'vendor/open-factory-spec/PINNED.yaml';
export const RUNTIME_GRAPH = 'architecture/runtime.graph.json';
export const SPEC_GRAPH = 'architecture/spec.graph.json';
export const REPORTS = 'conformance/spec-changes';
export const SPEC_WATCH = '.github/workflows/spec-watch.yml';
/** The paths whose commits are application changes; the loaded tree directories are added to them. */
export const APPLICATION = ['package.json', 'packages', 'tools', 'architecture', 'conformance'];
/** A pin report's name: the UTC date the watch ran and the upstream commit it compared against. */
export const REPORT_NAME = /^(\d{4}-\d{2}-\d{2})-([a-f0-9]+)\.md$/;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** A git in `repo`: `execFileSync('git', args)`, never a shell, with a 16 MB output buffer. */
export function localGit(repo: string): Git {
  return (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
}

/** One commit as the Versions view lists it (R-4): subject, body, a PR number parsed from `(#n)`, and its files. */
export interface Commit {
  commit: string;
  /** The author date, `YYYY-MM-DD`. */
  date: string;
  subject: string;
  body: string;
  pr: number | null;
  /** `git log --name-status` lines for the paths asked about, such as `M\tpackages/runtime/src/engine.ts`. */
  files: string[];
}

export interface Change {
  name: string;
  kind: 'Added' | 'Removed' | 'Changed';
}

export interface PinRow {
  /** The commit that adopted the pin; absent on the Working copy row. */
  commit?: string;
  date?: string;
  subject: string;
  /** The upstream commit pinned. */
  revision: string;
  version: string;
  upstreamDate: string;
  /** The impact report for this pin, under conformance/spec-changes, or null. */
  report: string | null;
  /** The vendored files that changed since the previous pin; null when no earlier pin was read. */
  changes: Change[] | null;
}

export interface Versions {
  upstream: PinRow[];
  /** The cron lines of the spec-watch workflow. The view cannot confirm that the workflow ran. */
  schedule: string[];
  /** The spec graph's pin equals the pin file's commit. */
  matched: boolean;
  graph: {
    latest: Commit | null;
    /** What the runtime graph is compared with: the latest graph commit when the graph is edited, else the one before. */
    base: Commit | null;
    edited: boolean;
    delta: { nodes: { name: string; kind: string }[]; added: number; removed: number } | null;
  };
  application: Commit[];
  /** The uncommitted paths among the application paths. */
  dirty: string[];
  trees: { name: string; commit: string }[];
  /** The vendored spec files that differ from the pin (empty when they match). */
  integrity: string[];
}

interface Pin {
  commit: string;
  date: string;
  schemaVersion: string;
  files: Record<string, string>;
}

/** What changed between two name-to-value maps, in the order of `before`'s names, then the new ones. */
export function changes(before: Record<string, unknown>, after: Record<string, unknown>): Change[] {
  const out: Change[] = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[name] === after[name]) continue;
    out.push({ name, kind: !Object.hasOwn(before, name) ? 'Added' : !Object.hasOwn(after, name) ? 'Removed' : 'Changed' });
  }
  return out;
}

function graphChanges(before: GraphLike, after: GraphLike): NonNullable<Versions['graph']['delta']> {
  const nodes = (g: GraphLike): Record<string, string> => Object.fromEntries(g.nodes.map((n) => [n.id, JSON.stringify(n)]));
  const edges = (g: GraphLike): Record<string, true> => Object.fromEntries(g.edges.map((e) => [JSON.stringify(e), true as const]));
  const links = changes(edges(before), edges(after));
  return {
    nodes: changes(nodes(before), nodes(after)),
    added: links.filter((e) => e.kind === 'Added').length,
    removed: links.filter((e) => e.kind === 'Removed').length,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A pin as PINNED.yaml holds it, or null when the text is not one. */
function parsePin(text: string): Pin | null {
  let v: unknown;
  try {
    v = YAML.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(v) || !isRecord(v.files)) return null;
  const s = (x: unknown): string => (typeof x === 'string' ? x : x === undefined || x === null ? '' : String(x));
  return { commit: s(v.commit), date: s(v.date), schemaVersion: s(v.schemaVersion), files: Object.fromEntries(Object.entries(v.files).map(([k, h]) => [k, s(h)])) };
}

const samePin = (a: Pin, b: Pin): boolean =>
  a.commit === b.commit && a.date === b.date && a.schemaVersion === b.schemaVersion && changes(a.files, b.files).length === 0;

function readText(repo: string, file: string): string | null {
  try {
    return readFileSync(path.join(repo, file), 'utf8');
  } catch {
    return null;
  }
}

/**
 * The Versions view's data for `repo`. `trees` maps each loaded tree's name to its directory (absolute, or relative to
 * `repo`); a tree outside the repository has no commit here (`''`) and adds no path to the application history.
 */
export function versions(repo: string, git: Git, trees: Record<string, string>): Versions {
  /** At most `count` commits touching `paths`, newest first. */
  function log(count: number, ...paths: string[]): Commit[] {
    const raw = git('log', `-n${count}`, '--format=%x1e%H%x1f%as%x1f%s%x1f%b%x1f', '--name-status', '--no-renames', '--', ...paths);
    return raw
      .split('\x1e')
      .slice(1)
      .flatMap((r) => {
        const [commit = '', date = '', subject = '', body = '', rest = ''] = r.split('\x1f');
        if (!OBJECT_ID.test(commit)) return [];
        const pr = /\(#(\d+)\)/.exec(subject);
        // The body without its trailers or emailed credits (commitBody): no name or email of git's is sent (Q5).
        return [{ commit, date, subject, body: commitBody(body), pr: pr ? Number(pr[1]) : null, files: rest.split('\n').filter((l) => l.trim() !== '') }];
      })
      .slice(0, count);
  }
  const status = (...paths: string[]): string[] =>
    git('status', '--porcelain', '--untracked-files=all', '--', ...paths)
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => {
        const p = l.slice(3);
        const arrow = p.indexOf(' -> ');
        return arrow >= 0 ? p.slice(arrow + 4) : p;
      });

  // Spec pins: the pin file's history, plus the working copy when it differs from the latest commit.
  const current = parsePin(readText(repo, PIN_PATH) ?? '');
  const pins: (Pin & { row?: Commit })[] = [];
  for (const row of log(MAX_ROWS + 1, PIN_PATH)) {
    const p = parsePin(git('show', `${row.commit}:${PIN_PATH}`));
    if (p) pins.push({ ...p, row });
  }
  if (current && !(pins[0] && samePin(pins[0], current))) pins.unshift(current);
  let available: string[] = [];
  try {
    available = readdirSync(path.join(repo, REPORTS)).filter((f) => REPORT_NAME.test(f)).sort().reverse();
  } catch {
    available = [];
  }
  const reportFor = (revision: string): string | null => {
    const found = available.find((f) => revision !== '' && revision.startsWith(REPORT_NAME.exec(f)![2]!));
    return found ? `${REPORTS}/${found}` : null;
  };
  const upstream: PinRow[] = pins.slice(0, MAX_ROWS).map((p, i) => {
    const previous = pins[i + 1];
    return {
      ...(p.row ? { commit: p.row.commit, date: p.row.date, subject: p.row.subject } : { subject: 'Working copy' }),
      revision: p.commit,
      version: p.schemaVersion,
      upstreamDate: p.date,
      report: reportFor(p.commit),
      changes: previous ? changes(previous.files, p.files) : null,
    };
  });

  let schedule: string[] = [];
  try {
    const on: unknown = (YAML.parse(readText(repo, SPEC_WATCH) ?? '') as Record<string, unknown> | null)?.on;
    const entries = isRecord(on) && Array.isArray(on.schedule) ? on.schedule : [];
    schedule = entries.flatMap((e: unknown) => (isRecord(e) && typeof e.cron === 'string' ? [e.cron] : []));
  } catch {
    schedule = [];
  }

  let specPin: unknown;
  try {
    specPin = (JSON.parse(readText(repo, SPEC_GRAPH) ?? 'null') as { pin?: unknown } | null)?.pin;
  } catch {
    specPin = undefined;
  }

  // The runtime graph: the latest commit that changed it, and what changed against the base.
  const graphs = log(2, RUNTIME_GRAPH);
  const edited = status(RUNTIME_GRAPH).length > 0;
  const base = graphs[edited ? 0 : 1] ?? null;
  let delta: Versions['graph']['delta'] = null;
  if (base) {
    try {
      const before = JSON.parse(git('show', `${base.commit}:${RUNTIME_GRAPH}`)) as GraphLike;
      const now = JSON.parse(readText(repo, RUNTIME_GRAPH) ?? '') as GraphLike;
      delta = graphChanges(before, now);
    } catch {
      delta = null;
    }
  }

  const treeRows: { name: string; dir: string | null }[] = Object.entries(trees).map(([name, dir]) => {
    const rel = path.relative(repo, path.resolve(repo, dir)).split(path.sep).join('/');
    return { name, dir: rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel };
  });
  const paths = [...APPLICATION, ...new Set(treeRows.flatMap((t) => (t.dir ? [t.dir] : [])))];

  return {
    upstream,
    schedule,
    matched: current !== null && specPin === current.commit,
    graph: { latest: graphs[0] ?? null, base, edited, delta },
    application: log(MAX_ROWS, ...paths),
    dirty: status(...paths),
    trees: treeRows.map((t) => ({ name: t.name, commit: t.dir ? git('log', '-n1', '--format=%H', '--', t.dir).trim() : '' })),
    integrity: [...new Set(checkIntegrity(path.join(repo, 'vendor', 'open-factory-spec')).map((f) => f.file))],
  };
}
