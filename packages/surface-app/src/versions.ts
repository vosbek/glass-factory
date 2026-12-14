// The Architecture tab's Versions view, ported from Codex's guide.js (`versions`, `changeList`, `short`): how updates
// reach this room, each spec pin with what changed since the one before and its impact report, the loaded trees'
// commits, and the application's graph changes, uncommitted paths and latest commits.
// Fixes made in the port: the vendored files that differ from the pin come from /api/versions (`integrity`), the
// application commit from /api/architecture (`commits.runtime`); Codex's appVersion is dropped. A graph built from
// another spec revision than the pin is an error state, not a note. The schedule is said as scheduled, never as run.
// The upstream link is built only from a 40-hex revision (safeHref accepts nothing else under it).
// @anchor support: the Versions view: spec pins and their changes, the schedule, tree commits and application history
import type { AppContext } from './app.ts';
import type { ArchitectureData } from './state.ts';
import { btn, code, el, errorState, it, link, loading, scopeOf, showSource, SPEC_TREE, txt } from './ui.ts';
import type { Child } from './ui.ts';

/** GET /api/versions (tools/surface/versions.ts). */
export interface Commit {
  commit: string;
  date: string;
  subject: string;
  body: string;
  pr: number | null;
  /** `git log --name-status` lines, such as `M\tpackages/runtime/src/engine.ts`. */
  files: string[];
}
export interface Change {
  name: string;
  kind: string;
}
export interface PinRow {
  commit?: string;
  date?: string;
  subject: string;
  revision: string;
  version: string;
  upstreamDate: string;
  report: string | null;
  changes: Change[] | null;
}
export interface Versions {
  upstream: PinRow[];
  schedule: string[];
  matched: boolean;
  graph: { latest: Commit | null; base: Commit | null; edited: boolean; delta: { nodes: Change[]; added: number; removed: number } | null };
  application: Commit[];
  dirty: string[];
  trees: { name: string; commit: string }[];
  integrity: string[];
}

/** The most application commits listed. */
export const COMMITS_SHOWN = 12;

/** A commit as its first 7 characters; anything that is not a commit stays as written. */
export const short = (value: string): string => (/^[0-9a-f]{40}$/i.test(value) ? value.slice(0, 7) : value);

/** The upstream page of a spec revision: only for a 40-hex revision, else null. */
export const specRevisionUrl = (revision: string): string | null => (/^[0-9a-f]{40}$/.test(revision) ? `${SPEC_TREE}${revision}` : null);

/** When the spec-watch workflow is scheduled, from its cron lines; never whether it ran. */
export function scheduleText(schedule: readonly string[]): string {
  if (!schedule.length) return 'No schedule is configured. This page cannot confirm that the workflow ran.';
  const when = schedule
    .map((cron) => {
      const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron.trim());
      return daily ? `daily at ${daily[2]!.padStart(2, '0')}:${daily[1]!.padStart(2, '0')} UTC` : `by the cron line ${cron} (UTC)`;
    })
    .join(', ');
  return `Scheduled ${when}. This page cannot confirm that the workflow ran.`;
}

const subhead = (label: Child): HTMLHeadingElement => el('h3', {}, label);
const caption = (...text: Child[]): HTMLSpanElement => txt('small muted', ...text);
const details = (label: Child, ...body: Child[]): HTMLDetailsElement => el('details', { class: 'reader-details' }, el('summary', {}, label), ...body);

/** Changed names, each with its kind (Codex's changeList). */
export function changeList(items: readonly Change[]): HTMLUListElement {
  return el('ul', { class: 'change-list' }, items.map(({ name, kind }) => el('li', {}, txt('micro', kind), code(name))));
}

/** A `git log --name-status` line as its status and path. */
function fileLine(line: string): HTMLLIElement {
  const [status, ...paths] = line.split('\t');
  return el('li', {}, txt('micro', status ?? ''), code(paths.join(' → ') || line));
}

function pinRow(ctx: AppContext, row: PinRow): HTMLElement {
  const upstream = specRevisionUrl(row.revision);
  return it(
    'read-copy change-entry pin-row',
    it('flow-entry', subhead(`Schema ${row.version}`), code(short(row.revision)), caption(row.upstreamDate.slice(0, 10))),
    el('p', {}, row.subject),
    caption(row.commit ? `Adopted in ${short(row.commit)} · ${row.date ?? ''}` : 'Uncommitted pin'),
    row.changes
      ? details(`${row.changes.length} ${row.changes.length === 1 ? 'file' : 'files'} changed since the previous pin`, changeList(row.changes))
      : caption('Earliest loaded pin. No earlier revision in this history to compare.'),
    it(
      'flow-entry',
      row.report && btn('Read impact report', () => void showSource(row.report!, { api: ctx.api }), 'source-link', 'file'),
      upstream && link('Upstream revision', upstream, 'text-link', 'link'),
    ),
  );
}

function page(ctx: AppContext, data: ArchitectureData, v: Versions): HTMLElement {
  const pin = v.upstream[0];
  const trees = ctx.state.factory ?? [];
  return it(
    'version-page',
    el(
      'section',
      { class: 'panel version-info', 'aria-label': 'How updates reach this room' },
      it('flow-entry', el('h2', {}, 'How updates reach this room')),
      v.matched
        ? caption('The spec graph was built from the pinned revision.')
        : it(
            'error-state version-mismatch',
            el('h3', {}, 'Spec graph and pin differ'),
            el('p', { role: 'alert' }, 'The spec graph was built from a different spec revision than the pin. Rebuild the graphs before trusting the maps.'),
          ),
      it(
        'version-grid',
        it(
          'read-copy',
          subhead('1 · Check the upstream spec'),
          el('p', { class: 'schedule-note' }, scheduleText(v.schedule)),
          el('p', {}, 'The spec-watch workflow proposes pin changes, an impact report and rebuilt graphs in a pull request. Reviewers decide when to merge. This view reads local history only.'),
        ),
        it('read-copy', subhead('2 · Verify the application'), el('p', {}, 'CI checks the architecture anchors against the code. The maps and the outline read the checked-in graphs. The guided review is maintained by hand.')),
        it('read-copy', subhead('3 · Load a revision'), el('p', {}, 'After pulling changes, restart the room to load the graphs, definitions and history together. Each event keeps the revisions it ran on.')),
      ),
      it('flow-entry', link('Conformance', '/architecture/conformance', 'text-link', 'scale'), link('Full outline', '/architecture/outline', 'text-link', 'runs'), link('Factory definitions', '/factory', 'text-link', 'factory')),
    ),
    it(
      'version-grid logs',
      it(
        'version-column',
        el(
          'section',
          { class: 'panel', 'aria-label': 'Open Factory Spec' },
          it('panelhead', el('h2', {}, 'Open Factory Spec'), pin && code(`v${pin.version}`)),
          v.integrity.length
            ? it('read-copy change-entry', subhead('Vendored files differ'), el('ul', { class: 'change-list', 'aria-label': 'Vendored files that differ from the pin' }, v.integrity.map((f) => el('li', {}, code(f)))))
            : it('read-copy change-entry', caption('Vendored files match the pin.')),
          v.upstream.map((row) => pinRow(ctx, row)),
        ),
        el(
          'section',
          { class: 'panel', 'aria-label': 'Factory trees' },
          it('panelhead', el('h2', {}, 'Factory trees')),
          v.trees.map((t) => {
            const loaded = trees.find((x) => x.name === t.name);
            return it(
              'read-copy change-entry',
              it('flow-entry', link(t.name, `/factory/${encodeURIComponent(t.name)}`, 'text-link', 'factory'), code(short(t.commit))),
              loaded &&
                (loaded.check.findings.length
                  ? details(loaded.check.ok ? 'Warnings' : 'Validation failed', el('ul', { class: 'change-list' }, loaded.check.findings.map((f) => el('li', {}, f))))
                  : caption('Schema and cross-file checks passed')),
            );
          }),
        ),
      ),
      el(
        'section',
        { class: 'panel', 'aria-label': 'Application' },
        it('panelhead', el('h2', {}, 'Application'), code(short(data.commits.runtime))),
        it(
          'read-copy change-entry',
          v.dirty.length > 0 && details(`Uncommitted changes at startup · ${v.dirty.length}`, el('ul', { class: 'change-list' }, v.dirty.map((f) => el('li', {}, code(f))))),
          subhead('Runtime graph'),
          caption(v.graph.edited ? 'Working copy · local graph changes' : v.graph.latest ? `Latest graph commit · ${short(v.graph.latest.commit)} · ${v.graph.latest.date}` : 'No graph commit in this history.'),
          v.graph.delta
            ? details(
                `${v.graph.delta.nodes.length} node changes · ${v.graph.delta.added} links added · ${v.graph.delta.removed} removed`,
                v.graph.base && caption(`Compared with ${short(v.graph.base.commit)}`),
                changeList(v.graph.delta.nodes),
              )
            : caption('First recorded graph.'),
          subhead('Recent application changes'),
          caption(`Up to ${COMMITS_SHOWN} commits to packages, tools, architecture, conformance, this surface and its examples.`),
        ),
        v.application.slice(0, COMMITS_SHOWN).map((row) =>
          el(
            'details',
            { class: 'reader-details commit-row' },
            el(
              'summary',
              {},
              txt('commit-subject', row.subject),
              row.pr !== null && txt('commit-pr', `#${row.pr}`),
              txt('commit-meta', `${short(row.commit)} · ${row.date}`),
            ),
            row.body && el('p', { class: 'commit-body' }, row.body),
            el('ul', { class: 'change-list' }, row.files.map(fileLine)),
          ),
        ),
      ),
    ),
  );
}

/** The Versions view: read from /api/versions on each visit (it is small); the app commit comes from `data`. */
export function versions(ctx: AppContext, data: ArchitectureData): HTMLElement {
  const root = it('versions-view', loading('Reading the local history…'));
  const scope = scopeOf(root);
  const read = () => {
    root.replaceChildren(loading('Reading the local history…'));
    ctx.api.get<Versions>('/api/versions').then(
      (v) => scope.alive() && root.replaceChildren(page(ctx, data, v)),
      (e: unknown) => scope.alive() && root.replaceChildren(errorState(e instanceof Error ? e.message : String(e), read)),
    );
  };
  read();
  return root;
}
