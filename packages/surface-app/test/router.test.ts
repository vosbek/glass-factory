// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filePath, go, nodePath, onRoute, route, runPath } from '../src/router.ts';

const at = (url: string) => {
  history.replaceState(null, '', url);
  return route();
};

describe('router', () => {
  afterEach(() => history.replaceState(null, '', '/'));

  it('parses each route', () => {
    expect(at('/room')).toMatchObject({ path: '/room', params: {} });
    expect(at('/runs')).toMatchObject({ path: '/runs', params: {} });
    expect(at('/runs/run-1')).toMatchObject({ path: '/runs/:id', params: { id: 'run-1' } });
    expect(at('/runs/run-1/18')).toMatchObject({ path: '/runs/:id/:seq', params: { id: 'run-1', seq: '18' } });
    expect(at('/factory')).toMatchObject({ path: '/factory', params: {} });
    expect(at('/factory/gate-demo')).toMatchObject({ path: '/factory/:tree', params: { tree: 'gate-demo' } });
    for (const view of ['walkthrough', 'blueprint', 'source']) {
      expect(at(`/factory/gate-demo/${view}`)).toMatchObject({ path: '/factory/:tree/:view', params: { tree: 'gate-demo', view } });
    }
    expect(at('/architecture')).toMatchObject({ path: '/architecture', params: {} });
    for (const view of ['maps', 'outline', 'conformance', 'versions']) {
      expect(at(`/architecture/${view}`)).toMatchObject({ path: '/architecture/:view', params: { view } });
    }
    expect(at('/join/abc_DEF-123')).toMatchObject({ path: '/join/:token', params: { token: 'abc_DEF-123' } });
  });

  it('decodes params and keeps the selection in the query', () => {
    const r = at('/runs/run%201?node=spec%3Afield&status=waiting');
    expect(r.params.id).toBe('run 1');
    expect(r.query.get('node')).toBe('spec:field');
    expect(r.query.get('status')).toBe('waiting');
  });

  it('an unknown path or view matches nothing', () => {
    expect(at('/nowhere').path).toBe('');
    expect(at('/factory/gate-demo/elsewhere').path).toBe('');
    expect(at('/architecture/blueprint').path).toBe('');
    expect(at('/runs/run-1/x').path).toBe('');
  });

  it('redirects / to /room', () => {
    expect(at('/').path).toBe('/room');
    expect(location.pathname).toBe('/room');
    expect(at('/?run=run-1').query.get('run')).toBe('run-1');
    expect(location.pathname + location.search).toBe('/room?run=run-1');
  });

  it('go pushes or replaces and tells each listener', () => {
    at('/room');
    const seen = vi.fn();
    const off = onRoute((r) => seen(r.path));
    const before = history.length;
    go('/runs/run-1');
    expect(location.pathname).toBe('/runs/run-1');
    expect(history.length).toBe(before + 1);
    go('/factory', { replace: true });
    expect(history.length).toBe(before + 1);
    expect(seen.mock.calls).toEqual([['/runs/:id'], ['/factory']]);
    off();
    go('/room');
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('builds paths for runs, graph nodes and tree files', () => {
    expect(runPath('run 1')).toBe('/runs/run%201');
    expect(runPath('run-1', 18)).toBe('/runs/run-1/18');
    expect(nodePath('spec:field:factory#/x')).toBe('/architecture/maps?node=spec%3Afield%3Afactory%23%2Fx');
    expect(nodePath('rt:module:a.ts', 'Carrier', 'answer')).toBe('/architecture/maps?node=rt%3Amodule%3Aa.ts&definition=Carrier&member=answer');
    expect(filePath('gate-demo', 'workers/foreman/worker.md')).toBe('/factory/gate-demo/source?file=workers%2Fforeman%2Fworker.md');
    expect(filePath('gate-demo', 'factory.yaml', 12)).toBe('/factory/gate-demo/source?file=factory.yaml&line=12');
  });
});
