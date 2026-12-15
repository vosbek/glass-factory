// What the host (root, in a deployment) does in the directories a session's agent can write (L-20): its working dir and
// its Claude Code config dir. The agent (uid 10001) may have planted a link anywhere in them, so the host never follows
// one there. One approach throughout:
// - every write and delete inside them runs as the agent's user, through `/usr/bin/setpriv` (`setprivAgentFs`): the
//   kernel then refuses whatever the agent itself could not do, so a link, even one swapped in mid-call, leads nowhere
//   the agent could not reach already. Before it, the host refuses a path with a link among its parts (`lstat`): a
//   check the kernel backs, never one it relies on;
// - a read opens the file with O_NOFOLLOW and O_NONBLOCK and reads it only when `fstat` shows a regular file owned by
//   the agent's user (`readAgentFile`), so a link, a host file or a FIFO is never read;
// - the host makes only the leaves the agent writes, in parents the agent cannot write, and gives each, alone, to the
//   agent by `lchown` once `lstat` shows the real directory it made (`agentLeaf`): never a tree, never through a link.
// Without an agent user (a local run: Claude Code is the host's own user) the same calls run in-process. The harness
// (the session's dirs, its transcript) and the run files (D-31: `gf-out/` read, `gf-in/` written) both go through it.
// @anchor deviation L-20: the host's reads, writes and deletes in a session's agent-writable dirs: as the agent's user through setpriv, by O_NOFOLLOW and fstat, never through a link
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lchown, lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SETPRIV_PATH } from './runner-dockerfile.ts';

/**
 * The writes and deletes the host makes inside a directory the agent can write, `root` (one `agentLeaf` made). `rel`
 * is a `/`-separated path under it, with no empty, `.` or `..` part.
 */
export interface AgentFs {
  /** Removes everything inside `root` (never `root` itself); a link in it is removed, never followed. */
  clear(root: string): Promise<void>;
  /**
   * Replaces `root/rel` whole (a temporary file beside it, mode `mode`, default 0600, renamed over it), making its
   * missing parent dirs (0700). A `rel` that is a directory now is refused (`session.unsafe-file`): nothing is written
   * into it.
   */
  write(root: string, rel: string, bytes: Uint8Array, mode?: number): Promise<void>;
  /** Removes `root/rel`, and all under it when it is a directory; a link is removed, never followed. */
  remove(root: string, rel: string): Promise<void>;
}

/** The setpriv binary, by absolute path: the runner image checks it is there at build (`SETPRIV_PATH`). */
export const SETPRIV = SETPRIV_PATH;

const unsafe = (what: string): Error => new Error(`session.unsafe-file: ${what}`);

/** The parts of `rel`; a path with an empty, `.` or `..` part is refused. */
function partsOf(rel: string): string[] {
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\'))) throw unsafe(`"${rel}" is not a plain relative path`);
  return parts;
}

/**
 * Refuses (`session.unsafe-file`) when `root` is not a real directory, or a part of `rel` that exists is a link or
 * (above the last) not a directory. The last part may be missing, a file, or a directory, and a link when `lastLink`
 * (a remove takes the link itself away, never what it points at). A read checks its path with it before it opens.
 */
export async function noLinks(root: string, rel: string | null, lastLink = false): Promise<void> {
  const st = await lstat(root);
  if (!st.isDirectory()) throw unsafe(`"${root}" is not a directory; nothing is written or removed in it`);
  if (rel === null) return;
  const parts = partsOf(rel);
  let p = root;
  for (const [i, part] of parts.entries()) {
    p = join(p, part);
    const s = await lstat(p).catch((err: { code?: string }) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (s === null) return;
    if (s.isSymbolicLink() && lastLink && i === parts.length - 1) return;
    if (s.isSymbolicLink()) throw unsafe(`"${p}" is a link; nothing is written or removed through it`);
    if (i < parts.length - 1 && !s.isDirectory()) throw unsafe(`"${p}" is not a directory`);
  }
}

/** Refuses a write whose target is a directory: a rename would fail, a shell `mv` would move the file into it. */
async function notADir(file: string): Promise<void> {
  const st = await lstat(file).catch(() => null);
  if (st?.isDirectory()) throw unsafe(`"${file}" is a directory; nothing is written into it`);
}

/** The same calls in-process, as the host's own user: for a host whose agent runs as that user too (a local run). */
export const localAgentFs: AgentFs = {
  async clear(root) {
    await noLinks(root, null);
    for (const name of await readdir(root)) await rm(join(root, name), { recursive: true, force: true });
  },
  async write(root, rel, bytes, mode = 0o600) {
    await noLinks(root, rel);
    const file = join(root, ...partsOf(rel));
    await notADir(file);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      // The mode is set through the handle of the file just made, never by a path that may hold a link by now.
      const fh = await open(tmp, 'wx', 0o600);
      try {
        await fh.writeFile(bytes);
        if (mode !== 0o600) await fh.chmod(mode);
      } finally {
        await fh.close();
      }
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  },
  async remove(root, rel) {
    await noLinks(root, rel, true);
    await rm(join(root, ...partsOf(rel)), { recursive: true, force: true });
  },
};

/** The shell scripts the agent's user runs: `$1` and on are their arguments. */
const SCRIPTS = {
  clear: 'cd -- "$1" && rm -rf -- ./* ./.[!.]* ./..?*',
  write: 'umask 077 && mkdir -p -- "$1" && if [ -d "$2" ]; then echo "$2 is a directory" >&2; exit 3; fi && t="$2.gf-$$.tmp" && cat > "$t" && chmod "$3" "$t" && mv -f -- "$t" "$2"',
  remove: 'rm -rf -- "$1"',
} as const;

/**
 * The argv that runs `script` as `user` (its uid and gid, no other group, no new privilege) through `setpriv`: what
 * `setprivAgentFs` spawns.
 */
export function setprivArgs(user: { uid: number; gid: number }, script: string, args: string[]): string[] {
  return [`--reuid=${user.uid}`, `--regid=${user.gid}`, '--clear-groups', '--no-new-privs', '--', '/bin/sh', '-c', script, 'gf-agent-fs', ...args];
}

function asAgent(setpriv: string, user: { uid: number; gid: number }, script: string, args: string[], input?: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(setpriv, setprivArgs(user, script, args), { stdio: ['pipe', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-500)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`session.agent-fs: a write as the agent's user failed (exit ${code}): ${err.trim()}`))));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input ?? new Uint8Array());
  });
}

/**
 * The calls as the agent's user, through `setpriv` (default `/usr/bin/setpriv`): the kernel decides what each may
 * touch, so no link the agent planted lends it the host's rights.
 */
export function setprivAgentFs(user: { uid: number; gid: number }, setpriv = SETPRIV): AgentFs {
  return {
    async clear(root) {
      await noLinks(root, null);
      await asAgent(setpriv, user, SCRIPTS.clear, [root]);
    },
    async write(root, rel, bytes, mode = 0o600) {
      await noLinks(root, rel);
      const file = join(root, ...partsOf(rel));
      await notADir(file);
      await asAgent(setpriv, user, SCRIPTS.write, [dirname(file), file, (mode & 0o777).toString(8).padStart(4, '0')], bytes);
    },
    async remove(root, rel) {
      await noLinks(root, rel, true);
      await asAgent(setpriv, user, SCRIPTS.remove, [join(root, ...partsOf(rel))]);
    },
  };
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/** What `readAgentFile` throws for a file over its `maxBytes`: nothing past the bound is read. */
export const TOO_LARGE = 'session.file-too-large';

/**
 * Reads a file in an agent-writable dir: opened with O_NOFOLLOW (a link as its last part is refused) and O_NONBLOCK
 * (a FIFO never blocks the host), and read only when `fstat` shows a regular file owned by `uid` (when given). A link
 * in a directory part of the path can only lead to a file the agent owns, which it could read anyway. Refused with
 * `session.unsafe-file`. With `maxBytes`, a file larger than that (by `fstat`, or by what a read finds, should it grow)
 * is refused with `session.file-too-large`, having read at most one byte past the bound.
 */
export async function readAgentFile(file: string, uid: number | null, maxBytes?: number): Promise<Buffer> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ELOOP' || code === 'EMLINK') throw unsafe(`"${file}" is a link; it is not read`);
    throw err;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw unsafe(`"${file}" is not a regular file; it is not read`);
    if (uid !== null && st.uid !== uid) throw unsafe(`"${file}" is not the agent's own file; it is not read`);
    if (maxBytes === undefined) return await fh.readFile();
    const tooLarge = () => new Error(`${TOO_LARGE}: "${file}" holds more than ${maxBytes} bytes; it is not read`);
    if (st.size > maxBytes) throw tooLarge();
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n > maxBytes) throw tooLarge();
    }
    return buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

/** Who the agent is, and how a path is given to it (default `lchown`, which never follows a link). */
export type AgentOwner = { uid: number; gid: number; chown?: (path: string, uid: number, gid: number) => Promise<void> };

/**
 * Makes `dir` a real directory for the agent: a link or other non-directory in its place is removed (itself, never
 * what it points at), a missing one is made, and the directory alone (never what is inside it) is given to the agent
 * by `lchown` once `lstat` shows the directory. Its parent must be one the agent cannot write, so nothing can replace
 * it between the check and the change. Without an owner, the directory is only made.
 */
export async function agentLeaf(dir: string, owner: AgentOwner | null): Promise<void> {
  await mkdir(dirname(dir), { recursive: true, mode: 0o755 });
  const st = await lstat(dir).catch(() => null);
  if (st !== null && !st.isDirectory()) await unlink(dir);
  if (st === null || !st.isDirectory()) await mkdir(dir, { mode: 0o755 });
  if (owner === null) return;
  const now = await lstat(dir);
  if (!now.isDirectory()) throw unsafe(`"${dir}" is not a directory`);
  await (owner.chown ?? lchown)(dir, owner.uid, owner.gid);
}
