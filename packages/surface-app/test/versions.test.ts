// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { architectureTab } from '../src/architecture.ts';
import { route } from '../src/router.ts';
import type { FactoryTree } from '../src/state.ts';
import { safeHref, SPEC_URL } from '../src/ui.ts';
import { specRevisionUrl } from '../src/versions.ts';
import { fakeApi, FakeLive, mount } from './harness.ts';
import { architecturePayload } from './graphs.ts';

const enc = encodeURIComponent;
const REV = 'a2e08ab586c0c962b19a74cec89781c8bd6f88fa';
const REPORT = 'conformance/spec-changes/2026-12-10-a2e08ab.md';
const TREE = (name: string): FactoryTree => ({
  name, commit: 'c'.repeat(40), check: { ok: true, findings: [] }, files: [{ path: 'factory.yaml', kind: 'factory' }],
  automations: { supervised: [], twilight: [], dark: [], none: [] }, scripts: [],
});
const COMMIT = (i: number) => ({
  commit: i.toString(16).padStart(2, '0').repeat(20), date: `2026-12-${String(14 - (i % 10)).padStart(2, '0')}`, subject: `feat: change number ${i}`, body: '', pr: i % 2 ? i : null,
  files: [`M\tpackages/runtime/src/file-${i}.ts`, `A\tpackages/runtime/test/file-${i}.test.ts`],
});
const VERSIONS = {
  upstream: [
    {
      commit: 'b'.repeat(40), date: '2026-12-10', subject: 'chore(spec): adopt the upstream revision', revision: REV, version: '0.4.0', upstreamDate: '2026-12-09T08:00:00Z', report: REPORT,
      changes: [{ name: 'SPEC.md', kind: 'Changed' }, { name: 'schemas/scorer.schema.json', kind: 'Added' }],
    },
    { commit: '9'.repeat(40), date: '2026-11-01', subject: 'chore(spec): first pin', revision: 'main', version: '0.3.0', upstreamDate: '2026-10-30T08:00:00Z', report: null, changes: null },
  ],
  schedule: ['0 6 * * *'],
  matched: true,
  graph: {
    latest: COMMIT(40), base: COMMIT(41), edited: false,
    delta: { nodes: [{ name: 'rt:module:packages/surface-app/src/compare.ts', kind: 'Added' }, { name: 'rt:module:packages/surface-app/src/old.ts', kind: 'Removed' }], added: 12, removed: 1 },
  },
  application: Array.from({ length: 14 }, (_, i) => COMMIT(i)),
  dirty: ['packages/surface-app/src/compare.ts'],
  trees: [{ name: 'gate-demo', commit: 'd'.repeat(40) }, { name: 'city-demo', commit: 'e'.repeat(40) }],
  integrity: [] as string[],
};

async function open(versions: Partial<typeof VERSIONS> = {}) {
  history.replaceState(null, '', '/architecture/versions');
  const api = fakeApi({
    '/api/architecture': () => architecturePayload(),
    '/api/factory': [TREE('gate-demo'), TREE('city-demo')],
    '/api/versions': { ...VERSIONS, ...versions },
    [`/api/source?file=${enc(REPORT)}`]: '# Impact\n\nNothing breaks.\n',
  });
  mount((ctx) => architectureTab(ctx, route()), { api, live: new FakeLive() });
  await screen.findByRole('region', { name: 'Open Factory Spec' });
  return api;
}
const spec = () => screen.getByRole('region', { name: 'Open Factory Spec' });
const app = () => screen.getByRole('region', { name: 'Application' });

afterEach(() => document.querySelector('dialog')?.close());

describe('versions', () => {
  it('the Versions view is a sub-view of Architecture', async () => {
    await open();
    const nav = screen.getByRole('navigation', { name: 'Architecture views' });
    expect(within(nav).getByRole('link', { name: 'Versions' }).getAttribute('aria-current')).toBe('page');
  });

  it('shows the pinned spec revision, its schema version and date', async () => {
    await open();
    const pin = spec().querySelector<HTMLElement>('.pin-row')!;
    expect(pin.textContent).toContain('Schema 0.4.0');
    expect(pin.textContent).toContain('a2e08ab');
    expect(pin.textContent).toContain('2026-12-09');
    // The upstream link is built from a 40-hex revision only; any other revision gets none.
    const links = within(spec()).getAllByRole('link', { name: /Upstream revision/ });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe(specRevisionUrl(REV));
    expect(specRevisionUrl(REV)).toBe(SPEC_URL.replace(/blob\/[0-9a-f]{40}\/$/, `tree/${REV}`));
    expect(specRevisionUrl('main')).toBeNull();
    expect(specRevisionUrl(`${REV}/../x`)).toBeNull();
    // safeHref accepts exactly that page of the upstream repository and nothing beside it.
    expect(safeHref(specRevisionUrl(REV)!)).toBe(true);
    for (const bad of [`${specRevisionUrl(REV)}/x`, SPEC_URL.replace(/blob\/[0-9a-f]{40}\/$/, 'tree/main'), SPEC_URL.replace(/blob\/[0-9a-f]{40}\/$/, `tree/${REV}?x=1`)]) expect(safeHref(bad), bad).toBe(false);
  });

  it('shows what changed between two pins, with the impact report', async () => {
    const user = userEvent.setup();
    await open();
    const changed = within(spec()).getByText('2 files changed since the previous pin');
    await user.click(changed);
    const list = changed.closest('details')!.querySelector('.change-list')!;
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['ChangedSPEC.md', 'Addedschemas/scorer.schema.json']);
    expect(spec().textContent).toContain('Earliest loaded pin. No earlier revision in this history to compare.');
    await user.click(within(spec()).getByRole('button', { name: 'Read impact report' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: REPORT })).toBeTruthy();
  });

  it('says the schedule cannot be confirmed', async () => {
    await open();
    expect(screen.getByText('Scheduled daily at 06:00 UTC. This page cannot confirm that the workflow ran.')).toBeTruthy();
  });

  it('a graph pin that does not match the spec pin is an error state', async () => {
    await open();
    expect(screen.queryByRole('alert')).toBeNull();
    document.body.replaceChildren();
    await open({ matched: false });
    expect(screen.getByRole('alert').textContent).toBe('The spec graph was built from a different spec revision than the pin. Rebuild the graphs before trusting the maps.');
  });

  it('vendored files that differ from the pin are listed', async () => {
    await open();
    expect(spec().textContent).toContain('Vendored files match the pin.');
    document.body.replaceChildren();
    await open({ integrity: ['schemas/factory.schema.json', 'SPEC.md'] });
    const list = within(spec()).getByRole('list', { name: 'Vendored files that differ from the pin' });
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['schemas/factory.schema.json', 'SPEC.md']);
  });

  it('lists graph changes and the latest application commits', async () => {
    const user = userEvent.setup();
    await open();
    // The application commit comes from /api/architecture.
    expect(app().querySelector('.panelhead')!.textContent).toContain('fffffff');
    const graph = within(app()).getByText('2 node changes · 12 links added · 1 removed');
    await user.click(graph);
    expect(graph.closest('details')!.textContent).toContain('rt:module:packages/surface-app/src/compare.ts');
    // At most 12 commits, each expandable to its files.
    const commits = app().querySelectorAll<HTMLDetailsElement>('details.commit-row');
    expect(commits).toHaveLength(12);
    // Dense rows: the subject leads; the hash and date follow, muted.
    const first = commits[0]!.querySelector('summary')!;
    expect(first.firstElementChild!.textContent).toBe('feat: change number 0');
    expect(first.querySelector('.commit-meta')!.textContent).toBe(`${'00'.repeat(20).slice(0, 7)} · 2026-12-14`);
    expect(commits[1]!.querySelector('summary')!.textContent).toContain('#1');
    await user.click(commits[1]!.querySelector('summary')!);
    expect(commits[1]!.open).toBe(true);
    expect(commits[1]!.textContent).toContain('packages/runtime/src/file-1.ts');
  });

  it('uncommitted changes at startup are listed', async () => {
    await open();
    expect(within(app()).getByText('Uncommitted changes at startup · 1')).toBeTruthy();
    expect(app().textContent).toContain('packages/surface-app/src/compare.ts');
  });

  it('each loaded tree shows its commit', async () => {
    await open();
    const trees = screen.getByRole('region', { name: 'Factory trees' });
    expect(within(trees).getByRole('link', { name: 'gate-demo' }).getAttribute('href')).toBe('/factory/gate-demo');
    expect(trees.textContent).toContain('ddddddd');
    expect(trees.textContent).toContain('eeeeeee');
  });
});
