/// <reference types="vite/client" />
// The Guide tab: a plain-language overview of Glass Factory for everyone in the room (ported from the leader
// explainer), and every repository document rendered in the app at /guide/<slug>. Where the explainer showed a sample
// screen, the overview links to the real one.
// @anchor support: the surface app's Guide tab: the plain-language overview and the repository documents
import type { AppContext } from './app.ts';
import type { Route } from './router.ts';
import cityPicture from './assets/city.webp';
import artText from './guide-art.json?raw';
import { AUDIENCES, DOCS, docBySlug, docTitle, guidePath, resolveLink } from './guide-docs.ts';
import type { GuideDoc } from './guide-docs.ts';
import { renderMarkdown } from './markdown.ts';
import { el, empty, icon, it, link, REPO_URL, title, txt, vec } from './ui.ts';
import type { Child } from './ui.ts';

export const GUIDE_SUBTITLE = 'What Glass Factory is, in plain words, and every guide to install and run it.';

/** The conformance of OFS v0.1, by status, as conformance/statements.yaml records it (test/guide.test.ts holds them equal). */
export const CONFORMANCE: readonly [status: string, label: string, count: number][] = [
  ['carried', 'Built and proved by tests', 101],
  ['gap-fill', 'Filled where the format is silent', 6],
  ['deviation', 'Deliberate departure', 1],
  ['limit', 'Known limits, written down', 10],
  ['planned', 'Planned', 9],
];

/** Where the overview's live links go. */
export const LIVE = { recipe: '/factory/pocket-city', runs: '/runs', room: '/room', conformance: '/architecture/conformance' } as const;

/**
 * A drawing as data: [tag, attributes, ...children]. The four drawings (the factory floor, the recipe folder, the
 * safety layers and the open recipe) are ported from the leader explainer into guide-art.json: they name the
 * pocket-city tree's own stages and files, which is content, like the documents, not runtime code. On the navy plates
 * their colours are fixed in both themes; on the page ground they are classes (gd-fill-*, gd-stroke-*) that
 * guide-tab.css sets from DevPin tokens.
 */
export type Art = [string, Record<string, string>, ...(Art | string)[]];
const { FLOOR, RECIPE, LAYERS, OPEN } = JSON.parse(artText) as Record<'FLOOR' | 'RECIPE' | 'LAYERS' | 'OPEN', Art>;

/** Builds a drawing from its data. */
function art([tag, attrs, ...kids]: Art): SVGElement {
  return vec(tag as keyof SVGElementTagNameMap, attrs, ...kids.map((k) => (typeof k === 'string' ? k : art(k))));
}

const section = (id: string, cls: string, heading: string, lede: string, ...body: Child[]): HTMLElement =>
  el('section', { id, class: `guide-band ${cls}`.trim(), 'aria-labelledby': `${id}-h` }, it('guide-head', el('h2', { id: `${id}-h` }, heading), el('p', { class: 'guide-lede' }, lede)), body);

const liveLink = (label: string, href: string, note: string): HTMLElement =>
  el('li', {}, link([el('strong', {}, label), icon('arrow', 16)], href, 'guide-live-link'), el('span', {}, note));

function hero(): HTMLElement {
  const gets: [string, string][] = [
    ['You decide what the AI may do.', 'The recipe, the fences and the spending caps are yours.'],
    ['You see everything it does.', 'Every step, tool, cost and approval is on screen and on record.'],
    ['A person signs off.', 'Nothing leaves a checkpoint until someone chooses.'],
  ];
  return el(
    'section',
    { class: 'guide-hero', 'aria-labelledby': 'top-h' },
    it(
      'guide-hero-text',
      el('h2', { id: 'top-h' }, 'A factory for AI work, with glass walls'),
      el(
        'p',
        { class: 'guide-lede' },
        'Glass Factory runs small teams of AI workers in your own cloud account. They follow a written recipe, stay inside fences you set and stop for a person at every checkpoint. Everyone involved watches each step as it happens.',
      ),
      el('ul', { class: 'guide-gets' }, gets.map(([b, t]) => el('li', {}, txt('guide-tick', icon('check', 16)), el('span', {}, el('strong', {}, b), ' ', t)))),
    ),
    el(
      'figure',
      { class: 'guide-figure' },
      it('guide-plate', art(FLOOR)),
      el('figcaption', {}, 'One job on the factory floor. The dashed line is the fence; the glass is your own cloud account. The people above are colleagues in the shared room.'),
    ),
  );
}

function onThisPage(): HTMLElement {
  const items: [string, string][] = [
    ['guides', 'Guides'],
    ['why', 'Why it matters'],
    ['recipe', 'The recipe'],
    ['job', 'One job'],
    ['safety', 'Safety'],
    ['room', 'The room'],
    ['open', 'Open and portable'],
    ['next', 'Where it stands'],
    ['words', 'Words'],
  ];
  return el('nav', { class: 'guide-toc-row', 'aria-label': 'On this page' }, el('ul', {}, items.map(([id, label]) => el('li', {}, el('a', { href: `#${id}` }, label)))));
}

/** The Guides list: every document, grouped for its readers. */
export function guidesList(): HTMLElement {
  return el(
    'section',
    { id: 'guides', class: 'guide-band', 'aria-labelledby': 'guides-h' },
    it('guide-head', el('h2', { id: 'guides-h' }, 'Guides'), el('p', { class: 'guide-lede' }, 'Every document of the project, readable here. The files in the repository are the source; this tab shows the ones this build was made from.')),
    it(
      'guide-groups',
      AUDIENCES.map(([audience, heading, note]) =>
        el(
          'section',
          { class: 'guide-group', 'aria-label': heading },
          el('h3', {}, heading),
          el('p', { class: 'guide-note' }, note),
          el(
            'ul',
            { class: 'guide-doc-list' },
            DOCS.filter((d) => d.audience === audience).map((d) => el('li', {}, link([icon('file', 16), el('span', {}, docTitle(d))], guidePath(d.slug), 'guide-doc-link'), el('p', {}, d.blurb))),
          ),
        ),
      ),
    ),
  );
}

function why(): HTMLElement {
  const vals: [string, string, string][] = [
    ['Control', 'Your rules, your cloud', 'The AI runs in your AWS account on your own AI models (Amazon Bedrock). Work data never goes to an outside AI service. Caps stop runaway cost: $20 a job and $100 a day by default.'],
    ['Visibility', 'Nothing happens off screen', 'Each step, tool, cost and decision appears in a shared room as it happens. Afterwards it stays on record: who asked, what the AI did, who approved it.'],
    ['Freedom', 'No lock-in', 'Recipes are plain files in an open, published format, the Open Factory Spec. Glass Factory is one engine that runs them; the recipes are not tied to it or to any vendor.'],
    ['Capability', 'Teams learn by watching', 'Engineers see exactly how an agent team plans, uses tools, gets checked and waits for people. That is the know-how a company needs before trusting agents with real work.'],
  ];
  return section(
    'why',
    '',
    'Why it matters to leaders',
    'AI agents are powerful and opaque. Glass Factory makes them governable: you set the rules, see the work and keep a person in charge of what ships.',
    it('guide-vals', vals.map(([k, h, p]) => it('', txt('guide-key', k), el('h3', {}, h), el('p', {}, p)))),
  );
}

function recipe(): HTMLElement {
  const defs: [string, string][] = [
    ['Gate', 'A checkpoint in the route where the job waits for a person. The recipe says what the choices are and what each one does next.'],
    ['Fence', 'A line the AI cannot cross: websites it may not reach, actions it may not take, secrets it may not reveal. A refused action is shown with the reason.'],
    ['Run', 'One job from request to result. Every run keeps its full story: steps, tool calls, costs and decisions.'],
    ['Room', 'The shared screen where people start jobs, watch them and answer gates together.'],
  ];
  return section(
    'recipe',
    'alt',
    'A factory is a folder of plain files',
    'The recipe says who works, in what order, with which know-how and equipment, and where a person must decide. Change the files and you change the factory; nothing is hidden in code.',
    el(
      'figure',
      { class: 'guide-figure' },
      el('div', { class: 'guide-scroll', tabindex: 0, role: 'region', 'aria-label': 'The recipe folder drawing' }, art(RECIPE)),
      el('figcaption', {}, 'The real Pocket City recipe. A recipe for other work, such as turning a bug report into a proposed code change, has the same parts with different workers and know-how.'),
    ),
    el('ul', { class: 'guide-live' }, liveLink('See the real recipe', LIVE.recipe, 'The Factory tab: the pocket-city route, its workers and the files that define them.')),
    el('dl', { class: 'guide-defs' }, defs.map(([t, d]) => it('', el('dt', {}, t), el('dd', {}, d)))),
  );
}

function job(): HTMLElement {
  const steps: [boolean, string, string, Child[]][] = [
    [true, 'A person', 'Asks', ['Types ', el('code', {}, '/city Gion, Kyoto'), ' in the room. Home addresses are refused before anything is stored.']],
    [false, 'AI cartographer', 'Finds', ['Looks the place up on OpenStreetMap and checks it is a neighbourhood or landmark, not a home.']],
    [false, 'AI cartographer', 'Maps', ['Pulls the real streets, buildings and trees for a 200-metre square.']],
    [false, 'AI cartographer', 'Draws', ['Builds the illustrated city with the drawing kit and saves a picture and a page.']],
    [false, 'AI checker', 'Checks', ['A second AI looks at the picture and lists anything to fix.']],
    [true, 'A person', 'Decides', ['Publish, redraw with a reason such as “make it autumn”, or reject. Their choice is recorded.']],
  ];
  const picture = el('img', {
    alt: 'An illustrated isometric city block of Gion, Kyoto: streets, buildings, a park with paths and trees, and a small river, drawn from real map data.',
    width: 960,
    height: 601,
    decoding: 'async',
    loading: 'lazy',
  });
  // The bundler's own address for the picture, fixed at build time: never data from a person or a run.
  picture.src = cityPicture;
  return section(
    'job',
    '',
    'Follow one job from request to picture',
    'Pocket City is the demo. Someone names a place, AI workers draw it as a small illustrated city, and a person decides whether it is good enough. It is harmless, but it uses every part real work would use.',
    el('ol', { class: 'guide-steps' }, steps.map(([person, who, h, p]) => el('li', {}, txt(`guide-who ${person ? 'person' : 'ai'}`, who), el('h3', {}, h), el('p', {}, p)))),
    it(
      'guide-job',
      el('figure', { class: 'guide-figure' }, it('guide-shot', picture), el('figcaption', {}, 'A real drawing made by the same steps, from live map data for Gion, Kyoto. Map data © OpenStreetMap contributors.')),
      it(
        'guide-panel',
        el('h3', {}, 'See it in this room'),
        el('p', {}, 'Every run of this room is on the Runs tab: its path, each event, its cost and the answer at its gate. The room shows a gate waiting for a person, by handle, never by name to the AI.'),
        el(
          'ul',
          { class: 'guide-live' },
          liveLink('Watch a real job', LIVE.runs, 'The Runs tab: every run, step by step.'),
          liveLink('Start one in the room', LIVE.room, 'Type /city and a place name; anyone invited can answer its gate.'),
        ),
      ),
    ),
  );
}

function safety(): HTMLElement {
  const layers: [string, string, string][] = [
    ['Your account', 'Where it runs', 'Everything runs in your AWS account, on Amazon Bedrock models you have enabled. There is no direct line to an outside AI service.'],
    ['Network fence', 'Where it can go', 'Each workstation may reach only the websites its recipe lists. Pocket City reaches three map services and nothing else.'],
    ['Action fences', 'What it can do', "Risky actions are refused before they run, with the reason on screen. Secrets are hidden before anything is written down. The AI's own tools can call AI models but cannot touch the factory's controls."],
    ['Spending caps', 'What it can cost', 'Limits per job, per day and in total stop a runaway job. Each step’s cost shows as it happens.'],
    ['The gate', 'Who decides', 'The job waits for a person, and the answer is recorded with who gave it and why. A stale answer for an earlier checkpoint is refused.'],
  ];
  return section(
    'safety',
    'dark',
    'Safety is built in layers, not bolted on',
    'Each layer stops a different kind of mistake. A job has to pass all of them, and a person still has the last word.',
    it(
      'guide-two',
      el('figure', { class: 'guide-figure' }, art(LAYERS)),
      el('ul', { class: 'guide-layers' }, layers.map(([b, k, t]) => el('li', {}, el('strong', {}, b), el('span', {}, txt('guide-layer-key', k), t)))),
    ),
  );
}

function theRoom(): HTMLElement {
  return section(
    'room',
    '',
    'Everyone works in one shared room',
    'The room is the screen people use. One colleague asks, everyone watches the job move, anyone invited can answer the gate, and the result lands for all to see.',
    el(
      'ul',
      { class: 'guide-live guide-live-grid' },
      liveLink('Open the room', LIVE.room, 'The conversation, the open decisions and Start work.'),
      liveLink('Watch a real job', LIVE.runs, 'Each run’s path, its events and what it cost.'),
      liveLink('See the real recipe', LIVE.recipe, 'The pocket-city route and the files behind it.'),
      liveLink('Check the rules', LIVE.conformance, 'Every rule of the spec, with its status and evidence.'),
    ),
  );
}

/** The conformance bar: one segment per status, as wide as its count. */
export function conformanceBar(): HTMLElement {
  const total = CONFORMANCE.reduce((a, [, , n]) => a + n, 0);
  let x = 0;
  const label = `${total} rules: ${CONFORMANCE.map(([, l, n]) => `${n} ${l.toLowerCase()}`).join(', ')}.`;
  const bar = vec(
    'svg',
    { class: 'guide-cbar', viewBox: `0 0 ${total} 10`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
    CONFORMANCE.map(([status, , n]) => {
      const r = vec('rect', { class: `gd-status-${status}`, x, y: 0, width: n, height: 10 });
      x += n;
      return r;
    }),
  );
  return it(
    'guide-conformance',
    bar,
    el(
      'ul',
      { class: 'guide-ckey' },
      CONFORMANCE.map(([status, l, n]) =>
        el('li', { 'data-status': status }, vec('svg', { viewBox: '0 0 12 12', width: 12, height: 12, 'aria-hidden': 'true' }, vec('rect', { class: `gd-status-${status}`, width: 12, height: 12, rx: 3 })), el('span', {}, l), el('strong', {}, String(n))),
      ),
    ),
  );
}

function open(): HTMLElement {
  const total = CONFORMANCE.reduce((a, [, , n]) => a + n, 0);
  return section(
    'open',
    'alt',
    'An open recipe, run in your own cloud',
    'The recipe format belongs to no one product. Glass Factory is our engine for it on AWS, and it is checked rule by rule against the published format.',
    it(
      'guide-two',
      el('figure', { class: 'guide-figure' }, art(OPEN)),
      it(
        '',
        el('h3', {}, 'How closely we follow the format'),
        el('p', { class: 'guide-note' }, `We broke version 0.1 of the format into ${total} rules and track every one. An automated check fails the build if a rule loses its test or a departure is not written down with its reason.`),
        conformanceBar(),
        el('p', { class: 'guide-note' }, 'We stay on version 0.1 and add no vendor-only features. Where we add something the format lacks, such as fences on single actions, it goes in the format’s own slot for add-ons and is logged.'),
        el('ul', { class: 'guide-live' }, liveLink('Check the rules', LIVE.conformance, 'The Architecture tab: every rule, its status and its evidence.')),
      ),
    ),
  );
}

function next(): HTMLElement {
  const road: [string, [string, string][]][] = [
    ['Built', [
      ['The engine', 'Follows recipes, enforces fences, gates and caps, records every step'],
      ['The AWS stack', 'Runs it all in your own account, on your own AI models'],
      ['The shared room', 'Watch, start and approve together; see each rule and its code'],
      ['Pocket City', 'The demo recipe, with home-address refusal'],
    ]],
    ['Now', [
      ['Install in a sandbox', 'Three guided steps; Claude Code does the work and stops for approvals'],
      ['Run it with colleagues', 'A few people in one room, starting jobs and answering gates'],
      ['Prove the safety layers', 'Sandbox checks confirm each fence holds on real AWS'],
    ]],
    ['Next, if it earns it', [
      ['A real-work recipe', 'For example, a reported issue becomes a proposed code change with a preview'],
      ['The gardener', 'Scores finished jobs and proposes recipe improvements for a person to approve'],
      ['Unattended modes', 'Recipes trusted to run on their own, after the evidence is in'],
    ]],
  ];
  return section(
    'next',
    '',
    'Where it stands',
    'The engine, the AWS stack, the room and Pocket City are built and tested. The next step is to run it in a sandbox with a few colleagues and see it earn its keep.',
    it('guide-road', road.map(([h, items]) => it('', el('h3', {}, h), el('ul', {}, items.map(([b, t]) => el('li', {}, el('strong', {}, b), el('span', {}, t))))))),
  );
}

function words(): HTMLElement {
  const gloss: [string, string, string][] = [
    ['Factory', 'A recipe for a kind of AI work: who works, in what order, with what tools and limits', 'A folder of plain files, such as pocket-city'],
    ['Foreman', 'The AI that runs the job and hands each step to the right worker', 'Built'],
    ['Worker', 'An AI specialist with its own instructions, model and limits', 'Built'],
    ['Skill', 'Written know-how a worker follows', 'Built'],
    ['Runner', 'The workstation a worker uses: installed software and allowed websites', 'Built'],
    ['Gate', 'A checkpoint where the job waits for a person', 'Built; answers are recorded with who and why'],
    ['Fence', 'A line the AI cannot cross: sites, actions, secrets', 'Built; refusals show on each step with the reason'],
    ['Guardrails', 'The limits around the whole factory: spending caps, turn limits, time limits', 'Built'],
    ['Run board', 'The live list of jobs and where each one is', 'Built: the Runs tab and the room'],
    ['Gardener', 'The part that scores finished jobs and proposes better recipes', 'Planned; the scoring building blocks exist in the format'],
    ['Run', 'One job from request to result, with its full record', 'Built'],
    ['Open Factory Spec', 'The open, published format the recipes are written in', 'Version 0.1, followed rule by rule'],
  ];
  return section(
    'words',
    'alt',
    'Words you will hear',
    'The factory picture comes from a talk on AI software factories: a run board, a fence, guardrails and a gardener. Here is what each means in Glass Factory.',
    el(
      'table',
      { class: 'guide-gloss' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Word'), el('th', { scope: 'col' }, 'Plain meaning'), el('th', { scope: 'col' }, 'In Glass Factory today'))),
      el('tbody', {}, gloss.map(([w, m, t]) => el('tr', {}, el('th', { scope: 'row', 'data-l': 'Word' }, w), el('td', { 'data-l': 'Meaning' }, m), el('td', { 'data-l': 'Today' }, t)))),
    ),
  );
}

/** The overview at /guide. */
export function overview(): HTMLElement {
  return it(
    'guide-page',
    title('Guide', GUIDE_SUBTITLE),
    onThisPage(),
    hero(),
    guidesList(),
    why(),
    recipe(),
    job(),
    safety(),
    theRoom(),
    open(),
    next(),
    words(),
    el('p', { class: 'guide-foot' }, 'Glass Factory runs recipes written in the Open Factory Spec, version 0.1. Map data in the Pocket City drawing © OpenStreetMap contributors.'),
  );
}

/** A document at /guide/<slug>: its title, a table of contents from its h2s, and the document. */
export function docPage(doc: GuideDoc): HTMLElement {
  // The first level-one heading is the page's own h1.
  const body = doc.text.replace(/^#\s+.+\n?/m, '');
  const { nodes, headings } = renderMarkdown(body, { link: (t) => resolveLink(doc, t) });
  const h2s = headings.filter((h) => h.depth === 2);
  const toc =
    h2s.length >= 3
      ? el(
          'nav',
          { class: 'doc-toc', 'aria-label': 'Contents' },
          el('h2', {}, 'Contents'),
          el('ol', {}, h2s.map((h) => el('li', {}, el('a', { href: `#${h.id}` }, h.text)))),
        )
      : null;
  const page = it(
    'guide-page doc-page',
    link([icon('book', 16), 'All guides'], guidePath(), 'back-link'),
    title(docTitle(doc), doc.blurb, link([icon('file', 16), 'Source on GitHub'], `${REPO_URL}${doc.path}`, 'button')),
    it(`doc-layout${toc ? '' : ' no-toc'}`, toc, el('article', { class: 'doc-body', 'aria-label': docTitle(doc) }, nodes)),
  );
  // A link to a heading of this document lands on it once the page is drawn.
  const hash = globalThis.location?.hash ?? '';
  if (/^#[\w-]+$/.test(hash)) requestAnimationFrame(() => page.querySelector(hash)?.scrollIntoView());
  return page;
}

/** The Guide tab's screen: `/guide` and `/guide/:doc`. */
export function guideTab(_ctx: AppContext, r: Route): HTMLElement {
  if (r.path === '/guide/:doc') {
    const doc = docBySlug(r.params.doc ?? '');
    return doc ? docPage(doc) : it('guide-page', title('Guide', GUIDE_SUBTITLE), empty('This guide could not be found.', link('All guides', guidePath())));
  }
  return overview();
}
