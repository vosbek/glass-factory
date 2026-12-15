import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentLeaf, findTranscript, localAgentFs, readAgentFile, readTranscript, SETPRIV, setprivAgentFs, setprivArgs } from '../src/index.ts';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const temp = (p: string) => mkdtemp(join(tmpdir(), p));

describe('the agent fs: as the agent\'s user, through setpriv (L-20)', () => {
  it('runs each script as the agent\'s uid and gid, with no other group and no new privilege, through /usr/bin/setpriv', () => {
    expect(SETPRIV).toBe('/usr/bin/setpriv');
    expect(setprivArgs({ uid: 10001, gid: 10001 }, 'rm -rf -- "$1"', ['/work/x'])).toEqual([
      '--reuid=10001', '--regid=10001', '--clear-groups', '--no-new-privs', '--', '/bin/sh', '-c', 'rm -rf -- "$1"', 'gf-agent-fs', '/work/x',
    ]);
  });

  it('a write whose target is a directory now is refused, and nothing is written into it (N-5)', async () => {
    const root = await temp('gf-agentfs-');
    await mkdir(join(root, 'aws', 'credentials'), { recursive: true });
    await expect(localAgentFs.write(root, 'aws/credentials', bytes('x'))).rejects.toThrow(/^session\.unsafe-file: .*is a directory/);
    expect(await readdir(join(root, 'aws', 'credentials'))).toEqual([]);
    expect(await readdir(join(root, 'aws'))).toEqual(['credentials']);
  });

  it('refuses a path with an empty, . or .. part', async () => {
    const root = await temp('gf-agentfs-');
    for (const rel of ['../x', 'a/../../x', '', 'a//b', './a']) await expect(localAgentFs.write(root, rel, bytes('x')), rel).rejects.toThrow(/^session\.unsafe-file/);
  });
});

// Links on win32 need a privilege the test runner lacks, and it has no chown: these run on Linux CI.
describe.skipIf(process.platform === 'win32')('planted links: the host never follows one in an agent-writable dir (real filesystem; skipped on win32, where symlinks need privileges)', () => {
  it('agentLeaf replaces a planted link with a real directory and gives only that directory away, never what the link pointed at', async () => {
    const parent = await temp('gf-leaf-');
    const outside = await temp('gf-outside-');
    await writeFile(join(outside, 'host.conf'), 'host');
    await symlink(outside, join(parent, 'sess'));
    const owned: string[] = [];
    await agentLeaf(join(parent, 'sess'), { uid: 10001, gid: 10001, chown: async (p) => void owned.push(p) });
    expect(owned).toEqual([join(parent, 'sess')]);
    expect((await lstat(join(parent, 'sess'))).isDirectory()).toBe(true);
    expect(await readdir(join(parent, 'sess'))).toEqual([]);
    expect(await readFile(join(outside, 'host.conf'), 'utf8')).toBe('host');
  });

  it('readAgentFile refuses a link, a directory and a file another user owns; it reads the agent\'s own regular file', async () => {
    const dir = await temp('gf-read-');
    const outside = join(await temp('gf-outside-'), 'shadow');
    await writeFile(outside, 'root:x:0:0');
    await symlink(outside, join(dir, 'linked.jsonl'));
    const uid = process.getuid!();
    await expect(readAgentFile(join(dir, 'linked.jsonl'), uid)).rejects.toThrow(/^session\.unsafe-file: .*is a link/);
    await expect(readAgentFile(dir, uid)).rejects.toThrow(/^session\.unsafe-file: .*not a regular file/);
    await writeFile(join(dir, 'own.jsonl'), '{}\n');
    await expect(readAgentFile(join(dir, 'own.jsonl'), uid + 1)).rejects.toThrow(/^session\.unsafe-file: .*not the agent's own file/);
    expect((await readAgentFile(join(dir, 'own.jsonl'), uid)).toString()).toBe('{}\n');
  });

  it('a write through a linked directory is refused and writes nothing where it points; clear and remove take a link away, never what it points at', async () => {
    const root = await temp('gf-root-');
    const outside = await temp('gf-outside-');
    await writeFile(join(outside, 'keep'), 'host');
    await symlink(outside, join(root, 'aws'));
    await expect(localAgentFs.write(root, 'aws/credentials', bytes('[gf-worker]'))).rejects.toThrow(/^session\.unsafe-file: .*is a link/);
    expect(await readdir(outside)).toEqual(['keep']);
    await localAgentFs.remove(root, 'aws');
    expect(await readdir(root)).toEqual([]);
    await symlink(outside, join(root, 'projects'));
    await localAgentFs.clear(root);
    expect(await readdir(root)).toEqual([]);
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('host');
    // A root that is itself a link is refused.
    const linked = join(await temp('gf-parent-'), 'config');
    await symlink(outside, linked);
    await expect(localAgentFs.clear(linked)).rejects.toThrow(/^session\.unsafe-file/);
    expect(await readdir(outside)).toEqual(['keep']);
  });

  it('setprivAgentFs runs its writes, clears and removes through setpriv, and refuses a linked path before it runs anything', async () => {
    // A stand-in for setpriv that logs its options and runs the command as the test's own user.
    const bin = await temp('gf-bin-');
    const log = join(bin, 'log');
    const fake = join(bin, 'setpriv');
    await writeFile(fake, `#!/bin/sh\nwhile [ "$1" != "--" ]; do echo "$1" >> '${log}'; shift; done\nshift\nexec "$@"\n`);
    await chmod(fake, 0o755);
    const fs = setprivAgentFs({ uid: 10001, gid: 10002 }, fake);
    const root = await temp('gf-root-');
    await fs.write(root, 'projects/p/s.jsonl', bytes('{"turn":1}\n'));
    await fs.write(root, 'projects/p/s.jsonl', bytes('{"turn":2}\n'));
    expect(await readFile(join(root, 'projects', 'p', 's.jsonl'), 'utf8')).toBe('{"turn":2}\n');
    // Written whole: no temporary file stays beside it, and the agent's umask leaves it to the agent alone.
    expect(await readdir(join(root, 'projects', 'p'))).toEqual(['s.jsonl']);
    expect((await lstat(join(root, 'projects', 'p', 's.jsonl'))).mode & 0o777).toBe(0o600);
    expect((await readFile(log, 'utf8')).split('\n').slice(0, 4)).toEqual(['--reuid=10001', '--regid=10002', '--clear-groups', '--no-new-privs']);
    await mkdir(join(root, '.hidden'));
    await writeFile(join(root, '.settings.json'), '{}');
    await fs.remove(root, 'projects/p');
    expect(await readdir(join(root, 'projects'))).toEqual([]);
    await fs.clear(root);
    expect(await readdir(root)).toEqual([]);
    const outside = await temp('gf-outside-');
    await symlink(outside, join(root, 'aws'));
    const before = await readFile(log, 'utf8');
    await expect(fs.write(root, 'aws/credentials', bytes('x'))).rejects.toThrow(/^session\.unsafe-file/);
    expect(await readFile(log, 'utf8')).toBe(before);
    expect(await readdir(outside)).toEqual([]);
    // A target that is a directory: refused before anything runs, and the script refuses it too.
    await mkdir(join(root, 'cfg', 'config'), { recursive: true });
    await expect(fs.write(root, 'cfg/config', bytes('x'))).rejects.toThrow(/^session\.unsafe-file: .*is a directory/);
    expect(await readFile(log, 'utf8')).toBe(before);
    expect(await readdir(join(root, 'cfg', 'config'))).toEqual([]);
  });

  it('findTranscript and readTranscript refuse a linked projects/ or project dir before they list or open anything under it (N-3)', async () => {
    const config = await temp('gf-config-');
    const outside = await temp('gf-outside-');
    await mkdir(join(outside, 'p'));
    await writeFile(join(outside, 'p', 'sdk-1.jsonl'), 'host\n');
    await symlink(outside, join(config, 'projects'));
    await expect(findTranscript(config, 'sdk-1')).rejects.toThrow(/^session\.unsafe-file: .*projects.* is a link/);
    await expect(readTranscript(config, 'projects/p/sdk-1.jsonl', null)).rejects.toThrow(/^session\.unsafe-file: .*is a link/);
    // A project dir that is a link, under a real projects/.
    const config2 = await temp('gf-config-');
    await mkdir(join(config2, 'projects'));
    await symlink(join(outside, 'p'), join(config2, 'projects', 'p'));
    expect(await findTranscript(config2, 'sdk-1')).toBeNull();
    await expect(readTranscript(config2, 'projects/p/sdk-1.jsonl', null)).rejects.toThrow(/^session\.unsafe-file: .*is a link/);
    // With none planted, it is found and read.
    const config3 = await temp('gf-config-');
    await mkdir(join(config3, 'projects', 'p'), { recursive: true });
    await writeFile(join(config3, 'projects', 'p', 'sdk-1.jsonl'), '{}\n');
    expect(await findTranscript(config3, 'sdk-1')).toBe('projects/p/sdk-1.jsonl');
    expect((await readTranscript(config3, 'projects/p/sdk-1.jsonl', process.getuid!())).toString()).toBe('{}\n');
  });
});
