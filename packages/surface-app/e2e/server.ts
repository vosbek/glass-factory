// The surface under test: `gf surface serve --demo` as a child process on a temp state directory and a free loopback
// port (never 4317, the default a person's own copy holds). One node process per server, started through tsx's
// loader, so stopping it leaves no child behind. Its stdout holds the owner's invite link: it is kept in memory,
// never printed, and any output shown on a failure has its join links redacted.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** The default port of `gf surface serve`: a person's own copy may hold it, so tests never use it. */
const RESERVED = 4317;
// Under the 120 s test and hook timeout, so a slow start fails here, with the server's (redacted) output.
const START_MS = 90_000;
const STOP_MS = 15_000;

/** Join links and session cookies, replaced in anything this file may show. */
export const redact = (text: string): string =>
  text.replace(/\/join\/[^\s"'<>]+/g, '/join/<redacted>').replace(/(gf_session(?:_\d+)?=)[^;\s"']+/g, '$1<redacted>');

/** A free loopback port other than the reserved one. */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        const p = typeof a === 'object' && a ? a.port : 0;
        s.close(() => resolve(p));
      });
    });
    if (port !== RESERVED && port > 0) return port;
  }
}

/** A temp state directory for one suite; removed by `removeState`. */
export const tempState = (): string => mkdtempSync(path.join(tmpdir(), 'gf-e2e-'));
export const removeState = (dir: string): void => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

export interface Running {
  /** `http://127.0.0.1:<port>` */
  url: string;
  port: number;
  stateDir: string;
  /** The owner link the server printed, if it printed one. Never log it. */
  link: string | null;
  stop(): Promise<void>;
}

const live = new Set<ChildProcess>();
// A last guard: whatever ends this worker, no server it started outlives it.
process.once('exit', () => {
  for (const child of live) child.kill('SIGKILL');
});

function stopped(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** Starts `gf surface serve --demo` on `stateDir` and `port`; resolves once it listens. */
export async function startSurface(stateDir: string, port: number): Promise<Running> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'tools/gf.ts', 'surface', 'serve', '--demo', '--state-dir', stateDir, '--port', String(port)],
    { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' }, windowsHide: true },
  );
  live.add(child);
  child.once('exit', () => live.delete(child));
  let out = '';
  let err = '';
  child.stdout!.setEncoding('utf8').on('data', (s: string) => (out += s));
  child.stderr!.setEncoding('utf8').on('data', (s: string) => (err += s));

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    if (!(await stopped(child, STOP_MS))) {
      child.kill('SIGKILL');
      await stopped(child, STOP_MS);
    }
  };

  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), START_MS);
    const check = () => {
      if (/Glass Factory surface at /.test(out)) {
        clearTimeout(timer);
        resolve(true);
      }
    };
    child.stdout!.on('data', check);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(false);
    });
    check();
  });
  if (!ready) {
    await stop();
    throw new Error(`the surface did not start (exit ${child.exitCode ?? child.signalCode ?? 'none'}):\n${redact(out)}\n${redact(err)}`);
  }
  const link = /^(http:\/\/\S+\/join\/\S+)$/m.exec(out)?.[1] ?? null;
  return { url: `http://127.0.0.1:${port}`, port, stateDir, link, stop };
}
