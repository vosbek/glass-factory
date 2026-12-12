# The surface and the Architecture tab (plans 3 + 9b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One shared, invite-only surface where members start factory runs from a room, answer gates, and watch every run, tree file and component, with the Architecture tab drawn from the anchor graphs and lighting up live. It runs locally against the engine with scripted stand-ins, and a demo seed fills it with real sample runs.

**Architecture:** The work is split into three layers.
- **`packages/surface`** is framework-free and has no node:http or React in it. It holds:
  - invite sign-in, people, handles and privacy;
  - the room and its commands;
  - read models built from `RunEvent[]` and `RunState`: run lists, run detail, cost meter, the teaching resolver and factory annotations;
  - ports for launching runs and reading them.
- **`tools/surface/`** binds that core to node:http and `ws`, with file stores under `<state-dir>/surface/` and a local launcher that drives the plan 2 engine with the scripted harness. It also provides the `gf surface serve|invite|seed|shots` commands.
- **`packages/surface-app`** is a React 19 single-page app built with Vite and styled only with vendored DevPin CSS. It imports the core's view-model types as types only, so the server and the UI share one definition.

The surface on AWS (CloudFront + S3, WebSocket API, Lambda handlers over the same core, DynamoDB stores) is plan 5's first task. The ports here are shaped for it.

**Tech Stack:** Node 22, TypeScript strict NodeNext, vitest 2.1. Exact pins:
- `react` 19.3.1, `react-dom` 19.3.1, `@types/react` 19.3.3, `@types/react-dom` 19.3.0;
- `vite` 8.4.2, `@vitejs/plugin-react` 6.3.1;
- `ws` 8.23.2, `@types/ws` 8.18.2;
- `@testing-library/react` 16.3.3, `@testing-library/user-event` 14.6.15, `jsdom` 31.2.0;
- `@playwright/test` 1.66.0.

No Tailwind, no component library, no router library, no state library.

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

New ids start at D-31 and L-21. At minimum: **L-21**, "The surface is served locally until plan 5 puts it on AWS".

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
  - Light white ground, one brand blue as the only accent, navy for small callouts, and state pills for state.
  - Radii and shadows come from tokens. The page is at most five top-level tabs: Room, Runs, Factory and Architecture now; Improvement arrives in plan 7.
  - The look is professional enterprise SaaS:
    - an app shell with a top tab bar;
    - dense tables and an 8 px grid;
    - real empty, loading and error states;
    - numbers in Geist Mono.
  - **Never:** emoji, gradients as decoration, hero banners, tracked-caps eyebrows, oversized rounded cards, or illustration filler.
  - **Copy:** sentence case, buttons are verbs of two words at most, and no marketing voice.
- **Accessibility.** WCAG 2.1 AA contrast, which the tokens already clear. Everything works from the keyboard, with a visible focus ring. Live updates go through one polite `aria-live` region. Motion respects `prefers-reduced-motion`.
- **Breakpoints.** Every screen is usable at 1440, 1024, 720 and 390 px wide.
- **Untrusted text.** Room messages, tree files, event payloads and graph labels are rendered as text. `dangerouslySetInnerHTML` is forbidden; a test greps `packages/surface-app/src` for it.
- **Server security.**
  - **CSP:** `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
  - **Headers:** `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
  - **Session cookie:** `gf_session`, with `HttpOnly; SameSite=Strict; Path=/`, plus `Secure` when the public URL is https.
  - **Requests:** every non-GET request needs `Content-Type: application/json` and an `Origin` equal to the public URL's origin. The WebSocket upgrade checks both the cookie and the Origin.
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

---

## File structure

```
packages/surface/                     framework-free core (no node:http, no React)
  package.json, tsconfig.json
  src/index.ts                        public API
  src/store.ts                        Collection<T> port, MemoryCollection, FileCollection
  src/auth.ts                         invites, sessions, people, refusal copy
  src/privacy.ts                      handles, toHandles, excerptFor
  src/room.ts                         RoomMessage, parseCommand, Room (post, list, gate answers, foreman posts)
  src/ports.ts                        RunLauncher, RunReader, CommandInfo, AnswerRequest/Result
  src/views/runs.ts                   runSummaries, runDetail, DARK_NOTICE, CARD_MAX
  src/views/cost.ts                   costMeter
  src/teaching.ts                     resolveSpecRef, COMPONENT_NODES, teachingFor
  src/factory.ts                      treeFiles, annotate, treeHistory, automationsByMode, modeOf
  test/*.test.ts
packages/surface-app/                 React SPA (Vite)
  package.json, tsconfig.json, vite.config.ts, index.html
  src/main.tsx, src/App.tsx, src/router.ts
  src/api/client.ts, src/api/live.ts
  src/vendor/devpin/…                 vendored, unedited
  src/app.css                         surface-specific CSS on DevPin tokens
  src/shell/{Header,CostMeter,LocalBanner,PersonMenu,States}.tsx
  src/join/JoinPage.tsx
  src/room/{RoomTab,MessageList,Composer,GateCard}.tsx
  src/runs/{RunsTab,RunList,RunDetail,Timeline,DecisionCard,ToolCard,TranscriptPanel,TeachingPanel}.tsx
  src/factory/{FactoryTab,FileView,History,Automations}.tsx
  src/architecture/{ArchitectureTab,GraphColumns,Scorecard,DeviationLog}.tsx
  src/**/*.test.tsx
  e2e/surface.spec.ts, playwright.config.ts
tools/surface/
  commands.ts                         gf surface serve|invite|seed|shots
  server.ts                           createSurfaceServer (node:http + ws)
  tailer.ts                           EventTailer
  file-reader.ts                      FileRunReader (RunReader over <state>/runs)
  local-launcher.ts                   LocalLauncher (RunLauncher over the engine)
  seed.ts                             seedDemo
  architecture.ts                     architectureData (graphs + anchorsView + scorecard)
  shots.ts                            Playwright screenshots of every tab at 4 widths
  *.test.ts
examples/scripts/demo-*.yaml          scripts the seed drives (added in Task 7)
docs/design/surface/                  mock-ups (Task 1)
docs/surface.md                       how to run it, what each tab teaches
```

---

### Task 1: Mock-ups for the owner's review

The owner reviews the look before the surface is finalized. This task produces static mock-ups early, so the review can happen while the core is built. Tasks 8 to 12 build to them, and Task 14 applies whatever the owner changes.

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
  - `interface RoomMessage { id: string; seq: number; time: string; author: { kind: 'person'; personId: string } | { kind: 'foreman'; run: string } | { kind: 'system' }; text: string; command?: { name: string; rest: string }; run?: string }`.
  - `parseCommand(text): { name: string; rest: string } | null`. A command is `/name rest`, where the name matches `/^[a-z][a-z0-9-]{0,39}$/`. Anything else is a plain message.
  - `class Room(opts: { messages: Collection<RoomMessage>; people: Collection<Person>; launcher: RunLauncher; now?: () => Date })` with:
    - `post(person, text): Promise<RoomMessage[]>`, which returns every message it appended (the person's, then any system reply);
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
- [ ] **Step 2: Run, expect FAIL. Implement. Run, expect PASS.** Run `npx vitest run packages/surface/test/room.test.ts`.
- [ ] **Step 3: Commit** `feat(surface): room with commands, handles in excerpts and single-winner gate answers`.

---

### Task 4: Read models for runs and cost

**Files:**
- Create: `packages/surface/src/views/{runs.ts,cost.ts}`
- Test: `packages/surface/test/views-runs.test.ts`, `packages/surface/test/views-cost.test.ts`, fixture `packages/surface/test/fixtures/gate-demo.events.jsonl` (copied from the Task 1 Step 1 run)

**Interfaces:**
- Consumes: `RunEvent`, `RunState`, `GateRecord`, `LedgerState`, `Limits`, `gateAlternatives` from `@glass-factory/runtime`.
- Produces:
  - `DARK_NOTICE = 'This run is dark: no gate on its route can open.'`;
  - `CARD_MAX = 2000`;
  - `TIMELINE_PAGE = 200`.
  - `interface RunSummary { id; tree; automation; displayName; workflow: string | null; mode; status: RunState['status']; startedAt; updatedAt; costUsd: number; openGates: number; scripted: boolean }`.
  - `runSummaries(items: { events: RunEvent[]; state: RunState | null }[], filter?: Partial<Pick<RunSummary, 'tree' | 'workflow' | 'mode' | 'status'>>): RunSummary[]`, newest first.
  - `interface RunDetail` with:
    - `summary: RunSummary`;
    - `darkNotice: string | null`;
    - `stages: { key: string; label: string; items: TimelineItem[] }[]`;
    - `decisions: DecisionView[]`;
    - `sessions: SessionView[]`;
    - `tools: ToolCard[]`;
    - `gates: GateCardView[]`.
  - `TimelineItem { seq; time; kind; source; summary: string; scripted: boolean }`, where `summary` reuses `summarize` from `tools/run/commands.ts`, moved into `packages/surface/src/views/summary.ts` and re-exported from tools/run so `gf run` output is unchanged.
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
- [ ] **Step 2: Write `views-cost.test.ts`:**
  - `meter reads run, day and total against caps`;
  - `day rolls over at UTC midnight`;
  - `no run gives run null`.
- [ ] **Step 3: Run, expect FAIL. Implement. Run, expect PASS.** Moving `summarize` keeps `tools/run/commands.test.ts` green unchanged.
- [ ] **Step 4: Add the statement entries.**
  - Set S-081 and S-082 in `conformance/statements.yaml` to `carried`, with these tests named and carrier `surface`.
  - Run `npm run gf -- statements --strict`. Expected: 0 errors.
- [ ] **Step 5: Commit** `feat(surface): run, gate and cost read models (S-081, S-082)`.

---

### Task 5: Teaching resolver and factory model

**Files:**
- Create: `packages/surface/src/{teaching.ts,factory.ts}`
- Test: `packages/surface/test/{teaching,factory}.test.ts`

**Interfaces:**
- Consumes: the `architecture/spec.graph.json` and `architecture/runtime.graph.json` shapes, `{ nodes: { id; kind; label; source?; data? }[]; edges }`. Declare a minimal `GraphLike` type here; do not import from `tools/`.
- Produces:
  - `resolveSpecRef(ref: string, spec: GraphLike): { node: string; label: string } | null`:
    - `SPEC.md §5.3` maps to the section whose label starts with `5.3 `;
    - `DEVIATIONS.md D-1` maps to `spec:deviation:D-1`;
    - `docs/<file>.md#<slug>` maps to `spec:section:docs/<file>.md#<slug>`;
    - otherwise null.
  - `COMPONENT_NODES: Record<string, string[]>`, mapping every `component` value the runtime emits to runtime-graph module node ids.
  - `teachingFor(e: RunEvent, ctx: { spec: GraphLike; runtime: GraphLike }): { spec: { ref: string; node: string | null; label: string }[]; tree: { file: string; lines?: [number, number] } | null; component: { name: string; nodes: { id: string; label: string }[] } }`.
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
- [ ] **Step 2: Write `factory.test.ts`** against `examples/trees/gate-demo` and a temp git repo:
  - `annotates factory.yaml keys with spec fields`: the line of `blueprint:` maps to a `spec:field:factory#/properties/blueprint` node.
  - `annotates automation front matter`: `triggers` maps to its automation field.
  - `history parses PR numbers`: a commit "Tighten review gate (#12)" gives `pr: 12`.
  - `refuses symlinks`.
  - `modeOf`: `'Improve · supervised'` gives `'supervised'`, `'Improve · Dark'` gives `'dark'`, and `'Review'` gives null.
- [ ] **Step 3: Run, expect FAIL. Implement. Run, expect PASS.**
- [ ] **Step 4: Commit** `feat(surface): teaching resolver and annotated factory model`.

---

### Task 6: Server, API and live updates

**Files:**
- Create: `tools/surface/{server.ts,tailer.ts,file-reader.ts,architecture.ts}`
- Modify: root `package.json` (add `ws` and `@types/ws`)
- Test: `tools/surface/{server,tailer,file-reader,architecture}.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 5, and `anchorsView` from `tools/anchors/html.ts`.
- Produces:
  - `class EventTailer(stateDir: string, opts?: { intervalMs?: number /* 400 */ })` with `on(fn: (e: RunEvent) => void): () => void`, `start()` and `stop()`. It tracks a byte offset per `runs/<id>/events.jsonl`, emits only lines ending in `\n`, and dedupes on `run#seq`.
  - `class FileRunReader(stateDir) implements RunReader`.
  - `architectureData(repo: string): { view: AnchorsView; spec: Graph; runtime: Graph; scorecard: Record<'carried' | 'planned' | 'limit' | 'gap-fill' | 'extension' | 'deviation', number>; deviations: { id; label; class: string[]; status }[]; componentNodes: Record<string, string[]> }`. It is computed once at start.
  - `createSurfaceServer(opts: { stateDir; appDir: string | null; publicUrl: string; room: Room; auth: ReturnType<typeof makeAuth>; launcher: RunLauncher; reader: RunReader; trees: Record<string, { dir: string; tree: Tree }>; ledger: LedgerStore; limits: Limits; architecture: ReturnType<typeof architectureData> }): { server: http.Server; close(): Promise<void> }`.
  - Routes, all JSON, all needing a session except join:

| Method and path | Body or query | Returns |
|---|---|---|
| `POST /api/join` | `{ token, name }` | sets the cookie; `{ person }` |
| `GET /api/me` | | `{ person } \| 401` |
| `POST /api/signout` | | clears the session |
| `POST /api/invites` | `{ role }` | `{ link, expiresAt }` (owner only) |
| `GET /api/people` | | `{ id, handle, name, role }[]` |
| `GET /api/commands` | | `CommandInfo[]` |
| `GET /api/room?after=` | | `RoomMessage[]` |
| `POST /api/room` | `{ text }` (at most 4,000 characters) | `RoomMessage[]` |
| `GET /api/runs?tree=&workflow=&mode=&status=` | | `RunSummary[]` |
| `GET /api/runs/:id` | | `RunDetail` |
| `GET /api/runs/:id/events/:seq/teaching` | | `teachingFor(...)` |
| `POST /api/runs/:id/gates/:stage/:gate` | `{ answer, reason, openedAt }` | `AnswerResult` |
| `GET /api/cost?run=` | | `CostMeter` |
| `GET /api/factory` | | `{ name, files: {path, kind}[], automations }[]` |
| `GET /api/factory/:tree/file?path=` | | `{ file: TreeFile; annotations }` |
| `GET /api/factory/:tree/history` | | commits |
| `GET /api/architecture` | | `architectureData` |
| `GET /api/live` (WebSocket) | | pushes `{ type: 'room', message }`, `{ type: 'event', event }`, `{ type: 'run', summary }`, `{ type: 'cost', meter }` |

  - Any other GET serves `appDir/index.html` (SPA routes) or a static file from `appDir`, refusing `..` and absolute paths.
  - `POST /api/join` is limited to 10 per minute per remote address and answers 429 with `Too many tries. Wait a minute and try again.`
  - A foreman post goes into the room for each `requester.asked` event (its question text) and for each `run.completed` or `run.stopped` event (`Run <id> completed.` or `Run <id> stopped: <message>`).

- [ ] **Step 1: Write `tailer.test.ts`:**
  - `pushes appended events in order`;
  - `tailer skips a torn last line and resumes` (Review Focus 3): write half a line, tick, then the rest; exactly one event is emitted, after the second write.
  - `never pushes a duplicate` (a rewritten repeat with the same run#seq);
  - `picks up a new run directory`.
- [ ] **Step 2: Write `server.test.ts`.** Start the server on port 0 with Memory stores and a fake launcher, and use `fetch` plus a `ws` client:
  - `sets the security headers on every response` (CSP exactly as in Global Constraints);
  - `refuses a POST without a matching Origin` (403) or a non-JSON content type (415);
  - `join sets an HttpOnly SameSite=Strict cookie`;
  - `every API route but join needs a session` (401 with `REFUSALS.signIn`);
  - `invites are owner only` (403, `REFUSALS.ownerOnly`);
  - `room post over 4,000 characters is refused` (413, `Messages are limited to 4,000 characters.`);
  - `static serving refuses traversal`;
  - `websocket refuses a foreign Origin or no session`;
  - `revoked session closes the socket` (Review Focus 5). Revoke the session; the socket closes with code 4401 within one revalidation tick, using a 30 s interval in production and injected as 50 ms in the test.
  - `live pushes a room message and a run event`.
  - `join is rate limited`.
- [ ] **Step 3: Write `architecture.test.ts`:** on the committed graphs, `scorecard` counts equal the statement nodes by `data.status`, and every `componentNodes` id exists.
- [ ] **Step 4: Run, expect FAIL. Implement. Run, expect PASS.** Run `npx vitest run tools/surface`.
- [ ] **Step 5: Commit** `feat(surface): http and websocket server with live event tailing`.

---

### Task 7: Local launcher, `gf surface` commands and the demo seed

**Files:**
- Create: `tools/surface/{local-launcher.ts,seed.ts,commands.ts}`, `examples/scripts/demo-*.yaml` (only what the seed needs)
- Modify: `tools/run/commands.ts` (export `depsFor` and `newRunId` from a new `tools/run/local.ts`; keep the CLI unchanged), `tools/gf.ts` (register `surface`)
- Test: `tools/surface/{local-launcher,seed,commands}.test.ts`

**Interfaces:**
- Consumes: `startRun`, `answerGate`, `resumeRun`, `matchEntry`, `explainMatch` and `loadScript` from `@glass-factory/runtime`; `depsFor` from `tools/run/local.ts`.
- Produces:
  - `class LocalLauncher implements RunLauncher`, constructed as `new LocalLauncher({ stateDir, trees: Record<string, string /* dir */>, scripts: Record<string /* tree/automation */, string /* script file */> })`.
    - `commands()` lists every automation with a `chat/command` trigger.
    - `start` builds `Entry { provider: 'chat', event: 'command', fields: { command }, text, excerpt }` (the D-6 shape that `gf run` already uses) and runs it to its first wait or end.
    - `answer` serialises per run with an in-process mutex. It maps `RunRefused('gate.not-open')` to `already-answered`, reading who and when from the gate record. On success it calls `answerGate` with `approver: { id: by, name: by }` and resumes with the script.
    - A tree or automation with no script refuses with `No local script for <tree>/<automation>. Add one with --script <tree>/<automation>=<file>.`
  - `seedDemo(stateDir: string, repo: string): Promise<{ owner: Person; inviteLink: string }>`. It is idempotent: it does nothing if `<stateDir>/surface/people.json` exists.
  - The `gf surface` commands:
    - `gf surface serve [--state-dir .glass] [--tree <dir> …] [--script <tree>/<automation>=<file> …] [--port 4317] [--host 127.0.0.1] [--public-url <url>] [--demo]`. With `--demo`, the state dir defaults to `.glass/demo`, the seed runs first, and the owner's sign-in link is printed. On a first run with no owner, it prints an owner invite link.
    - `gf surface invite [--role member|owner] [--state-dir]` prints a link, owner only. On the CLI it acts as the owner.
    - `gf surface seed [--state-dir .glass/demo]`.

- [ ] **Step 1: Write `local-launcher.test.ts`** on a temp copy of `examples/trees/gate-demo`:
  - `starts a run from a command and stops at the gate`;
  - `answer resumes the run to completion`;
  - `second answer reports already-answered with the first handle`;
  - `missing script is refused with the copy above`;
  - `approver in run state is the handle`: the run state and events contain the handle, and no `name` other than the handle.
- [ ] **Step 2: Write `seed.test.ts`.** In a temp dir, `seedDemo` produces:
  - three people (Demo owner, Ana Lima, Sam Ortiz);
  - at least 12 room messages;
  - at least one run in each of these states:
    - completed, with an approved gate;
    - waiting at an open gate;
    - stopped, by a refused move or a cap;
    - a run whose stage has a `displayName`;
  - every event with `source: 'scripted'`;
  - no display name in any `runs/**` file;
  - a second call that changes nothing.
- [ ] **Step 3: Write `commands.test.ts`:**
  - `serve --demo prints a sign-in link and serves /api/me after join`;
  - `--host other than loopback prints the warning` `Listening beyond this machine: anyone who can reach it can try invite links.`
- [ ] **Step 4: Run, expect FAIL. Implement. Run, expect PASS.** Add `examples/scripts/demo-*.yaml` only as needed to reach every seed state.
- [ ] **Step 5: Commit** `feat(surface): local launcher, gf surface commands and a demo seed of real scripted runs`.

---

### Task 8: App shell, sign-in and the DevPin base

**Files:**
- Create: `packages/surface-app/{package.json,tsconfig.json,vite.config.ts,index.html}`, `src/{main.tsx,App.tsx,router.ts,app.css}`, `src/api/{client.ts,live.ts}`, `src/shell/{Header,CostMeter,LocalBanner,PersonMenu,States}.tsx`, `src/join/JoinPage.tsx`, `src/vendor/devpin/**` (copied unedited from `docs/design/surface/devpin/`)
- Modify: root `tsconfig.json` (reference, `jsx: react-jsx`, `lib: dom`), `vitest.config.ts` (include `packages/*/src/**/*.test.tsx`, `esbuild: { jsx: 'automatic' }`), `.github/workflows/ci.yml` (build the app)
- Test: `src/shell/shell.test.tsx`, `src/join/join.test.tsx`, `src/router.test.ts`, `src/no-inner-html.test.ts`

**Interfaces:**
- Consumes: the Task 6 routes; types only from `@glass-factory/surface` (`import type`).
- Produces:
  - `api.get<T>(path): Promise<T>` and `api.post<T>(path, body): Promise<T>`, which send JSON with `credentials: 'same-origin'` and throw `ApiError { status; message }` with the server's message.
  - `useLive(): { connected: boolean; subscribe(type, fn) }`. It reconnects with backoff (1, 2, 5, 10 s), and on close code 4401 it routes to the sign-in prompt.
  - `useRoute(): { path: string; params: Record<string, string>; go(path: string): void }`, over the History API. The paths are `/room`, `/runs`, `/runs/:id`, `/runs/:id/:seq`, `/factory`, `/factory/:tree`, `/architecture` and `/join/:token`; `/` redirects to `/room`.
  - `<Loading/>`, `<Empty title action?/>` and `<ErrorState message retry/>` in `States.tsx`. Every tab uses them.

- [ ] **Step 1: Write the tests** (jsdom, Testing Library):
  - `router.test.ts`: parses each route and redirects `/`.
  - `join.test.tsx`:
    - submitting a name posts `{ token, name }`;
    - each refusal message from the server shows under the field with `role="alert"`;
    - the button is disabled while the request is in flight.
  - `shell.test.tsx`:
    - four tabs, in order Room, Runs, Factory, Architecture, with `aria-current="page"` on the active one;
    - the cost meter shows three figures as `$1.20 / $20.00`;
    - the local banner shows when any run is scripted;
    - 401 from `/api/me` shows the join prompt copy `REFUSALS.signIn`.
  - `no-inner-html.test.ts`: no file under `packages/surface-app/src` contains `dangerouslySetInnerHTML` or `innerHTML`.
- [ ] **Step 2: Run, expect FAIL. Implement to the Task 1 mock-ups. Run, expect PASS.**
- [ ] **Step 3: Build and serve the app.** Run `npm run build -w @glass-factory/surface-app && npm run gf -- surface serve --demo`, open it with the Playwright MCP browser, and check that sign-in works and that the header matches `docs/design/surface/room.html` at 1440 and 390.
- [ ] **Step 4: Commit** `feat(surface-app): app shell, sign-in and DevPin base`.

---

### Task 9: Room tab

**Files:**
- Create: `packages/surface-app/src/room/{RoomTab,MessageList,Composer,GateCard}.tsx`
- Test: `src/room/room.test.tsx`

**Interfaces:**
- Consumes: `/api/room`, `/api/commands`, `/api/people`, `/api/runs/:id` (gates), the gate POST, and `useLive`.

- [ ] **Step 1: Write `room.test.tsx`:**
  - `messages render as text`: a message `<img src=x onerror=alert(1)>` renders literally.
  - `handles render as names`: `member-abc123` in a foreman post shows "Ana Lima".
  - `composer suggests commands after /`. Suggestions come from `/api/commands`, use arrow keys and Enter, and show the mode badge.
  - `gate card shows the prompt (S-081), alternatives and a required reason`. Submitting without a reason shows `Give a reason for your answer.`, and submitting posts `{ answer, reason, openedAt }`.
  - `already-answered shows who and when`: the copy is `Already answered by Ana Lima at 10:42.`, and the card switches to answered without an error style.
  - `live room message appends and is announced` through the polite live region.
  - `empty room` shows `No messages yet. Type / to start an automation.`
- [ ] **Step 2: Run, expect FAIL. Implement to `docs/design/surface/room.html`. Run, expect PASS.**
- [ ] **Step 3: Commit** `feat(surface-app): room tab with commands and gate cards`.

---

### Task 10: Runs tab and the teaching panel

**Files:**
- Create: `packages/surface-app/src/runs/{RunsTab,RunList,RunDetail,Timeline,DecisionCard,ToolCard,TranscriptPanel,TeachingPanel}.tsx`
- Test: `src/runs/runs.test.tsx`

- [ ] **Step 1: Write `runs.test.tsx`:**
  - `filters write to the URL and the request`;
  - `status pills and mode badge`;
  - `scripted rows say not spec semantics`;
  - `timeline groups by stage with displayName labels` (S-082);
  - `timeline pages long runs` (Review Focus 4): 1,000 items render 200 at a time, with `Show 200 more`;
  - `tool card shows truncation`: `Showing 2,000 of 500,000 characters.`;
  - `dark notice shows on a dark run`, as `DARK_NOTICE`, in a navy callout;
  - `selecting an event opens the teaching panel`, with the spec section link label, the tree file and lines (linking to `/factory/:tree?path=&lines=`) and the component, and the URL is `/runs/:id/:seq`;
  - `a live event appends to an open run`.
- [ ] **Step 2: Run, expect FAIL. Implement to `docs/design/surface/runs.html` and `run.html`. Run, expect PASS.**
- [ ] **Step 3: Commit** `feat(surface-app): runs tab, run detail and teaching panel`.

---

### Task 11: Factory tab

**Files:**
- Create: `packages/surface-app/src/factory/{FactoryTab,FileView,History,Automations}.tsx`
- Test: `src/factory/factory.test.tsx`

- [ ] **Step 1: Write `factory.test.tsx`:**
  - `file tree lists files by kind`;
  - `file view shows line numbers and spec annotations in the gutter`. Each annotation links to the Architecture tab row for its node (`/architecture#<hashKey>`, using the anchors page's hash key format).
  - `lines from a teaching link are highlighted and scrolled into view`;
  - `history shows author, date, subject and PR number`;
  - `automations grouped by mode`, with the headings Supervised, Twilight, Dark and No mode, and empty groups hidden;
  - `large file notice`.
- [ ] **Step 2: Run, expect FAIL. Implement to `docs/design/surface/factory.html`. Run, expect PASS.**
- [ ] **Step 3: Commit** `feat(surface-app): factory tab with annotated files, history and modes`.

---

### Task 12: Architecture tab, live (plan 9b)

**Files:**
- Create: `packages/surface-app/src/architecture/{ArchitectureTab,GraphColumns,Scorecard,DeviationLog}.tsx`
- Test: `src/architecture/architecture.test.tsx`

**Interfaces:**
- Consumes: `/api/architecture` (`view.left`, `view.right`, `view.related`, `view.keys`, `componentNodes`, `scorecard`, `deviations`) and `useLive` events.

- [ ] **Step 1: Write `architecture.test.tsx`:**
  - `renders spec and runtime columns from the view rows`;
  - `selecting a row highlights related rows on both sides and writes location.hash`, using the same keys as `gf anchors html`;
  - `a live event lights its component's rows`. An event with `component: 'carrier'` adds `is-live` to the rows in `componentNodes.carrier` and removes it after 1,500 ms, using fake timers. Under reduced motion the class is `is-live-static`, with no animation.
  - `scorecard shows counts by status`;
  - `deviation log lists id, label, class and status, filterable by class`;
  - `deep link from factory selects and scrolls to the row`.
- [ ] **Step 2: Run, expect FAIL. Implement to `docs/design/surface/architecture.html`. Run, expect PASS.**
- [ ] **Step 3: Commit** `feat(surface-app): architecture tab drawn from the anchor graphs, lit by live events`.

---

### Task 13: End to end, CI, anchors and docs

**Files:**
- Create: `packages/surface-app/{playwright.config.ts,e2e/surface.spec.ts}`, `tools/surface/shots.ts`, `docs/surface.md`
- Modify: `.github/workflows/ci.yml` (a `surface-e2e` job), `tools/anchors/runtime-graph.ts` (include `.tsx` modules if it scans only `.ts`), `architecture/*` (rebuilt), `DEVIATIONS.md` (L-21 and any new entries), `README.md` (a quick start line), `docs/migration-prompt.md` (part 1 mentions `gf surface serve --demo` as the local check)

- [ ] **Step 1: Write `e2e/surface.spec.ts`.** Playwright with chromium runs `gf surface serve --demo` on a temp state dir and a free port, then:
  1. Joins as the owner from the printed link.
  2. Creates a member invite and joins it as "Sam Ortiz" in a second context.
  3. Posts `/review rename the export button`.
  4. Sees the run start message.
  5. Sees the gate card in both contexts.
  6. Approves it as Sam, with a reason.
  7. Checks that the owner's context shows `Answered by Sam Ortiz` live.
  8. Opens Runs and sees the run completed.
  9. Opens the run and selects `gate.answered`, and the teaching panel names the spec section.
  10. Opens Architecture and sees a row lit during the run.
- [ ] **Step 2: Add `gf surface shots`.** `tools/surface/shots.ts` captures every tab and the run detail at 1440, 1024, 720 and 390 into `.glass/shots/<width>/<screen>.png`.
- [ ] **Step 3: Add the CI job.** `surface-e2e` runs `npx playwright install --with-deps chromium`, builds the app and runs `npx playwright test -c packages/surface-app`.
- [ ] **Step 4: Rebuild the anchors and run every repo check.**
  - Run `npm run gf -- anchors build`, and tag any untagged module.
  - Then run `anchors check --strict`, `statements --strict`, `deviations --strict`, `forbidden-names` and `tree-names`.
  - Expected: 0 errors and 0 warnings each.
- [ ] **Step 5: Write `docs/surface.md`:**
  - how to run it (`--demo`, real trees, scripts);
  - sign-in and invites;
  - what each tab teaches;
  - the privacy rule;
  - local mode labels;
  - what plan 5 adds (AWS).
- [ ] **Step 6: Commit** `test(surface): end-to-end flow, screenshots, CI job, anchors and docs`.

---

### Task 14: Owner's visual checkpoint

The owner said the surface is reviewed before it is finalized. The plan's pull request is not merged until the owner approves this checkpoint. This is the one deliberate stop.

- [ ] **Step 1: Capture the screens.** Run `npm run gf -- surface shots --demo` and, with a design-critique subagent or Codex, compare each screen against its Task 1 mock-up and the house-style list in Global Constraints. Fix the differences, then capture again.
- [ ] **Step 2: Apply the owner's mock-up feedback.** If the owner answered the Task 1 review, apply every change they asked for, each as its own commit, and capture again.
- [ ] **Step 3: Publish and stop.**
  - Publish one artifact holding every screen at 4 widths, in the order Join, Room, Runs, Run, Factory and Architecture, each beside its mock-up, with the list of differences from the mock-ups and why.
  - Link it from the status page.
  - Open the pull request with every check green, and stop for the owner's approval.
- [ ] **Step 4: Merge.** After approval, and after any changes the owner asked for, merge with `--merge --delete-branch` once every row of `gh pr checks` passes.
