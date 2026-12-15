// The Room tab, ported from Codex's workspace.js (`room`, `conversation`, `feedItems`, `gateForm`, `decision`,
// `routeCard`, `tour`, `gateEvent`, `gateLine`, `treeGateLink`) and guide.js (`workMenu` as `startWork`, `chooseWork`).
// The main column shows each open gate as a decision card, then the conversation with its composer; the side column
// shows Start work, the newest run's path and the room's members. Nothing here re-renders on a live change: a room
// message appends one node, a run change redraws the cards and the path, a people change repaints the names in place,
// and the composer (its text, caret and attached reference) is never rebuilt.
// @anchor support: the Room tab: decision cards, the conversation and composer, start work, run path and members
import type { AnswerResult, CommandInfo, GateCardView, RoomMessage, RoomReference, RunDetail, RunSummary, walkthrough } from '@glass-factory/surface';
import { RULE_TITLES } from '@glass-factory/surface/browser';
import type { AppContext } from './app.ts';
import { filePath, nodePath, runPath } from './router.ts';
import {
  avatar, btn, code, dialog, discussion, el, errorState, factoryQuote, human, icon, invite, isRunPicture, it, link, loading, modal, modeBadge, pictureAlt,
  referenceInput, NOT_SPEC, referenceUrl, runPicture, scopeOf, scriptLabel, time, title, txt, who,
} from './ui.ts';
import type { IconName, Scope } from './ui.ts';

type Walk = ReturnType<typeof walkthrough>;

export const ROOM_EMPTY = 'No messages yet. Type / to start an automation.';
/** The core's ROOM_REFUSALS.reason: the app checks it first, so a blank reason is never sent. */
export const REASON_REQUIRED = 'Give a reason for your answer.';
export const ANSWER_CHOICE = 'Choose an answer.';
/** The core's ROOM_REFUSALS.answer and ANSWER_MAX, for a gate that asks for a written answer. */
export const ANSWER_WRITE = 'Write an answer.';
export const ANSWER_MAX = 500;
/** The core's REASON_MAX: the longest reason the room takes. */
export const REASON_MAX = 500;
export const ANSWER_PUBLIC = 'Everyone in this room can read your answer and reason.';
export { NOT_SPEC } from './ui.ts';
/** Role labels for the authors that are not people (the core stores no name for them). */
export const FOREMAN = 'Foreman';
export const FACTORY = 'Factory';
/** The rule the tour's last step opens: the curated title table (checked against the graphs, R-10) must hold it. */
const PAUSE_RULE = 'S-079';
const DRAFT_BUSY = 'Finish or clear your room draft before starting another request.';
const REFERENCE_ON_COMMAND = 'Remove the attached reference to start a factory command.';
const CONTEXT_NOTE = 'The request and recent room messages go with the run as context. Member names become private handles.';

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The nodes given, without the ones a condition left out (replaceChildren takes no `false`). */
const present = (...xs: (Node | string | false | null | undefined)[]): (Node | string)[] => xs.filter((x): x is Node | string => x !== false && x !== null && x !== undefined);
const newest = (runs: readonly RunSummary[]): RunSummary | undefined =>
  runs.reduce<RunSummary | undefined>((best, r) => (!best || r.startedAt > best.startedAt || (r.startedAt === best.startedAt && r.id > best.id) ? r : best), undefined);
const waitingRuns = (runs: readonly RunSummary[]): RunSummary[] =>
  runs.filter((r) => !r.historical && r.status === 'waiting' && r.openGates > 0).sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
/** The run's tree in the Factory tab's Blueprint view, with the run selected (R-10: the blueprint lives there). */
const blueprintPath = (r: RunSummary): string => `/factory/${encodeURIComponent(r.tree)}/blueprint?run=${encodeURIComponent(r.id)}`;
/** What a run's detail depends on: when this changes, the detail is read again. */
const stampOf = (r: RunSummary): string => `${r.id}|${r.status}|${r.openGates}|${r.updatedAt}|${r.events}`;

/** Run details and tree walkthroughs, each read once per room (a detail again when its run changes). */
function readers(ctx: AppContext) {
  const details = new Map<string, { stamp: string; read: Promise<RunDetail> }>();
  const walks = new Map<string, Promise<Walk | null>>();
  return {
    detail(r: RunSummary): Promise<RunDetail> {
      const held = details.get(r.id);
      if (held && held.stamp === stampOf(r)) return held.read;
      const read = ctx.api.get<RunDetail>(`/api/runs/${encodeURIComponent(r.id)}`);
      details.set(r.id, { stamp: stampOf(r), read });
      read.catch(() => details.delete(r.id));
      return read;
    },
    walk(tree: string): Promise<Walk | null> {
      let read = walks.get(tree);
      if (!read) walks.set(tree, (read = ctx.api.get<Walk>(`/api/factory/${encodeURIComponent(tree)}/walkthrough`).catch(() => null)));
      return read;
    },
  };
}
type Readers = ReturnType<typeof readers>;

/** The declared stage of a gate in a tree's walkthrough, for the automation the run started. */
function stageOf(walk: Walk | null, r: RunSummary, stage: string) {
  const entry = walk?.find((w) => w.trigger.automation === r.automation) ?? walk?.[0];
  return entry?.stages.find((s) => s.key === stage);
}
/** The line of a gate in `factory.yaml` (Codex's gateLine). */
const gateLine = (walk: Walk | null, r: RunSummary, g: GateCardView): number | null =>
  stageOf(walk, r, g.stage)?.gates.find((x) => x.name === g.gate)?.line ?? null;
/** The gate's line in the Factory tab's source view (Codex's treeGateLink). */
const treeGateLink = (r: RunSummary, line: number): HTMLAnchorElement => link(`factory.yaml · line ${line}`, filePath(r.tree, 'factory.yaml', line), 'quiet-link');
/** The seq of the event that opened the gate (Codex's gateEvent): the latest gate step of the run's path with its name. */
const gateEvent = (d: RunDetail, g: GateCardView): number | undefined => d.path.findLast((p) => p.kind === 'gate' && p.key === g.gate)?.seq;

// ---------------------------------------------------------------------------------------------------------------
// Decision cards and the gate form

function gateForm(ctx: AppContext, r: RunSummary, d: RunDetail, g: GateCardView, reads: Readers, onAnswered: (note: string) => void): void {
  const seq = gateEvent(d, g);
  const opened = seq === undefined ? undefined : d.stages.flatMap((s) => s.items).find((i) => i.seq === seq);
  const routes = el('ol', {}, el('li', { class: 'muted' }, 'Reading the declared routes…'));
  void reads.walk(r.tree).then((walk) => {
    const to = stageOf(walk, r, g.stage)?.to ?? [];
    routes.replaceChildren(...(to.length ? to.map((edge) => el('li', {}, edge.when ?? 'always', ' → ', code(edge.to))) : [el('li', {}, 'The loaded tree declares no route from this stage.')]));
  });
  const body = it(
    'dialogbody',
    txt('micro', `${r.id} · ${g.stage} / ${g.gate}`),
    el('h3', {}, human(ctx.state.people, r.request) || r.id),
    factoryQuote(g.prompt),
    r.scripted && txt('small muted', `This run uses scripted workers: ${NOT_SPEC}.`),
    el('details', {}, el('summary', {}, 'Declared routes in order'), routes),
    seq !== undefined &&
      el(
        'details',
        { class: 'gate-evidence' },
        el('summary', {}, 'Evidence for this decision'),
        el('p', {}, human(ctx.state.people, opened?.summary ?? 'The stage paused for a human decision.')),
        link(`Open event ${seq}`, runPath(r.id, seq), 'text-link', 'runs'),
      ),
  );
  // Fewer than two alternatives: the carrier takes any non-empty answer, so the form asks for one in words.
  const written = g.alternatives.length < 2;
  const choices = written ? [] : g.alternatives.map((v) => el('input', { type: 'radio', name: 'answer', value: v }));
  const asked = written && g.outputs ? el('p', { id: 'gate-answer-asked', class: 'muted small' }, `Asked for: ${g.outputs}`) : null;
  const typed = written
    ? el('input', { type: 'text', id: 'gate-answer', name: 'answer', required: true, maxlength: ANSWER_MAX, autocomplete: 'off', 'aria-describedby': asked ? asked.id : null })
    : null;
  const reason = el('textarea', { rows: 3, maxlength: REASON_MAX, id: 'gate-reason', name: 'reason', placeholder: 'What led you to this decision?' });
  const error = el('p', { id: 'gate-error', class: 'form-error', role: 'alert' });
  const submit = el('button', { type: 'submit', class: 'button primary' }, 'Record answer', icon('arrow', 16));
  const fail = (text: string, field?: HTMLElement) => {
    error.textContent = text;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-describedby', error.id);
      field.focus();
    }
  };
  let busy = false;
  const form = el(
    'form',
    {
      class: 'decision-form',
      novalidate: true,
      onsubmit: async (e: SubmitEvent) => {
        e.preventDefault();
        if (busy) return;
        const answer = typed ? typed.value.trim() : choices.find((c) => c.checked)?.value;
        if (!answer) return typed ? fail(ANSWER_WRITE, typed) : fail(ANSWER_CHOICE, choices[0]);
        if (!reason.value.trim()) return fail(REASON_REQUIRED, reason);
        busy = true;
        submit.disabled = true;
        const path = `/api/runs/${encodeURIComponent(r.id)}/gates/${encodeURIComponent(g.stage)}/${encodeURIComponent(g.gate)}`;
        try {
          const result = await ctx.api.post<AnswerResult>(path, { answer, reason: reason.value, openedAt: g.openedAt ?? '' });
          // The dialog closes before the card changes: the button that opened it goes away with the card's actions,
          // and onAnswered then puts focus somewhere that stays (the open decisions).
          if (result.ok) {
            dialog().close();
            onAnswered('Your answer is recorded and shared with the room.');
            ctx.announce('Answer recorded and shared with the room.');
          } else if (result.reason === 'already-answered') {
            // F21: someone else answered first. That is news, not an error.
            const note = `Already answered by ${who(ctx.state.people, result.by)} at ${time(result.at)}.`;
            dialog().close();
            onAnswered(note);
            ctx.announce(note);
          } else {
            // The server sends refused and not-open with 409, so api.ts throws them; a 200 refusal would land here.
            fail(result.message);
          }
        } catch (err) {
          fail(messageOf(err));
        } finally {
          busy = false;
          submit.disabled = false;
        }
      },
    },
    typed
      ? [el('label', { for: 'gate-answer' }, 'Your answer'), typed, asked]
      : el('fieldset', {}, el('legend', {}, 'Your answer'), it('choices', choices.map((c) => el('label', { class: 'choice' }, c, c.value)))),
    el('label', { for: 'gate-reason' }, 'Reason'),
    reason,
    txt('muted small', ANSWER_PUBLIC),
    error,
    submit,
  );
  for (const field of [reason, ...choices, ...(typed ? [typed] : [])])
    field.addEventListener('input', () => {
      field.removeAttribute('aria-invalid');
      if (error.textContent) error.textContent = '';
    });
  body.append(form);
  modal('Review decision', body);
}

/** The decision form for an open gate, opened from another tab (the run page): the same form the decision card opens. */
export function reviewDecision(ctx: AppContext, r: RunSummary, d: RunDetail, g: GateCardView, onAnswered: (note: string) => void): void {
  gateForm(ctx, r, d, g, readers(ctx), onAnswered);
}

/** A decision card's identity across redraws: its run, its gate and the opening it answers. */
const cardKey = (r: RunSummary, g: GateCardView): string => `${r.id}|${g.stage}|${g.gate}|${g.openedAt ?? ''}`;

/**
 * One open gate as Codex's decision card: the request, who asked, `stage / gate`, the prompt with its line, and actions.
 * The dialog reports an answer through `onAnswer` by the card's key, so the note lands on whichever card is drawn for
 * that gate then (the list may have been redrawn under the dialog); `mark` shows it.
 */
function decision(ctx: AppContext, r: RunSummary, d: RunDetail, g: GateCardView, reads: Readers, onAnswer: (key: string, note: string) => void, labelEach: boolean): { card: HTMLElement; paint: () => void; mark: (note: string) => void } {
  const headingId = `decision-${r.id}-${g.stage}-${g.gate}`.replace(/[^\w-]/g, '-');
  const line = txt('gate-line');
  void reads.walk(r.tree).then((walk) => {
    const n = gateLine(walk, r, g);
    if (n !== null) line.replaceChildren(treeGateLink(r, n));
  });
  const seq = gateEvent(d, g);
  const actions = it(
    'decision-actions',
    btn('Review decision', () => gateForm(ctx, r, d, g, reads, (note) => onAnswer(cardKey(r, g), note)), 'button primary', 'gate'),
    link('Inspect run', runPath(r.id, seq), 'button', 'runs'),
  );
  const heading = el('h2', {});
  const asked = txt('');
  const paint = () => {
    heading.textContent = human(ctx.state.people, r.request) || r.id;
    asked.textContent = `Requested by ${r.requester ? who(ctx.state.people, r.requester) : 'an unknown member'}`;
  };
  paint();
  const card = el(
    'article',
    { class: 'decision', 'aria-labelledby': headingId },
    it('decision-label', txt('icon-tile', icon('gate', 21)), el('span', { id: headingId }, 'Needs a decision'), txt('small muted', 'Human gate')),
    heading,
    it('request-meta', asked, txt('dot-sep', '·'), txt('mono', `${g.stage} / ${g.gate}`), labelEach && r.scripted && [txt('dot-sep', '·'), scriptLabel()]),
    factoryQuote(g.prompt, line),
    actions,
  );
  const mark = (note: string): void => {
    card.classList.add('answered');
    actions.replaceChildren(el('p', { class: 'answered-note' }, txt('inline-icon', icon('check', 15)), note), link('Inspect run', runPath(r.id, seq), 'button', 'runs'));
  };
  return { card, paint, mark };
}

/**
 * The open gates, newest run first: the first card in full, the others under "N more waiting for review". The section
 * itself stays when its cards are redrawn, so it takes focus after an answer. `fail` shows the runs read's refusal.
 */
function openGates(ctx: AppContext, scope: Scope, reads: Readers, focusComposer: (text: string) => void): { node: HTMLElement; fail(message: string, retry: () => void): void; wait(): void } {
  const box = el('section', { class: 'room-gates', 'aria-label': 'Open decisions', tabindex: -1 }, loading('Loading decisions…'));
  let shown: string | null = null;
  let generation = 0;
  let painters: (() => void)[] = [];
  // Answer notes by card key, kept while their card is drawn: a redraw under the dialog, or after it, keeps the note.
  const notes = new Map<string, string>();
  let marks = new Map<string, (note: string) => void>();
  const onAnswer = (key: string, note: string) => {
    notes.set(key, note);
    marks.get(key)?.(note);
    box.focus();
  };
  const clear = (runs: readonly RunSummary[]) =>
    it(
      'clear-state',
      icon('check'),
      it(
        '',
        el('h2', {}, runs.some((r) => r.historical && r.status === 'waiting') ? 'Older decisions need their original tree revision' : runs.length ? 'All decisions are recorded' : 'No decisions yet'),
        el('p', {}, 'Start an automation from the room. When a gate on its route opens, the decision waits here.'),
        btn('Start work', () => focusComposer('/'), 'button primary', 'terminal'),
      ),
    );
  const again = () => {
    shown = null;
    show();
  };
  const show = () => {
    const runs = ctx.state.runs?.runs;
    if (!runs) return;
    const waiting = waitingRuns(runs);
    const key = `${runs.length}:${waiting.map(stampOf).join(',')}`;
    if (key === shown) return;
    shown = key;
    const mine = ++generation;
    if (!waiting.length) {
      painters = [];
      marks = new Map();
      notes.clear();
      box.replaceChildren(clear(runs));
      return;
    }
    void Promise.all(waiting.map((r) => reads.detail(r).then((d) => ({ r, d }), (e: unknown) => ({ r, error: messageOf(e) })))).then((read) => {
      if (mine !== generation || !scope.alive()) return;
      const cards: HTMLElement[] = [];
      painters = [];
      marks = new Map();
      // "not spec semantics" is said once for the region when every card's run is scripted; with a mix, each
      // scripted card carries it (R-15).
      const scripted = read.filter((x) => x.r.scripted).length;
      const labelEach = scripted > 0 && scripted < read.length;
      for (const x of read) {
        if ('error' in x) {
          cards.push(it('decision', el('p', { class: 'form-error' }, `Run ${x.r.id} could not be read: ${x.error}`), btn('Try again', again)));
          continue;
        }
        for (const g of x.d.gates.filter((g) => g.status === 'open')) {
          const made = decision(ctx, x.r, x.d, g, reads, onAnswer, labelEach);
          const key = cardKey(x.r, g);
          marks.set(key, made.mark);
          const note = notes.get(key);
          if (note !== undefined) made.mark(note);
          cards.push(made.card);
          painters.push(made.paint);
        }
      }
      // A note whose card is gone goes with it.
      for (const key of [...notes.keys()]) if (!marks.has(key)) notes.delete(key);
      if (!cards.length) return void box.replaceChildren(clear(runs));
      const [first, ...more] = cards;
      const note = scripted > 0 && !labelEach && el('p', { class: 'small muted decisions-note' }, 'Scripted runs · ', NOT_SPEC);
      box.replaceChildren(...present(note, first, more.length > 0 && el('details', { class: 'more-reviews' }, el('summary', {}, `${more.length} more waiting for review`), more)));
    });
  };
  show();
  scope.hold(ctx.state.on('runs', () => scope.alive() && show()));
  // Names on the cards follow the people the server sends, painted in place: a card someone just answered keeps its state.
  scope.hold(ctx.state.on('people', () => scope.alive() && painters.forEach((paint) => paint())));
  return {
    node: box,
    fail(message, retry) {
      if (!ctx.state.runs) box.replaceChildren(errorState(message, retry));
    },
    wait() {
      if (!ctx.state.runs) box.replaceChildren(loading('Loading decisions…'));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The conversation

const authorName = (ctx: AppContext, m: RoomMessage): string =>
  m.author.kind === 'person' ? who(ctx.state.people, m.author.personId) : m.author.kind === 'foreman' ? FOREMAN : FACTORY;

interface Composer {
  node: HTMLFormElement;
  input: HTMLTextAreaElement;
  /** Codex's chooseWork: puts `/name ` in the composer and focuses it, unless a draft is in the way. */
  choose(c: CommandInfo): void;
  /** Puts `text` in an empty composer and focuses it. */
  start(text: string): void;
}

function composer(ctx: AppContext, scope: Scope, commands: () => readonly CommandInfo[]): Composer {
  const input = el('textarea', {
    id: 'composer',
    rows: 2,
    maxlength: 2000,
    placeholder: 'Message your team, or type / for a factory command…',
    'aria-label': 'Message to the shared room',
    'aria-autocomplete': 'list',
    'aria-controls': 'command-options',
  });
  input.value = discussion.text;
  const attached = it('attached');
  const showReference = () => {
    const ref = discussion.reference;
    attached.replaceChildren(
      ...(ref
        ? [
            link(ref.label, referenceUrl(ref), 'reference-chip', 'link'),
            btn('Remove', () => {
              discussion.reference = null;
              showReference();
              input.focus();
            }, 'subtle'),
          ]
        : []),
    );
  };
  showReference();

  // The command picker: a listbox the textarea drives with the arrow keys and Enter (aria-activedescendant).
  const list = el('ul', { id: 'command-options', class: 'command-options', role: 'listbox', 'aria-label': 'Commands', hidden: true });
  const note = txt('small muted command-note');
  const hint = it('command-hint', list, note);
  let options: readonly CommandInfo[] = [];
  let active = -1;
  // The textarea stays a textbox (no combobox role: it is multi-line); it names the listbox it drives with
  // aria-controls, and its active option with aria-activedescendant only while the list is open.
  const mark = () => {
    [...list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    if (!list.hidden && active >= 0 && active < options.length) input.setAttribute('aria-activedescendant', `command-option-${active}`);
    else input.removeAttribute('aria-activedescendant');
  };
  const update = () => {
    const v = input.value;
    const typing = /^\/[a-z0-9-]*$/i.test(v);
    options = typing ? commands().filter((c) => c.command.startsWith(v.slice(1).toLowerCase())) : [];
    active = -1;
    list.replaceChildren(
      ...options.map((c, i) =>
        el(
          'li',
          {
            id: `command-option-${i}`,
            role: 'option',
            class: 'suggestion',
            'aria-selected': 'false',
            // The textarea keeps focus: a pointer press must not blur it before the click chooses.
            onmousedown: (e: MouseEvent) => e.preventDefault(),
            onclick: () => choose(c),
          },
          icon('terminal', 15),
          code(`/${c.command}`),
          txt('suggestion-name', c.displayName),
          modeBadge(c.mode),
        ),
      ),
    );
    list.hidden = options.length === 0;
    const named = /^\/([a-z][a-z0-9-]*)\s/i.exec(v)?.[1]?.toLowerCase();
    note.textContent = named && commands().some((c) => c.command === named) ? CONTEXT_NOTE : '';
    hint.hidden = list.hidden && !note.textContent;
    mark();
  };
  const setDraft = (text: string) => {
    input.value = text;
    discussion.text = text;
    update();
    input.focus();
    input.setSelectionRange(text.length, text.length);
  };
  function choose(c: CommandInfo): void {
    const draft = input.value.trim();
    if (discussion.reference || (draft && !/^\/[a-z0-9-]*$/i.test(draft))) {
      ctx.announce(DRAFT_BUSY);
      input.focus();
      return;
    }
    setDraft(`/${c.command} `);
  }
  input.addEventListener('input', () => {
    discussion.text = input.value;
    update();
  });
  input.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
      return;
    }
    if (!options.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = e.key === 'ArrowDown' ? (active + 1) % options.length : (active - 1 + options.length) % options.length;
      mark();
    } else if (e.key === 'Enter' && !e.shiftKey && active >= 0) {
      e.preventDefault();
      choose(options[active]!);
    } else if (e.key === 'Escape') {
      options = [];
      active = -1;
      list.replaceChildren();
      list.hidden = true;
      hint.hidden = !note.textContent;
      mark();
    }
  });

  const send = el('button', { class: 'button primary', type: 'submit' }, 'Send', icon('send', 15));
  const form = el(
    'form',
    {
      class: 'composer',
      onsubmit: async (e: SubmitEvent) => {
        e.preventDefault();
        const text = input.value;
        if (!text.trim()) return void input.focus();
        const isCommand = text.trim().startsWith('/');
        const ref = discussion.reference;
        if (ref && isCommand) return void ctx.announce(REFERENCE_ON_COMMAND);
        send.disabled = true;
        try {
          const out = await ctx.api.post<RoomMessage[]>('/api/room', ref ? { text, reference: referenceInput(ref) } : { text });
          // The messages the server stored join the feed now; their live copies, by seq, are not added twice.
          for (const m of Array.isArray(out) ? out : []) ctx.state.apply({ type: 'room', message: m });
          if (input.value === text) setDraft('');
          if (discussion.reference === ref) {
            discussion.reference = null;
            showReference();
          }
          if (!isCommand) ctx.announce('Message shared with the room.');
        } catch (err) {
          ctx.announce(messageOf(err));
        } finally {
          send.disabled = false;
        }
      },
    },
    attached,
    input,
    hint,
    it('composer-actions', btn('Commands', () => (input.value ? input.focus() : setDraft('/')), 'subtle', 'terminal'), send),
  );
  update();
  // The command list follows /api/commands while the room is shown.
  scope.hold(ctx.state.on('commands', () => scope.alive() && document.activeElement === input && update()));
  return {
    node: form,
    input,
    choose,
    start(text: string) {
      if (!input.value) setDraft(text);
      else input.focus();
    },
  };
}

function conversation(ctx: AppContext, scope: Scope, write: Composer): HTMLElement {
  const all = el('div', { class: 'feed', role: 'region', 'aria-label': 'Room messages', tabindex: 0 }, loading('Loading messages…'));
  const decisions = el('div', { class: 'feed', role: 'region', 'aria-label': 'Decisions', tabindex: 0, hidden: true });
  const shown = new Map<number, HTMLElement>();
  /** Per run, the slots that say "not spec semantics" once the run is known to be scripted. */
  const scripted = new Map<string, HTMLElement[]>();
  /** References whose build is compared with this server's once /api/architecture is read. */
  const builds: { ref: RoomReference; slot: HTMLElement }[] = [];
  let ready = false;

  /** Said once, under the heading, when every run the messages name is scripted (R-15). */
  const scriptNote = el('p', { class: 'small muted conversation-note', hidden: true });
  /** True when the messages name both scripted and other runs: then each scripted one carries the label itself. */
  let mixed = false;
  const fillScripted = () => {
    const named = (ctx.state.runs?.runs ?? []).filter((r) => scripted.has(r.id) || r.answers.length > 0);
    const count = named.filter((r) => r.scripted).length;
    mixed = count > 0 && count < named.length;
    scriptNote.hidden = count === 0 || mixed;
    scriptNote.replaceChildren(...(scriptNote.hidden ? [] : ['Runs started here use scripted workers · ', NOT_SPEC]));
    for (const r of ctx.state.runs?.runs ?? []) for (const slot of scripted.get(r.id) ?? []) slot.replaceChildren(mixed && r.scripted ? scriptLabel() : '');
  };
  const fillBuilds = () => {
    const commits = (ctx.state.architecture as { commits?: { runtime?: string; spec?: string } } | null)?.commits;
    if (!commits) return;
    for (const { ref, slot } of builds) {
      // The commit that differs: the runtime's, else the spec pin's.
      const differs = ref.build.runtimeCommit !== commits.runtime ? ref.build.runtimeCommit : ref.build.specCommit !== commits.spec ? ref.build.specCommit : null;
      slot.textContent = differs ? `earlier build ${differs.slice(0, 7)}` : '';
    }
  };
  let buildRead = false;
  const referenceChip = (ref: RoomReference): HTMLElement => {
    const slot = txt('small muted reference-build');
    builds.push({ ref, slot });
    if (ctx.state.architecture) fillBuilds();
    else if (!buildRead) {
      buildRead = true;
      void ctx.state.load('architecture').then(fillBuilds, () => undefined);
    }
    return txt('reference', link(ref.label, referenceUrl(ref), 'reference-chip', 'link'), slot);
  };

  /** Each shown message's names, painted again when the people change; the message's node stays the same. */
  const painters: (() => void)[] = [];
  const entry = (m: RoomMessage): HTMLElement => {
    let slot: HTMLElement | null = null;
    if (m.run) {
      slot = txt('script-slot');
      scripted.set(m.run, [...(scripted.get(m.run) ?? []), slot]);
    }
    const face = txt('');
    const name = el('strong', {});
    const words = el('p', {});
    // A picture the run published (D-31): the foreman's card for one version of it, from the file route.
    const file = m.file && m.run && isRunPicture(m.file.name) && Number.isSafeInteger(m.file.seq) && m.file.seq > 0 ? { ...m.file, run: m.run } : null;
    const picture = file ? runPicture(ctx.state.people, file.run, file.name, file.seq, String(file.label ?? ''), 'room-picture-img') : null;
    const paint = () => {
      const author = authorName(ctx, m);
      const people = ctx.state.people;
      face.replaceChildren(avatar(author));
      name.textContent = author;
      words.replaceChildren(...(m.command ? [code(`/${m.command.name}`), m.command.rest ? ` ${human(people, m.command.rest)}` : ''] : [human(people, m.text)]));
      if (file && picture) picture.setAttribute('alt', pictureAlt(people, file.run, String(file.label ?? '')));
    };
    paint();
    painters.push(paint);
    return el(
      'article',
      { class: 'feed-entry', 'data-seq': m.seq },
      face,
      it(
        'feed-copy',
        it('byline', name, txt('micro', `${time(m.time)} UTC`), slot),
        words,
        picture && el('figure', { class: 'room-picture' }, picture),
        m.reference && referenceChip(m.reference),
        m.run && link('View run', runPath(m.run), 'quiet-link'),
      ),
    );
  };

  const fill = () => {
    const messages = ctx.state.room;
    if (!messages) return;
    if (!messages.length) {
      all.replaceChildren(el('p', { class: 'empty' }, ROOM_EMPTY));
      ready = true;
      return;
    }
    if (!shown.size) all.replaceChildren();
    const atEnd = all.scrollTop + all.clientHeight >= all.scrollHeight - 24;
    const me = ctx.state.me?.id;
    for (const m of messages) {
      if (shown.has(m.seq)) continue;
      const node = entry(m);
      // A later seq goes after every shown one; an earlier one (a late read) before the first that follows it.
      const last = all.lastElementChild instanceof HTMLElement ? Number(all.lastElementChild.dataset.seq) : 0;
      const next = m.seq > last ? undefined : [...shown.entries()].filter(([s]) => s > m.seq).sort((a, b) => a[0] - b[0])[0]?.[1];
      all.insertBefore(node, next ?? null);
      shown.set(m.seq, node);
      if (ready && !(m.author.kind === 'person' && m.author.personId === me)) {
        const said = m.command ? `/${m.command.name} ${m.command.rest}`.trim() : m.text;
        const plain = human(ctx.state.people, said);
        ctx.announce(`${authorName(ctx, m)}: ${plain.length > 200 ? `${plain.slice(0, 199)}…` : plain}`);
      }
    }
    fillScripted();
    if (!ready || atEnd) all.scrollTop = all.scrollHeight;
    ready = true;
  };

  const fillDecisions = () => {
    const runs = ctx.state.runs?.runs ?? [];
    const answers = runs.flatMap((r) => r.answers.map((a) => ({ r, a }))).sort((x, y) => (x.a.at < y.a.at ? -1 : x.a.at > y.a.at ? 1 : 0));
    decisions.replaceChildren(
      ...(answers.length
        ? answers.map(({ r, a }) => {
            const name = who(ctx.state.people, a.by);
            return el(
              'article',
              { class: 'feed-entry' },
              avatar(name),
              it(
                'feed-copy',
                it('byline', el('strong', {}, name), txt('micro', `${time(a.at)} UTC`), mixed && r.scripted && scriptLabel()),
                // The decision exactly as it was recorded: the alternative's own word, not a guess at its meaning.
                it('decision-record', txt('inline-icon', icon('check', 14), a.decision), link(human(ctx.state.people, r.request) || r.id, runPath(r.id), 'quiet-link')),
                el('p', {}, human(ctx.state.people, a.reason)),
                txt('micro mono', `${a.stage} / ${a.gate}`),
              ),
            );
          })
        : [el('p', { class: 'empty' }, 'No one has answered a gate yet.')]),
    );
  };

  const tabs = it('seg small-seg');
  const filters: [string, HTMLElement][] = [['All activity', all], ['Decisions', decisions]];
  for (const [name, view] of filters)
    tabs.append(
      btn(name, () => {
        for (const [, v] of filters) v.hidden = v !== view;
        for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.textContent === name));
        if (view === decisions) fillDecisions();
      }, 'segment'),
    );
  for (const b of tabs.children) b.setAttribute('aria-pressed', String(b.textContent === 'All activity'));

  const read = () =>
    ctx.state.load('room').then(
      () => scope.alive() && fill(),
      (e: unknown) => {
        if (scope.alive() && !shown.size) all.replaceChildren(errorState(messageOf(e), () => void read()));
      },
    );
  if (ctx.state.room) fill();
  void read();
  scope.hold(ctx.state.on('room', () => scope.alive() && fill()));
  scope.hold(
    ctx.state.on('runs', () => {
      if (!scope.alive()) return;
      fillScripted();
      if (!decisions.hidden) fillDecisions();
    }),
  );
  scope.hold(ctx.state.on('architecture', () => scope.alive() && fillBuilds()));
  scope.hold(
    ctx.state.on('people', () => {
      if (!scope.alive()) return;
      for (const paint of painters) paint();
      if (!decisions.hidden) fillDecisions();
    }),
  );

  const headingId = 'conversation-title';
  return el(
    'section',
    { class: 'panel discussion', 'aria-labelledby': headingId },
    it('panelhead', el('h2', { id: headingId }, 'Team conversation'), tabs),
    scriptNote,
    write.node,
    all,
    decisions,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The side column

/** Codex's workMenu: one row per room command, with its tree and mode badge. */
function startWork(ctx: AppContext, scope: Scope, write: Composer): HTMLElement {
  const rows = it('work-rows', loading('Loading commands…'));
  const show = () => {
    const list = ctx.state.commands;
    rows.replaceChildren(
      ...(list.length
        ? list.map((c) =>
            it(
              'work-choice',
              btn(`/${c.command}`, () => write.choose(c), 'button mono'),
              it('work-copy', el('strong', {}, c.displayName), txt('small muted', c.tree), modeBadge(c.mode)),
            ),
          )
        : [el('p', { class: 'empty' }, 'No automation here answers a room command.')]),
    );
  };
  const read = () =>
    ctx.state.load('commands').then(
      () => scope.alive() && show(),
      (e: unknown) => scope.alive() && rows.replaceChildren(errorState(messageOf(e), () => void read())),
    );
  void read();
  scope.hold(ctx.state.on('commands', () => scope.alive() && show()));
  return el('section', { class: 'panel work-menu', 'aria-labelledby': 'start-work-title' }, it('panelhead', el('h2', { id: 'start-work-title' }, 'Start work'), link('Definitions', '/factory')), rows);
}

const STEP_ICONS: Record<RunDetail['path'][number]['kind'], IconName> = { request: 'terminal', stage: 'stack', gate: 'gate', answer: 'user', end: 'check' };

/** Codex's routeCard: the newest run's recorded path, each step a link to its event, and its refused moves. */
function routeCard(ctx: AppContext, scope: Scope, reads: Readers): { node: HTMLElement; fail(message: string, retry: () => void): void; wait(): void } {
  const head = it('panelhead', el('h2', { id: 'run-path-title' }, 'Run path'));
  const body = it('routebody', loading('Loading the newest run…'));
  const foot = it('route-foot');
  let shown: string | null = null;
  const show = () => {
    const runs = ctx.state.runs?.runs;
    if (!runs) return;
    const r = newest(runs);
    const key = r ? stampOf(r) : '';
    if (key === shown) return;
    shown = key;
    if (!r) {
      head.replaceChildren(el('h2', { id: 'run-path-title' }, 'Run path'));
      body.replaceChildren(el('p', { class: 'small muted' }, 'No run yet. Start one from the room.'));
      foot.replaceChildren();
      return;
    }
    head.replaceChildren(el('h2', { id: 'run-path-title' }, 'Run path'), link(r.id, runPath(r.id), 'quiet-link mono'));
    foot.replaceChildren(link('Explore the blueprint', blueprintPath(r), 'panel-link', 'factory'));
    reads.detail(r).then(
      (d) => {
        if (!scope.alive() || shown !== key) return;
        const steps = d.path;
        const n = d.refused.length;
        const route = el(
          'ol',
          { class: 'mini-route' },
          steps.map((s, i) =>
            el(
              'li',
              { class: i === steps.length - 1 ? 'current' : null },
              txt('step-icon', icon(STEP_ICONS[s.kind], 16)),
              it('', link(s.label, runPath(r.id, s.seq), 'quiet-link'), el('small', {}, `#${s.seq} · ${s.kind}`)),
            ),
          ),
        );
        const refusals = n > 0 && link(`Inspect ${n} refused ${n === 1 ? 'move' : 'moves'}`, runPath(r.id, d.refused[0]!.seq), 'text-link warn-link', 'runs');
        // The plan's dark notice, on every view of a dark run.
        const dark = d.darkNotice && el('p', { class: 'dark-notice' }, d.darkNotice);
        body.replaceChildren(...present(dark, route, r.scripted && el('p', { class: 'route-note' }, scriptLabel()), refusals));
      },
      (e: unknown) =>
        scope.alive() &&
        shown === key &&
        body.replaceChildren(
          errorState(messageOf(e), () => {
            shown = null;
            show();
          }),
        ),
    );
  };
  show();
  scope.hold(ctx.state.on('runs', () => scope.alive() && show()));
  return {
    node: el('section', { class: 'panel routecard', 'aria-labelledby': 'run-path-title' }, head, body, foot),
    fail(message, retry) {
      if (!ctx.state.runs) body.replaceChildren(errorState(message, retry));
    },
    wait() {
      if (!ctx.state.runs) body.replaceChildren(loading('Loading the newest run…'));
    },
  };
}

function roomMembers(ctx: AppContext, scope: Scope): HTMLElement {
  const count = txt('count', '');
  const list = it('members');
  const show = () => {
    const me = ctx.state.me?.id;
    count.textContent = String(ctx.state.people.length);
    list.replaceChildren(
      ...ctx.state.people.map((p) =>
        it('member', avatar(p.name), it('', el('strong', {}, p.id === me ? `${p.name} (you)` : p.name), el('small', {}, p.role === 'owner' ? 'Room owner' : 'Member'))),
      ),
    );
  };
  show();
  const read = (): void =>
    void ctx.state.load('people').catch((e: unknown) => {
      if (scope.alive() && !ctx.state.people.length) list.replaceChildren(errorState(messageOf(e), read));
    });
  if (!ctx.state.people.length) read();
  scope.hold(ctx.state.on('people', () => scope.alive() && show()));
  return el('section', { class: 'panel', 'aria-labelledby': 'members-title' }, it('panelhead', el('h2', { id: 'members-title' }, 'Room members'), count), list);
}

// ---------------------------------------------------------------------------------------------------------------
// Trace a review

/** Codex's tour, for the newest waiting run of any tree (else the newest run): where to look, step by step. */
async function tour(ctx: AppContext, reads: Readers): Promise<void> {
  const runs = ctx.state.runs?.runs ?? [];
  const r = waitingRuns(runs)[0] ?? newest(runs);
  const body = it(
    'dialogbody',
    el('p', {}, 'This local exercise runs the engine with scripted workers. No model request, draft file or pull request is created.'),
  );
  modal('Trace a review', body);
  if (!r) {
    body.append(el('p', {}, 'No run yet. Start one from the room, then trace it here.'));
    return;
  }
  const list = el('ol', { class: 'tour-list' }, el('li', { class: 'muted' }, 'Reading the run…'));
  body.append(txt('micro mono', `${r.id} · ${r.status}`), list);
  let d: RunDetail | null = null;
  try {
    d = await reads.detail(r);
  } catch (e) {
    list.replaceChildren(el('li', {}, messageOf(e)));
    return;
  }
  const gate = d.path.find((p) => p.kind === 'gate');
  const refused = d.refused[0];
  // The automation file as the walkthrough declares it, else the tree's Factory tab.
  const walk = await reads.walk(r.tree);
  const trigger = walk?.find((w) => w.trigger.automation === r.automation)?.trigger.file;
  const step = (label: string, href: string, text: string) => el('li', {}, link(label, href), el('p', {}, text));
  list.replaceChildren(
    ...present(
      step('What starts the run?', trigger ? filePath(r.tree, trigger) : `/factory/${encodeURIComponent(r.tree)}`, `Match the room command to the trigger of the ${r.automation} automation.`),
      step('Where does the worker pause?', blueprintPath(r), 'Compare the declared routes in the blueprint with the recorded path.'),
      gate && step('What did the reviewer see?', runPath(r.id, gate.seq), 'Read the gate prompt, then open its line in factory.yaml and the rule behind it, S-081.'),
      refused && step(`Why was ${refused.tool || 'a move'} refused?`, runPath(r.id, refused.seq), 'Follow the request through the runtime check to its result.'),
      Object.hasOwn(RULE_TITLES, PAUSE_RULE) &&
        step('Which behaviour does the spec require?', nodePath(`spec:statement:${PAUSE_RULE}`), `Read ${PAUSE_RULE}, ${RULE_TITLES[PAUSE_RULE]}, then its implementation and tests.`),
    ),
  );
  body.append(el('p', { class: 'small muted' }, 'Start the same automation twice and answer each gate differently, then compare their paths on the blueprint.'));
}

// ---------------------------------------------------------------------------------------------------------------
// The Room

/** The Room tab: the open decisions and the conversation, with Start work, the run path and the members beside them. */
export function room(ctx: AppContext): HTMLElement {
  const root = it('room');
  const scope = scopeOf(root);
  const reads = readers(ctx);
  const write = composer(ctx, scope, () => ctx.state.commands);
  const owner = ctx.state.me?.role === 'owner';
  const gates = openGates(ctx, scope, reads, (text) => write.start(text));
  const path = routeCard(ctx, scope, reads);
  root.append(
    title(
      'Shared room',
      'Share a message, start a factory run or answer a pending decision.',
      it(
        'trace-actions',
        link('New here?', '/guide', 'button', 'book'),
        btn('Trace a review', () => void tour(ctx, reads), 'button', 'flow'),
        owner && btn('Invite member', () => invite(ctx), 'button', 'people'),
      ),
    ),
    it(
      'room-grid',
      it('room-primary', gates.node, conversation(ctx, scope, write)),
      it('room-rail', startWork(ctx, scope, write), path.node, roomMembers(ctx, scope)),
    ),
  );
  // The room reads every run: a filter the Runs tab set is not the room's. Whether the read ended is learned from its
  // promise, never from a state notification; a refusal puts the error state, with a retry, in both panels that wait.
  const readRuns = (): void => {
    gates.wait();
    path.wait();
    ctx.state.load('runs', {}).catch((e: unknown) => {
      if (!scope.alive()) return;
      const message = messageOf(e);
      gates.fail(message, readRuns);
      path.fail(message, readRuns);
      if (ctx.state.runs) ctx.announce(message);
    });
  };
  if (!ctx.state.runs || Object.keys(ctx.state.runFilter).length > 0) readRuns();
  if (discussion.focus) {
    discussion.focus = false;
    // After the shell has moved focus to the main region for the new route.
    queueMicrotask(() => {
      write.input.focus();
      write.input.setSelectionRange(write.input.value.length, write.input.value.length);
    });
  }
  return root;
}
