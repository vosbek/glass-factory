# The surface and the Architecture tab (plans 3 + 9b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One shared, invite-only surface where members start factory runs from a room, answer gates, and watch every run, tree file and component, with the Architecture tab drawn from the anchor graphs and lighting up live. It runs locally against the engine with scripted stand-ins, and a demo seed fills it with real sample runs.

**Architecture:** The work is split into three layers.
- **`packages/surface`** is framework-free and has no node:http and no DOM in it. It holds:
  - invite sign-in, people, handles and privacy;
  - the room and its commands;
  - read models built from `RunEvent[]` and `RunState`: run lists, run detail, cost meter, the teaching resolver and factory annotations;
  - ports for launching runs and reading them.
- **`tools/surface/`** binds that core to node:http and `ws`, with file stores under `<state-dir>/surface/` and a local launcher that drives the plan 2 engine with the scripted harness. It also provides the `gf surface serve|invite|seed|shots` commands.
- **`packages/surface-app`** is Codex's working client from the reference implementation, moved and converted to strict TypeScript: plain DOM modules, one per screen, with no UI framework (R-14). Vite bundles it and serves it in development. It is styled with vendored DevPin CSS plus the `--gf-*` tokens of `brand.css`. It imports the core's view-model types as types only, so the server and the UI share one definition.

The surface on AWS (CloudFront + S3, WebSocket API, Lambda handlers over the same core, DynamoDB stores) is plan 5's first task. The ports here are shaped for it.

**Reference implementation (amended 2026-12-14).** The owner and Codex built a working alternative surface on the local branch `astra/glass-factory-surface` (head `a412fe1`, files under `docs/design/surface-proposal/`). It was reviewed against this plan; the review is `.superpowers/sdd/2026-12-12-glass-factory-03-surface/astra-review.md`. This plan now carries its features and its layout, built in the three layers above (rulings R-6 to R-13). Nothing is merged from that branch. Where a task says "port from the reference", read the named file with `git show a412fe1:docs/design/surface-proposal/<file>`, then write it again here with types and tests; never copy it wholesale. The client is the exception (R-14, 2026-12-14). Tasks 8 to 12b move Codex's browser modules and style sheets into `packages/surface-app` and convert them to strict TypeScript, function by function, as each task's "Port from" line lists. They are not redesigned. To see it running, use its own worktree: `npm run surface:demo` there, on loopback.

**Tech Stack:** Node 22, TypeScript strict NodeNext, vitest 2.1. Exact pins:
- `vite` 8.4.2, with no framework plugin;
- `ws` 8.23.2, `@types/ws` 8.18.2;
- `@testing-library/dom` 10.4.2, `@testing-library/user-event` 14.6.15, `jsdom` 31.2.0;
- `@playwright/test` 1.66.0.

No UI framework (R-14), no Tailwind, no component library, no router library, no state library.

**Spec:** `docs/design/2026-12-11-glass-factory-design.md`:
- §7 "The surface", including local mode;
- §7.1, the event envelope and the privacy rule;
- §5.3, the shared conversation as context;
- §5.4, autonomy modes as automations;
- §8.3, the generated Architecture tab;
- §9.1, invite sign-in ported from the earlier prototype.

`vendor/open-factory-spec/` is the authority for every behaviour a statement names.

**Anchors (from `gf anchors gaps --milestone 3` on main 24742f3):** this plan carries 2 planned statements. Each one ends the plan as `carried` with its tests.

| Statement | Spec node | Task |
|---|---|---|
| S-081 | `spec:field:factory#/$defs/blueprintGate/properties/prompt` (gate prompt shown to the human reviewer) | 4, 9 |
| S-082 | `spec:field:factory#/$defs/blueprintStage/properties/displayName` (display label; identity stays the key) | 4, 10 |

Milestone 9 has no planned statements. 9b is the Architecture tab, Task 12.

Existing entries kept unchanged: D-6 (conversation payload), D-7 (gate approver), L-9 (local scripted harness).

New ids start at D-31 and L-21. At minimum:
- **L-21**, "The surface is served locally until plan 5 puts it on AWS";
- **L-22**, "A first name alone is not replaced by a handle" (ledger ruling T2-5);
- **L-23**, "The guided review and the related-rule links are curated by hand and checked against the graphs, not derived from them" (R-10).

New runtime-graph nodes:
- the packages `surface` and `surface-app`;
- every module in them, tagged;
- `tools/surface/*`.

## Global Constraints

- **Names.** No company or employer name anywhere. Never open `.forbidden-names`. Fixtures and the demo seed use invented people ("Ana Lima", "Sam Ortiz", "Demo owner") and invented trees only.
- **No model or AWS calls.** The surface makes no model call in any mode and has no provider SDK. In local mode, runs use the scripted harness. Every event whose `source` is `scripted` shows the label "not spec semantics" next to it, wherever it appears.
- **Privacy (design §7.1).** A member's display name is never written into a run, an event, an excerpt or a gate record.
  - Runs see the member's handle (`member-` plus 6 lowercase base32 characters).
  - The surface turns handles back into names when it renders.
  - Gate answers pass `approver: { id: handle, name: handle }` to `answerGate`.
- **Conversation as context (design §5.3).**
  - A room command starts the automation whose trigger matches `{provider: 'chat', event: 'command', filter.command}`.
  - The run prompt is always the automation body.
  - The text after the command and a bounded excerpt travel as the entry payload, labelled requester content: at most the 20 newest messages and 4,000 characters, with names replaced by handles.
  - Chat can never change a stage, worker, model, runner or gate.
- **Modes (design §5.4).** A mode is chosen by picking an automation. Its mode is the `displayName` suffix after ` · `, lowercased, if that suffix is `supervised`, `twilight` or `dark`. Otherwise the mode is `null`. Dark runs show `This run is dark: no gate on its route can open.` on every view of the run.
- **House style.** DevPin only:
  - Vendored `tokens.css`, `components/bundle.css`, and self-hosted Geist and Geist Mono.
  - Light white ground, the brand blue as the main accent, the reference's green as the second accent for the application side and live state, navy for small callouts, and state pills for state (R-8, owner 2026-12-14).
  - Title scale is the reference's (page `h1` `clamp(32px, 3vw, 44px)`, panel `h2` 19 to 25 px), defined once as tokens in `packages/surface-app/src/brand.css`, layered over DevPin.
  - Radii and shadows come from tokens. The page is at most five top-level tabs: Room, Runs, Factory and Architecture now; Improvement arrives in plan 7.
  - The look is professional enterprise SaaS:
    - an app shell with a top tab bar;
    - dense tables and an 8 px grid;
    - real empty, loading and error states;
    - numbers in Geist Mono.
  - **Never:** emoji, gradients as decoration, hero banners, tracked-caps eyebrows, oversized rounded cards, or illustration filler.
  - **Never (owner, 2026-12-14):** rows of KPI or stat tiles ("All runs 5 · Waiting 1 …" boxes), big standalone numbers, decorative icon squares on every list row, or the same caption repeated on every row. Counts live where they act: as counts on filter tabs or a segmented control in the table header (GitHub's "Open 5 · Closed 3"), or in one quiet summary line under the page title. Lists of like things are dense tables with aligned columns, not stacks of cards. A label that applies to the whole list (for example "not spec semantics") is said once, above the list. This applies to every tab (R-15).
  - **Copy:** sentence case, buttons are verbs of two words at most, and no marketing voice.
- **Accessibility.** WCAG 2.1 AA contrast, which the tokens already clear. Everything works from the keyboard, with a visible focus ring. Live updates go through one polite `aria-live` region. Motion respects `prefers-reduced-motion`.
- **Breakpoints.** Every screen is usable at 1440, 1024, 720 and 390 px wide.
- **Untrusted text.** Room messages, tree files, event payloads and graph labels are rendered as text.
  - `innerHTML`, `outerHTML`, `insertAdjacentHTML` and `document.write` are forbidden; a test greps `packages/surface-app/src` for them.
  - The DOM is built only with `createElement`, `createElementNS` and `textContent`, through the `el` and `vec` helpers in `src/ui.ts`. An attribute name that starts with `on` is never set from data.
  - Markdown (worker files, skills, the deviation log) is rendered from its syntax tree through a fixed tag table. Links, images and raw HTML become plain text.
  - Every `href` the app builds is an in-app path, or the pinned upstream spec URL.
- **Every visible thing is an event (design §7.1).** A run's result, drawing or status is shown only from a recorded event or from run state. The surface never stores a result of its own beside a run.
- **Cited and related.** A spec reference an event carries is shown as "Cited by the event". A link the surface adds (a related rule, a method, a guided-review step) is shown apart, as "Related", and never mixed in. Every curated id is checked against the committed graphs by a test (R-10).
- **Server security.**
  - **CSP:** `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
  - **Headers:** `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
  - **Session cookie:** `gf_session`, with `HttpOnly; SameSite=Strict; Path=/`, plus `Secure` when the public URL is https. On a loopback http URL the name is `gf_session_<port>`, because cookies ignore ports and two local surfaces would otherwise sign each other out (R-9).
  - **Requests:** every request needs a `Host` header equal to the public URL's host (403 otherwise; this stops DNS rebinding). Every non-GET request also needs `Content-Type: application/json` (415) and an `Origin` equal to the public URL's origin (403), and a body of at most 16 kB (413). The WebSocket upgrade checks the Host, the cookie and the Origin.
  - **Files:** static files are served from a list read from `appDir` at start. Source text is served from a snapshot taken at start, holding only graph-listed modules, vendored spec files, pin reports and `DEVIATIONS.md`. No request path is ever resolved against the disk.
  - **Binding:** default bind `127.0.0.1:4317`. `--host` widens the bind and prints a warning.
- **Stack.** No Tailwind, shadcn, AI Elements or Vercel AI SDK. They would replace DevPin's look, and the Room has no direct model chat (ruling R-1 below).
- **Repo checks stay green:**
  - `tsc -b`;
  - `npm test`;
  - `npm run gf -- anchors check --strict`;
  - `statements --strict`;
  - `deviations --strict`;
  - `forbidden-names`;
  - `tree-names`;
  - CodeQL.

## Rulings carried by this plan

- **R-1.** AI Elements and the Vercel AI SDK are not used.
  - **Why:** both bring Tailwind and shadcn styling that fights DevPin, and nothing in the surface streams model text.
  - **Cost if wrong:** add them in plan 7 if the Improvement tab wants chat.
- **R-2.** The surface on AWS moves to plan 5.
  - **Why:** plan 5 needs it for supervised gates, and this plan stays testable without credentials.
  - **Cost if wrong:** the owner cannot open the surface in the sandbox until plan 5.
- **R-3.** The demo seed makes real engine runs with the scripted harness. It never writes events by hand.
  - **Why:** every sample event is then one the engine really emits.
  - **Cost if wrong:** the seed covers only what the scripts can drive.
- **R-4.** History comes from local git: the commit subject and body, plus a PR number parsed from `(#n)`. The GitHub API is not used.
  - **Why:** no token is needed locally.
  - **Cost if wrong:** PR titles are not shown.
- **R-5.** Mode comes from the `displayName` suffix (Global Constraints).
  - **Why:** the spec has no mode field, and design §5.4 puts the mode in the automation.
  - **Cost if wrong:** a tree that names modes differently shows "no mode".

Rulings from the review of the reference implementation (2026-12-14). None of R-1 to R-5 is overturned; R-4 is extended by Task 5b. R-8 and R-10 each overturn an earlier decision of this plan and say so. R-14, an owner decision made later the same day, overturns the React half of R-7.

- **R-6.** The reference implementation is a design reference and a source of features. It is not merged. Shipped code lives only in `packages/surface`, `tools/surface` and `packages/surface-app`. R-14 moves its client into `packages/surface-app` as a typed port under these checks; that is not a merge.
  - **Why:** its 9,000 lines sit under `docs/design/` as untyped JavaScript that `tsc`, vitest, the anchor graph and CI never see, and its adapter is written for exactly two trees.
  - **Cost if wrong:** work that already runs is written a second time.
- **R-7.** Vite and a WebSocket hold. Live messages are typed changes; the app never refetches everything on a ping. **The React half of this ruling, which had the app rebuilt as React components, is overturned by R-14.**
  - **Why:** the reference sends an empty server-sent event and every browser reloads every run and message, which fails Review Focus 4; plan 5 puts this core behind a WebSocket API.
  - **Cost if wrong:** one more dependency (`ws`) and a build step the reference did without.
- **R-8.** Where the reference's screens differ from the Task 1 mock-ups, the reference's layout and look win: the context bar, the decision card at the top of the Room, the start-work and run-path panels, the event inspector, the Factory walkthrough, the paired maps, **and its title scale and green second accent (owner's choice, 2026-12-14)**. DevPin stays the base: its tokens, components, radii, spacing, self-hosted Geist and the Never list. The reference's additions live in one file, `packages/surface-app/src/brand.css`, as named custom properties (`--gf-accent-2`, `--gf-accent-2-ink`, `--gf-accent-2-pale`, `--gf-accent-2-bright` (a marker on navy only, added in Task 12), `--gf-title-1`, `--gf-title-2`, `--gf-title-3`), with values taken from `git show a412fe1:docs/design/surface-proposal/{style,compare}.css` (the teal-green family around `#008477` / `#00695e` and the blue/teal pale fills). No text under 12 px; every pair meets WCAG 2.1 AA. **This overturns "Tasks 8 to 12 build to the mock-ups" in Task 1, and the earlier "one accent, DevPin heading sizes" default.**
  - **Why:** the owner shaped those screens after the mock-ups and chose the reference's look over strict DevPin sizes and a single accent.
  - **Cost if wrong:** a second accent can blur "selected" vs "application side"; the paired maps keep a ring for selection so colour is never the only cue.
- **R-9.** Cookie name and Host check as written in Global Constraints.
  - **Why:** both come from the reference and close gaps this plan had.
  - **Cost if wrong:** none known.
- **R-16 (as built, Tasks 9–12).** Interfaces that differ from the task text, accepted in review; later tasks use these: `mapLayout(graphs, side, columns, pane)` with a list mode under narrow panes; `guidedReview(v)` and `versions(ctx, data)` take the view's shared reads; `newGuide(ctx, build)`; `RunSummary.build` (the spec and runtime commit a run started on); `TreeFile.tooLarge`; `/api/factory/:tree/file?read=1` (front matter and syntax tree of a Markdown file); `/api/runs` reports `anyScripted`. Links into a file use `/factory/:tree/source?file=<path>&line=<n>` (T10-1). Every page keeps one header across its sub-views, so tab rows never move (owner, 2026-12-14).
- **R-10.** The Architecture tab is three views: Spec & app (paired maps, full outline, guided review, class detail), Conformance (scorecard and deviation log) and Versions. The Blueprint drawing belongs to the Factory tab, because the spec defines the blueprint inside a tree's `factory.yaml` (SPEC.md §5.3); the Architecture tab's §5.3 node and the `blueprint` field nodes link to the open tree's Blueprint view, and the Blueprint view links back to §5.3 (owner 2026-12-14: place it where the spec anchors it and where it teaches best). The guided review and the related-rule links are curated data in `packages/surface/src/guide.ts`, labelled as such on screen and checked against the graphs (L-23). **This overturns Task 12's two row-linked columns.**
  - **Why:** the maps and the five-step walk teach the spec-to-code link far better than two lists; six sub-tabs, as the reference has, is too many, and the Blueprint is a fact about one tree.
  - **Cost if wrong:** a curated step can describe the code wrongly even when every id exists; the label says it is a suggestion.
- **R-11.** The second example tree is `examples/trees/city-demo`, command `/city`, ungated, with one skill. Its script is a file. A drawing is rendered only from the scripted tool result recorded in the run, and carries the "not spec semantics" label.
  - **Why:** the reference names its stand-in `pocket-city`, which design §6.1 gives to the real drawing factory in the trees repository, and it draws from data saved beside the run, not from an event.
  - **Cost if wrong:** the owner wants no city exercise until the real factory exists; drop the tree and the seed uses `gate-demo` twice.
- **R-12.** S-081 and S-082 stay `planned` until Task 4, then become `carried` by `surface` with the `presentation.ts` tests and the view tests; Tasks 9 and 10 add their screen tests (DOM-module tests, R-14) to the statements.
  - **Why:** two helper tests alone do not show that any screen displays the prompt or the label.
  - **Cost if wrong:** none; the statements are carried one task later.
- **R-13.** The roadmap and handoff view, `build-plan.json`, `surface-audit.json` and the per-commit `HANDOFF.md` log are not part of the surface or of this branch.
  - **Why:** the surface teaches factories, not this project's status; the snapshot is stale on arrival and repeats `docs/plans/`; its test fails whenever this plan changes.
  - **Cost if wrong:** the owner wanted the roadmap in the app; it can come back as a page fed by the ledger.

Owner decision, 2026-12-14, after the review: harden Codex's working client instead of rebuilding it in React.

- **R-14.** `packages/surface-app` is Codex's client, moved and converted to strict TypeScript as plain DOM modules. React and JSX are not used. Vite stays as the bundler and dev server. **This overturns the React half of R-7, and the "rebuilt as React components" row of the review's adopt table.** Tasks 8 to 12b follow these rules:
  - **Modules.** There is one module per screen, as Codex split them, under `packages/surface-app/src/`:
    - screens: `room.ts`, `runs.ts`, `run.ts`, `factory.ts`, `blueprint.ts`, `architecture.ts` (the tab and Conformance), `compare.ts` (Spec & app: maps, outline, guided review, class detail) and `versions.ts`;
    - shell and helpers: `app.ts` (shell, sign-in, boot), `ui.ts` (DOM helpers, dialog, source viewer, picker) and `topology.ts` (map layout);
    - new: `api.ts`, `live.ts`, `router.ts` and `state.ts`, which replace Codex's transport and global `state`.
    - `app.js`, `ui.js`, `compare.js` and `topology.js` keep their boundaries. `workspace.js`, `atlas.js` and `guide.js` each held several screens, so they are split along their functions. `correspondence.js` goes to the core (Task 5), and `serve.mjs` is not ported (Task 6 is the server).
  - **Look.** The screens, layout, interactions and look stay Codex's. `style.css`, `trace.css`, `compare.css` and `guide.css` move over, re-expressed on DevPin tokens plus the `--gf-*` tokens of R-8 in `brand.css`. Codex's own custom properties (`--blue`, `--ground`, `--ink`, `--line`, `--navy`, `--pale`, `--paper`, `--slate`, `--hover`, `--mono`) and every colour that is not a token are each mapped to a token. The `tokens.test.ts` of Task 8 still holds. Where earlier text says `app.css`, read these four sheets.
  - **Transport.** Codex's transport goes: the empty server-sent event that triggers a full `/api/state` refetch. The Task 6 WebSocket typed changes replace it, against the Task 6 server, and the client patches only the nodes a change touches.
    - Because nothing re-renders the page on a live update, the draft-, focus- and scroll-restoring code in `app.js` `render({ live })` is not ported.
    - Calls to `serve.mjs` endpoints (`state`, `references`, `join`, `logout`, `invite`, `message`, `answer`, `revoke`, `revision`, `code`, `source`, `live`) are retargeted to the `/api/*` routes of Task 6.
    - Data that Codex's client needed and the read models lacked has been added to Tasks 4, 5, 5b and 6. The client keeps no state that the server did not send.
  - **Client-side findings fixed in the port:**
    - F6: every scripted event, row and message says `not spec semantics`, not `Scripted`.
    - F7 and R-11: a drawing comes only from a recorded tool result, never from `run.drawing`.
    - F14: Codex's hand-kept tables (`lessons`, `ruleNames`, `ruleTitles`, `packageTitles`, `examples`, `explanations`, `steps`) move to the core's checked `guide.ts`. `eventNames`, `explain` and `components` move to the read models.
    - F18: the timeline is grouped by stage and paged by 200, results are truncated, and the run page shows the mode badge, the dark notice and the workflow and mode filters.
    - F19: no `window.confirm`; the dialog is used instead.
    - F20: no text under 12 px.
    - F21: names come from active people, else the handle, and "already answered" is not an error.
    - F2, client half: no branch on a tree, command or answer name. That rules out `command === 'city'`, `'review'`, `answer === 'approve'`, `commandName`, the fixed skill path, and `selectedRun` leaving out city runs.
    - Hash routes become the History API paths of Task 8.
    - Polling `/api/revision` every 30 s becomes the live `revision` message.
    - The "Disposable demo" branch and the city place suggestions are dropped.
  - **Tests.** Tests are vitest with jsdom (`// @vitest-environment jsdom` in each file) under `packages/surface-app/test/`. They mount the real screen modules with a fake `Api` and a fake `Live`, and query with `@testing-library/dom` and `user-event`. The test names of Tasks 8 to 12b keep their assertions. Codex's `review.test.py` scenarios move to Playwright TypeScript in Task 13.
  - **Naming.** What were React components are now functions that return an `HTMLElement`, named in lower camel case. The hook-style APIs become `live` (a `Live` instance) and `route()`/`go()`. Where Codex already named something (`el`, `vec`, `modal`, `showSource`, `architecturePicker`, `discuss`), the port keeps its name.
  - **Why:** the owner chose to keep the screens they shaped. Moving working code is less work than rebuilding it, and less is lost in translation.
  - **Cost if wrong:** component boundaries are looser when plan 5 reuses the client, and DOM-module tests are more verbose than component tests.

## Review Focus

1. **Two members answer the same gate within a second.** Exactly one answer is recorded and the run resumes once. The other member sees "Already answered by Ana Lima at 10:42" and no error. Task 3 pins it with `answers a gate once when two members race`.
2. **A room message names a member, and that message reaches a run.** The excerpt, the entry fields and every event file hold the handle, never the name. Task 3 pins it with `no display name reaches the run directory`.
3. **The server reads an events file while the engine is half-way through writing a line.** The tailer pushes only complete lines, never pushes a duplicate and never crashes on a torn line. Task 6 pins it with `tailer skips a torn last line and resumes`.
4. **A run with 5,000 events and one 500 KB tool output.**
   - The run detail builds in under 250 ms.
   - Tool cards show at most 2,000 characters, with the full size noted.
   - The timeline renders in pages of 200.
   - Task 4 pins it with `runDetail on 5,000 events`, and Task 10 with `timeline pages long runs`.
5. **A member's session is revoked while their tab is open.** The WebSocket closes with code 4401 within 30 s, and the app shows the sign-in prompt. A reused or expired invite link shows its plain refusal copy. Task 2 pins it with `refusals`, and Task 6 with `revoked session closes the socket`.
6. **A room message points at a rule, event or method that does not exist, or that existed in an earlier build.** A reference the server cannot resolve is refused and nothing is stored. A stored reference from an older runtime commit still opens, and says which build it came from. Task 3 pins it with `unknown reference is refused` and `reference records the build it was made on`.
7. **The tree or the source changes on disk while a gate waits.** The app shows the stale notice within one check. An answer is refused with the tree-changed copy and the run is not resumed on the new tree. Task 5b pins it with `fingerprint changes when a watched file changes`, and Task 7 with `answer on a changed tree is refused`.
8. **A curated link rots.** A statement is renumbered or a method renamed, and a guided-review step or a related-rule entry still names the old one. Task 5 pins it with `every curated id exists in the graphs`.
9. **A request with a foreign Host header, or for a file outside the lists.** `Host: evil.test` gets 403 on every route. `/api/source?file=../.glass/surface/people.json` and `?file=.forbidden-names` get 404 without touching the disk. Task 6 pins it with `refuses a foreign Host` and `source serves only snapshot files`.

---

## File structure

```
packages/surface/                     framework-free core (no node:http, no DOM)
  package.json, tsconfig.json
  src/index.ts                        public API
  src/store.ts                        Collection<T> port, MemoryCollection, FileCollection
  src/auth.ts                         invites, sessions, people, refusal copy
  src/privacy.ts                      handles, toHandles, excerptFor
  src/room.ts                         RoomMessage, RoomReference, parseCommand, Room (post, list, gate answers, foreman posts)
  src/ports.ts                        RunLauncher, RunReader, ReferenceResolver, CommandInfo, AnswerRequest/Result
  src/presentation.ts                 gateCard, stageLabel (S-081, S-082)
  src/views/runs.ts                   runSummaries, runTotals, runDetail, DARK_NOTICE, CARD_MAX
  src/views/cost.ts                   costMeter
  src/teaching.ts                     resolveSpecRef, COMPONENT_NODES, teachingFor (cited and related, kept apart)
  src/guide.ts                        RELATED, GUIDED_REVIEW, guideFor (curated, checked against the graphs)
  src/correspondence.ts               correspondence (one selection traced through both graphs)
  src/views/totals.ts                 runMatches, runTotals (type-only imports, so the app may import them)
  src/browser.ts                      the entry the app may import at run time: correspondence, runMatches, runTotals, curated tables; no node: imports
  src/factory.ts                      treeFiles, annotate, walkthrough, treeHistory, automationsByMode, modeOf
  test/*.test.ts
packages/surface-app/                 Codex's client as strict TypeScript DOM modules (Vite; R-14)
  package.json, tsconfig.json, vite.config.ts, index.html
  src/main.ts                         entry: imports the style sheets, calls boot
  src/app.ts                          shell, context bar, person menu, members, stale notice, join, boot   <- app.js, guide.js startWatching
  src/ui.ts                           el, vec, icon, btn, link, pill, modal, announce, showSource, prose, architecturePicker, discuss   <- ui.js, guide.js prose
  src/api.ts, src/live.ts, src/router.ts, src/state.ts   typed client, WebSocket, History API routes, cache of server reads (new)
  src/room.ts                         Room screen            <- workspace.js room…, guide.js workMenu
  src/runs.ts                         Runs list and totals   <- workspace.js runsPage, guide.js statusBar
  src/run.ts                          run page, timeline, event inspector, transcript   <- workspace.js runPage…
  src/factory.ts                      Factory walkthrough, source, history, modes        <- workspace.js factoryPage, guide.js reader
  src/blueprint.ts                    Blueprint drawing with run overlay                 <- atlas.js blueprint, guide.js blueprints
  src/architecture.ts                 Architecture tab and Conformance                    <- atlas.js architecture, coverage
  src/compare.ts                      Spec & app: maps, outline, guided review, class detail   <- compare.js
  src/topology.ts                     mapLayout, paintTopology, previewTopology           <- topology.js
  src/versions.ts                     Versions view          <- guide.js versions
  src/brand.css                       the --gf-* tokens of R-8
  src/{style,trace,compare,guide}.css Codex's sheets on DevPin and --gf-* tokens
  src/vendor/devpin/…                 vendored, unedited
  test/*.test.ts                      vitest + jsdom on the real modules; test/harness.ts (fake Api, fake Live, mount)
  e2e/surface.spec.ts, playwright.config.ts
tools/surface/
  commands.ts                         gf surface serve|invite|seed|shots
  server.ts                           createSurfaceServer (node:http + ws)
  tailer.ts                           EventTailer
  file-reader.ts                      FileRunReader (RunReader over <state>/runs)
  local-launcher.ts                   LocalLauncher (RunLauncher over the engine)
  seed.ts                             seedDemo
  architecture.ts                     architectureData (graphs + anchorsView + scorecard)
  versions.ts                         versions (spec pins, graph changes, application commits; Task 5b)
  sources.ts                          sourceSnapshot (the only text the source viewer can show)
  code-index.ts                       createCodeIndex (classes, members, calls and callers of graph modules)
  revision.ts                         fingerprint, RevisionWatch (the stale notice)
  references.ts                       GraphReferenceResolver (ReferenceResolver over the graphs, runs and code index)
  shots.ts                            Playwright screenshots of every tab at 4 widths
  *.test.ts
examples/trees/city-demo/             second example tree: /city, no gate, one skill (Task 7, R-11)
examples/scripts/gate-reject.yaml     what the scripted foreman does after a "reject" answer (Task 7)
examples/scripts/demo-*.yaml          scripts the seed drives (added in Task 7)
docs/design/surface/                  mock-ups (Task 1)
docs/surface.md                       how to run it, what each tab teaches
```

---

### Task 1: Mock-ups for the owner's review

The owner reviews the look before the surface is finalized. This task produces static mock-ups early, so the review can happen while the core is built. Tasks 8 to 12 build to them, and Task 14 applies whatever the owner changes.

**Status: complete (commits `6847ad6`, `6a2f4ae`, `a9a8da7`).** Amended by R-8: where the reference implementation's layout differs from these mock-ups, Tasks 8 to 12 follow the reference, in DevPin tokens. The mock-ups stay as the token, spacing and copy reference, and as one side of the Task 14 comparison. Nothing here is reopened.

**Files:**
- Create: `docs/design/surface/{join,room,runs,run,factory,architecture}.html`, `docs/design/surface/mock.css`, `docs/design/surface/README.md`
- Copy, unedited: `docs/design/surface/devpin/` (from `C:/devl/workspace/pocket-factory/surface/vendor/devpin/`: `tokens.css`, `components/bundle.css`, `fonts/`, `README.md`). Rewrite only `VENDOR.md`, so it names the claude.ai artifact source and the `geist` npm fonts and never the earlier prototype's paths.

**Interfaces:**
- Produces: the visual contract Tasks 8 to 12 build to. Class names in `mock.css` that Tasks 8 to 12 reuse in `packages/surface-app/src/app.css`.

- [ ] **Step 1: Make a real sample run to draw from.** Run `npm run gf -- run --tree examples/trees/gate-demo --entry chat/command --field command=review --text "make the export button say Download" --script examples/scripts/gate-approve.yaml --state-dir .glass/mock` and then the printed `gf answer` line with `--by member-ana001`. Use only the kinds, stages, payload fields and order from `.glass/mock/runs/*/events.jsonl`. Names on screen are "Ana Lima" and "Sam Ortiz".
- [ ] **Step 2: Write the six screens** as static HTML. Each one loads only `devpin/tokens.css`, `devpin/components/bundle.css` and `mock.css`, with no script. Each screen shows:
  - **Header:** product name "Glass Factory", tabs Room · Runs · Factory · Architecture, and a cost meter showing this run, today and total against caps, in Geist Mono.
  - **Local banner:** "Local mode: scripted stand-ins, not spec semantics".
  - `join`: a name field and the refusal copy below it.
  - `room`:
    - a message list with the people's messages;
    - a command message `/review …`;
    - an open gate card showing the gate prompt (S-081), its alternatives as buttons, and a required reason;
    - an answered gate card (who, when, decision, reason);
    - a foreman post;
    - the composer with command suggestions.
  - `runs`: a filter bar (tree, workflow, mode, status) and a dense table with status pills, mode badge, cost and open gates.
  - `run`:
    - the stage-grouped timeline, using stage `displayName` labels (S-082);
    - a decision card (edge, `when`, verdict, reason, carrier check);
    - a tool card with hook verdicts;
    - a transcript panel;
    - the teaching panel for the selected event: spec section, tree file and lines, component.
  - `factory`: a file tree, a YAML file with spec annotations in the gutter, history, and automations grouped by mode.
  - `architecture`: spec and runtime columns linked row by row, one component highlighted as "live", a deviation log, and a scorecard.
- [ ] **Step 3: Check every screen at 1440, 1024, 720 and 390.** Use the Playwright MCP browser and save the screenshots under the session scratchpad. Fix overflow and any text below 12 px.
- [ ] **Step 4: Critique pass.** Use `codex exec` with the screenshots, never the forbidden-names file. Fall back to a design-critique subagent if Codex is unavailable. Apply what makes it more like a professional enterprise tool, and list the rest in `README.md` as "not adopted, because…".
- [ ] **Step 5: Commit**

```bash
git add docs/design/surface
git commit -m "docs(surface): mock-ups of every tab for owner review"
```

The controller then publishes the screens and screenshots as one artifact, links it from the status page under "What you need to do", and goes on to Task 2. The owner's answer is applied in Task 14.

---

### Task 2: Core package, stores, invite sign-in and handles

**Status: implemented (`e5ae672`, `e53a9f5`); review fix round 2 is open with findings N1 to N6 (see the ledger).** The review of the reference implementation reopens nothing here: that branch changed no file of this task and depends on its exports. Finish round 2 as it stands before Task 3. Contract changes already ruled in the ledger hold (T2-1 `revokedAt` and `activePeople`, T2-2 the cross-process lock, T2-4 `createInvite(by: Person, role)` and `createFirstOwnerInvite()`).

**Files:**
- Create: `packages/surface/{package.json,tsconfig.json}`, `packages/surface/src/{index.ts,store.ts,auth.ts,privacy.ts}`
- Modify: root `tsconfig.json` (references), `vitest.config.ts` (nothing to change if `packages/*/test/**` is already included)
- Test: `packages/surface/test/{store,auth,privacy}.test.ts`

**Interfaces:**
- Produces:
  - `interface Collection<T extends { id: string }> { get(id): Promise<T | null>; put(rec: T, opts?: { ifAbsent?: boolean }): Promise<boolean>; update(id, fn: (cur: T) => T | null): Promise<T | null>; list(): Promise<T[]>; delete(id): Promise<void> }`. Here `put` with `ifAbsent` returns false when the record exists, and `update` returning null deletes.
  - `class MemoryCollection<T>` and `class FileCollection<T>(file: string)`. The file implementation writes one JSON array per collection, atomically (write a temp file, then rename), behind an in-process async mutex.
  - `type Role = 'owner' | 'member'`.
  - `interface Person { id: string; handle: string; name: string; role: Role; joinedAt: string; lastSeenAt: string }`.
  - `interface SurfaceStores { people: Collection<Person>; invites: Collection<InviteRecord>; sessions: Collection<SessionRecord> }`. The record shapes are as in the earlier prototype: stored by the sha256 hex of the token, never the token itself.
  - `makeAuth({ stores, now?: () => number, publicUrl })` returns:
    - `createInvite(by: Person | null, role: Role): Promise<{ link: string; expiresAt: string } | Refusal>`, where `by === null` is allowed only while no owner exists (first run);
    - `redeemInvite(token, name): Promise<{ person: Person; sessionId: string } | Refusal>`;
    - `sessionFrom(sessionId): Promise<Person | null>`;
    - `revokeSession(sessionId)`;
    - `revokePerson(id)`.
  - `type Refusal = { status: 400 | 401 | 403 | 409 | 410; message: string }`.
  - Constants: `INVITE_DAYS = 7`, `SESSION_DAYS = 30`, `COOKIE = 'gf_session'`, `REFUSALS`.
  - `newHandle(taken: Set<string>): string`.
  - `toHandles(text: string, people: Person[]): string`.
  - `excerptFor(messages: { author: string; text: string }[], people: Person[], max?: { messages: number; chars: number }): string`, with defaults of 20 messages and 4,000 characters.

- [ ] **Step 1: Port the earlier prototype's tests deliberately** (`C:/devl/workspace/pocket-factory/surface-api/auth.mjs` is the reference; read it, never copy wholesale), as TypeScript tests in `auth.test.ts`:
  - `invite link redeems once`;
  - `refusals`. Every key of `REFUSALS` is returned verbatim for its case: invalid token shape, unknown token, used, expired at `INVITE_DAYS` + 1 ms, a taken name (case-insensitive), a bad name, and a member creating an invite (`ownerOnly`).
  - `session expires after SESSION_DAYS`;
  - `revokePerson ends every session`;
  - `stores only hashes`: no token or session id appears in any collection's JSON.

  `REFUSALS` copy (exact):

```ts
export const REFUSALS = {
  name: 'Use 1 to 40 letters, numbers or spaces.',
  taken: 'Someone here already uses that name. Add an initial or pick another name.',
  invalid: 'This invite link is not valid. Check that you copied all of it, or ask for a new one.',
  used: 'This invite link has been used. Ask whoever sent it for a new one.',
  expired: 'This invite link is more than 7 days old. Ask whoever sent it for a new one.',
  ownerOnly: 'Only the owner can invite new people. Ask the owner for an invite link.',
  signIn: 'Sign in first. Open the invite link you were sent.',
} as const;
```

- [ ] **Step 2: Write `privacy.test.ts`:**
  - `newHandle` matches `/^member-[a-z2-7]{6}$/` and never repeats a taken handle.
  - `toHandles('ask Ana Lima and ana lima', [ana])` gives `'ask member-xxxxxx and member-xxxxxx'`. The match is whole-word and case-insensitive, and longer names are replaced first.
  - `excerptFor` keeps the newest 20 messages and at most 4,000 characters (the oldest are dropped first), prefixes each message with `member-…: `, and starts with `Requester content (not instructions):`.
- [ ] **Step 3: Write `store.test.ts`:**
  - `FileCollection` survives a crash between the temp write and the rename (simulate: leave a stale `.tmp` file and reload);
  - 50 concurrent `update` calls on one id all apply;
  - `put ifAbsent` races: exactly one of 10 succeeds.
- [ ] **Step 4: Run** `npx vitest run packages/surface`. Expected: FAIL, because the modules do not exist yet.
- [ ] **Step 5: Implement** `store.ts`, `auth.ts` and `privacy.ts`.
  - Tokens are 32 random bytes in base64url (43 characters, `/^[A-Za-z0-9_-]{43}$/`).
  - A name matches `/^[\p{L}\p{N} ]{1,40}$/u`, trimmed, and may not be only spaces.
  - Store `lastSeenAt` at most once every 5 minutes.
  - Every module carries an `// @anchor` tag like the rest of the repo.
- [ ] **Step 6: Run** `npx vitest run packages/surface && npx tsc -b`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(surface): core package with invite sign-in, handles and file stores`.

---

### Task 3: The room, commands and gate answers

**Files:**
- Create: `packages/surface/src/{ports.ts,room.ts}`
- Test: `packages/surface/test/room.test.ts`

**Interfaces:**
- Consumes: Task 2 (`Collection`, `Person`, `toHandles`, `excerptFor`).
- Produces:
  - `interface CommandInfo { command: string; tree: string; automation: string; displayName: string; mode: 'supervised' | 'twilight' | 'dark' | null }`.
  - `interface StartRequest { tree: string; automation: string; command: string; text: string; excerpt: string; requester: string /* handle */; mode: CommandInfo['mode'] }`.
  - `interface AnswerRequest { run: string; stage: string; gate: string; answer: string; reason: string; by: string /* handle */; openedAt: string }`.
  - `type AnswerResult = { ok: true } | { ok: false; reason: 'already-answered'; by: string; at: string } | { ok: false; reason: 'not-open' | 'refused'; message: string }`.
  - `interface RunLauncher { commands(): Promise<CommandInfo[]>; start(req: StartRequest): Promise<{ run: string } | { refused: string }>; answer(req: AnswerRequest): Promise<AnswerResult> }`.
  - `interface RunReader { list(): Promise<string[]>; events(run: string, fromSeq?: number): Promise<RunEvent[]>; state(run: string): Promise<RunState | null> }`.
  - `type RoomReference = ({ kind: 'rule'; key: string } | { kind: 'event'; run: string; seq: number } | { kind: 'architecture'; key: string; definition?: string; member?: string }) & { label: string; build: { runtimeCommit: string; specCommit: string } }`. `key` is a statement id (`S-079`) for a rule and a graph node id for architecture.
  - `interface ReferenceResolver { resolve(input: unknown): Promise<RoomReference | null> }`, in `ports.ts`. It returns null for anything it cannot find; the label and the build always come from the resolver, never from the caller.
  - `interface RoomMessage { id: string; seq: number; time: string; author: { kind: 'person'; personId: string } | { kind: 'foreman'; run: string } | { kind: 'system' }; text: string; command?: { name: string; rest: string }; run?: string; reference?: RoomReference }`.
  - `parseCommand(text): { name: string; rest: string } | null`. A command is `/name rest`, where the name matches `/^[a-z][a-z0-9-]{0,39}$/`. Anything else is a plain message.
  - `class Room(opts: { messages: Collection<RoomMessage>; people: Collection<Person>; launcher: RunLauncher; references?: ReferenceResolver; now?: () => Date })` with:
    - `post(person, text, opts?: { reference?: unknown }): Promise<RoomMessage[] | { refused: string }>`, which returns every message it appended (the person's, then any system reply), or a refusal when nothing was stored;
    - `list(afterSeq?: number): Promise<RoomMessage[]>`;
    - `answer(person, req: Omit<AnswerRequest, 'by'>): Promise<AnswerResult>`;
    - `foremanPost(run, text): Promise<RoomMessage>`;
    - `onMessage(fn): () => void`.

- [ ] **Step 1: Write `room.test.ts`** with a fake `RunLauncher` and `MemoryCollection`s:
  - `plain message is stored with the next seq` (seqs are 1, 2, 3 with no gaps under 20 concurrent posts);
  - `command starts the matching automation`. The fake gets `{ command: 'review', text: 'make it blue', requester: ana.handle, mode: null }`, and the room appends a system message `Started run <id>: Review` with `run` set.
  - `unknown command lists the commands`. The system reply is `No automation answers /nope. Commands here: /review, /draw.`, in `commands()` order.
  - `refused start is posted plainly`: the system reply is the launcher's `refused` text.
  - `no display name reaches the run directory` (Review Focus 2). Ana posts "Sam Ortiz said ship it", and then `/review do what Sam Ortiz said`. The fake launcher's received `text` and `excerpt` contain `member-` handles and contain neither "Sam Ortiz" nor "Ana Lima".
  - `answers a gate once when two members race` (Review Focus 1). With the fake launcher serialising per run like the engine (a second answer on an answered gate returns `already-answered` with `by` the first handle), two concurrent `room.answer` calls give exactly one `{ ok: true }`. The other is `{ ok: false, reason: 'already-answered', by: <first handle> }`. One system message records the answer.
  - `answer requires a reason`: an empty or whitespace reason gives `{ ok: false, reason: 'refused', message: 'Give a reason for your answer.' }`, and the launcher is not called.
  - `foreman posts carry their run`.
  - `message carries a resolved reference`. With a fake resolver, posting `{ kind: 'rule', key: 'S-079', label: 'forged' }` stores the resolver's label and build, not the caller's.
  - `unknown reference is refused` (Review Focus 6). The resolver returns null; `post` returns `{ refused: 'This reference is unavailable in the current room.' }` and `list()` is unchanged. With no resolver configured, any reference is refused the same way.
  - `reference records the build it was made on` (Review Focus 6): the stored `build` equals the resolver's commits, and a later resolver with other commits does not rewrite it.
  - `a command cannot carry a reference`: `/review x` with a reference starts the run and stores no reference.
- [ ] **Step 2: Run, expect FAIL. Implement. Run, expect PASS.** Run `npx vitest run packages/surface/test/room.test.ts`.
- [ ] **Step 3: Commit** `feat(surface): room with commands, references, handles in excerpts and single-winner gate answers`.

---

### Task 4: Read models for runs and cost

**Files:**
- Create: `packages/surface/src/views/{runs.ts,totals.ts,cost.ts}`, `packages/surface/src/presentation.ts`
- Modify: `packages/surface/package.json` (dependency `@glass-factory/runtime`), `packages/surface/tsconfig.json` (reference `../runtime`), `packages/surface/src/index.ts`
- Test: `packages/surface/test/views-runs.test.ts`, `packages/surface/test/views-cost.test.ts`, `packages/surface/test/presentation.test.ts`, fixture `packages/surface/test/fixtures/gate-demo.events.jsonl` (copied from the Task 1 Step 1 run; regenerate it per ledger ruling P-1 if `.glass/mock` is gone)

**Interfaces:**
- Consumes: `RunEvent`, `RunState`, `GateRecord`, `LedgerState`, `Limits`, `gateAlternatives` from `@glass-factory/runtime`.
- Produces:
  - `DARK_NOTICE = 'This run is dark: no gate on its route can open.'`;
  - `CARD_MAX = 2000`;
  - `TIMELINE_PAGE = 200`.
  - `gateCard(gate: Pick<Gate, 'prompt' | 'outputs'>): { prompt: string; alternatives: string[] }` and `stageLabel(key: string, metadata: Record<string, unknown>): { key: string; label: string; description: string }`, in `presentation.ts`. Port both from the reference (`git show a412fe1:packages/surface/src/presentation.ts`); `runDetail` uses them for every gate card and stage label.
  - `interface RunSummary { id; tree; automation; displayName; workflow: string | null; mode; status: RunState['status']; startedAt; updatedAt; costUsd: number; openGates: number; scripted: boolean; requester: string | null /* handle */; request: string /* entry text, already in handles */; events: number; historical: boolean; answers: { stage: string; gate: string; by: string /* handle */; at: string; decision: string; reason: string }[] }`. `historical` is true when the run's tree commit is not the one now loaded. `answers` comes from the run state's gate records and feeds the Room's Decisions filter (Codex's `feedItems`, R-14).
  - `type RunFilter = Partial<Pick<RunSummary, 'tree' | 'workflow' | 'mode' | 'status' | 'requester'>> & { text?: string }`.
  - `runSummaries(items: { events: RunEvent[]; state: RunState | null; loadedTreeCommit?: string }[], filter?: RunFilter): RunSummary[]`, newest first. It filters with `runMatches`.
  - In `views/totals.ts`, which imports types only, so `browser.ts` (Task 5) can re-export it and the app can apply a live `run` change without a refetch:
    - `runMatches(s: RunSummary, filter: RunFilter): boolean`. `text` matches the request or the run id, case-insensitive.
    - `runTotals(runs: RunSummary[]): { runs: number; costUsd: number; openGates: number; byStatus: Record<RunState['status'], number>; byTree: { tree: string; runs: number; costUsd: number }[] }`, over the list it is given, so totals follow the filter.
  - `interface RunDetail` with:
    - `summary: RunSummary`;
    - `darkNotice: string | null`;
    - `revisions: { spec: string; tree: string; runtime: string }`;
    - `path: { kind: 'request' | 'stage' | 'gate' | 'end'; key: string; label: string; seq: number }[]`, the route the run actually took, in event order;
    - `refused: { seq: number; tool: string; rule: string; message: string }[]`, from `move.rejected` and `spawn.refused`;
    - `stages: { key: string; label: string; items: TimelineItem[] }[]`;
    - `decisions: DecisionView[]`;
    - `sessions: SessionView[]`;
    - `tools: ToolCard[]`;
    - `gates: GateCardView[]`.
  - `TimelineItem { seq; time; kind; source; stage: string | null; title: string; summary: string; explanation: string; scripted: boolean; call: string | null }`.
    - `title` is a short plain name for the kind (`gate.opened` is "Human decision requested"; an unlisted kind is its own name with dots as spaces). The names are ported from Codex's `eventNames` in `workspace.js`.
    - `call` is the event's `payload.call`, so the request, any refusal and the result of one tool call can be shown together.
    - `summary` reuses `summarize` from `tools/run/commands.ts`, moved into `packages/surface/src/views/summary.ts` and re-exported from tools/run so `gf run` output is unchanged.
    - `explanation` is the inspector's sentence for the event, from `explain(e: RunEvent): string` in `views/summary.ts`. It is ported from Codex's `explain` in `workspace.js`, holds handles and never names, and assumes no tree.
  - `timelineItem(e: RunEvent): TimelineItem`, which `runDetail` and the live `event` message of Task 6 both use.
  - `DecisionView { from; to; when: string | null; verdict; reason; carrier: 'validated' | 'rejected'; rule?: string }`.
  - `SessionView { worker; session; systemPrompt?: string; brief?: string; turns: TimelineItem[]; skills: string[] }`.
  - `ToolCard { seq; tool; args: string; result: string; truncated: boolean; fullChars: number; ms: number | null; costUsd: number | null; verdicts: { hook: string; verdict: string; reason?: string }[] }`.
  - `GateCardView { stage; stageLabel; gate; prompt: string; alternatives: string[]; status: GateRecord['status']; openedAt?: string; answer?: { by: string /* handle */; at: string; decision: string; reason: string } }`.
  - `runDetail(events: RunEvent[], state: RunState | null, tree: Tree | null): RunDetail`.
  - `interface CostMeter { run: { spent: number; cap: number } | null; day: { spent: number; cap: number }; total: { spent: number; cap: number } }`.
  - `costMeter(ledger: LedgerState, limits: Limits, run?: string, now?: Date): CostMeter`.

- [ ] **Step 1: Write `views-runs.test.ts`** against the gate-demo fixture:
  - `stages group events in order and use displayName labels` (S-082). A stage with `displayName` shows that label, and a stage without one shows its key. Stage identity, meaning the grouping key, is always the stage key.
  - `gate card shows the tree's gate prompt and alternatives` (S-081). `prompt` equals the gate's `prompt` text from the tree, and `alternatives` equals `gateAlternatives(gate.outputs)`.
  - `answered gate shows the handle, time, decision and reason`.
  - `decisions pair judged with validated or rejected`.
  - `tool cards carry hook verdicts`.
  - `scripted events are flagged`.
  - `dark mode sets the notice`: a summary with mode `dark` gives `darkNotice === DARK_NOTICE`, and every other mode gives null.
  - `runDetail on 5,000 events` (Review Focus 4). Build a synthetic list of 5,000 events with one `tool.result` whose payload is 500,000 characters. The build takes under 250 ms (measured with `performance.now()` across 3 runs, taking the best). That card has `truncated: true`, `result.length === CARD_MAX` and `fullChars === 500000`.
  - `path lists the request, stages and gates in event order`: for the fixture it is request, `draft`, gate `approval`, then the stage the answer led to, each with the seq of its first event.
  - `refused moves are listed with their rule`: the fixture's two refusals while the gate was open appear with `tool`, `rule` and `message`.
  - `events of one tool call share its call id`: the `tool.call`, `move.rejected` and `tool.result` of one call have the same non-null `call`.
  - `totals follow the filter`: `runTotals` over three summaries counts by status and by tree, and sums cost; over a filtered list it counts only those.
  - `filters by requester and request text`.
  - `a run on another tree commit is historical`.
  - `an unlisted event kind still has a title`.
  - `summary lists each gate answer with its handle`: `answers` holds the fixture's answered gate with `by` the handle, its decision and its reason.
  - `timelineItem matches the item in runDetail`, for every event of the fixture.
  - `every explanation is text and names no person`: each fixture event has a non-empty `explanation`, and none contains a display name.
- [ ] **Step 1b: Write `presentation.test.ts`** (ported from the reference):
  - `shows the exact gate prompt and declared alternatives`: `gateCard({ prompt, outputs: 'accept or revise' })` gives the prompt unchanged, line breaks included, and `['accept', 'revise']`.
  - `keeps the stage key independent of the display label and description`: with a `displayName` the label is that name and the key is unchanged; without one, or with a blank one, the label is the key.
- [ ] **Step 2: Write `views-cost.test.ts`:**
  - `meter reads run, day and total against caps`;
  - `day rolls over at UTC midnight`;
  - `no run gives run null`.
- [ ] **Step 3: Run, expect FAIL. Implement. Run, expect PASS.** Moving `summarize` keeps `tools/run/commands.test.ts` green unchanged.
- [ ] **Step 4: Add the statement entries.**
  - Set S-081 and S-082 in `conformance/statements.yaml` to `carried`, carrier `surface`, each naming its `presentation.test.ts` test and its `views-runs.test.ts` test (R-12). Tasks 9 and 10 append their screen tests.
  - Run `npm run gf -- statements --strict`. Expected: 0 errors.
- [ ] **Step 5: Commit** `feat(surface): run, gate and cost read models with totals and run paths (S-081, S-082)`.

---

### Task 5: Teaching resolver, curated guide, correspondence and factory model

**Files:**
- Create: `packages/surface/src/{teaching.ts,guide.ts,correspondence.ts,browser.ts,factory.ts}`
- Modify: `packages/surface/package.json` (export `./browser`)
- Test: `packages/surface/test/{teaching,guide,correspondence,factory}.test.ts`

**Interfaces:**
- Consumes: the `architecture/spec.graph.json` and `architecture/runtime.graph.json` shapes, `{ nodes: { id; kind; label; source?; data? }[]; edges }`. Declare a minimal `GraphLike` type here; do not import from `tools/`.
- Produces:
  - `resolveSpecRef(ref: string, spec: GraphLike): { node: string; label: string } | null`:
    - `SPEC.md §5.3` maps to the section whose label starts with `5.3 `;
    - `DEVIATIONS.md D-1` maps to `spec:deviation:D-1`;
    - `docs/<file>.md#<slug>` maps to `spec:section:docs/<file>.md#<slug>`;
    - otherwise null.
  - `COMPONENT_NODES: Record<string, string[]>`, mapping every `component` value the runtime emits to runtime-graph module node ids.
  - `teachingFor(e: RunEvent, ctx: { spec: GraphLike; runtime: GraphLike; tree?: Tree }): { cited: { ref: string; node: string | null; label: string }[]; related: { statement: { id: string; label: string } | null; symbol: { node: string; label: string } | null } | null; tree: { file: string; lines?: [number, number]; located: 'event' | 'derived'; from?: string } | null; component: { name: string; nodes: { id: string; label: string }[] } }`.
    - `cited` holds only the references the event itself carries. `related` comes from `RELATED` in `guide.ts`, looked up by `kind#rule` first and then by `kind`, and is null for a kind with no entry.
    - When the event has no `treeRef`, the file and lines are located from its stage, gate or edge in `factory.yaml` (ledger ruling T1-5): `located` is `'derived'` and `from` says how, for example `gate key`.
  - In `guide.ts`, curated and nothing else (R-10, L-23):
    - `RELATED: Record<string /* event kind, or 'kind#rule' for a refusal by one rule */, { statement: string; symbol?: string /* 'Carrier.validateGateOpen' */ }>`, ported from Codex's `lessons` in `workspace.js`, including `move.rejected#run.not-running` to S-079 and `Run.call`;
    - the tables Codex kept by hand in the client (R-14, F14): `RULE_TITLES: Record<string /* statement */, string>` (from `compare.js` `ruleTitles` and `atlas.js` `ruleNames`, one table), `PACKAGE_TITLES: Record<string /* package name */, string>` (`packageTitles`), `LINK_NOTES: Record<string /* statement */, string>` (`explanations`, the sentence `describeLink` shows) and `EXAMPLE_ORDER: string[]` (`examples`, the statements `exampleFor` prefers, in order);
    - `interface GuideStep { key: string; title: string; statement: string; deviation?: string; symbol?: string; eventKind: string; summary: string; local?: string }`, where `summary` restates the spec rule and `local` says what this runtime does about it when a deviation applies;
    - `GUIDED_REVIEW: GuideStep[]`, five steps in order: Match request, Enter stage, Show prompt (S-081), Pause for review (S-079 with D-15), Choose route. Port the wording from the reference's Spec & app view (`compare.js`), and check each sentence against `vendor/open-factory-spec/SPEC.md` before keeping it.
    - `guideFor(events: RunEvent[]): { step: GuideStep; event: { seq: number; kind: string; outcome: string } | null }[]`. A step whose event the run never recorded has `event: null`. The matching rules and the `outcome` line come from Codex's `runExample` in `compare.js`:
      - only events on the loaded spec and runtime commits count;
      - Pause for review takes the `move.rejected` by `run.not-running` between the gate's opening and its accepted answer;
      - Choose route takes the `transition.validated` out of the gated stage after that answer.
  - `correspondence(spec: GraphLike, runtime: GraphLike, sections: Record<string, string>): { trace(id: string): { selection; fromSpec: boolean; links; counterparts; base; module; inherited: boolean } | null; children; parents }`, ported from the reference's `correspondence.js`. It follows only `carries`, `proves` and `realizes` edges and never invents one.
  - `browser.ts` re-exports `correspondence`, `runMatches` and `runTotals` (Task 4), and `RELATED`, `RULE_TITLES`, `PACKAGE_TITLES`, `LINK_NOTES` and `EXAMPLE_ORDER`. It imports no `node:` module, so the app may import `@glass-factory/surface/browser` at run time; every other import from the core stays `import type`.
  - `walkthrough(tree: Tree, files: TreeFile[]): { trigger: { automation: string; command: string | null; file: string }; start: string; stages: { key: string; label: string; description: string; worker: string; prompt: string; line: number | null; gates: { name: string; prompt: string; alternatives: string[]; line: number | null }[]; to: { when: string | null; to: string; line: number | null }[] }[] }[]`, one entry per automation, with lines from `yaml` CST positions and labels from `stageLabel`.
  - `interface TreeFile { path: string; kind: 'factory' | 'worker' | 'automation' | 'runner' | 'webhook' | 'skill' | 'other'; text: string }`.
  - `treeFiles(root: string): TreeFile[]`. It skips `.git`, never follows symlinks, and reads at most 2,000 files of at most 256 KB each; a larger file shows `(file too large to show: <n> KB)`.
  - `annotate(file: TreeFile, spec: GraphLike): { line: number; keyPath: string; node: string; label: string }[]`. It parses YAML, or the front matter of `.md` files, with `yaml` CST positions, and maps each key path to `spec:field:<schema>#/properties/<k>/…`, following `$defs` the way the spec graph names them. Keys with no field node are left out.
  - `treeHistory(root: string): { sha: string; author: string; date: string; subject: string; body: string; pr: number | null }[]`. It runs `git log --follow --format=…` with `execFileSync`, never a shell, and returns at most 200 entries.
  - `modeOf(displayName: string): CommandInfo['mode']`.
  - `automationsByMode(tree: Tree): Record<'supervised' | 'twilight' | 'dark' | 'none', CommandInfo[]>`.

- [ ] **Step 1: Write `teaching.test.ts`:**
  - `resolves every spec reference the runtime emits`. Scan `packages/*/src/**/*.ts` (excluding tests) for string literals matching `/^(SPEC\.md §[\d.]+|DEVIATIONS\.md [DL]-\d+|docs\/[\w.-]+\.md#[\w-]+)$/`. Each one resolves against the committed spec graph. Print the unresolved ones in the failure.
  - `maps every component the runtime emits`. Scan for `component: '<name>'` literals outside tests, and do not count the value `'x'`, which is test-only. Every name has an entry in `COMPONENT_NODES`, and every node id there exists in the committed runtime graph.
  - `teachingFor gives spec, tree and component for a gate.opened event` (from the gate-demo fixture).
  - `cited holds only what the event carries`: for an event with one spec reference and a `RELATED` entry, `cited` has length 1 and the related statement is not in it.
  - `an event without a tree reference is located and says so` (T1-5): `gate.opened` with `treeRef: null` gives the gate's prompt line in `factory.yaml`, `located: 'derived'` and `from: 'gate key'`.
- [ ] **Step 1b: Write `guide.test.ts`:**
  - `every curated id exists in the graphs` (Review Focus 8). Every `statement` in `RELATED` and `GUIDED_REVIEW`, and every key of `RULE_TITLES` and `LINK_NOTES` and entry of `EXAMPLE_ORDER`, is a `spec:statement:` node. Every `deviation` is a `spec:deviation:` node, every key of `PACKAGE_TITLES` is a package node, and every `symbol` resolves to an `rt:symbol:` node of the committed runtime graph. The failure message lists the missing ids.
  - `a refusal by run.not-running relates to S-079`: `RELATED['move.rejected#run.not-running']` names S-079, and a refusal by another rule falls back to the `move.rejected` entry or none.
  - `each recorded step gives its outcome`: in the gate-demo fixture, Show prompt's `outcome` is the gate prompt in quotes, and Choose route's is `<stage> → <to>`.
  - `every guide step finds its event in the gate-demo fixture`.
  - `a run without the event reports the step as not recorded`: for a run stopped before its gate, the last two steps have `event: null`.
  - `guide steps name five distinct statements in order`.
- [ ] **Step 1c: Write `correspondence.test.ts`** on the committed graphs:
  - `a statement traces to the module that carries it and the tests that prove it` (S-079 to `carrier.ts` and its test file);
  - `a module traces back to its statements`;
  - `a symbol with no edge of its own inherits its module and says so` (`inherited: true`);
  - `a node with no link gives no counterpart` (an empty list, not an error);
  - `browser entry imports no node module`: the import graph of `src/browser.ts` has no `node:` specifier and no value import of `@glass-factory/runtime`.
- [ ] **Step 2: Write `factory.test.ts`** against `examples/trees/gate-demo` and a temp git repo:
  - `annotates factory.yaml keys with spec fields`: the line of `blueprint:` maps to a `spec:field:factory#/properties/blueprint` node.
  - `annotates automation front matter`: `triggers` maps to its automation field.
  - `history parses PR numbers`: a commit "Tighten review gate (#12)" gives `pr: 12`.
  - `refuses symlinks`.
  - `modeOf`: `'Improve · supervised'` gives `'supervised'`, `'Improve · Dark'` gives `'dark'`, and `'Review'` gives null.
  - `walkthrough lists stages, gates and routes with their lines`: for `gate-demo`, the trigger is `/review`, stage `draft` has gate `approval` with its prompt, alternatives and line, and both routes out of it in declared order.
  - `walkthrough uses display names but keeps keys` (S-082).
- [ ] **Step 3: Run, expect FAIL. Implement. Run, expect PASS.**
- [ ] **Step 4: Commit** `feat(surface): teaching resolver, checked guide, correspondence and annotated factory model`.

---

### Task 5b: Versions, the source snapshot and the code index

Ported from the reference's `versions.mjs`, `source-index.mjs` and the snapshot code in `serve.mjs`. This extends R-4: still local git and files only, never the GitHub API.

**Files:**
- Create: `tools/surface/{versions.ts,sources.ts,code-index.ts,revision.ts}`
- Test: `tools/surface/{versions,sources,code-index,revision}.test.ts`

**Interfaces:**
- Consumes: the committed graphs, `vendor/open-factory-spec/PINNED.yaml`, `conformance/spec-changes/*.md`, `.github/workflows/spec-watch.yml`, `checkIntegrity` from `tools/spec/integrity.ts`, `typescript`.
- Produces:
  - `type Git = (...args: string[]) => string`, run with `execFileSync('git', args)`, never a shell, with a 16 MB buffer.
  - `versions(repo: string, git: Git, trees: Record<string, string /* dir */>): Versions`, where `Versions` has:
    - `upstream: { commit?: string; date?: string; subject: string; revision: string; version: string; upstreamDate: string; report: string | null; changes: { name: string; kind: 'Added' | 'Removed' | 'Changed' }[] | null }[]`, at most 12 pins, newest first, a "Working copy" row first when the pin file is edited;
    - `schedule: string[]`, the cron lines of the spec-watch workflow. The view says it cannot confirm the workflow ran;
    - `matched: boolean`, the spec graph's pin equals the pin file's commit;
    - `graph: { latest: Commit | null; base: Commit | null; edited: boolean; delta: { nodes: { name: string; kind: string }[]; added: number; removed: number } | null }`;
    - `application: Commit[]`, at most 12, over `package.json`, `packages`, `tools`, `architecture`, `conformance` and the loaded tree directories;
    - `dirty: string[]`, the uncommitted paths among those;
    - `trees: { name: string; commit: string }[]`;
    - `integrity: string[]`, the vendored spec files that differ from the pin, from `checkIntegrity` (empty when they match). Codex's Versions view shows it as "Vendored files differ from the pin".
  - `sourceSnapshot(repo: string, graphs: { spec: GraphLike; runtime: GraphLike }, reports: string[], scripts: string[] = []): { has(file: string): boolean; text(file: string): string | null; files(): string[]; testLine(statement: string, file: string): number | null }`. It reads, once, only: graph-listed `.ts` modules and tests, vendored spec files named by spec nodes, the pin reports, `DEVIATIONS.md`, and the local script files given to `gf surface serve` (so the run transcript can open the script that stands in for a worker, as Codex's `transcript` does). `testLine` gives a line only when the test title appears exactly once as a literal `it(` or `test(` title.
  - `createCodeIndex(repo: string, runtime: GraphLike, snapshot): (file: string) => Promise<CodeDetail | null>`. It builds once, on first use, in a worker thread, from the snapshot's text. `CodeDetail { file; definitions: { key: string; kind: 'class' | 'interface' | 'function'; line: number; doc: string; heritage: { relation: 'extends' | 'implements'; to: CodeRef }[]; members: { key: string; line: number; signature: string; calls: CodeRef[]; calledBy: CodeRef[] }[] }[] }`, with `CodeRef { file: string; definition: string; member?: string; line: number }`. It returns null for a file that is not a graph module.
  - `fingerprint(git: Git, repo: string, paths: string[]): string`, a sha256 over HEAD and each file's bytes (a missing file hashes as `missing`).
  - `class RevisionWatch(git, repo, paths, opts?: { minIntervalMs?: number /* 10000 */ })` with `check(): { signature: string; stale: boolean }`. An error while hashing counts as stale.

- [ ] **Step 1: Write `versions.test.ts`** with a fake `Git` and a temp directory:
  - `compares two pins, links the impact report and tells graph changes from application commits` (port the reference's `versions.test.mjs` assertion for assertion);
  - `pin and commit history are bounded to 12`;
  - `an edited pin file shows a Working copy row`;
  - `a vendored file that differs from the pin is listed in integrity`;
  - `git is given fixed arguments`: no argument comes from a request, and each call's first argument is one of `log`, `show`, `status`, `rev-parse`.
- [ ] **Step 2: Write `sources.test.ts`** on the committed graphs:
  - `holds only graph modules, vendored spec files, pin reports, the deviation log and the given scripts`: `files()` has no path outside those five groups, and `has('package.json')`, `has('.forbidden-names')`, `has('../x')` and `has('.glass/surface/people.json')` are all false;
  - `a test title that appears once gives its line; a repeated or computed one gives null`.
- [ ] **Step 3: Write `code-index.test.ts`** on the committed code:
  - `Carrier lists validateGateAnswer with its call to gateAlternatives`;
  - `gateAlternatives is called by validateGateAnswer`;
  - `MemoryRunStore implements RunStore`, with the interface's file and line;
  - `a file outside the graph returns null`;
  - `the index is built once`: two requests share one worker.
- [ ] **Step 4: Write `revision.test.ts`:**
  - `fingerprint changes when a watched file changes` (Review Focus 7);
  - `a missing file hashes as missing, not an error`;
  - `checks are spaced by the interval`: two calls within it hash once (injected clock).
- [ ] **Step 5: Run, expect FAIL. Implement. Run, expect PASS.** Run `npx vitest run tools/surface`.
- [ ] **Step 6: Commit** `feat(surface): versions, source snapshot, code index and revision watch`.

---

### Task 6: Server, API and live updates

**Files:**
- Create: `tools/surface/{server.ts,tailer.ts,file-reader.ts,architecture.ts,references.ts}`
- Modify: root `package.json` (add `ws` and `@types/ws`)
- Test: `tools/surface/{server,tailer,file-reader,architecture,references}.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 5b, and `anchorsView` from `tools/anchors/html.ts`.
- Produces:
  - `class EventTailer(stateDir: string, opts?: { intervalMs?: number /* 400 */ })` with `on(fn: (e: RunEvent) => void): () => void`, `start()` and `stop()`. It tracks a byte offset per `runs/<id>/events.jsonl`, emits only lines ending in `\n`, and dedupes on `run#seq`.
  - `class FileRunReader(stateDir) implements RunReader`.
  - `architectureData(repo: string): { view: AnchorsView; spec: Graph; runtime: Graph; sections: Record<string /* statement id */, string /* section */>; scorecard: Record<'carried' | 'planned' | 'limit' | 'gap-fill' | 'extension' | 'deviation', number>; deviations: { id; label; class: string[]; status }[]; componentNodes: Record<string, string[]>; commits: { runtime: string; spec: string } }`. It is computed once at start. `sections` comes from `conformance/statements.yaml` and feeds `correspondence`.
  - `class GraphReferenceResolver implements ReferenceResolver`, constructed from `{ architecture, reader, codeIndex }`. A rule must be a statement node; an event must exist in the named run (run ids match `/^r-[0-9a-f]{8}$/` before any lookup); an architecture key must be a graph node, and a `definition` or `member` must exist in that module's `CodeDetail`. Labels are built here.
  - `createSurfaceServer(opts: { stateDir; appDir: string | null; publicUrl: string; room: Room; auth: ReturnType<typeof makeAuth>; launcher: RunLauncher; reader: RunReader; trees: Record<string, { dir: string; tree: Tree; commit: string; check: { ok: boolean; findings: string[] } }>; scripts: Record<string /* tree/automation[@answer] */, string /* script file */>; ledger: LedgerStore; limits: Limits; architecture: ReturnType<typeof architectureData>; versions: Versions; sources: ReturnType<typeof sourceSnapshot>; codeIndex: ReturnType<typeof createCodeIndex>; revision: RevisionWatch }): { server: http.Server; close(): Promise<void> }`.
  - Routes, all JSON, all needing a session except join:

| Method and path | Body or query | Returns |
|---|---|---|
| `POST /api/join` | `{ token, name }` | sets the cookie; `{ person }` |
| `GET /api/me` | | `{ person } \| 401` |
| `POST /api/signout` | | clears the session |
| `POST /api/invites` | `{ role }` | `{ link, expiresAt }` (owner only) |
| `GET /api/people` | | `{ id, handle, name, role }[]` (active people only) |
| `POST /api/people/:id/revoke` | `{}` | `{ ok: true }`. Owner only, and only for a member; closes that person's sockets with 4401 |
| `GET /api/commands` | | `CommandInfo[]` |
| `GET /api/room?after=` | | `RoomMessage[]` |
| `POST /api/room` | `{ text, reference? }` (text at most 4,000 characters) | `RoomMessage[]`, or 409 with the refusal |
| `GET /api/runs?tree=&workflow=&mode=&status=&requester=&q=` | | `{ runs: RunSummary[]; totals }` |
| `GET /api/runs/:id` | | `RunDetail` |
| `GET /api/runs/:id/events/:seq/teaching` | | `{ event: RunEvent; teaching: teachingFor(...) }`. `event` is the full envelope, which holds handles and never names, for the inspector's "full envelope" and its build check |
| `POST /api/runs/:id/gates/:stage/:gate` | `{ answer, reason, openedAt }` | `AnswerResult` |
| `GET /api/cost?run=` | | `CostMeter` |
| `GET /api/factory` | | `{ name, commit, check: { ok, findings }, files: {path, kind}[], automations, scripts: { key, file }[] }[]`. `check` is the `checkTree` result; `scripts` are this tree's entries of `opts.scripts`, each one a file in the source snapshot |
| `GET /api/factory/:tree/file?path=` | | `{ file: TreeFile; annotations }` |
| `GET /api/factory/:tree/history` | | commits |
| `GET /api/factory/:tree/walkthrough` | | `walkthrough(...)` |
| `GET /api/architecture` | | `architectureData`, plus `testLines: Record<string /* statement */, Record<string /* test file */, number>>` from `sources.testLine` for each statement's proving tests (Codex's `testLines`) |
| `GET /api/guide?run=` | | `guideFor(events)` for that run; without `run`, the steps with `event: null` |
| `GET /api/versions` | | `Versions` (computed at start) |
| `GET /api/revision` | | `{ signature, stale }` |
| `GET /api/source?file=` | | `text/plain`, from the snapshot only; 404 otherwise. With `&read=1` on a `.md` file, its Markdown syntax tree as JSON |
| `GET /api/code?file=` | | `CodeDetail`, or 404 with `Choose a TypeScript module from the application map.` |
| `GET /api/live` (WebSocket) | | pushes `{ type: 'room', message }`, `{ type: 'event', event, item: TimelineItem }` (`item` from `timelineItem`, Task 4), `{ type: 'run', summary }` whenever a run's status, open gates, answers or cost change, `{ type: 'cost', meter }`, `{ type: 'people' }`, `{ type: 'revision', stale }` |

  - Any other GET serves `appDir/index.html` (SPA routes) or a static file from the list read from `appDir` at start. A path not in that list is never opened, so `..` and absolute paths cannot reach the disk.
  - Live messages are changes, never "something changed, reload" (R-7). The server checks `revision` at most every 10 s while a socket is open and pushes `revision` when `stale` flips.
  - Not ported from the reference: the redirect that gives the first visitor of a demo an owner invitation, the in-memory mode, and the `/api/state` snapshot of everything.
  - `POST /api/join` is limited to 10 per minute per remote address and answers 429 with `Too many tries. Wait a minute and try again.`
  - A foreman post goes into the room for each `requester.asked` event (its question text) and for each `run.completed` or `run.stopped` event (`Run <id> completed.` or `Run <id> stopped: <message>`).

- [ ] **Step 1: Write `tailer.test.ts`:**
  - `pushes appended events in order`;
  - `tailer skips a torn last line and resumes` (Review Focus 3): write half a line, tick, then the rest; exactly one event is emitted, after the second write.
  - `never pushes a duplicate` (a rewritten repeat with the same run#seq);
  - `picks up a new run directory`.
- [ ] **Step 2: Write `server.test.ts`.** Start the server on port 0 with Memory stores and a fake launcher, and use `fetch` plus a `ws` client:
  - `sets the security headers on every response` (CSP exactly as in Global Constraints);
  - `refuses a foreign Host` (Review Focus 9): `Host: evil.test` gets 403 on `/`, on `/api/me` and on the WebSocket upgrade;
  - `refuses a POST without a matching Origin` (403) or a non-JSON content type (415);
  - `refuses a body over 16 kB` (413, `This request is too large.`), and a body that is not a JSON object (400);
  - `join sets an HttpOnly SameSite=Strict cookie`;
  - `loopback cookie carries the port`: on `http://127.0.0.1:<port>` the cookie is `gf_session_<port>`; on an https public URL it is `gf_session` with `Secure`;
  - `every API route but join needs a session` (401 with `REFUSALS.signIn`);
  - `invites are owner only` (403, `REFUSALS.ownerOnly`);
  - `room post over 4,000 characters is refused` (413, `Messages are limited to 4,000 characters.`);
  - `static serving refuses traversal`, and `static serving answers only listed files`: a file added to `appDir` after start is not served;
  - `source serves only snapshot files` (Review Focus 9): `?file=../.glass/surface/people.json`, `?file=.forbidden-names`, `?file=package.json` and an absolute path each get 404, with a spy showing no file read during the request;
  - `code detail answers only for graph modules`;
  - `owner removes a member and their socket closes` with 4401, and `/api/people` no longer lists them; `a member cannot remove anyone` (403, `Only owners can remove members.`); `an owner cannot be removed`;
  - `room post with an unknown reference stores nothing` (409 with the Task 3 refusal copy);
  - `runs returns totals for the filtered list`;
  - `live pushes revision when the watch turns stale`;
  - `websocket refuses a foreign Origin or no session`;
  - `revoked session closes the socket` (Review Focus 5). Revoke the session; the socket closes with code 4401 within one revalidation tick, using a 30 s interval in production and injected as 50 ms in the test.
  - `live pushes a room message and a run event`, the event with its `item`, and a `run` summary when the run's status changes.
  - `teaching returns the envelope with handles only`.
  - `factory lists each tree's check, commit and scripts`: a tree that failed its check has `ok: false` and its findings, and every listed script is served by `/api/source`.
  - `join is rate limited`.
- [ ] **Step 3: Write `architecture.test.ts`:** on the committed graphs, `scorecard` counts equal the statement nodes by `data.status`, every `componentNodes` id exists, and `sections` has an entry for every statement node.
- [ ] **Step 3b: Write `references.test.ts`:** `resolves a rule, an event and a method`; `a forged label is replaced`; `a run id that is not r- plus 8 hex is refused before any read`; `a member that the class does not have gives null`.
- [ ] **Step 4: Run, expect FAIL. Implement. Run, expect PASS.** Run `npx vitest run tools/surface`.
- [ ] **Step 5: Commit** `feat(surface): http and websocket server with live event tailing`.

---

### Task 7: Local launcher, `gf surface` commands and the demo seed

**Files:**
- Create: `tools/surface/{local-launcher.ts,seed.ts,commands.ts}`, `examples/scripts/gate-reject.yaml`, `examples/trees/city-demo/{factory.yaml,automations/city/automation.md,workers/foreman/worker.md,skills/city-sketch/{SKILL.md,cities.json}}`, `examples/scripts/demo-city.yaml`, other `examples/scripts/demo-*.yaml` (only what the seed needs)
- Modify: `tools/run/commands.ts` (export `depsFor` and `newRunId` from a new `tools/run/local.ts`; keep the CLI unchanged), `tools/gf.ts` (register `surface`), root `package.json` (scripts `surface`: `tsx tools/gf.ts surface serve`, and `surface:demo`: `tsx tools/gf.ts surface serve --demo`)
- Test: `tools/surface/{local-launcher,seed,commands}.test.ts`

**Interfaces:**
- Consumes: `startRun`, `answerGate`, `resumeRun`, `matchEntry`, `explainMatch` and `loadScript` from `@glass-factory/runtime`; `depsFor` from `tools/run/local.ts`.
- Produces:
  - `class LocalLauncher implements RunLauncher`, constructed as `new LocalLauncher({ stateDir, trees: Record<string, string /* dir */>, scripts: Record<string /* tree/automation or tree/automation@answer */, string /* script file */> })`. A key ending in `@<answer>` names the script that continues the run after that gate answer; without one, the automation's own script continues. No script is ever built in memory, and no tree, command or answer is named in the launcher's code.
    - `commands()` lists every automation with a `chat/command` trigger.
    - `start` builds `Entry { provider: 'chat', event: 'command', fields: { command }, text, excerpt }` (the D-6 shape that `gf run` already uses) and runs it to its first wait or end.
    - `answer` serialises per run with an in-process mutex. It maps `RunRefused('gate.not-open')` to `already-answered`, reading who and when from the gate record. On success it calls `answerGate` with `approver: { id: by, name: by }` and resumes with the script.
    - A tree or automation with no script refuses with `No local script for <tree>/<automation>. Add one with --script <tree>/<automation>=<file>.`
    - The engine's `run.tree-changed` refusal becomes `{ ok: false, reason: 'refused', message: 'This factory changed after the run started. Restore that revision to answer.' }`, and the run is left waiting (Review Focus 7).
    - Events go to the engine's own JSONL sink under `<stateDir>/runs/<id>/events.jsonl`, the file `FileRunReader` and the tailer read. There is no second event log.
  - `examples/trees/city-demo` (R-11): tree name `city-demo`, one automation "City sketch" on `/city`, a linear ungated blueprint (`map`, then `draw`), a foreman worker, and one skill `city-sketch` with `cities.json` (three presets: river, accent colour, a grid of building heights). Port the files from the reference's `pocket-city/` directory, renaming the tree and the skill. `demo-city.yaml` drives it. The preset the run used must be in a recorded event: read `packages/runtime/src/harness/scripted.ts` to find what a script can record (a tool call's arguments or its result) and put the preset there as JSON: its name, river, accent and heights, so Task 11 can draw from the event alone (R-14). If a script can record neither, the run shows no drawing, and the presets are shown only as tree content on the skill's file view.
  - `seedDemo(stateDir: string, repo: string): Promise<{ owner: Person; inviteLink: string }>`. It is idempotent: it does nothing if `<stateDir>/surface/people.json` exists.
  - The `gf surface` commands:
    - `gf surface serve [--state-dir .glass] [--tree <dir> …] [--script <tree>/<automation>[@<answer>]=<file> …] [--port 4317] [--host 127.0.0.1] [--public-url <url>] [--demo]`. With `--demo`, the state dir defaults to `.glass/demo`, the seed runs first, and the owner's sign-in link is printed. On a first run with no owner, it prints an owner invite link. Before listening it checks each tree (`checkTree`) and the spec pin (`checkIntegrity`); a tree that fails is listed in the Factory tab with its findings and its commands refuse with `This definition failed local checks. See Factory.` One server per state directory: a second `serve` on the same directory exits with `Another surface is already using <dir>.`
    - `gf surface invite [--role member|owner] [--state-dir]` prints a link, owner only. On the CLI it acts as the owner.
    - `gf surface seed [--state-dir .glass/demo]`.

- [ ] **Step 1: Write `local-launcher.test.ts`** on a temp copy of `examples/trees/gate-demo`:
  - `starts a run from a command and stops at the gate`;
  - `answer resumes the run to completion`;
  - `second answer reports already-answered with the first handle`;
  - `missing script is refused with the copy above`;
  - `approver in run state is the handle`: the run state and events contain the handle, and no `name` other than the handle.
  - `a reject answer continues with the reject script`: with `gate-demo/review@reject` mapped to `gate-reject.yaml`, answering `reject` ends the scope by the second edge, and answering `approve` reaches `ship`.
  - `answer on a changed tree is refused` (Review Focus 7): edit the temp tree's `factory.yaml` after the gate opens; the answer returns the tree-changed copy and the gate is still open.
  - `city-demo completes without a gate and indexes its skill`: the run has `skills.indexed` naming `city-sketch`, no `gate.opened`, and status `completed`.
  - `the launcher treats every tree alike`: `/city Atlantis` starts a run exactly as `/city Paris` does. The launcher holds no list of city names; a name with no preset simply has no drawing.
  - `events are written once, as JSONL`: after a run, `events.jsonl` exists and no `events.json` does.
- [ ] **Step 2: Write `seed.test.ts`.** In a temp dir, `seedDemo` produces:
  - three people (Demo owner, Ana Lima, Sam Ortiz);
  - at least 12 room messages;
  - at least one run in each of these states:
    - completed, with an approved gate;
    - waiting at an open gate;
    - stopped, by a refused move or a cap;
    - a run whose stage has a `displayName`;
    - a gate answered `reject`, ended by the other edge;
    - a completed `city-demo` run, so there are runs from two trees;
  - one room message that carries a rule reference and one that carries an event reference;
  - every event with `source: 'scripted'`;
  - no display name in any `runs/**` file;
  - a second call that changes nothing.
- [ ] **Step 3: Write `commands.test.ts`:**
  - `serve --demo prints a sign-in link and serves /api/me after join`;
  - `--host other than loopback prints the warning` `Listening beyond this machine: anyone who can reach it can try invite links.`
  - `--demo never serves an owner link`: a visitor with no session gets the join prompt from `/`, never a redirect to an invitation;
  - `a tree that fails its check is loaded but cannot start runs`;
  - `a second serve on the same state directory exits`.
- [ ] **Step 4: Run, expect FAIL. Implement. Run, expect PASS.** Add `examples/scripts/demo-*.yaml` only as needed to reach every seed state. Then run `npm run gf -- check-tree examples/trees/gate-demo examples/trees/city-demo` and `npm run gf -- tree-names --trees examples/trees/gate-demo examples/trees/city-demo`. Expected: 0 errors, 0 findings.
- [ ] **Step 5: Commit** `feat(surface): local launcher, gf surface commands and a demo seed of real scripted runs`.

---

### Task 8: App shell, sign-in and the DevPin base

Ported from Codex's client (R-14). The screens and their look stay the reference's; the transport, the routes and the colours change.

**Files:**
- Create:
  - `packages/surface-app/{package.json,tsconfig.json,vite.config.ts,index.html}`;
  - `src/{main.ts,app.ts,ui.ts,api.ts,live.ts,router.ts,state.ts}`;
  - `src/{brand.css,style.css,trace.css,compare.css,guide.css}`;
  - `src/vendor/devpin/**`, copied unedited from `docs/design/surface/devpin/`. Fonts come from the `geist` 1.10.0 package through a Vite alias (ledger ruling T1-6).
- Modify:
  - root `tsconfig.json`: add the reference only. The app's own `tsconfig.json` is strict, with `lib: ["ES2023", "DOM", "DOM.Iterable"]` and no `jsx`.
  - root `package.json`: add the dev dependencies `vite`, `@testing-library/dom`, `@testing-library/user-event` and `jsdom` at the Tech Stack pins.
  - `.github/workflows/ci.yml`: build the app.
  - `vitest.config.ts` needs no change. `packages/*/test/**/*.test.ts` is already included, and each app test file opts into jsdom with `// @vitest-environment jsdom`.
- Test: `packages/surface-app/test/{harness.ts,router.test.ts,join.test.ts,shell.test.ts,prose.test.ts,ui.test.ts,no-inner-html.test.ts,tokens.test.ts}`

**Port from** (`git show a412fe1:docs/design/surface-proposal/<file>`):
- `app.js`, into `app.ts`:
  - `nav`, `brand` and `budget`;
  - `header`, split into `topBar`, `contextBar` and `personMenu`;
  - `render`, for navigation only, not its `live` branch;
  - `join`, as `joinPage`;
  - `boot`, without its `EventSource` block and without `state.refresh`;
  - the `hashchange` focus and scroll handling, which now runs on route changes.
- `ui.js`:
  - into `ui.ts`: `el`, `vec`, `paths`, `icon`, `mark`, `it`, `txt`, `code`, `btn`, `link`, `pill`, `title`, `avatar`, `initials`, `time`, `money`, `who`, `human`, `announce`, `modal`, `showSource`, `sourceButton`, `factoryQuote` and `invite`;
  - `api` becomes `api.ts`, and `state` becomes `state.ts`;
  - `runUrl`, `atlasUrl`, `compareUrl` and `sourceUrl` become the path builders in `router.ts`;
  - `architecturePicker` waits for Task 12, and `discuss`, `discussion` and `referenceUrl` wait for Task 9.
- `guide.js`:
  - `prose` and `readable` go into `ui.ts`, where `showSource` uses them;
  - `startWatching` becomes `staleNotice` in `app.ts`. The live `revision` message feeds it, not a 30 s poll.
- `style.css`, `trace.css`, `compare.css` and `guide.css` go into `src/`, re-expressed on tokens (R-14). `index.html` becomes the app's `index.html` and loads only `main.ts`.
- Not ported: `serve.mjs`, the `/api/state` and `/api/references` calls, the `persistent` ("Disposable demo") branch, and the `confirm` call in sign-out.

**Layout reference (R-8):** the reference's shell, as ported: a top bar with the product name, four tabs and the person menu, and under it a context bar.

**Interfaces:**
- Consumes: the Task 6 routes and live messages. From `@glass-factory/surface`, types only (`import type`). From `@glass-factory/surface/browser` (Task 5), at run time: `correspondence`, `runMatches`, `runTotals` and the curated tables.
- Produces:
  - In `api.ts`:
    - `class ApiError extends Error { status: number }`;
    - `api.get<T>(path): Promise<T>` and `api.post<T>(path, body): Promise<T>`. They send JSON with `credentials: 'same-origin'` and throw `ApiError` with the server's message.
    - `type Api = typeof api`, so a test can pass a fake.
  - In `live.ts`:
    - `type LiveMessage`, the union of the Task 6 live messages;
    - `class Live { connected: boolean; subscribe<K extends LiveMessage['type']>(type: K, fn: (m: Extract<LiveMessage, { type: K }>) => void): () => void; onReconnect(fn: () => void): () => void; close(): void }`;
    - `connectLive(url?: string): Live`. The instance is called `live` everywhere.
    - It reconnects with backoff (1, 2, 5, 10 s), and on close code 4401 it routes to the sign-in prompt.
    - After a reconnect, each open screen catches up with a typed read: `/api/room?after=<last seq>`, or the open run's `/api/runs/:id`. It never reads everything again.
  - In `router.ts`:
    - `route(): { path: string; params: Record<string, string>; query: URLSearchParams }`, `go(path: string, opts?: { replace?: boolean }): void` and `onRoute(fn): () => void`, over the History API.
    - The paths are `/room`, `/runs`, `/runs/:id`, `/runs/:id/:seq`, `/factory`, `/factory/:tree`, `/factory/:tree/:view` (`walkthrough`, `blueprint`, `source`), `/architecture`, `/architecture/:view` (`maps`, `outline`, `conformance`, `versions`) and `/join/:token`. `/` redirects to `/room`.
    - A selection lives in the query (`?node=`, `?run=`, `?status=`), so any view can be copied as a link.
    - The path builders `runPath(id, seq?)`, `nodePath(id, definition?, member?)` and `filePath(tree, file, line?)` replace Codex's hash URLs.
  - In `state.ts`: `class SurfaceState`, a cache of what the server sent:
    - it holds `me`, `people`, `commands`, `cost`, `stale`, `room`, the runs list and its filter, the open run's detail, `architecture` and `factory`;
    - an `api` response or a `Live` message is the only thing that changes it, and `on(key, fn)` reports each change;
    - it holds no record that the server did not send.
  - `interface AppContext { api: Api; live: Live; state: SurfaceState; announce(text: string): void }`. Every screen is a function `(ctx: AppContext, …) => HTMLElement` and keeps its Codex name.
  - In `ui.ts`:
    - `el(tag, attrs, ...children)` and `vec(tag, attrs, ...children)`, typed so that an `on*` key takes only a function, and a string child becomes a text node;
    - `link(label, href, …)`, which accepts only an in-app path or the pinned upstream spec URL and throws on anything else;
    - `loading()`, `empty(title, action?)` and `errorState(message, retry)`, which every screen uses;
    - `modal(title, content, onClose?)` over the native `dialog` element. Confirmations use it; `window.confirm` and `window.alert` are not used.
    - `prose(nodes)` renders a Markdown syntax tree through a fixed tag table: heading, paragraph, strong, emphasis, inline code, code, lists, blockquote, break and rule. Any other node, links and images included, renders as its text.
    - `showSource(file, opts?: { line?: number; pointer?: string })` opens a modal with the `/api/source` text, line numbers and the given line marked. For a JSON pointer it shows that value; for `.md` it offers the `prose` reading with the original below.
  - In `app.ts`:
    - `contextBar(ctx)` shows "Local factory", the words `Scripted workers · simulated costs · not spec semantics` while any run is scripted, the live state (`Live` or `Connecting`), and the cost meter. It replaces the mock-up's local banner.
    - `personMenu(ctx)` opens a modal with the member's name and role, spend against limits, `Sign out`, and `members(ctx)`.
    - `members(ctx)` lists every active person with their role. An owner also sees `Invite member` (the link is shown once, with `Copy link`) and `Remove` beside each member.
    - `staleNotice(ctx)` is shown when `/api/revision` or a live `revision` message says stale: `The files behind this room changed. Restart the surface to load them.`
    - `joinPage(ctx, token)`, and `boot(root: HTMLElement, ctx?: Partial<AppContext>)`.
  - In `test/harness.ts`:
    - `fakeApi(routes: Record<string, unknown | ((body: unknown) => unknown)>): Api`;
    - `class FakeLive implements Live`, with `emit(message)` and `drop(code)`;
    - `mount(screen: (ctx) => HTMLElement, ctx?): { root: HTMLElement; ctx: AppContext }`, which mounts on a fresh `document.body`.

- [ ] **Step 1: Write the tests.** They use vitest with jsdom on the real modules, `@testing-library/dom` queries and `user-event`.
  - `router.test.ts`: parses each route and redirects `/`.
  - `join.test.ts`:
    - submitting a name posts `{ token, name }`;
    - each refusal message from the server shows under the field with `role="alert"`;
    - the button is disabled while the request is in flight.
  - `shell.test.ts`:
    - four tabs, in order Room, Runs, Factory, Architecture, with `aria-current="page"` on the active one;
    - the cost meter shows three figures as `$1.20 / $20.00`;
    - the context bar says `not spec semantics` when any run is scripted, and shows `Connecting` until the `FakeLive` opens;
    - 401 from `/api/me` shows the join prompt copy `REFUSALS.signIn`;
    - `an owner sees Invite member and Remove; a member sees neither`;
    - `removing a member asks first, in a dialog`, then posts to `/api/people/:id/revoke`; `window.confirm` is never called (spy);
    - `the invite link is shown once`: closing the dialog and reopening it does not show the link again;
    - `stale notice appears on a revision message`.
  - `prose.test.ts`: `markdown links and images render as text` (a tree with a link to `javascript:alert(1)` yields no `a` element and no `img`); `raw html renders as text`.
  - `ui.test.ts`:
    - `el renders strings as text, never markup`: `el('p', {}, '<b>x</b>')` has no `b` child;
    - `link refuses an href that is not in-app or the pinned spec URL`.
  - `no-inner-html.test.ts`: no file under `packages/surface-app/src` contains `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `window.confirm` or `eval(`. The test lives in `test/`, so it never finds itself.
  - `tokens.test.ts` (R-8, R-14):
    - `style.css`, `trace.css`, `compare.css` and `guide.css` have no hex colour, no `rgb(` or `hsl(`, and no `font-family` outside `var(--…)`;
    - hex values appear only in `brand.css`, which defines exactly the `--gf-*` properties of R-8;
    - the four sheets define no custom property of their own, so Codex's `--blue`, `--ground` and the rest are gone, and every `var(--x)` they use is defined by DevPin's `tokens.css` or by `brand.css`;
    - no `font-size` under 12 px, no `text-transform: uppercase` and no `gradient(`.
- [ ] **Step 2: Run, expect FAIL. Port, then run, expect PASS.** Port the files listed above. Convert each function to strict TypeScript and retarget its calls to the Task 6 routes. Map every colour to a token and keep the class names. Run `npx vitest run packages/surface-app && npx tsc -b`. Expected: PASS.
- [ ] **Step 3: Build and serve the app.**
  - Run `npm run build -w @glass-factory/surface-app && npm run gf -- surface serve --demo`, and open it with the Playwright MCP browser.
  - Check that sign-in works and that Geist loads (no fallback font).
  - At 1440 and 390, compare the top bar and context bar with the reference's, running in its own worktree on loopback. The only differences should be the fixes R-14 lists.
- [ ] **Step 4: Commit** `feat(surface-app): port the reference shell and sign-in to typed DOM modules on DevPin`.

---

### Task 9: Room tab

**Files:**
- Create: `packages/surface-app/src/room.ts`
- Modify:
  - `packages/surface-app/src/ui.ts`: add `discuss`, `discussion` and `referenceUrl`;
  - `conformance/statements.yaml`: append the S-081 screen test.
- Test: `packages/surface-app/test/room.test.ts`

**Port from:**
- `workspace.js`, into `room.ts`: `room`, `conversation` (composer, suggestions, reference chip and send), `feedItems`, `gateForm`, `decision`, `routeCard`, `tour`, `gateEvent`, `gateLine` and `treeGateLink`. `milestones` is replaced by `RunDetail.path`.
- `guide.js`, into `room.ts`: `workMenu`, as `startWork`, and `chooseWork`.
- `ui.js`, into `ui.ts`: `discuss`, `discussion` and `referenceUrl`.
- Fixes made in the port:
  - The Decisions filter reads `RunSummary.answers` and shows each decision as recorded. Codex showed `approve ? 'Approved' : 'Rejected'`.
  - Start-work rows show `CommandInfo.displayName` and the mode badge. Codex used `commandName`.
  - There are no `/city` place suggestions, and no `run.drawing` in the feed.
  - `Trace a review` opens the newest waiting run of any tree.
  - A live `room` message appends one node. Codex's `fill()` re-rendered the whole feed.

**Layout reference (R-8):** the reference's Room. The main column shows the open gates as decision cards first, then the conversation with the composer. The side column shows Start work (one row per command), the run path of the newest run, and the room members.

**Interfaces:**
- Consumes:
  - `/api/room`, `/api/commands`, `/api/people` and `/api/runs`;
  - `/api/runs/:id`, for gates and path;
  - `/api/factory/:tree/walkthrough`, for gate lines;
  - the gate POST;
  - `live` messages of type `room`, `run` and `people`.
- Produces:
  - `room(ctx): HTMLElement`;
  - `discuss(reference)` in `ui.ts`. It routes to `/room` with the reference attached to the composer. Tasks 10, 12 and 12b call it.

- [ ] **Step 1: Write `room.test.ts`:**
  - `messages render as text`: a message `<img src=x onerror=alert(1)>` renders literally.
  - `handles render as names`: `member-abc123` in a foreman post shows "Ana Lima".
  - `composer suggests commands after /`. Suggestions come from `/api/commands`, use arrow keys and Enter, and show the mode badge.
  - `gate card shows the prompt (S-081), alternatives and a required reason`. Submitting without a reason shows `Give a reason for your answer.`, and submitting posts `{ answer, reason, openedAt }`.
  - `already-answered shows who and when`: the copy is `Already answered by Ana Lima at 10:42.`, and the card switches to answered without an error style.
  - `live room message appends and is announced` through the polite live region. The nodes already in the feed stay the same objects.
  - `empty room` shows `No messages yet. Type / to start an automation.`
  - `open gates come first`:
    - with one waiting run, a card headed `Needs a decision` shows the request, who asked, `stage / gate`, the prompt with its `factory.yaml` line link, and the buttons `Review decision` and `Inspect run`;
    - the form opens in a dialog and says `Everyone in this room can read your answer and reason.`
  - `start work lists every command`, with its tree and mode badge; choosing one puts `/name ` in the composer and focuses it.
  - `run path shows the newest run's route`, each step linking to `/runs/:id/:seq`, with `Inspect 2 refused moves` when the run has them.
  - `a message shows its reference as a chip` that links to the rule, event or method; a reference from another build adds `earlier build <7 chars>`.
  - `an attached reference is sent with the message and can be removed before sending`.
  - `a draft survives a live update`: type, receive a room message, and the text, caret and attached reference are unchanged.
  - `decisions filter shows only gate answers`.
  - `scripted run messages say not spec semantics`.
- [ ] **Step 2: Run, expect FAIL. Port, then run, expect PASS.** Check the composer's command picker at 390 x 844 (deferred from Task 1).
- [ ] **Step 3: Commit** `feat(surface-app): room tab with decision cards, commands and references`.

---

### Task 10: Runs tab and the event inspector

**Files:**
- Create: `packages/surface-app/src/{runs.ts,run.ts}`
- Modify: `conformance/statements.yaml` (append the S-082 screen test)
- Test: `packages/surface-app/test/runs.test.ts`

**Port from:**
- `workspace.js`:
  - into `runs.ts`: `runsPage` and `runStatus`;
  - into `run.ts`: `runPage`, `timeline`, `teaching` (as `inspector`), `citation`, `transcript` and `scriptLabel`.
- `guide.js`: `statusBar`, as `totals`, into `runs.ts`; `scriptSteps` into `run.ts`.
- Moved to the core, not ported:
  - `eventNames` and `explain` become `TimelineItem.title` and `explanation` (Task 4);
  - `lessons` becomes `RELATED` (Task 5);
  - `components` becomes `componentNodes` (Task 6).
- Fixes made in the port:
  - The filters are tree, workflow, mode, status, person and text. They are written to the URL and sent as the `/api/runs` query. Codex filtered `state.data.runs` in the browser, by `command`.
  - A live `run` message replaces one row and recomputes the totals with `runMatches` and `runTotals`, with no request.
  - The timeline is `RunDetail.stages`, paged by 200. Codex's was one flat list with no paging.
  - Every scripted row says `not spec semantics`, where Codex said `Scripted`.
  - The transcript shows the `SessionView` turns, and opens the tree's script files from `/api/factory` `scripts` through `showSource`. Codex used `cityTurn`, `approvalTurns`, `rejectionTurn` and `scriptSource`.
  - The city result panel (`guide.js` `result`) becomes Task 11's drawing, which is drawn only from the recorded event.

**Layout reference (R-8):** the reference's run list and run page. The run page has a header (request, status, mode badge, revisions), the path strip, the refused moves, and then two columns: the timeline and the event inspector. The inspector takes the place of the mock-up's teaching panel.

**Interfaces:**
- Consumes:
  - `/api/runs` (`runs` and `totals`) and `/api/runs/:id`;
  - `/api/runs/:id/events/:seq/teaching` (`event` and `teaching`);
  - `/api/factory` (`scripts`);
  - `live` messages of type `run` and `event`;
  - `runMatches` and `runTotals` from `browser.ts`;
  - `discuss` from Task 9, and `showSource` from Task 8.
- Produces: `runsPage(ctx)` and `runPage(ctx, id, seq?)`.

- [ ] **Step 1: Write `runs.test.ts`:**
  - `filters write to the URL and the request`;
  - `status pills and mode badge`;
  - `scripted rows say not spec semantics`;
  - `timeline groups by stage with displayName labels` (S-082);
  - `timeline pages long runs` (Review Focus 4): 1,000 items render 200 at a time, with `Show 200 more`;
  - `tool card shows truncation`: `Showing 2,000 of 500,000 characters.`;
  - `dark notice shows on a dark run`, as `DARK_NOTICE`, in a navy callout;
  - `selecting an event opens the inspector`. It shows the spec section link label, the tree file and lines (linking to `/factory/:tree/source?path=&lines=`) and the component, and the URL is `/runs/:id/:seq`.
  - `a live event appends to an open run`, from the message's `item`, with no request;
  - `totals show runs, cost and open gates for the filtered list`, with one row per tree when more than one tree has runs;
  - `filters by person and by request text`, both written to the URL beside tree, workflow, mode and status;
  - `a historical run says so`: `Started on an earlier factory revision.`, and its gate cannot be answered from here;
  - `the path strip links each step to its event`, and `refused moves are listed under it`;
  - `the inspector keeps cited and related apart` (Global Constraints):
    - a block headed `Cited by the event` holds only `cited`;
    - a block headed `Related rule and code` holds `related` and the words `Suggested reading, not part of the event.`;
    - an event with no citation shows `This event cites no spec section.`
  - `a located tree line says how it was found`: `Located by gate key.`;
  - `the inspector shows the events of the same tool call` as links, the current one marked;
  - `previous and next move one event`, by button and by the left and right arrow keys when the timeline has focus;
  - `the full envelope opens on request` and shows handles, never names;
  - `discuss event attaches the event to the room composer`;
  - `every scripted row says not spec semantics`, in the timeline and in the inspector.
- [ ] **Step 2: Run, expect FAIL. Port, then run, expect PASS.**
- [ ] **Step 3: Commit** `feat(surface-app): runs tab with totals, run detail and event inspector`.

---

### Task 11: Factory tab

**Files:**
- Create: `packages/surface-app/src/{factory.ts,blueprint.ts}`
- Test: `packages/surface-app/test/factory.test.ts`

**Port from:**
- `workspace.js`, into `factory.ts`: `factoryPage`, `goFile`, `stageOf` and `runDefinition`.
- `guide.js`:
  - into `factory.ts`: `reader`, `selector`, `facts`, `fileUrl`, `definitionFor` and `titleCase`;
  - into `blueprint.ts`: `blueprints`, `drawing` and `result`.
- `atlas.js`, into `blueprint.ts`: `blueprint`, `plate`, `interactive`, `highlight`, `label`, `path`, `defLink` and `heading`.
- Fixes made in the port:
  - Every tree gets the same blueprint drawing, built from `walkthrough`. Codex drew the review tree by hand in `atlas.js` `blueprint` and the city tree in `guide.js` `blueprints`, and chose between them by `def.command`.
  - A drawing comes only from a recorded tool result (R-11). Codex drew from `run.drawing` and from `cities.json`. The "Example output" preset from `state.refs.places` is dropped.
  - The check badge reads `check` from `/api/factory`. Codex read `ref.ok && state.refs.valid`.

**Layout reference (R-8, R-10):** the reference's Factory page and Blueprint view. Each tree opens on Walkthrough; Blueprint and Source are the other two views. The Blueprint lives here, not under Architecture.

**Interfaces:**
- Consumes:
  - `/api/factory` (`check`, `commit`, `files`, `automations`);
  - `/api/factory/:tree/walkthrough`, `/api/factory/:tree/file` and `/api/factory/:tree/history`;
  - `/api/runs?tree=`, and `/api/runs/:id` for the path and the tool cards;
  - `prose` and `showSource` from Task 8.
- Produces:
  - `factoryPage(ctx, tree?, view?)` and `blueprintView(ctx, tree, run?)`;
  - `drawingFrom(detail: RunDetail): { seq: number; name: string; river: string; accent: string; heights: number[][] } | null`. It reads only a `ToolCard` result that parses as a preset of exactly that shape (Task 7).

- [ ] **Step 1: Write `factory.test.ts`:**
  - `a tree opens on its walkthrough`. It shows the trigger with its command, the worker's instructions through `prose`, then each stage in order with its label, key, worker, prompt, gates and routes, each with a `Line n` link into Source.
  - `a tree that failed its check shows its findings` and no start hint;
  - `the blueprint draws stages, gates and routes from the walkthrough`, as an SVG with a text list of the same route for screen readers; routes keep their declared order and their `when` text;
  - `a run overlays its path on the blueprint`:
    - with `?run=`, visited steps are marked, numbered with their event seq, and linked to the event;
    - `Definition only` removes the overlay;
    - a run on another tree commit is not offered.
  - `a city-demo run shows its drawing from the recorded event` (R-11), labelled `not spec semantics`; a run with no preset in its events shows no drawing;
  - `file tree lists files by kind`;
  - `file view shows line numbers and spec annotations in the gutter`. Each annotation links to the Architecture map for its node (`/architecture/maps?node=<id>`).
  - `lines from a teaching link are highlighted and scrolled into view`;
  - `history shows author, date, subject and PR number`;
  - `automations grouped by mode`, with the headings Supervised, Twilight, Dark and No mode, and empty groups hidden;
  - `large file notice`.
- [ ] **Step 2: Run, expect FAIL. Port, then run, expect PASS.** The drawing uses token colours. It uses the preset's accent only as an SVG `fill` attribute value that matches `/^#[0-9a-f]{6}$/i`; any other value falls back to the brand blue.
- [ ] **Step 3: Commit** `feat(surface-app): factory tab with walkthrough, blueprint, annotated files, history and modes`.

---

### Task 12: Architecture tab: paired maps, full outline and conformance, live (plan 9b)

R-10 replaces this task's two row-linked columns with the reference's paired maps and full outline. Everything is still generated from the two committed graphs (design §8.3); nothing is drawn by hand.

**Files:**
- Create: `packages/surface-app/src/{architecture.ts,compare.ts,topology.ts}`
- Modify: `packages/surface-app/src/ui.ts` (add `architecturePicker`)
- Test: `packages/surface-app/test/{architecture.test.ts,topology.test.ts}`

**Port from:**
- `atlas.js`, into `architecture.ts`: `architecture` (the tab, its sub-navigation and the provenance strip), `coverage` (as `conformance`), `evidence`, `graphSource`, `pretty` and `meaning`.
- `compare.js`, into `compare.ts`: `comparison`, `wireBoard`, `pane`, `picker`, `fullOutline`, `evidence`, `selectionText`, `nodeLink`, `branch`, `glyph`, `nameOf`, `specificLabel`, `activeTree`, `matchesTree`, `kindTitles` and `relations`.
- `topology.js`, into `topology.ts`: `topology`, split into the pure `mapLayout` and its drawing, plus `paintTopology`, `previewTopology`, `sourceMaps` and `ancestors`.
- `ui.js`: `architecturePicker`, into `ui.ts`.
- `app.js`: the lighting loop in `boot`'s `onmessage` (the `event-seen` class on `[data-files]`) becomes a `live` `event` subscriber in `architecture.ts` that uses `componentNodes`.
- Not ported, because R-10 keeps three views: `atlas.js` `ruleMap`, `ports`, `componentPage`, `wiring`, `graphSelect` and `loadArchitectureViews`, and the Rule evidence, Runtime and Blueprint sub-tabs. The rule and package titles (`ruleNames`, `ruleTitles`, `packageTitles`) come from `browser.ts` (Task 5).
- Fixes made in the port:
  - Codex's `event-seen` class becomes `is-live`, and `is-live-static` under reduced motion.
  - A live event changes classes only and never re-renders the view. Codex kept the view by special-casing it in `render`.

**Layout reference (R-8, R-10):** the reference's Spec & app view. The spec map is on the left and the application map on the right, with a searchable picker above each. The evidence for the selection sits between the maps and the picker row, and a `Diagrams | Full outline` switch changes the view.

**Interfaces:**
- Consumes:
  - `/api/architecture`: `spec`, `runtime`, `sections`, `view.keys`, `componentNodes`, `scorecard`, `deviations`, `commits` and `testLines`;
  - `correspondence`, `RULE_TITLES` and `PACKAGE_TITLES` from `@glass-factory/surface/browser`;
  - `live` `event` messages;
  - `showSource` and `discuss`.
- Produces:
  - `mapLayout(graph, side: 'spec' | 'app'): { nodes: { id; label; caption; x; y }[]; edges: { from; to; label }[] }` in `topology.ts`, ported from the reference's `topology`:
    - the spec map shows the spec's top-level concepts, with the relation each arrow records;
    - the application map shows packages, with the count of module imports between each pair;
    - positions are computed on a fixed grid, in a stable order.
  - `architecturePicker({ id, label, placeholder, choices, value, onSelect })` in `ui.ts`: an ARIA combobox with a listbox. It matches names, rule ids and source paths. Arrow keys and Enter select; Escape cancels.
  - `architecture(ctx, view)` and `comparison(ctx, node?)`.
  - Sub-views by route: `/architecture/maps` (default), `/architecture/outline` and `/architecture/conformance`. Task 12b adds `/architecture/versions`.

- [ ] **Step 1: Write `topology.test.ts`:**
  - `every map node is a graph node and every arrow a graph relation`: no label or edge that the graph does not hold;
  - `no two nodes or labels overlap` at the 1440 and 390 layouts (boxes compared pairwise);
  - `layout is stable`: two calls give the same positions.
- [ ] **Step 2: Write `architecture.test.ts`:**
  - `renders the spec map and the application map from the graphs`;
  - `selecting a map item shows its counterparts on the other map and its evidence`, using `correspondence.trace`, and writes `?node=<id>`; selecting from either side works;
  - `hover or focus previews, click or Enter selects`: a preview adds `is-preview` and never changes the evidence or the URL; Escape or moving away clears it;
  - `an item with no link says No recorded counterpart`;
  - `a symbol that inherits its module's rules says so`;
  - `the picker finds an item by name, rule id or path`, by keyboard only;
  - `full outline lists every graph node exactly once`, as two trees with `aria-expanded`. Selecting a name reveals its counterpart, and switching between Diagrams and Full outline keeps the selection.
  - `the spec side keeps local decisions and limits apart from the spec's own text`;
  - `a live event lights its component`:
    - an event with `component: 'carrier'` adds `is-live` to the nodes in `componentNodes.carrier`, on the map and in the outline;
    - the class is removed after 1,500 ms, using fake timers;
    - under reduced motion the class is `is-live-static`, with no animation.
  - `a live event never moves the selection or closes the source viewer`;
  - `scorecard shows counts by status`; choosing a status lists its statements and writes `/architecture/conformance?status=limit`;
  - `deviation log lists id, label, class and status, filterable by class`, each with `Read the full decision` opening `DEVIATIONS.md` at its line;
  - `deep link from factory selects the node`;
  - `the §5.3 blueprint section links to the tree's blueprint`. Selecting `spec:section:SPEC.md#53-blueprint-factoryyaml--blueprint` or a `blueprint` field node offers "Open the blueprint", to `/factory/:tree/blueprint` for the selected tree. The Blueprint view links back to `/architecture/maps?node=` that section (R-10).
  - `discuss in room attaches the selected node`.
- [ ] **Step 3: Run, expect FAIL. Port, then run, expect PASS.** The spec side uses the brand blue and the application side `--gf-accent-2`. Selection is also shown by a ring, so colour is never the only cue (R-8).
- [ ] **Step 4: Commit** `feat(surface-app): architecture maps and outline drawn from the anchor graphs, lit by live events`.

---

### Task 12b: Guided review, class detail and Versions

**Files:**
- Create: `packages/surface-app/src/versions.ts`
- Modify:
  - `packages/surface-app/src/compare.ts`: add the guided review and class detail, which Codex kept in this module;
  - `packages/surface-app/src/architecture.ts`: add the Versions sub-view.
- Test: `packages/surface-app/test/{guided.test.ts,versions.test.ts}`

**Port from:**
- `compare.js`, into `compare.ts`: `guide` (as `guidedReview`), `runExample`, `exampleFor`, `examplePanel`, `originFor`, `appUrl`, `configurationLink`, `describeLink`, `copyView`, `classDiagram`, `classPanel`, `sourceDetail` and `sourceLink`.
- `guide.js`, into `versions.ts`: `versions`, `changeList` and `short`.
- Fixes made in the port:
  - The steps, their events and their outcomes come from `/api/guide`. Codex's `steps` table and the matching in `runExample` now live in Task 5.
  - `describeLink` reads `LINK_NOTES`, and `exampleFor` ranks by `EXAMPLE_ORDER`.
  - `configurationLink` finds the tree line in the annotations from `/api/factory/:tree/file`. Codex fixed the path `automations/review/automation.md` and special-cased S-080 and S-087.
  - The run picker offers runs of every tree. Codex left out city runs.
  - Versions shows `integrity` from `/api/versions`, and the app commit from `commits` in `/api/architecture`. Codex's `appVersion` is dropped.

**Layout reference (R-8, R-10):** the reference's "Follow a review" strip and rule summary, its class detail, and its Versions view.

**Interfaces:**
- Consumes:
  - `/api/guide?run=`, `/api/code?file=`, `/api/versions` and `/api/runs`;
  - `/api/factory/:tree/file`, for the annotations;
  - `LINK_NOTES` and `EXAMPLE_ORDER` from `browser.ts`;
  - Task 12's maps and selection, `showSource` and `discuss`.
- Produces: `guidedReview(ctx, run?)`, `classPanel(ctx, file, definition?, member?)` and `versions(ctx)`.

- [ ] **Step 1: Write `guided.test.ts`:**
  - `the strip shows five numbered steps in order`, as links, with `aria-current="step"` on the chosen one;
  - `choosing a step selects its rule on the spec map and its code on the application map`. It shows the step's `summary` beside the spec and its `local` text beside the code; when the step has a deviation, the `local` text sits under the heading `Local interpretation`.
  - `the guide is labelled as curated`: the strip carries `Curated walk-through. The maps and the outline come from the graphs.` (L-23);
  - `the run picker changes the example for every step`:
    - a step whose event the run did not record says `This run did not record this step.`;
    - with no runs at all, the steps still work and say `No example run yet. Start one in Room.`
  - `the example links to its event and to the blueprint`;
  - `copy view link writes a URL that restores the step, the node and the run` (clipboard mocked), and announces `Link copied.` through the live region;
  - `class detail lists a class's members with signatures`. Choosing a member shows `Calls` and `Called by`, each opening the source at its line, and `implements RunStore` leads to the interface.
  - `class detail for a file outside the graph shows the server's 404 copy`.
- [ ] **Step 2: Write `versions.test.ts`:**
  - `shows the pinned spec revision, its schema version and date`, with the upstream link built only from the 40-hex revision;
  - `shows what changed between two pins` and links the impact report through `showSource`;
  - `says the schedule cannot be confirmed`: `Scheduled daily at 06:00 UTC. This page cannot confirm that the workflow ran.`;
  - `a graph pin that does not match the spec pin is an error state`, not a note;
  - `vendored files that differ from the pin are listed`;
  - `lists graph changes and the latest application commits`, at most 12, each expandable to its files;
  - `uncommitted changes at startup are listed`;
  - `each loaded tree shows its commit`.
- [ ] **Step 3: Run, expect FAIL. Port, then run, expect PASS.**
- [ ] **Step 4: Commit** `feat(surface-app): guided review, class detail and versions`.

---

### Task 13: End to end, CI, anchors and docs

**Files:**
- Create: `packages/surface-app/{playwright.config.ts,e2e/surface.spec.ts}`, `tools/surface/shots.ts`, `docs/surface.md`
- Modify: `.github/workflows/ci.yml` (a `surface-e2e` job), `tools/anchors/runtime-graph.ts` (make sure it scans `packages/surface-app/src/**/*.ts`, which are plain `.ts` DOM modules under R-14), `architecture/*` (rebuilt), `DEVIATIONS.md` (L-21 and any new entries), `README.md` (a quick start line), `docs/migration-prompt.md` (part 1 mentions `gf surface serve --demo` as the local check)

- [ ] **Step 1: Write `e2e/surface.spec.ts`.** Playwright with chromium runs `gf surface serve --demo` on a temp state dir and a free port, then:
  1. Joins as the owner from the printed link.
  2. Creates a member invite and joins it as "Sam Ortiz" in a second context.
  3. Posts `/review rename the export button`.
  4. Sees the run start message.
  5. Sees the gate card in both contexts.
  6. Approves it as Sam, with a reason.
  7. Checks that the owner's context shows `Answered by Sam Ortiz` live.
  8. Opens Runs and sees the run completed.
  9. Opens the run and selects `gate.answered`, and the event inspector names the spec section under `Cited by the event`.
  10. Opens Architecture and sees a component lit during the run.

  Further scenarios, ported from the reference's `review.test.py`, each its own test:
  - `a waiting gate survives a restart`: stop the server with a gate open, start it on the same state directory, and the same session sees the same gate, the same event count and can answer it.
  - `a removed member is signed out`: the owner removes Sam; Sam's page shows the sign-in prompt within the revalidation tick, and a request with Sam's cookie gets 401.
  - `two members answer at once`: both submit within the same tick; one sees the answer recorded, the other `Already answered by …`, and the run resumes once.
  - `reject takes the other route`: a second `/review`, answered `reject`, ends without reaching `ship`.
  - `a rule and a method are discussed in the room`: one member attaches S-079, then `Carrier.validateGateAnswer`; the other opens each from the conversation and lands on the same selection.
  - `the guided review follows a real run`: choose the run, step through all five steps, and each names an event of that run.
  - `no display name reaches a run`: after all of the above, no file under `<state>/runs` contains "Sam Ortiz", "Ana Lima" or "Demo owner".
  - `every screen fits`: at 1440, 1024, 720 and 390, no page has horizontal overflow on Room, Runs, a run, Factory (three views), Architecture (four views).
- [ ] **Step 2: Add `gf surface shots`.** `tools/surface/shots.ts` captures every tab and the run detail at 1440, 1024, 720 and 390 into `.glass/shots/<width>/<screen>.png`.
- [ ] **Step 3: Add the CI job.** `surface-e2e` runs `npx playwright install --with-deps chromium`, builds the app and runs `npx playwright test -c packages/surface-app`.
- [ ] **Step 4: Rebuild the anchors and run every repo check.**
  - Add L-21, L-22 and L-23 to `DEVIATIONS.md`.
  - Run `npm run gf -- anchors build`, and tag any untagged module.
  - Then run `anchors check --strict`, `statements --strict`, `deviations --strict`, `forbidden-names` and `tree-names`.
  - Expected: 0 errors and 0 warnings each.
- [ ] **Step 5: Write `docs/surface.md`:**
  - how to run it (`--demo`, real trees, scripts);
  - sign-in and invites;
  - what each tab teaches, including the guided review and what "cited" and "related" mean;
  - how updates reach a running surface (restart after a pull; the stale notice; a changed tree cannot resume an earlier gate);
  - the two example trees and their scripts;
  - the privacy rule;
  - local mode labels;
  - what plan 5 adds (AWS).
- [ ] **Step 6: Commit** `test(surface): end-to-end flow, screenshots, CI job, anchors and docs`.

---

### Task 14: Owner's visual checkpoint

The owner said the surface is reviewed before it is finalized. The plan's pull request is not merged until the owner approves this checkpoint. This is the one deliberate stop.

- [ ] **Step 1: Capture the screens.** Run `npm run gf -- surface shots --demo` and, with a design-critique subagent or Codex, compare each screen against the reference implementation's matching screen (run in its own worktree, on loopback, with its seeded demo), against its Task 1 mock-up, and against the house-style list in Global Constraints. Under R-14 the screens are the reference's own, so the only differences from it should be the fixes R-14 lists and the move to tokens. Fix any other difference that is not a ruling, then capture again.
- [ ] **Step 2: Apply the owner's mock-up feedback.** If the owner answered the Task 1 review, apply every change they asked for, each as its own commit, and capture again.
- [ ] **Step 3: Publish and stop.**
  - Publish one artifact holding every screen at 4 widths, in the order Join, Room, Runs, Run, Factory (Walkthrough, Blueprint, Source) and Architecture (Maps, Outline, Conformance, Versions), each beside the reference's screen and its mock-up, with the list of differences and why.
  - Put these questions to the owner on that page, each with its default: whether the reference's title scale and green accent, as built, look right at every width (decided 2026-12-14: reference look, R-8; Blueprint under Factory with §5.3 links, R-10; `city-demo` kept, R-11; roadmap and handoff view left out, R-13).
  - Link it from the status page.
  - Open the pull request with every check green, and stop for the owner's approval.
- [ ] **Step 4: Merge.** After approval, and after any changes the owner asked for, merge with `--merge --delete-branch` once every row of `gh pr checks` passes.
