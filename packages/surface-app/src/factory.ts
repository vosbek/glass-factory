// The Factory tab, ported from Codex's workspace.js (`factoryPage`, `goFile`, `stageOf`, `runDefinition`) and guide.js
// (`reader`, `selector`, `facts`, `fileUrl`, `definitionFor`, `titleCase`). Each loaded tree opens on its Walkthrough:
// the trigger and its command, the workers' instructions, then each stage in declared order with its gates and routes,
// each with a line link into Source. Beside it, the tree's automations by mode and its history. The Blueprint view is
// blueprint.ts; the Source view is the file tree by kind and one file with numbered lines and the spec field of each
// key in the gutter. A link into a file is `/factory/:tree/source?file=&line=` (the router's filePath, which replaces
// Codex's goFile and fileUrl); `line` may also be a range, `14-16`, and the lines are marked and scrolled into view.
// Fixes made in the port: the check badge reads `check` from /api/factory; every tree gets the same walkthrough, built
// from the read model, with no branch on a tree or command name (F2); history comes from /api/factory/:tree/history.
// @anchor support: the Factory tab: tree tabs, the walkthrough, automations by mode, history and the annotated source view
import type { CommandInfo, RunDetail, RunSummary } from '@glass-factory/surface';
import { WALKTHROUGH_RULES } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { blueprintView, defaultRun, relatedBlock, runDefinition, stageOf } from './blueprint.ts';
import type { Walk, WalkStage } from './blueprint.ts';
import { FACTORY_VIEWS, filePath, nodePath, runPath } from './router.ts';
import type { Route } from './router.ts';
import { runsQuery } from './state.ts';
import type { FactoryTree } from './state.ts';
import { el, empty, errorState, facts, it, link, loading, pill, prose, scopeOf, title, txt } from './ui.ts';
import type { Child, MdNode, Scope } from './ui.ts';

// Codex's stageOf and runDefinition read the walkthrough; they live beside the blueprint, which draws from them too.
export { runDefinition, stageOf };
export type View = (typeof FACTORY_VIEWS)[number];

const enc = encodeURIComponent;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const short = (sha: string): string => (/^[0-9a-f]{40}$/i.test(sha) ? sha.slice(0, 7) : sha);
const VIEW_LABELS: Record<View, string> = { walkthrough: 'Walkthrough', blueprint: 'Blueprint', source: 'Source' };
const MODES = [
  ['supervised', 'Supervised'],
  ['twilight', 'Twilight'],
  ['dark', 'Dark'],
  ['none', 'No mode'],
] as const;
/** The file tree's groups, in the order a reader meets them. */
const KINDS: readonly [string, string][] = [
  ['factory', 'Factory'],
  ['automation', 'Automations'],
  ['worker', 'Workers'],
  ['skill', 'Skills'],
  ['runner', 'Runners'],
  ['webhook', 'Webhooks'],
  ['other', 'Other files'],
];
/** What the core's treeFiles holds instead of a file over its size cap. */

/** Codex's definitionFor: the loaded tree a run belongs to. */
export const definitionFor = (trees: readonly FactoryTree[], run: { tree: string }): FactoryTree | undefined => trees.find((t) => t.name === run.tree);
/** A tree's view: the walkthrough is the tree's own path. */
const viewPath = (tree: string, view: View): string => (view === 'walkthrough' ? `/factory/${enc(tree)}` : `/factory/${enc(tree)}/${view}`);
/** The tree's room commands, every mode. */
const commandsOf = (t: FactoryTree): CommandInfo[] => MODES.flatMap(([m]) => (Array.isArray(t.automations?.[m]) ? t.automations[m] : []));

/** One read per path for the life of a page; a failed read is dropped so Try again reads again. */
function reader(ctx: AppContext) {
  const held = new Map<string, Promise<unknown>>();
  return <T>(path: string): Promise<T> => {
    let read = held.get(path);
    if (!read) {
      read = ctx.api.get<T>(path);
      held.set(path, read);
      read.catch(() => held.delete(path));
    }
    return read as Promise<T>;
  };
}
type Reader = ReturnType<typeof reader>;

/** Fills `slot` from a read: loading copy first, then the drawn result, or the error with Try again. */
function fill<T>(scope: Scope, slot: HTMLElement, read: () => Promise<T>, drawn: (value: T) => Child, wait = 'Loading…'): void {
  slot.replaceChildren(loading(wait));
  read().then(
    (value) => {
      if (scope.alive()) slot.replaceChildren(...children(drawn(value)));
    },
    (e: unknown) => {
      if (scope.alive()) slot.replaceChildren(errorState(messageOf(e), () => fill(scope, slot, read, drawn, wait)));
    },
  );
}

function children(c: Child): (Node | string)[] {
  if (c === null || c === undefined || c === false) return [];
  if (Array.isArray(c)) return (c as Child[]).flatMap(children);
  return [typeof c === 'number' ? String(c) : (c as Node | string)];
}

// ---------------------------------------------------------------------------------------------------------------
// Tree tabs, view tabs and the check

/** Codex's selector: one tab per loaded tree, with its room commands; the open one is the current page. */
export function selector(trees: readonly FactoryTree[], current: string, view: View): HTMLElement {
  return el(
    'nav',
    { class: 'work-tabs', 'aria-label': 'Factory trees' },
    trees.map((t) =>
      el(
        'a',
        { href: viewPath(t.name, view === 'source' ? 'walkthrough' : view), 'aria-current': t.name === current ? 'page' : null },
        t.name,
        txt('mono small', commandsOf(t).map((c) => `/${c.command}`).join(' ') || (t.check.ok ? 'no command' : 'check failed')),
      ),
    ),
  );
}

function viewTabs(tree: string, view: View): HTMLElement {
  return el(
    'nav',
    { class: 'view-tabs', 'aria-label': 'Factory views' },
    FACTORY_VIEWS.map((v) => el('a', { href: viewPath(tree, v), class: 'view-tab', 'aria-current': v === view ? 'page' : null }, VIEW_LABELS[v])),
  );
}

/** The check badge, the tree's commit, the findings of a failed check, and how to start a tree that passed it. */
function treeHead(t: FactoryTree, view: View): HTMLElement {
  const commands = commandsOf(t);
  return it(
    'tree-head',
    it('tree-bar', viewTabs(t.name, view), it('tree-facts', pill(t.check.ok ? 'Check passed' : 'Check failed', t.check.ok ? 'check-ok' : 'check-failed'), txt('mono small muted', `Tree ${short(t.commit)}`))),
    !t.check.ok &&
      el(
        'div',
        { class: 'check-findings', role: 'note', 'aria-label': 'Check findings' },
        el('p', {}, 'This tree failed its check, so the room cannot start it. Fix these findings and restart the surface.'),
        el('ul', {}, (t.check.findings.length ? t.check.findings : ['The check reported no finding.']).map((f) => el('li', {}, el('code', {}, f)))),
      ),
    t.check.ok &&
      commands.length > 0 &&
      el(
        'p',
        { class: 'start-hint small' },
        'Start it from the room with ',
        commands.map((c, i) => [i > 0 && (i === commands.length - 1 ? ' or ' : ', '), el('code', {}, `/${c.command}`)]),
        ' and a request. ',
        link('Open room', '/room', 'quiet-link', 'room'),
      ),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Walkthrough (Codex's reader)

interface MdRead {
  meta?: unknown;
  body?: MdNode;
}

const lineLink = (tree: string, line: number | null, what: string): HTMLAnchorElement | null => {
  if (line === null) return null;
  const a = link(`Line ${line}`, filePath(tree, 'factory.yaml', line), 'quiet-link line-link');
  a.setAttribute('aria-label', `Line ${line} of factory.yaml · ${what}`);
  return a;
};

const fileLink = (t: FactoryTree, file: string, label?: string): HTMLElement =>
  t.files.some((f) => f.path === file) ? link(label ?? file, filePath(t.name, file), 'text-link', 'file') : txt('small muted', `${label ?? file} is not in this tree`);

/** A stage of the walkthrough. Its first row goes into `rows` by stage key, so an event link can join it later. */
function stageArticle(t: FactoryTree, s: WalkStage, rows: Map<string, HTMLElement>): HTMLElement {
  const worker = `workers/${s.worker}/worker.md`;
  const row = it(
    'flow-entry',
    el('h3', { id: `stage-${s.key}`.replace(/[^\w-]/g, '-') }, s.label),
    // The key is the stage's identity (S-082); a label that is the key already shows it.
    s.label !== s.key && el('code', {}, s.key),
    s.worker ? (t.files.some((f) => f.path === worker) ? link(s.worker, filePath(t.name, worker), 'text-link', 'user') : txt('small', s.worker)) : txt('small muted', 'No worker named'),
    lineLink(t.name, s.line, `stage ${s.key}`),
  );
  rows.set(s.key, row);
  return el(
    'article',
    { class: 'read-stage', 'aria-labelledby': `stage-${s.key}`.replace(/[^\w-]/g, '-') },
    row,
    s.description && el('p', { class: 'small muted' }, s.description),
    el('p', {}, s.prompt || 'This stage has no prompt.'),
    s.gates.map((g) =>
      el(
        'div',
        { class: 'read-gate', role: 'group', 'aria-label': `Gate ${g.name}` },
        it('flow-entry', el('strong', {}, `Wait for ${g.name}`), lineLink(t.name, g.line, `gate ${g.name}`)),
        el('p', {}, g.prompt),
        g.alternatives.length > 0 && el('p', { class: 'small' }, txt('muted', 'Answers '), el('span', { class: 'mono' }, g.alternatives.join(' · '))),
      ),
    ),
    s.to.length > 0
      ? el(
          'ul',
          { class: 'route-lines', 'aria-label': `Routes from ${s.key}` },
          s.to.map((r) => el('li', { class: 'route-line' }, txt('', r.when ? `If ${r.when}` : 'Next'), ' → ', el('strong', {}, r.to), ' ', lineLink(t.name, r.line, `route to ${r.to}`))),
        )
      : el('p', { class: 'small muted' }, 'This stage declares no route.'),
  );
}

/** One worker's instructions: its file, its front matter as facts and its body through the fixed tag table. */
function workerInstructions(t: FactoryTree, scope: Scope, read: Reader, worker: string): HTMLElement {
  const file = `workers/${worker}/worker.md`;
  const slot = it('worker-body');
  const section = el('section', { class: 'worker-instructions', 'aria-label': `Worker ${worker}` }, it('flow-entry', el('h3', {}, `Worker · ${worker}`), fileLink(t, file)), slot);
  if (!t.files.some((f) => f.path === file)) {
    slot.replaceChildren(el('p', { class: 'small muted' }, `This tree has no ${file}.`));
    return section;
  }
  fill(
    scope,
    slot,
    () => read<MdRead>(`/api/factory/${enc(t.name)}/file?path=${enc(file)}&read=1`),
    (doc) => {
      const meta = doc.meta !== null && typeof doc.meta === 'object' && Object.keys(doc.meta).length > 0 ? doc.meta : null;
      const body = Array.isArray(doc.body?.children) ? prose(doc.body.children) : [];
      return [
        body.length ? it('prose', body) : el('p', { class: 'small muted' }, 'This worker file has no instructions.'),
        meta && el('details', { class: 'reader-details' }, el('summary', {}, 'Front matter'), facts(meta)),
      ];
    },
    'Reading the worker’s instructions…',
  );
  return section;
}

/** Codex's reader: every automation's trigger, the workers' instructions, then each stage in declared order. */
function walkthroughView(t: FactoryTree, scope: Scope, read: Reader, walk: Walk): HTMLElement {
  if (!walk.length)
    return el('section', { class: 'panel walkthrough', 'aria-label': 'Walkthrough' }, it('panelhead', el('h2', {}, 'Walkthrough')), it('read-copy', el('p', {}, 'This tree declares no automation, so there is no route to walk through.')));
  const modes = new Map(commandsOf(t).map((c) => [c.automation, c]));
  const stages = walk[0]!.stages;
  const workers = [...new Set(stages.map((s) => s.worker).filter(Boolean))];
  const triggers = walk.map((w) => {
    const c = modes.get(w.trigger.automation);
    return el(
      'section',
      { class: 'trigger', 'aria-label': walk.length === 1 ? 'Trigger' : `Trigger ${w.trigger.automation}` },
      it('flow-entry', el('h3', {}, walk.length === 1 ? 'Trigger' : `Trigger · ${w.trigger.automation}`), fileLink(t, w.trigger.file)),
      w.trigger.command
        ? el('p', {}, el('code', {}, `/${w.trigger.command}`), ` in the room starts the ${c?.displayName ?? w.trigger.automation} automation at `, el('code', {}, w.start), '.', c?.mode ? ` Mode: ${c.mode}.` : '')
        : el('p', {}, `No room command starts the ${w.trigger.automation} automation; it starts at `, el('code', {}, w.start), '.'),
      el('p', { class: 'small muted' }, 'The automation’s body is the run prompt. Text after the command travels with it as requester content.'),
    );
  });
  // Codex's reader linked each stage to its event in a recent run, and the run to its trace: the run the Blueprint
  // traces by default (D3), read once; a stage the run has not reached gets no link.
  // A link joins its row only once it exists, so a stage the run has not reached keeps no empty slot.
  const rows = new Map<string, HTMLElement>();
  const heading = it('flow-entry walk-heading', el('h3', {}, 'Stages in declared order'));
  read<{ runs: RunSummary[] }>(runsQuery({ tree: t.name }))
    .then((r) => defaultRun(r.runs.filter((s) => s.tree === t.name && !s.historical)))
    .then((id) => (id ? read<RunDetail>(`/api/runs/${enc(id)}`) : null))
    .then(
      (d) => {
        if (!d || !scope.alive() || d.summary.historical || d.summary.tree !== t.name) return;
        const id = d.summary.id;
        heading.append(link(`Trace ${id}`, `${viewPath(t.name, 'blueprint')}?run=${enc(id)}`, 'text-link', 'flow'));
        for (const [key, row] of rows) {
          const step = d.path.find((p) => p.kind === 'stage' && p.key === key);
          if (step) row.append(link(`Event #${step.seq}`, runPath(id, step.seq), 'quiet-link'));
        }
      },
      () => undefined,
    );
  const stageRules = [...(stages.some((s) => s.prompt) ? WALKTHROUGH_RULES.leafStage : []), ...(stages.some((s) => s.gates.length > 0) ? WALKTHROUGH_RULES.gate : [])];
  return el(
    'section',
    { class: 'panel walkthrough', 'aria-label': 'Walkthrough' },
    it('panelhead', el('h2', {}, 'Walkthrough'), link('Explore the blueprint', viewPath(t.name, 'blueprint'), 'panel-link', 'flow')),
    it(
      'read-copy',
      triggers,
      // One block for the trigger section, however many automations it lists.
      relatedBlock(WALKTHROUGH_RULES.trigger),
      workers.map((w) => workerInstructions(t, scope, read, w)),
      heading,
      relatedBlock(stageRules),
      el('div', { class: 'walk-stages' }, stages.map((s) => stageArticle(t, s, rows))),
      el('p', { class: 'small muted' }, 'The walkthrough reads the loaded definition. Events show what actually happened.'),
    ),
  );
}

/** The tree's room commands by mode, as a settings list: empty modes are left out. */
function automationsPanel(t: FactoryTree): HTMLElement {
  const groups = MODES.map(([mode, label]) => [label, Array.isArray(t.automations?.[mode]) ? t.automations[mode] : []] as const).filter(([, list]) => list.length > 0);
  return el(
    'section',
    { class: 'panel automations', 'aria-label': 'Automations' },
    it('panelhead', el('h2', {}, 'Automations')),
    groups.length
      ? groups.map(([label, list]) => [
          el('h3', { class: 'settings-head' }, label),
          el(
            'ul',
            { class: 'settings-list', 'aria-label': label },
            list.map((c) =>
              el('li', {}, it('settings-name', el('strong', {}, c.displayName), el('code', {}, `/${c.command}`)), fileLink(t, `automations/${c.automation}/automation.md`)),
            ),
          ),
        ])
      : el('p', { class: 'panel-note' }, 'No automation of this tree has a room command.'),
  );
}

/** The tree's commits from local git (R-4): subject, then short sha, author, date and PR number. */
function historyPanel(t: FactoryTree, scope: Scope, read: Reader): HTMLElement {
  const slot = it('');
  fill(
    scope,
    slot,
    () => read<{ sha: string; author: string; date: string; subject: string; body: string; pr: number | null }[]>(`/api/factory/${enc(t.name)}/history`),
    (commits) =>
      commits.length
        ? el(
            'ol',
            { class: 'commit-list', 'aria-label': 'Tree history' },
            commits.map((c) =>
              el(
                'li',
                {},
                el('span', { class: 'commit-subject', title: c.body || null }, c.subject),
                it('commit-meta', el('code', {}, short(c.sha)), el('span', {}, c.author), el('span', { class: 'mono' }, c.date.slice(0, 10)), c.pr !== null && el('span', { class: 'mono commit-pr' }, `#${c.pr}`)),
              ),
            ),
          )
        : el('p', { class: 'panel-note' }, 'No commits: this tree is not in a git history the surface can read.'),
    'Reading the tree’s history…',
  );
  return el('section', { class: 'panel history', 'aria-label': 'History' }, it('panelhead', el('h2', {}, 'History'), txt('small muted', 'Local git')), slot);
}

// ---------------------------------------------------------------------------------------------------------------
// Source

interface FileRead {
  /** `tooLarge` is the file's size in KB when it is over the server's cap; its text is then a note. */
  file: { path: string; kind: string; text: string; tooLarge?: number };
  annotations: { line: number; keyPath: string; node: string; label: string }[];
}

/** The lines a `line` query names: one line, or a range `a-b`; else none. */
export function linesOf(value: string | null): [number, number] | null {
  const m = /^([1-9]\d{0,6})(?:-([1-9]\d{0,6}))?$/.exec(value ?? '');
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return b >= a ? [a, b] : [b, a];
}

/** The file tree, grouped by kind as a code host lists a repository's files. */
function fileTree(t: FactoryTree, current: string): HTMLElement {
  const groups = KINDS.map(([kind, label]) => [label, t.files.filter((f) => (KINDS.some(([k]) => k === f.kind) ? f.kind : 'other') === kind)] as const).filter(([, files]) => files.length);
  return el(
    'nav',
    { class: 'panel files', 'aria-label': 'Factory files' },
    it('panelhead', el('h2', {}, 'Files'), txt('small muted', `${t.files.length} in ${t.name}`)),
    groups.map(([label, files]) => [
      el('h3', { class: 'file-group' }, label),
      el(
        'ul',
        { class: 'file-list', 'aria-label': label },
        files.map((f) => el('li', {}, el('a', { href: filePath(t.name, f.path), class: f.path === current ? 'file active' : 'file', 'aria-current': f.path === current ? 'page' : null }, f.path))),
      ),
    ]),
  );
}

/** One file with numbered lines, the spec field of each key in the gutter, and the lines asked for marked. */
function sourceView(t: FactoryTree, scope: Scope, read: Reader, file: string, lines: [number, number] | null): HTMLElement {
  const known = t.files.some((f) => f.path === file);
  const code = it('source-body');
  const panel = el(
    'section',
    { class: 'panel source-panel', 'aria-label': file },
    it('panelhead', el('h2', {}, file), txt('micro mono', `Tree ${short(t.commit)}`)),
    code,
    file === 'factory.yaml' && it('file-foot', link('Explore the blueprint', viewPath(t.name, 'blueprint'), 'button', 'flow')),
  );
  if (!known) {
    code.replaceChildren(it('empty', el('h2', {}, 'This tree has no file at that path.'), link('Open factory.yaml', filePath(t.name, 'factory.yaml'))));
  } else {
    fill(
      scope,
      code,
      () => read<FileRead>(`/api/factory/${enc(t.name)}/file?path=${enc(file)}`),
      (doc) => numbered(t, doc, lines),
      'Reading the file…',
    );
  }
  return it('file-grid', fileTree(t, file), panel);
}

function numbered(t: FactoryTree, doc: FileRead, lines: [number, number] | null): Child {
  const large = doc.file.tooLarge;
  if (typeof large === 'number') return el('p', { class: 'large-notice' }, `This file is ${large} KB, larger than the surface shows.`);
  const byLine = new Map<number, FileRead['annotations']>();
  for (const a of doc.annotations) byLine.set(a.line, [...(byLine.get(a.line) ?? []), a]);
  const text = doc.file.text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const pre = el(
    'pre',
    { class: 'source-code', tabindex: 0, 'aria-label': 'Numbered source lines' },
    text.split('\n').map((line, i) => {
      const n = i + 1;
      const marks = byLine.get(n) ?? [];
      return el(
        'span',
        { 'data-line': n, class: lines && n >= lines[0] && n <= lines[1] ? 'source-mark' : null },
        el(
          'span',
          { class: 'annotation' },
          marks.map((a) => {
            const l = link(fieldName(a), nodePath(a.node), 'quiet-link');
            l.title = `${a.keyPath} · spec field on the Architecture map`;
            return l;
          }),
        ),
        link(String(n), filePath(t.name, doc.file.path, n), 'lineno'),
        `${line}\n`,
      );
    }),
  );
  return [doc.annotations.length > 0 && el('p', { class: 'source-guide' }, 'The name beside a line is the spec field its key fills. Select it to open that field on the Architecture map.'), pre];
}

/** A field's name for the gutter: its label, or for a map entry or list item (`additionalProperties`, `items`) its parent key with `.*`. */
function fieldName(a: FileRead['annotations'][number]): string {
  if (a.label !== 'additionalProperties' && a.label !== 'items') return a.label;
  const parent = a.keyPath.replace(/\[\d+\]$/, '').split('.').at(a.label === 'items' ? -1 : -2);
  return parent ? `${parent.replace(/\[\d+\]$/, '')}.*` : a.label;
}

/** Marks the lines asked for and brings the first into view. */
function mark(root: HTMLElement, lines: [number, number] | null, scroll: boolean): void {
  let first: Element | null = null;
  for (const span of root.querySelectorAll('[data-line]')) {
    const n = Number(span.getAttribute('data-line'));
    const on = lines !== null && n >= lines[0] && n <= lines[1];
    span.classList.toggle('source-mark', on);
    if (on && !first) first = span;
  }
  // Up and down only: the marked line is wider than the code box, and a sideways scroll would hide the gutter.
  if (scroll) first?.scrollIntoView?.({ block: 'center', inline: 'start' });
}

// ---------------------------------------------------------------------------------------------------------------
// The page

/**
 * Codex's factoryPage: a tree (the first, when none is named) on one of its views. The Source view reads `?file=` and
 * `?line=`; the Blueprint view reads `?run=`.
 */
export function factoryPage(ctx: AppContext, tree?: string, view: View = 'walkthrough'): HTMLElement {
  const query = new URLSearchParams(location.search);
  const body = it('factory-body', loading('Loading the factory…'));
  const root = it('factory-page', title('Factory definition', 'Choose a type of work, follow its stages and inspect the source that defines them.'), body);
  const scope = scopeOf(root);
  const read = reader(ctx);

  const draw = () => {
    const trees = ctx.state.factory ?? [];
    if (!trees.length) {
      body.replaceChildren(empty('No factory tree is loaded.', el('p', {}, 'Start the surface with a tree to see it here.')));
      return;
    }
    const name = tree ?? trees[0]!.name;
    const t = trees.find((x) => x.name === name);
    if (!t) {
      body.replaceChildren(selector(trees, '', view), empty('No tree with that name is loaded.', link('Open factory', '/factory')));
      return;
    }
    document.title = `${t.name} · Factory · Glass Factory`;
    const content = it('factory-view');
    body.replaceChildren(selector(trees, t.name, view), treeHead(t, view), content);
    if (view === 'blueprint') {
      content.replaceChildren(blueprintView(ctx, t.name, query.get('run') ?? undefined));
      return;
    }
    if (view === 'source') {
      const file = query.get('file') || 'factory.yaml';
      const lines = linesOf(query.get('line'));
      content.replaceChildren(sourceView(t, scope, read, file, lines));
      // A line number opens its line in place, as a link to it would.
      content.addEventListener('click', (e: MouseEvent) => {
        const a = (e.target as Element | null)?.closest?.('a.lineno');
        if (!(a instanceof HTMLAnchorElement) || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        history.pushState(null, '', a.getAttribute('href') ?? '');
        mark(content, linesOf(new URLSearchParams(location.search).get('line')), false);
      });
      // Once the file is drawn, the marked lines are brought into view.
      const watch = new MutationObserver(() => {
        if (!content.querySelector('[data-line]')) return;
        watch.disconnect();
        mark(content, lines, true);
      });
      watch.observe(content, { childList: true, subtree: true });
      scope.hold(() => watch.disconnect());
      return;
    }
    const walkSlot = it('walk-slot');
    fill(scope, walkSlot, () => read<Walk>(`/api/factory/${enc(t.name)}/walkthrough`), (walk) => walkthroughView(t, scope, read, walk), 'Reading the walkthrough…');
    content.replaceChildren(it('factory-grid', walkSlot, el('aside', { class: 'factory-aside', 'aria-label': 'About this tree' }, automationsPanel(t), historyPanel(t, scope, read))));
  };

  if (ctx.state.factory) draw();
  else {
    const load = () => {
      body.replaceChildren(loading('Loading the factory…'));
      // Whether the read ended is learned from its promise, never from a state notification.
      ctx.state.load('factory').then(
        () => scope.alive() && draw(),
        (e: unknown) => scope.alive() && body.replaceChildren(errorState(messageOf(e), load)),
      );
    };
    load();
  }
  return root;
}

/** The Factory tab's screen: `/factory`, `/factory/:tree` and `/factory/:tree/:view`. */
export function factoryTab(ctx: AppContext, r: Route): HTMLElement {
  return factoryPage(ctx, r.params.tree, (r.params.view as View | undefined) ?? 'walkthrough');
}
