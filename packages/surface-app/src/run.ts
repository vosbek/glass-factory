// The run page, ported from Codex's workspace.js (`runPage`, `timeline`, `teaching` as `inspector`, `citation`,
// `transcript`, `scriptLabel`) and guide.js (`scriptSteps`). The header carries the request, status, mode badge and
// revisions; the path strip and the refused moves follow; then the timeline and the event inspector side by side.
// Fixes made in the port: the timeline is the read model's stages, paged by 200; every scripted row says "not spec
// semantics"; the inspector keeps what the event cites apart from what the surface suggests; the transcript shows the
// recorded session turns and opens the tree's script files. A live event is appended from its message, with no read.
// @anchor support: the run page: header, path strip, refused moves, the paged timeline by stage and the event inspector
import type { RunEvent } from '@glass-factory/runtime';
import type { GateCardView, LiveEvent, RunDetail, RunFileView, RunSummary, Teaching, TimelineItem, ToolCard } from '@glass-factory/surface';
import { answerStep, TIMELINE_PAGE } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { reviewDecision } from './room.ts';
import { filePath, nodePath, parse, runPath } from './router.ts';
import type { Route } from './router.ts';
import { HISTORICAL, runsPage, runStatus, scriptLabel, when } from './runs.ts';
import {
  btn, code, discuss, el, errorState, factoryQuote, human, icon, isRunPage, isRunPicture, it, link, loading, modal, modeBadge, money, runFileHref, runPicture, safeHref, scopeOf,
  sourceButton, time, title, txt, who,
} from './ui.ts';
import type { IconName, Scope } from './ui.ts';

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const enc = encodeURIComponent;
const short = (sha: string): string => (sha ? sha.slice(0, 7) : 'unknown');
const count = (n: number): string => n.toLocaleString('en-US');
const present = (...xs: (Node | string | false | null | undefined)[]): (Node | string)[] => xs.filter((x): x is Node | string => x !== false && x !== null && x !== undefined);

const STEP_ICONS: Record<RunDetail['path'][number]['kind'], IconName> = { request: 'terminal', stage: 'stack', gate: 'gate', answer: 'user', end: 'check' };
/** Event kinds that refuse a move: they never put the run into the stage they name, and they read as warnings. */
const REFUSALS = new Set(['move.rejected', 'transition.rejected', 'spawn.refused']);

type Group = RunDetail['stages'][number];
interface Row {
  item: TimelineItem;
  group: Group;
}

const openGate = (d: RunDetail): GateCardView | undefined => d.gates.find((g) => g.status === 'open');
/** The run's tree in the Factory tab's Blueprint view, with the run selected (R-10). */
const blueprintPath = (s: RunSummary): string => `/factory/${enc(s.tree)}/blueprint?run=${enc(s.id)}`;
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

// ---------------------------------------------------------------------------------------------------------------
// The tab

/** The Runs tab: the list at /runs, a run at /runs/:id, one of its events at /runs/:id/:seq. */
export function runsTab(ctx: AppContext, r: Route): HTMLElement {
  if (r.path === '/runs') return runsPage(ctx, r);
  return runPage(ctx, r.params.id!, r.params.seq ? Number(r.params.seq) : undefined);
}

// ---------------------------------------------------------------------------------------------------------------
// Transcript and scripts

/** Codex's scriptSteps: the scripts the local harness plays for this automation, each opened through the source viewer. */
export function scriptSteps(ctx: AppContext, scripts: readonly { key: string; file: string; outside?: boolean }[]): HTMLElement {
  return it(
    'read-copy script-steps',
    el('h3', {}, 'Local scripts'),
    el('p', { class: 'small muted' }, 'The scripted harness plays these files in place of a model: ', scriptLabel(), '.'),
    scripts.length
      ? el(
          'ul',
          { class: 'read-list' },
          scripts.map((x) =>
            // A script outside the repository is not in the source snapshot: its name and a note, never a directory.
            x.outside
              ? el('li', {}, txt('', x.key), txt('micro mono', x.file), txt('small muted', 'outside the repo'))
              : el('li', {}, sourceButton(x.file, x.key, { api: ctx.api }), txt('micro mono', x.file)),
          ),
        )
      : el('p', { class: 'small muted' }, 'No script file is registered for this automation.'),
  );
}

/** Codex's transcript: each worker session with its recorded turns, then the tree's script files. */
export function transcript(ctx: AppContext, d: RunDetail): void {
  const people = ctx.state.people;
  const s = d.summary;
  const scripts = it('', loading('Reading the tree’s scripts…'));
  const sessions = d.sessions.map((sess) =>
    it(
      'worker-session',
      el('h3', {}, `${sess.worker} · ${sess.session}`),
      sess.skills.length > 0 && txt('small muted', `Skills: ${sess.skills.join(', ')}`),
      sess.brief && el('p', {}, human(people, sess.brief)),
      sess.systemPrompt && el('details', {}, el('summary', {}, 'Worker instructions'), el('pre', { class: 'source-raw' }, human(people, sess.systemPrompt))),
      sess.turns.map((t, i) =>
        it(
          'worker-turn',
          link(`Turn ${i + 1} · ${sess.worker} · #${t.seq}`, runPath(s.id, t.seq), 'text-link', 'runs'),
          txt('micro mono', `${time(t.time)} UTC · ${human(people, t.summary)}`),
        ),
      ),
    ),
  );
  modal(
    'Worker transcript',
    it(
      'dialogbody',
      txt('small muted', 'Turns are recorded with member handles; names are shown here. Token counts and costs come from the harness.'),
      // Said once for every turn (R-15), not on each.
      d.sessions.some((x) => x.turns.some((t) => t.scripted)) && el('p', { class: 'small muted' }, 'These turns were played by scripted workers: ', scriptLabel(), '.'),
      sessions.length ? sessions : el('p', {}, 'This run recorded no worker session.'),
      scripts,
    ),
  );
  if (s.historical) {
    scripts.replaceChildren(el('p', { class: 'small muted' }, 'The scripts of the earlier tree revision are not loaded.'));
    return;
  }
  const fill = () => {
    const tree = ctx.state.factory?.find((t) => t.name === s.tree);
    const base = `${s.tree}/${s.automation}`;
    scripts.replaceChildren(scriptSteps(ctx, (tree?.scripts ?? []).filter((x) => x.key === base || x.key.startsWith(`${base}@`))));
  };
  if (ctx.state.factory) fill();
  else ctx.state.load('factory').then(fill, (e: unknown) => scripts.replaceChildren(el('p', { class: 'form-error' }, messageOf(e))));
}

// ---------------------------------------------------------------------------------------------------------------
// The inspector's parts

/** A tool call's card: arguments, the result (at most 2,000 characters, with the full size noted), time, cost, verdicts. */
function toolCard(card: ToolCard): HTMLElement {
  return el(
    'section',
    { class: 'tool-card', 'aria-label': `Tool call ${card.tool}` },
    it('tool-head', code(card.tool), card.ms !== null && txt('micro mono', `${count(card.ms)} ms`), card.costUsd !== null && txt('micro mono', money(card.costUsd))),
    card.args && [txt('micro', 'Arguments'), el('pre', { class: 'tool-args' }, card.args)],
    txt('micro', 'Result'),
    el('pre', { class: 'tool-result' }, card.result),
    card.truncated && el('p', { class: 'small muted' }, `Showing ${count(card.result.length)} of ${count(card.fullChars)} characters.`),
    card.verdicts.length > 0 &&
      el('ul', { class: 'verdicts' }, card.verdicts.map((v) => el('li', {}, code(v.hook), ` ${v.verdict}`, v.reason ? ` · ${v.reason}` : ''))),
  );
}

/** Codex's citation: the spec section the event cites, on the paired maps, else the reference as recorded. */
const citation = (c: Teaching['cited'][number]): HTMLElement => (c.node ? link(c.label, nodePath(c.node), 'text-link', 'book') : code(c.ref));

/** A rule's first sentence, as Codex trimmed it for a link. */
const ruleTitle = (label: string): string => label.split('. ')[0]!.replaceAll('`', '');

function evidence(d: RunDetail, t: Teaching): HTMLElement {
  const s = d.summary;
  const tree = t.tree;
  const lines = tree?.lines;
  const where = tree ? `${tree.file}${lines ? (lines[0] === lines[1] ? ` · line ${lines[0]}` : ` · lines ${lines[0]}–${lines[1]}`) : ''}` : '';
  const related = t.related;
  return it(
    'evidence-grid',
    // What the event itself carries, and only that.
    it('teach-block', txt('micro', 'Cited by the event'), t.cited.length ? t.cited.map(citation) : txt('small muted', 'This event cites no spec section.')),
    it(
      'teach-block',
      txt('micro', 'Factory definition'),
      !tree
        ? txt('small muted', 'No file attached.')
        : s.historical
          ? [txt('small', where), txt('small muted', 'Recorded on an earlier tree revision.')]
          : link(where, filePath(s.tree, tree.file, lines?.[0]), 'text-link', 'file'),
      tree && txt('small muted', tree.located === 'derived' ? `Located by ${tree.from ?? 'the stage key'}.` : 'Recorded by the event.'),
    ),
    // What the surface suggests beside it (curated in guide.ts), labelled as such and never mixed in (R-10, L-23).
    it(
      'teach-block related-block',
      txt('micro', 'Related rule and code'),
      txt('small muted', 'Suggested reading, not part of the event.'),
      related?.statement && link(`${related.statement.id} · ${ruleTitle(related.statement.label)}`, nodePath(`spec:statement:${related.statement.id}`), 'text-link', 'book'),
      related?.symbol && link(related.symbol.label, nodePath(related.symbol.node), 'text-link', 'code'),
      !related?.statement && !related?.symbol && txt('small muted', 'No suggested rule.'),
    ),
    it(
      'teach-block',
      txt('micro', `Component · ${t.component.name}`),
      t.component.nodes.length ? t.component.nodes.map((n) => link(n.label, nodePath(n.id), 'text-link', 'code')) : txt('small muted', 'No mapped module.'),
    ),
  );
}

/** Codex's teaching panel, for one event: what happened, its tool card, its call, what it cites and suggests, the envelope. */
function inspectorBody(ctx: AppContext, d: RunDetail, rows: readonly Row[], item: TimelineItem, e: RunEvent, t: Teaching): (Node | string)[] {
  const people = ctx.state.people;
  const s = d.summary;
  const p = e.payload;
  const gate = e.kind === 'gate.opened' ? d.gates.findLast((g) => g.gate === text(p.gate) && g.stage === (text(p.stage) ?? e.stage ?? g.stage)) : undefined;
  const prompt = gate?.prompt || text(p.prompt);
  const chain = item.call ? rows.filter((r) => r.item.call === item.call).map((r) => r.item) : [];
  const seqs = new Set(chain.map((c) => c.seq).concat(item.seq));
  const card = e.kind.startsWith('tool.') || chain.length ? d.tools.find((c) => seqs.has(c.seq)) : undefined;
  const raw = el('pre', {});
  const envelope = el('details', { class: 'raw-event' }, el('summary', {}, 'Full event envelope'), raw);
  // The envelope as recorded: handles, never names. Built only when asked for.
  envelope.addEventListener('toggle', () => {
    if (envelope.open && !raw.textContent) raw.textContent = JSON.stringify(e, null, 2);
  });
  return present(
    it(
      'event-summary',
      txt('micro mono', [e.kind, e.worker, e.session].filter(Boolean).join(' · ')),
      el('h3', {}, item.title),
      el('p', {}, human(people, item.explanation)),
      text(p.rule) && code(text(p.rule)!),
      item.scripted && txt('small muted script-note', 'Scripted worker output, played from a local script: ', scriptLabel(), '.'),
      prompt && factoryQuote(prompt),
      e.kind === 'turn' && [
        el('details', {}, el('summary', {}, 'Worker input'), el('pre', {}, human(people, text(p.message) ?? ''))),
        el('details', {}, el('summary', {}, 'Worker response'), el('pre', {}, human(people, text(p.text) ?? 'No response text.'))),
      ],
      text(p.systemPrompt) && el('details', {}, el('summary', {}, 'Worker instructions'), el('pre', {}, human(people, text(p.systemPrompt)!))),
      Array.isArray(p.verdicts) && p.verdicts.length > 0 && el('details', {}, el('summary', {}, 'Edge verdicts'), el('pre', {}, JSON.stringify(p.verdicts, null, 2))),
    ),
    d.darkNotice && el('p', { class: 'dark-notice' }, d.darkNotice),
    card && toolCard(card),
    chain.length > 1 &&
      it(
        'call-chain',
        txt('micro', 'Same tool call'),
        chain.map((c) => el('a', { href: runPath(s.id, c.seq), 'aria-current': c.seq === item.seq ? 'step' : null }, `#${c.seq} ${c.kind}`)),
      ),
    evidence(d, t),
    envelope,
    it(
      'trace-actions',
      btn('Discuss event', () => discuss({ kind: 'event', run: s.id, seq: item.seq, label: `${s.id} · event ${item.seq}` }), 'button', 'room'),
      link('View blueprint', blueprintPath(s), 'button', 'flow'),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The run page

interface RunView {
  node: HTMLElement;
  update(d: RunDetail): void;
  append(e: LiveEvent, item: TimelineItem): void;
  summary(s: RunSummary): void;
}

function runView(ctx: AppContext, scope: Scope, first: RunDetail, initial: number | undefined): RunView {
  // The page's own copy: live events are appended to it, never to the detail the state holds.
  let d = structuredClone(first);
  const id = d.summary.id;
  let rows: Row[] = [];
  const index = () => {
    rows = d.stages.flatMap((group) => group.items.map((item) => ({ item, group })));
  };
  index();
  const defaultSeq = (): number | undefined => {
    const g = !d.summary.historical && d.summary.status === 'waiting' ? openGate(d) : undefined;
    return (g && d.path.findLast((p) => p.kind === 'gate' && p.key === g.gate)?.seq) ?? rows.at(-1)?.item.seq;
  };
  let selected = initial ?? defaultSeq();

  // Header, notices and the path strip are redrawn from the detail; the timeline and inspector keep their nodes.
  const head = it('run-head');
  const notices = it('run-notices');
  const pathPanel = el('section', { class: 'panel path-panel', 'aria-label': 'Observed run path' });
  let answeredNote: string | null = null;

  const paintHead = () => {
    const s = d.summary;
    const people = ctx.state.people;
    const gate = !s.historical && s.status === 'waiting' ? openGate(d) : undefined;
    const decide =
      answeredNote !== null
        ? txt('small answered-note', icon('check', 15), answeredNote)
        : gate &&
          btn('Review decision', () => reviewDecision(ctx, s, d, gate, (note) => {
            answeredNote = note;
            paintHead();
            void ctx.state.load('run', id).catch((e: unknown) => ctx.announce(messageOf(e)));
          }), 'button primary', 'gate');
    head.replaceChildren(
      title(
        human(people, s.request) || s.id,
        [s.id, s.requester ? who(people, s.requester) : 'An unknown member', when(s.startedAt), `${money(s.costUsd)}${s.scripted ? ' simulated' : ''}`].join(' · '),
        it('trace-actions', runStatus(s.status), modeBadge(s.mode), s.scripted && scriptLabel(), btn('Transcript', () => transcript(ctx, d), 'button', 'book'), decide),
      ),
    );
    const open = openGate(d);
    notices.replaceChildren(
      ...present(
        s.historical && el('p', { class: 'historical-notice' }, HISTORICAL, open ? ' Its open gate cannot be answered from here: restore that revision to answer it.' : ''),
        d.darkNotice && el('p', { class: 'dark-notice' }, d.darkNotice),
      ),
    );
  };

  const revisions = () =>
    modal(
      'Run revisions',
      it(
        'dialogbody',
        txt('small muted', `Recorded on the run's first event, ${when(d.summary.startedAt)}.`),
        (
          [
            ['Open Factory Spec', d.revisions.spec, null],
            ['Factory tree', d.revisions.tree, d.summary.historical ? 'Earlier than the loaded tree revision.' : 'Matches the loaded tree revision.'],
            ['Runtime', d.revisions.runtime, null],
          ] as const
        ).map(([label, sha, note]) => it('revision', el('strong', {}, label), code(sha || 'unknown'), note && txt('small muted', note))),
      ),
    );

  // ---- The run's files (D-31): each picture as a figure, each page only as a download. Never framed.
  const filesPanel = el('section', { class: 'panel run-files', 'aria-label': 'Run files', hidden: true });
  /** One figure per picture name, kept across redraws: a new version swaps its picture, nothing around it moves. */
  const figures = new Map<string, { node: HTMLElement; img: HTMLImageElement; caption: HTMLElement; key: string }>();
  let pagesKey = '';
  const pages = it('run-downloads');
  const captionOf = (f: RunFileView): (Node | string)[] =>
    present(code(f.name), f.stage ? ` · published at stage ${f.stage}` : null, ' · ', link(`event ${f.seq}`, runPath(id, f.seq), 'quiet-link'));
  const paintFiles = () => {
    const people = ctx.state.people;
    const files = d.files ?? [];
    const pictures = files.filter((f) => isRunPicture(f.name));
    for (const name of [...figures.keys()]) if (!pictures.some((f) => f.name === name)) figures.delete(name);
    for (const f of pictures) {
      const key = JSON.stringify([f.seq, f.stage, d.subject, people.map((p) => [p.handle, p.name])]);
      const held = figures.get(f.name);
      if (held && held.key === key) continue;
      const next = runPicture(people, id, f.name, f.seq, d.subject);
      // A run id the file route cannot carry: no picture, and nothing thrown (T7-P).
      if (next === null) {
        figures.delete(f.name);
        continue;
      }
      if (held) {
        // A new version, or a name shown differently: the same figure, its picture and caption replaced in place.
        held.img.setAttribute('src', next.getAttribute('src')!);
        held.img.setAttribute('alt', next.getAttribute('alt')!);
        held.caption.replaceChildren(...captionOf(f));
        held.key = key;
        continue;
      }
      const caption = el('figcaption', { class: 'small muted' }, ...captionOf(f));
      figures.set(f.name, { node: el('figure', { class: 'run-picture' }, next, caption), img: next, caption, key });
    }
    // Only a page whose file route passes safeHref is offered (T7-P): a run id outside the route's pattern gets none.
    const downloads = files.filter((f) => isRunPage(f.name) && safeHref(runFileHref(id, f.name, f.seq)));
    const nextPages = JSON.stringify(downloads.map((f) => [f.name, f.seq]));
    if (nextPages !== pagesKey) {
      pagesKey = nextPages;
      pages.replaceChildren(
        ...downloads.map((f) =>
          it(
            'run-download',
            el('a', { class: 'button', href: runFileHref(id, f.name, f.seq), download: f.name }, icon('file', 15), 'Download the interactive page'),
            txt('micro mono', f.name),
          ),
        ),
      );
    }
    const order = [...figures.values()].map((x) => x.node);
    const shownNow = [...filesPanel.children];
    const wanted = [...order, ...(downloads.length ? [pages] : [])];
    if (wanted.length !== shownNow.length || wanted.some((n, i) => n !== shownNow[i])) filesPanel.replaceChildren(...wanted);
    filesPanel.hidden = wanted.length === 0;
  };

  let steps: HTMLAnchorElement[] = [];
  /** Marks the step the selected event falls in; the strip's nodes stay, so a focused step keeps its focus. */
  const markPath = () => {
    const active = d.path.findLastIndex((p) => selected !== undefined && p.seq <= selected);
    steps.forEach((a, i) => (i === active ? a.setAttribute('aria-current', 'step') : a.removeAttribute('aria-current')));
  };
  const paintPath = () => {
    steps = d.path.map((p) => el('a', { href: runPath(id, p.seq) }, icon(STEP_ICONS[p.kind], 18), p.label, txt('mono', `#${p.seq}`)));
    markPath();
    pathPanel.replaceChildren(
      it('trace-path', steps),
      it(
        'trace-meta',
        it('refusals', d.refused.length > 0 && txt('micro', 'Refused moves'), d.refused.map((r) => link(`${r.tool || 'move'} #${r.seq}`, runPath(id, r.seq), 'warn-link'))),
        btn(`Spec ${short(d.revisions.spec)} · Tree ${short(d.revisions.tree)} · Runtime ${short(d.revisions.runtime)}`, revisions, 'subtle mono', 'link'),
      ),
    );
  };

  // ---- Timeline (Codex's `timeline`): stages in order, 200 rows at a time.
  const list = el('ol', { class: 'events', tabindex: 0, 'aria-label': 'Recorded events' });
  const search = el('input', { type: 'search', 'aria-label': 'Filter events', placeholder: 'Filter by event, stage, worker or #…' });
  const tally = txt('micro');
  const more = btn('', () => {
    limit += TIMELINE_PAGE;
    fill();
  }, 'button timeline-more');
  let limit = TIMELINE_PAGE;
  let shown: Row[] = [];
  let matches: Row[] = [];
  const anchors = new Map<number, HTMLAnchorElement>();
  let lastGroup: Group | null = null;
  const matching = (r: Row) => {
    const q = search.value.toLowerCase().trim();
    return !q || [r.item.kind, r.item.title, r.item.summary, r.item.stage ?? '', r.item.tool ?? '', r.item.component, r.group.label, `#${r.item.seq}`].join(' ').toLowerCase().includes(q);
  };
  const stageHead = (g: Group): HTMLElement =>
    el('h3', { class: 'stagehead' }, g.key === '' ? 'Start' : [`Stage · ${g.label}`, g.label !== g.key && code(g.key)]);
  const rowNode = (r: Row): HTMLLIElement => {
    const { item } = r;
    const a = el(
      'a',
      { href: runPath(id, item.seq), class: item.seq === selected ? 'event selected' : 'event', 'aria-current': item.seq === selected ? 'step' : null },
      txt('mono micro', String(item.seq).padStart(2, '0')),
      // A scripted row names its source as data; what that means is said once, above the list (R-15).
      // Codex's row: the event's name and the tool it names, then its kind and the component that recorded it.
      it(
        '',
        el('strong', { class: REFUSALS.has(item.kind) ? 'warning' : null }, item.tool ? `${item.title} · ${item.tool}` : item.title),
        txt('micro', [item.kind, item.component, item.scripted && 'scripted'].filter(Boolean).join(' · ')),
      ),
      txt('mono micro', time(item.time)),
    );
    anchors.set(item.seq, a);
    const head = r.group !== lastGroup ? stageHead(r.group) : null;
    lastGroup = r.group;
    return el('li', {}, head, a);
  };
  /** Scrolls the timeline, never the page, so the selected row sits a third of the way down when it was out of view (Codex). */
  const reveal = (a: HTMLElement) => {
    const box = list.getBoundingClientRect();
    const at = a.getBoundingClientRect();
    if (at.top >= box.top && at.bottom <= box.bottom) return;
    list.scrollTop += at.top - box.top - list.clientHeight / 3;
  };
  const paintMore = () => {
    const left = matches.length - shown.length;
    more.hidden = left <= 0;
    more.textContent = `Show ${Math.min(TIMELINE_PAGE, left)} more`;
    tally.textContent = `${matches.length === rows.length ? count(rows.length) : `${count(matches.length)} of ${count(rows.length)}`} events · UTC`;
  };
  const fill = () => {
    matches = rows.filter(matching);
    shown = matches.slice(0, limit);
    anchors.clear();
    lastGroup = null;
    list.replaceChildren(...shown.map(rowNode));
    if (!matches.length) list.append(el('li', { class: 'empty' }, 'No matching events. Clear the filter to see the full trace.'));
    paintMore();
  };
  search.addEventListener('input', () => {
    limit = TIMELINE_PAGE;
    fill();
  });
  // Said once above the rows (R-15), from the first scripted row on: on open, or when one arrives live.
  const scriptNote = el('p', { class: 'table-note' }, 'Rows marked scripted come from scripted workers · ', scriptLabel());
  const paintNote = () => {
    scriptNote.hidden = !rows.some((r) => r.item.scripted);
  };
  paintNote();
  const timeline = el(
    'section',
    { class: 'panel timeline', 'aria-label': 'Event timeline' },
    it('panelhead', el('h2', {}, 'Event timeline'), tally),
    it('trace-filter', search),
    scriptNote,
    list,
    it('timeline-foot', more),
  );

  // ---- Inspector (Codex's `teaching`)
  const heading = el('h2', {});
  const previous = btn('Previous', () => step(-1), 'button');
  const next = btn('Next', () => step(1), 'button', 'arrow');
  const inset = it('inset');
  const inspector = el('section', { class: 'teaching', tabindex: -1 }, it('panelhead', heading, it('pager', previous, next)), inset);
  const teachings = new Map<number, Promise<{ event: RunEvent; teaching: Teaching }>>();
  const teach = (seq: number) => {
    let read = teachings.get(seq);
    if (!read) {
      read = ctx.api.get<{ event: RunEvent; teaching: Teaching }>(`/api/runs/${enc(id)}/events/${seq}/teaching`);
      teachings.set(seq, read);
      read.catch(() => teachings.delete(seq));
    }
    return read;
  };
  const paintPager = () => {
    const at = rows.findIndex((r) => r.item.seq === selected);
    previous.disabled = at <= 0;
    next.disabled = at < 0 || at >= rows.length - 1;
  };
  let showing: number | undefined;
  /** What the inspector of `seq` is drawn from in the detail: when it is unchanged, a re-read leaves the inspector alone. */
  const inspectorKey = (seq: number | undefined): string => {
    const row = rows.find((r) => r.item.seq === seq);
    if (seq === undefined || !row) return `none:${seq}`;
    const chain = row.item.call ? rows.filter((r) => r.item.call === row.item.call).map((r) => r.item) : [];
    const seqs = new Set(chain.map((c) => c.seq).concat(seq));
    const s = d.summary;
    return JSON.stringify([seq, row.item, chain, d.darkNotice, d.gates.map((g) => [g.stage, g.gate, g.prompt]), d.tools.filter((c) => seqs.has(c.seq)), s.id, s.tree, s.historical]);
  };
  let drawnKey: string | null = null;
  /** The open sections and the focused control of the inspector, so a redraw of the same event puts them back. */
  const remember = () => {
    const open = [...inset.querySelectorAll('details')].filter((x) => x.open).map((x) => x.querySelector(':scope > summary')?.textContent ?? '');
    const active = document.activeElement;
    let focus: { tag: string; text: string; nth: number } | null = null;
    if (active instanceof HTMLElement && inset.contains(active)) {
      const same = [...inset.querySelectorAll<HTMLElement>(active.tagName)].filter((x) => x.textContent === active.textContent);
      focus = { tag: active.tagName, text: active.textContent ?? '', nth: same.indexOf(active) };
    }
    return { open, focus };
  };
  const restore = (kept: ReturnType<typeof remember>) => {
    for (const x of inset.querySelectorAll('details')) {
      if (x.open || !kept.open.includes(x.querySelector(':scope > summary')?.textContent ?? '')) continue;
      x.open = true;
      // The envelope fills itself on toggle; browsers fire it later, so it is fired now (filling twice is a no-op).
      x.dispatchEvent(new Event('toggle'));
    }
    if (!kept.focus) return;
    const { tag, text, nth } = kept.focus;
    const same = [...inset.querySelectorAll<HTMLElement>(tag)].filter((x) => x.textContent === text);
    (same[nth] ?? same[0] ?? inspector).focus();
  };
  const inspect = () => {
    const seq = selected;
    // The same event drawn again (its data changed): the old body stays until the new one is ready, then the open
    // sections and the focus come back. Another event starts afresh.
    const again = seq !== undefined && seq === showing && inset.dataset.seq === String(seq);
    const kept = again ? remember() : null;
    showing = seq;
    drawnKey = inspectorKey(seq);
    paintPager();
    inspector.setAttribute('aria-label', seq === undefined ? 'Inside event' : `Inside event ${seq}`);
    heading.textContent = seq === undefined ? 'No event selected' : `Inside event ${seq}`;
    const row = rows.find((r) => r.item.seq === seq);
    if (seq === undefined || !row) {
      delete inset.dataset.seq;
      inset.replaceChildren(el('p', {}, seq === undefined ? 'This run has no recorded event yet.' : 'This sequence has no recorded event.'));
      return;
    }
    if (!again) {
      delete inset.dataset.seq;
      inset.replaceChildren(loading('Reading the event…'));
    }
    teach(seq).then(
      ({ event, teaching }) => {
        if (showing !== seq || !scope.alive()) return;
        inset.replaceChildren(...inspectorBody(ctx, d, rows, row.item, event, teaching));
        inset.dataset.seq = String(seq);
        if (kept) restore(kept);
      },
      (e: unknown) => {
        if (showing !== seq || !scope.alive()) return;
        delete inset.dataset.seq;
        inset.replaceChildren(errorState(messageOf(e), inspect));
      },
    );
  };

  // ---- Selection: one event at a time, in the URL; the timeline, path strip and inspector follow it.
  const select = (seq: number, push: boolean) => {
    const focusRow = document.activeElement instanceof HTMLAnchorElement && list.contains(document.activeElement);
    anchors.get(selected ?? -1)?.classList.remove('selected');
    anchors.get(selected ?? -1)?.removeAttribute('aria-current');
    selected = seq;
    const at = matches.findIndex((r) => r.item.seq === seq);
    if (at >= shown.length) {
      limit = Math.ceil((at + 1) / TIMELINE_PAGE) * TIMELINE_PAGE;
      fill();
    }
    const a = anchors.get(seq);
    a?.classList.add('selected');
    a?.setAttribute('aria-current', 'step');
    if (a) reveal(a);
    if (focusRow) a?.focus();
    if (push && location.pathname !== runPath(id, seq)) history.pushState(null, '', runPath(id, seq));
    markPath();
    inspect();
  };
  function step(by: number): void {
    const at = rows.findIndex((r) => r.item.seq === selected);
    const to = rows[at + by];
    if (at >= 0 && to) select(to.item.seq, true);
  }
  list.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    step(e.key === 'ArrowLeft' ? -1 : 1);
  });

  const node = it(
    'run-view',
    head,
    notices,
    pathPanel,
    filesPanel,
    it('detail-grid trace-grid', timeline, inspector),
  );
  // A link to another event of this run selects it in place; the shell's router would build the page again.
  node.addEventListener('click', (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.('a[href]');
    if (!(a instanceof HTMLAnchorElement)) return;
    const [pathname, search] = (a.getAttribute('href') ?? '').split('?');
    const to = parse(pathname ?? '', search ?? '');
    if (to.path !== '/runs/:id/:seq' || to.params.id !== id) return;
    e.preventDefault();
    select(Number(to.params.seq), true);
  });

  paintHead();
  paintPath();
  paintFiles();
  fill();
  if (selected !== undefined) {
    const at = matches.findIndex((r) => r.item.seq === selected);
    if (at >= shown.length) {
      limit = Math.ceil((at + 1) / TIMELINE_PAGE) * TIMELINE_PAGE;
      fill();
    }
  }
  inspect();
  // Names come with the people the server sends: the picture's alt text follows them, in place.
  scope.hold(ctx.state.on('people', () => scope.alive() && paintFiles()));
  // Once the page is laid out, the selected row is brought into the timeline's view.
  requestAnimationFrame(() => {
    const a = selected === undefined ? undefined : anchors.get(selected);
    if (a && scope.alive()) reveal(a);
  });

  return {
    node,
    update(next: RunDetail) {
      // A focused timeline row is focused again once the rows are drawn from the new detail.
      const active = document.activeElement;
      const focusedSeq = active instanceof HTMLAnchorElement && list.contains(active) ? [...anchors].find(([, a]) => a === active)?.[0] : undefined;
      d = structuredClone(next);
      index();
      paintHead();
      paintPath();
      paintFiles();
      paintNote();
      fill();
      if (focusedSeq !== undefined) anchors.get(focusedSeq)?.focus();
      if (!rows.some((r) => r.item.seq === selected)) selected = initial ?? defaultSeq();
      // The inspector is drawn again only when what it shows changed (a gate answered, a card re-read): a re-read
      // that leaves the event alone keeps its node, its open sections and its focus.
      if (selected !== showing || inspectorKey(selected) !== drawnKey) inspect();
      else paintPager();
    },
    append(e: LiveEvent, item: TimelineItem) {
      if (rows.some((r) => r.item.seq === item.seq)) return;
      // The read model's grouping: an event joins its own stage (a refusal never does), else its call's, else the last.
      const refusal = REFUSALS.has(item.kind) || (item.kind === 'gate.answered' && e.payload.accepted === false);
      const byCall = item.call ? rows.find((r) => r.item.call === item.call && r.item.stage !== null && !REFUSALS.has(r.item.kind))?.item.stage : undefined;
      const last = d.stages.at(-1);
      const key = (refusal ? null : item.stage) ?? byCall ?? last?.key ?? '';
      let group = last;
      if (!group || group.key !== key) {
        const label = d.stages.find((g) => g.key === key)?.label ?? (key === '' ? 'Start' : key);
        group = { key, label, items: [] };
        d.stages.push(group);
        if (key !== '') d.path.push({ kind: 'stage', key, label, seq: item.seq });
      }
      group.items.push(item);
      const p = e.payload;
      if (item.kind === 'entry.received') d.path.push({ kind: 'request', key: 'request', label: 'Request', seq: item.seq });
      if (item.kind === 'gate.opened') d.path.push({ kind: 'gate', key: text(p.gate) ?? '', label: text(p.gate) ?? '', seq: item.seq });
      if (item.kind === 'gate.answered' && !refusal) {
        // pathOf's answer step, from the same label rule.
        const said = answerStep(p.answer);
        if (said) d.path.push({ kind: 'answer', key: text(p.gate) ?? '', label: said, seq: item.seq });
      }
      if (item.kind === 'run.completed') d.path.push({ kind: 'end', key: 'end', label: 'Complete', seq: item.seq });
      if (item.kind === 'run.stopped') d.path.push({ kind: 'end', key: 'stopped', label: 'Stopped', seq: item.seq });
      if (item.kind === 'move.rejected' || item.kind === 'spawn.refused') d.refused.push({ seq: item.seq, tool: text(p.tool) ?? '', rule: text(p.rule) ?? '', message: text(p.message) ?? '' });
      const published = item.kind === 'file.published' ? text(p.name) : undefined;
      if (published !== undefined && (isRunPicture(published) || isRunPage(published))) {
        // runFiles's rule: the newest version of a name wins, in the place the name first took.
        const file: RunFileView = {
          name: published, contentType: published.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8', bytes: 0,
          sha256: text(p.sha256) ?? null, stage: text(p.stage) ?? item.stage, seq: item.seq,
        };
        const files = d.files ?? (d.files = []);
        const at = files.findIndex((f) => f.name === published);
        if (at < 0) files.push(file);
        else if (files[at]!.seq < item.seq) files[at] = file;
        paintFiles();
      }
      d.summary = { ...d.summary, events: d.summary.events + 1, updatedAt: item.time };
      const row: Row = { item, group };
      rows.push(row);
      // Appended in place when every earlier match is on the page; else the "Show more" count grows.
      if (matching(row)) {
        const all = shown.length === matches.length;
        matches.push(row);
        if (all) {
          list.querySelector(':scope > .empty')?.remove();
          shown.push(row);
          limit = Math.max(limit, shown.length);
          list.append(rowNode(row));
        }
      }
      paintMore();
      paintPath();
      paintPager();
      paintNote();
    },
    summary(s: RunSummary) {
      if (s.status !== d.summary.status || s.openGates !== d.summary.openGates) {
        // A gate opened or closed: its card (prompt, alternatives) comes with the detail.
        void ctx.state.load('run', id).catch((e: unknown) => ctx.announce(messageOf(e)));
        return;
      }
      d.summary = s;
      paintHead();
    },
  };
}

/** Codex's runPage: one run, with the event `seq` (else the open gate's, else the last) in the inspector. */
export function runPage(ctx: AppContext, id: string, seq?: number): HTMLElement {
  const body = it('run-body', loading('Loading the run…'));
  const root = it('run-page', link('All runs', '/runs', 'back-link'), body);
  const scope = scopeOf(root);
  let view: RunView | null = null;
  /** Live events that arrive before the first read is drawn; those the read did not hold are appended after it. */
  let early: { event: LiveEvent; item: TimelineItem }[] = [];
  const read = (): void => {
    ctx.state.load('run', id).then(
      () => {
        if (!scope.alive()) return;
        const d = ctx.state.run;
        if (!d || d.summary.id !== id) return;
        // A later read is drawn by the state listener below.
        if (view) return;
        view = runView(ctx, scope, d, seq);
        body.replaceChildren(view.node);
        for (const x of early) view.append(x.event, x.item);
        early = [];
      },
      (e: unknown) => {
        if (!scope.alive()) return;
        if (view) return ctx.announce(messageOf(e));
        body.replaceChildren(
          errorState(messageOf(e), () => {
            body.replaceChildren(loading('Loading the run…'));
            read();
          }),
        );
      },
    );
  };
  read();
  // A later read of this run (a reconnect's catch-up, a gate that opened) redraws the page around its selection.
  scope.hold(
    ctx.state.on('run', () => {
      const d = ctx.state.run;
      if (scope.alive() && view && d?.summary.id === id) view.update(d);
    }),
  );
  scope.hold(
    ctx.live.subscribe('event', (m) => {
      if (!scope.alive() || m.event.run !== id) return;
      if (view) view.append(m.event, m.item);
      else early.push({ event: m.event, item: m.item });
    }),
  );
  scope.hold(ctx.live.subscribe('run', (m) => scope.alive() && view !== null && m.summary.id === id && view.summary(m.summary)));
  return root;
}
