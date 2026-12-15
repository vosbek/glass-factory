// @vitest-environment jsdom
import { GUIDED_REVIEW } from '@glass-factory/surface';
import type { RunSummary } from '@glass-factory/surface';
import { runTotals } from '@glass-factory/surface/browser';
import { screen, waitFor, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.ts';
import { architectureTab } from '../src/architecture.ts';
import { filePath, mapsPath, route } from '../src/router.ts';
import type { FactoryTree } from '../src/state.ts';
import { ana, fakeApi, FakeLive, mount, sam } from './harness.ts';
import { architecturePayload } from './graphs.ts';

const enc = encodeURIComponent;
const BLUEPRINT = 'spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint';
const CARRIER = 'packages/runtime/src/carrier/carrier.ts';
const STORE = 'packages/runtime/src/store.ts';
const PROMPT_FIELD = 'spec:field:factory#/$defs/blueprintGate/properties/prompt';

const TREE = (name: string): FactoryTree => ({
  name, commit: 'c'.repeat(40), check: { ok: true, findings: [] }, files: [{ path: 'factory.yaml', kind: 'factory' }],
  automations: { supervised: [], twilight: [], dark: [], none: [] }, scripts: [],
});
/** The build the architecture payload was drawn from, and an earlier one. */
const CURRENT = { spec: architecturePayload().commits.spec, runtime: architecturePayload().commits.runtime };
const EARLIER = { spec: CURRENT.spec, runtime: 'e'.repeat(40) };
const RUN = (id: string, tree: string, request: string, build = CURRENT): RunSummary => ({
  id, tree, automation: 'review', displayName: 'Change review', workflow: null, mode: 'supervised', status: 'waiting',
  startedAt: '2026-12-14T10:00:00Z', updatedAt: '2026-12-14T10:05:00Z', costUsd: 0, openGates: 1, scripted: true,
  requester: 'ana', request, events: 20, historical: false, build, answers: [], path: [],
}) as RunSummary;
/** /api/guide for a run that recorded the given steps. */
const guide = (recorded: Record<string, [number, string]> = {}) =>
  GUIDED_REVIEW.map((step) => ({ step, event: recorded[step.key] ? { seq: recorded[step.key]![0], kind: step.eventKind, outcome: recorded[step.key]![1] } : null }));

const CARRIER_CODE = {
  file: CARRIER,
  definitions: [
    {
      key: 'Carrier', kind: 'class', line: 20, doc: 'Checks every move a worker proposes.', heritage: [],
      members: [
        { key: 'validateSpawn', line: 80, signature: 'validateSpawn(worker: string): Verdict', calls: [], calledBy: [] },
        {
          key: 'validateGateAnswer', line: 120, signature: 'validateGateAnswer(gate: Gate, answer: string): Verdict',
          calls: [{ file: 'packages/runtime/src/graph.ts', definition: 'alternatives', line: 124 }],
          calledBy: [{ file: 'packages/runtime/src/engine.ts', definition: 'Run', member: 'answer', line: 300 }],
        },
      ],
    },
  ],
};
const STORE_CODE = {
  file: STORE,
  definitions: [
    { key: 'RunStore', kind: 'interface', line: 10, doc: '', heritage: [], members: [{ key: 'append', line: 12, signature: 'append(id: string, e: RunEvent): Promise<void>', calls: [], calledBy: [] }] },
    {
      key: 'FileRunStore', kind: 'class', line: 71, doc: '', heritage: [{ relation: 'implements', to: { file: STORE, definition: 'RunStore', line: 10 } }],
      members: [{ key: 'append', line: 80, signature: 'append(id: string, e: RunEvent): Promise<void>', calls: [], calledBy: [] }],
    },
  ],
};

function routes(extra: Record<string, unknown> = {}) {
  return fakeApi({
    '/api/architecture': () => architecturePayload(),
    '/api/factory': [TREE('gate-demo'), TREE('city-demo')],
    '/api/runs': { runs: [RUN('r-2', 'city-demo', 'Plan the park'), RUN('r-1', 'gate-demo', 'Tidy the README')], totals: runTotals([]) },
    '/api/guide': guide(),
    '/api/guide?run=r-1': guide({ 'show-prompt': [9, '“Show the draft.”'], 'pause-for-review': [14, 'edit_file refused while the gate was open'] }),
    '/api/guide?run=r-2': guide(),
    [`/api/code?file=${enc(CARRIER)}`]: CARRIER_CODE,
    [`/api/code?file=${enc(STORE)}`]: STORE_CODE,
    [`/api/source?file=${enc(CARRIER)}`]: 'line\n'.repeat(400),
    '/api/source?file=packages%2Fruntime%2Fsrc%2Fengine.ts': 'line\n'.repeat(400),
    '/api/factory/gate-demo/file?path=factory.yaml': { file: { path: 'factory.yaml', kind: 'factory' }, annotations: [{ line: 18, keyPath: 'blueprint.stages.draft.gates.approval.prompt', node: PROMPT_FIELD, label: 'S-081' }] },
    ...extra,
  });
}

async function open(path: string, api = routes()) {
  history.replaceState(null, '', path);
  const mounted = mount((ctx) => architectureTab(ctx, route()), { api, live: new FakeLive() });
  await waitFor(() => expect(document.querySelector('.architecture-view')).not.toBeNull());
  return { ...mounted, api };
}

const query = () => new URLSearchParams(location.search);
const strip = () => screen.getByRole('navigation', { name: 'Follow a review' });
const example = () => document.querySelector<HTMLElement>('.example-panel')!;
/** The example is rebuilt when a run is read, so each look finds it again. */
const inExample = (role: string, name: string | RegExp) => waitFor(() => within(example()).getByRole(role, { name }));

afterEach(() => {
  vi.unstubAllGlobals();
  document.querySelector('dialog')?.close();
});

describe('guided review', () => {
  it('the strip shows five numbered steps in order', async () => {
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', step: 'pause-for-review' })}`);
    const steps = await waitFor(() => {
      const links = within(strip()).getAllByRole('link');
      expect(links).toHaveLength(5);
      return links;
    });
    expect(steps.map((a) => a.textContent)).toEqual(['1Match request', '2Enter stage', '3Show prompt', '4Pause for review', '5Choose route']);
    expect(steps.map((a) => a.getAttribute('aria-current'))).toEqual([null, null, null, 'step', null]);
  });

  it('choosing a step selects its rule on the spec map and its code on the application map', async () => {
    const user = userEvent.setup();
    await open('/architecture/maps');
    await user.click(await within(strip()).findByRole('link', { name: /Pause for review/ }));
    expect(location.pathname).toBe('/architecture/maps');
    expect(Object.fromEntries(query())).toMatchObject({ node: 'spec:statement:S-079', step: 'pause-for-review', definition: 'Carrier', member: 'validateGateAnswer' });
    expect(within(strip()).getByRole('link', { name: /Pause for review/ }).getAttribute('aria-current')).toBe('step');
    // The rule on the spec map, its code on the application map.
    expect(document.querySelector(`.system-map [data-node="${CSS.escape(BLUEPRINT)}"]`)!.classList.contains('selected')).toBe(true);
    expect(document.querySelector('.system-map [data-node="rt:package:runtime"]')!.classList.contains('matched')).toBe(true);
    const detail = await screen.findByRole('region', { name: 'Class detail' });
    await waitFor(() => expect(within(detail).getByRole('link', { name: /validateGateAnswer/ }).getAttribute('aria-current')).toBe('true'));
    // The step's summary beside the spec; its local text, under Local interpretation, beside the code.
    const step = GUIDED_REVIEW.find((s) => s.key === 'pause-for-review')!;
    expect(example().querySelector('.example-spec')!.textContent).toContain(step.summary);
    const app = example().querySelector<HTMLElement>('.example-app')!;
    expect(within(app).getByRole('heading', { name: 'Local interpretation' })).toBeTruthy();
    expect(app.textContent).toContain(step.local!);
    expect(within(app).getByRole('link', { name: 'D-15' }).getAttribute('href')).toBe(mapsPath({ node: 'spec:deviation:D-15' }));
    // A step with no deviation has no local interpretation.
    await user.click(within(strip()).getByRole('link', { name: /Choose route/ }));
    expect(query().get('step')).toBe('choose-route');
    expect(example().textContent).toContain(GUIDED_REVIEW.find((s) => s.key === 'choose-route')!.summary);
    expect(within(example()).queryByRole('heading', { name: 'Local interpretation' })).toBeNull();
  });

  it('the guide is labelled as curated', async () => {
    await open('/architecture/outline');
    await waitFor(() => expect(strip().textContent).toContain('Curated walk-through. The maps and the outline come from the graphs.'));
  });

  it('the run picker shows names, not handles', async () => {
    const user = userEvent.setup();
    const api = routes({
      '/api/people': [ana, sam],
      '/api/runs': { runs: [RUN('r-2', 'city-demo', 'Plan the park'), RUN('r-1', 'gate-demo', `Tidy the README for ${sam.handle}`)], totals: runTotals([]) },
    });
    const { ctx } = await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', via: 'spec:statement:S-079', step: 'pause-for-review', run: 'r-2' })}`, api);
    await ctx.state.load('people');
    await user.selectOptions(await inExample('combobox', 'Example run'), 'r-1');
    await waitFor(() => expect(within(example()).getByRole('combobox', { name: 'Example run' }).textContent).toContain('Tidy the README for Sam Ortiz'));
    expect(within(example()).getByRole('combobox', { name: 'Example run' }).textContent).not.toContain(sam.handle);
  });

  it('the run picker changes the example for every step', async () => {
    const user = userEvent.setup();
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', via: 'spec:statement:S-079', step: 'pause-for-review', run: 'r-1' })}`);
    const event = await inExample('link', '#14 move.rejected');
    expect(event.getAttribute('href')).toBe('/runs/r-1/14');
    expect(example().textContent).toContain('edit_file refused while the gate was open');
    // Runs of every tree are offered.
    const picker = within(example()).getByRole('combobox', { name: 'Example run' });
    expect([...(picker as HTMLSelectElement).options].map((o) => o.value)).toEqual(['r-2', 'r-1']);
    await user.selectOptions(picker, 'r-2');
    expect(query().get('run')).toBe('r-2');
    await waitFor(() => expect(example().textContent).toContain('This run did not record this step.'));
    // Back to r-1, another step: its own event.
    await user.selectOptions(within(example()).getByRole('combobox', { name: 'Example run' }), 'r-1');
    await user.click(within(strip()).getByRole('link', { name: /Show prompt/ }));
    expect(query().get('run')).toBe('r-1');
    expect(await inExample('link', '#9 gate.opened')).toBeTruthy();
  });

  it('with no runs at all, the steps still work', async () => {
    const user = userEvent.setup();
    await open('/architecture/maps?step=pause-for-review&node=spec%3Astatement%3AS-079', routes({ '/api/runs': { runs: [], totals: runTotals([]) } }));
    await waitFor(() => expect(example().textContent).toContain('No example run yet. Start one in Room.'));
    await user.click(within(strip()).getByRole('link', { name: /Enter stage/ }));
    expect(query().get('step')).toBe('enter-stage');
    await waitFor(() => expect(example().textContent).toContain('No example run yet. Start one in Room.'));
  });

  it('a run of an earlier build says so; the picker starts on the newest run of the current build', async () => {
    const user = userEvent.setup();
    const runs = { runs: [RUN('r-3', 'gate-demo', 'Before the rebuild', EARLIER), RUN('r-1', 'gate-demo', 'Tidy the README')], totals: runTotals([]) };
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', step: 'pause-for-review' })}`, routes({ '/api/runs': runs, '/api/guide?run=r-3': guide() }));
    // r-3 is newer, but r-1 ran on the build the maps were drawn from.
    expect(await inExample('link', '#14 move.rejected')).toBeTruthy();
    expect((within(example()).getByRole('combobox', { name: 'Example run' }) as HTMLSelectElement).value).toBe('r-1');
    await user.selectOptions(within(example()).getByRole('combobox', { name: 'Example run' }), 'r-3');
    await waitFor(() => expect(example().textContent).toContain('This run ran on an earlier build (eeeeeee). Start a new run to see this step.'));
    expect(example().textContent).not.toContain('This run did not record this step.');
  });

  it('a run that cannot be read shows the error state, and Try again reads it again', async () => {
    const user = userEvent.setup();
    let fail = true;
    const answer = () => (fail ? new ApiError(500, 'down') : guide({ 'pause-for-review': [14, 'edit_file refused while the gate was open'] }));
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', step: 'pause-for-review', run: 'r-1' })}`, routes({ '/api/guide?run=r-1': answer }));
    await waitFor(() => expect(within(example()).getByRole('alert').textContent).toBe('The run’s events could not be read.'));
    expect(example().textContent).not.toContain('Reading the run…');
    // Only the example failed, not the view: a compact note in its slot, with no heading of its own.
    expect(within(example()).queryByRole('heading', { name: 'This view is unavailable' })).toBeNull();
    expect(example().querySelector('.example-run [role="alert"]')).not.toBeNull();
    fail = false;
    await user.click(within(example()).getByRole('button', { name: 'Try again' }));
    expect(await inExample('link', '#14 move.rejected')).toBeTruthy();
  });

  it('when the runs cannot be read, the example says so rather than that there are none', async () => {
    const user = userEvent.setup();
    let fail = true;
    const runs = () => (fail ? new ApiError(500, 'down') : { runs: [RUN('r-1', 'gate-demo', 'Tidy the README')], totals: runTotals([]) });
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', step: 'pause-for-review' })}`, routes({ '/api/runs': runs }));
    await waitFor(() => expect(within(example()).getByRole('alert').textContent).toBe('The runs could not be read.'));
    expect(example().textContent).not.toContain('No example run yet');
    expect(within(example()).queryByRole('heading', { name: 'This view is unavailable' })).toBeNull();
    // The steps still came from the guide.
    expect(within(strip()).getAllByRole('link')).toHaveLength(5);
    fail = false;
    await user.click(within(example()).getByRole('button', { name: 'Try again' }));
    expect(await inExample('link', '#14 move.rejected')).toBeTruthy();
  });

  it('the example links to its event and to the blueprint', async () => {
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', step: 'pause-for-review', run: 'r-1' })}`);
    expect((await inExample('link', '#14 move.rejected')).getAttribute('href')).toBe('/runs/r-1/14');
    expect(within(example()).getByRole('link', { name: 'Blueprint' }).getAttribute('href')).toBe('/factory/gate-demo/blueprint?run=r-1');
    // The prompt step finds its line in the tree's factory.yaml through the file's annotations.
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-081', step: 'show-prompt', run: 'r-1' })}`);
    const config = await inExample('link', 'factory.yaml:18');
    expect(config.getAttribute('href')).toBe(filePath('gate-demo', 'factory.yaml', 18));
  });

  it('copy view link writes a URL that restores the step, the node and the run', async () => {
    await open(`/architecture/maps?${new URLSearchParams({ node: 'spec:statement:S-079', step: 'pause-for-review', run: 'r-1' })}`);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    (await within(strip()).findByRole('button', { name: 'Copy view link' })).click();
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]![0] as string);
    expect(url.pathname).toBe('/architecture/maps');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ node: 'spec:statement:S-079', step: 'pause-for-review', run: 'r-1' });
    await waitFor(() => expect(document.getElementById('toast')!.textContent).toBe('Link copied.'));
  });
});

describe('class detail', () => {
  it('lists a class’s members with signatures; a member shows its calls and callers', async () => {
    const user = userEvent.setup();
    await open(`/architecture/maps?node=${enc(`rt:module:${CARRIER}`)}`);
    const detail = await screen.findByRole('region', { name: 'Class detail' });
    await within(detail).findByRole('heading', { name: 'Carrier' });
    expect(detail.textContent).toContain('validateGateAnswer(gate: Gate, answer: string): Verdict');
    expect(detail.textContent).toContain('validateSpawn(worker: string): Verdict');
    // Choosing a member keeps the selection and shows its call sites.
    await user.click(within(detail).getByRole('link', { name: /validateGateAnswer/ }));
    expect(Object.fromEntries(query())).toMatchObject({ node: `rt:module:${CARRIER}`, definition: 'Carrier', member: 'validateGateAnswer' });
    const now = await screen.findByRole('region', { name: 'Class detail' });
    const calls = await within(now).findByRole('button', { name: 'Calls' });
    expect(calls.getAttribute('aria-pressed')).toBe('true');
    expect(within(now).getByRole('link', { name: 'alternatives' }).getAttribute('href')).toBe(mapsPath({ node: 'rt:module:packages/runtime/src/graph.ts', definition: 'alternatives' }));
    // A call site is a line of the inspected file.
    await user.click(within(now).getByRole('button', { name: 'Call site · carrier.ts line 124' }));
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: CARRIER })).toBeTruthy();
    await waitFor(() => expect(dialog.querySelector('.source-mark')?.textContent).toMatch(/^124/));
    (dialog as HTMLDialogElement).close();
    // A caller's line is in the caller's file.
    await user.click(within(now).getByRole('button', { name: 'Called by' }));
    await user.click(within(now).getByRole('button', { name: 'Call site · engine.ts line 300' }));
    dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'packages/runtime/src/engine.ts' })).toBeTruthy();
    await waitFor(() => expect(dialog.querySelector('.source-mark')?.textContent).toMatch(/^300/));
  });

  it('implements RunStore leads to the interface', async () => {
    const user = userEvent.setup();
    await open(`/architecture/maps?${new URLSearchParams({ node: `rt:module:${STORE}`, definition: 'FileRunStore' })}`);
    const detail = await screen.findByRole('region', { name: 'Class detail' });
    await within(detail).findByRole('heading', { name: 'FileRunStore' });
    expect(detail.querySelector('.class-bases')!.textContent).toBe('implements RunStore');
    await user.click(within(detail).getByRole('link', { name: 'RunStore' }));
    expect(query().get('definition')).toBe('RunStore');
    const now = await screen.findByRole('region', { name: 'Class detail' });
    expect(await within(now).findByRole('heading', { name: 'RunStore' })).toBeTruthy();
    expect(now.querySelector('.class-kind')!.textContent).toBe('interface');
  });

  it('a file outside the graph shows the server’s 404 copy', async () => {
    await open(`/architecture/maps?node=${enc(`rt:module:${CARRIER}`)}`, routes({ [`/api/code?file=${enc(CARRIER)}`]: new ApiError(404, 'Choose a TypeScript module from the application map.') }));
    const detail = await screen.findByRole('region', { name: 'Class detail' });
    await waitFor(() => expect(detail.textContent).toContain('Choose a TypeScript module from the application map.'));
  });
});
