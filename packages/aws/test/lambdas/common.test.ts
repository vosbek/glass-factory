import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { manifestHash, parseRuntimeMap, snapshotPrefix } from '../../src/index.ts';
import { boot, bootHttp, guarded, s3TreeLoader } from '../../src/lambdas/common.ts';
import { handler as runsApi } from '../../src/lambdas/runs-api.ts';
import { fakeBucket } from '../fakes.ts';
import { httpEvent, logs } from './support.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('lambda common', () => {
  it('loads a pinned tree snapshot once per container and refuses one that holds another tree', async () => {
    const bucket = fakeBucket();
    const put = (tree: string, name: string) => {
      const files = { 'factory.yaml': `schemaVersion: "0.1"\nname: ${name}\nrepositories:\n  - owner: example\n    name: x\n`, 'workers/boss/worker.md': '---\nworkerRole: foreman\n---\nBoss.\n' };
      const list = Object.entries(files).map(([path, text]) => ({ path, sha256: sha(text) }));
      const base = `trees/${snapshotPrefix(tree, 'c0ffee')}`;
      for (const [path, text] of Object.entries(files)) bucket.objects.set(`${base}files/${path}`, Buffer.from(text));
      bucket.objects.set(`${base}manifest.json`, Buffer.from(JSON.stringify({ tree, treeCommit: 'c0ffee', files: list, hash: manifestHash(list) })));
    };
    put('acme-tree', 'acme-tree');
    put('odd-tree', 'other-name');
    const trees = s3TreeLoader('trees', bucket.client, mkdtempSync(join(tmpdir(), 'gf-lambda-cache-')));
    const a = await trees('acme-tree', 'c0ffee');
    const b = await trees('acme-tree', 'c0ffee');
    expect(a).toBe(b);
    expect(a.name).toBe('acme-tree');
    const gets = bucket.mock.commandCalls(GetObjectCommand).length;
    await trees('acme-tree', 'c0ffee');
    expect(bucket.mock.commandCalls(GetObjectCommand).length).toBe(gets);
    await expect(trees('odd-tree', 'c0ffee')).rejects.toThrow(/^tree\.snapshot-mismatch: /);
  });

  it('a handler whose environment cannot be read answers every request 500 with the config rule, in the error shape', async () => {
    const res = await runsApi(httpEvent('GET /conformance'));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: 'config.missing', message: expect.stringMatching(/^config\.missing: /) });
    const l = logs();
    const h = bootHttp(() => {
      throw new Error('config.bad-conformance: GF_CONFORMANCE is not JSON');
    }, l.log);
    expect(JSON.parse((await h(httpEvent('GET /conformance'))).body)).toMatchObject({ error: 'config.bad-conformance' });
    // Logged once, at the first request, with its rule.
    await h(httpEvent('GET /conformance'));
    expect(l.lines).toEqual([expect.objectContaining({ config: 'failed', error: 'config.bad-conformance' })]);
  });

  it('an internal failure is logged by its rule when its message has one, never by its message', async () => {
    const l = logs();
    const h = guarded('x', l.log, async () => {
      throw new Error('run store: the state object of RUN#r1 (runs/r1/v2.json.gz) is missing');
    });
    const h2 = guarded('x', l.log, async () => {
      throw new Error('tree.snapshot-hash: the manifest of acme-tree/c0ffee/ does not match its hash');
    });
    expect((await h(httpEvent('GET /runs'))).statusCode).toBe(500);
    await h2(httpEvent('GET /runs'));
    expect(l.lines.map((x) => x.error)).toEqual(['Error', 'tree.snapshot-hash']);
    expect(l.text()).not.toContain('runs/r1');
  });

  it('boot makes its value once', () => {
    let n = 0;
    const get = boot(() => ++n);
    expect([get(), get()]).toEqual([1, 1]);
  });

  it('parses a runtime map of key to ARN and refuses anything else', () => {
    expect(parseRuntimeMap('{"k":"arn:example:runtime/k"}')).toEqual({ k: 'arn:example:runtime/k' });
    for (const bad of ['', '{}', '[]', '{"k":""}', '{"k":1}']) expect(() => parseRuntimeMap(bad)).toThrow(/^config\.bad-runtime-map: /);
  });
});
