// Where run states live between engine calls: a paused or restarted run is read back from here.
// @anchor support: run states kept between engine calls so a paused or restarted run resumes
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunState } from './run-state.ts';

export interface RunStore {
  save(s: RunState): void;
  load(id: string): RunState | null;
  list(): RunState[];
}

const byStart = (a: RunState, b: RunState): number => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id);

/** Run ids name directories, so they must be one plain path segment. */
function checkId(id: string): string {
  if (id === '' || id === '.' || id === '..' || /[\\/]/.test(id)) throw new Error(`run store: bad run id "${id}"`);
  return id;
}

/** In memory; every save and load copies, so callers never share an object with the store. */
export class MemoryRunStore implements RunStore {
  private readonly runs = new Map<string, RunState>();
  save(s: RunState): void {
    this.runs.set(s.id, structuredClone(s));
  }
  load(id: string): RunState | null {
    const s = this.runs.get(id);
    return s ? structuredClone(s) : null;
  }
  list(): RunState[] {
    return [...this.runs.values()].map((s) => structuredClone(s)).sort(byStart);
  }
}

/** One JSON file per run at `<dir>/<id>/state.json`, written to a temp file then renamed over the target. */
export class FileRunStore implements RunStore {
  constructor(private readonly dir: string) {}

  save(s: RunState): void {
    const runDir = join(this.dir, checkId(s.id));
    mkdirSync(runDir, { recursive: true });
    const path = join(runDir, 'state.json');
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
    renameSync(tmp, path);
  }

  load(id: string): RunState | null {
    let text: string;
    try {
      text = readFileSync(join(this.dir, checkId(id), 'state.json'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    return JSON.parse(text) as RunState;
  }

  list(): RunState[] {
    let names: string[];
    try {
      names = readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    return names.map((n) => this.load(n)).filter((s): s is RunState => s !== null).sort(byStart);
  }
}
