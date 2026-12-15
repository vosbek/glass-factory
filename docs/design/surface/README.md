# Surface mock-ups

Static mock-ups of every surface tab, for the owner's review before the app is built (plan 3, Task 1). Tasks 8 to 12 build to them and reuse the class names in `mock.css`; Task 14 applies the owner's changes.

| File | Screen |
|---|---|
| `join.html` | Sign-in from an invite link: a name field with the `taken` refusal copy under it |
| `room.html` | The room: messages, `/review` and `/ask` commands, two answered gate cards, one open gate card, foreman posts, the composer with command suggestions |
| `runs.html` | Every run: filter bar (run, tree, workflow, mode, status) and a dense table |
| `run.html` | One run: stage-grouped timeline, a decision card, a tool card, the transcript and the teaching panel for event 15 |
| `factory.html` | The `case` tree: files, `factory.yaml` with spec fields in the gutter, file history, automations by mode |
| `architecture.html` | Conformance scorecard, spec-to-runtime links for §5.3 with the live component tinted, and the deviation log |

Open any file in a browser. Each page loads only `devpin/tokens.css`, `devpin/components/bundle.css` and `mock.css`, uses relative paths and has no script, so it renders offline. Some browsers block `file://` for automation; `python -m http.server --bind 127.0.0.1` in this folder works too.

## Where the content comes from

Nothing on these screens is invented except the people's plain chat messages and the person shown signed in.

- **Runs and events.** Five real local runs, made with the scripted harness into `.glass/mock` (ignored by git):
  - `npm run gf -- run --tree examples/trees/gate-demo --entry chat/command --field command=review --text "make the export button say Download" --script examples/scripts/gate-approve.yaml --state-dir .glass/mock`, then the printed `gf answer` line with `--answer approve --by member-ana001 --reason "The label matches the export menu."` (run `r-20261212101834-f8fd`, the one `run.html` shows, event by event);
  - `/ask` on `../glass-factory-trees/minimal` with `examples/scripts/minimal-ask.yaml`, twice (`r-…-5369`, `r-…-1409`);
  - a second `/review` answered `approve` by `member-sam001` (`r-…-27a3`);
  - a third `/review` left waiting at its gate (`r-…-8e77`), which is the open gate card in the room.
  Kinds, sequence numbers, times, stages, payload fields (reasons, prompts, outputs, verdicts, hook verdicts, rules, messages), session ids, costs and the ledger totals ($0.11 today and in total) are copied from those `events.jsonl`, `state.json` and `ledger.json` files. Caps are the D-1 defaults ($20 a run, $100 a day, $500 in total).
- **Factory.** The files of `examples/trees/gate-demo` as they are. Gutter links name the `spec:field:…` node each key maps to in `architecture/spec.graph.json`; `S-074` and `S-081` are the statements that constrain those fields. History is `git log --follow` of `factory.yaml` (two commits, no `(#n)` in either subject).
- **Architecture.** Counts by status and section from `conformance/statements.yaml` (127: 99 carried, 6 gap-fill, 10 limit, 1 deviation, 11 planned). The §5.3 rows and their carriers are the `carries` edges of `architecture/runtime.graph.json`; test counts are each statement's `tests`. Deviation ids, titles, classes, statements and status are from `DEVIATIONS.md` (48 entries, all approved).
- **People.** Ana Lima, Sam Ortiz and Demo owner only. Git authors are shown as Demo owner.

## Decisions in the mock-ups

- **Join shows no tabs and no cost meter.** A visitor without a session cannot load `/api/cost`, and the tabs would only lead to the sign-in prompt, so the join page has the product name and the local banner only.
- **"This run" in the header** shows the run on screen. On Room, Runs, Factory and Architecture there is none, so it reads `— / $20.00`.
- **Stage labels (S-082), partly an illustration.** `gate-demo` sets no `displayName` on any stage. To show both cases, `run.html` and `factory.html` label stage `draft` as "Draft", with the key `draft` beside it in mono, as if the tree set `displayName: Draft`; that label is an illustration, not in the tree. Stage `ship` shows the real case: no `displayName`, so the key is the label. Identity and grouping always use the key. A stage's group starts at the first event that names it; events before any stage go under "Start".
- **Tree lines for events without a `treeRef`.** `gate.opened` (event 15) has `treeRef: null`. The teaching panel still shows `factory.yaml` lines 16–19, labelled as located from stage `draft`, gate `approval`: when an event has no `treeRef`, the surface derives the file and lines from the event's place in the tree (its stage, gate or edge). Task 5 builds that derivation (controller ruling).
- **Handles.** The mock's runs were answered with `member-ana001` and `member-sam001`, as the brief's command gave. Neither is a valid handle: handles are `member-` plus 6 characters from `a-z2-7`, and 0 and 1 are not among them. The runtime did not check. The demo seed (Task 7) uses valid handles. Screens show names, never handles; the transcript shows the name once where the run holds the handle as both id and name.
- **Time** is shown in UTC, as the events record it.
- **Every scripted thing carries "not spec semantics"**: the banner, each run row and each `turn` event. Each tool card and decision card is inline in the timeline, under the event that starts it.
- **No tracked caps.** DevPin's stat labels, timeline kinds, list groups and decision ids are uppercase with tracking; `mock.css` turns that off inside `.gf-app` (Global Constraints).
- **Bars.** Bar widths are inline `style="width:…"` in the mock-up. The app's CSP (`style-src 'self'`) blocks style attributes in markup, so the app sets the same widths through the CSSOM (React's `style` prop), which the CSP allows.
- **Cost meter below 520 px.** The three figures leave the header and move into the person menu, so nothing clips. `room.html` shows the menu open at that width (the person button carries `aria-expanded="true"` for that state; at wider widths the menu markup is hidden and the meter is in the header).
- **Scroll regions.** Code views and tables that can scroll sideways are wrapped in `role="region"` with `tabindex="0"` and an `aria-label`, and show the focus ring inside their box, so a keyboard user can reach and scroll them.
- **Breakpoints.** At 1180 px and below, the run's teaching panel moves above the timeline. Below 768 px, dense tables become one block per row and the Factory gutter moves under each line. Below 960 px, the room shows open gates first and keeps the composer stuck to the bottom.

## Critique pass

Codex CLI 0.157 (`codex exec`, read-only) reviewed the 1440 screenshots of all six screens, Run at 1024 and Room at 390, against the enterprise-SaaS bar. Adopted:

1. **Run detail at 1024.** The side inspector squeezed the timeline, so below 1180 px the teaching panel now sits above the timeline at full width, with its sections in columns.
2. **Transcript collapsed.** Session setup and each turn are `<details>`; only turn 1 is open in the mock.
3. **Gate card evidence.** The open gate card links to the run so far, so the reviewer can see what the prompt asks them to judge.
4. **Room at 390.** Open gates come first, the members and today panels are hidden, and the composer sticks to the bottom of the viewport.
5. **Runs: the request is the row label.** The request text leads each row, with the run id under it in mono.
6. **Factory gutter quieter.** Spec-field links are muted until hover (brand blue on the highlighted lines only), with a "Spec fields" toggle chip, so the YAML stays dominant.
7. **Less visual weight.** Gate cards, inline timeline cards and the command picker inside panels no longer carry shadows; the command picker is docked above the composer (it no longer covers the open gate card) with card corners instead of menu corners.

Not adopted, because:

- **Collapse routine events in the timeline by default.** Design §7 asks for every event in order, and teaching how a run works is the point. The routine kinds (`tool.call`, `tool.result`, `cost.*`) are already set in muted text, and the chips (Decisions, Tools, Gates, Refused) filter the list.
- **Remove the repeated "not spec semantics" labels from rows.** The Global Constraints require the label next to every scripted event wherever it appears; the banner alone is not enough.
- **Collapse the deviation log and split the Architecture page.** Task 1 asks for the columns, the live component, the deviation log and the scorecard on one screen; the scorecard already comes first and the log is filtered to the 11 entries that touch §5.3.
- **A smaller, single cost summary.** The brief asks for three figures (this run, today, total) against caps in the header, in Geist Mono. At 390 they take one compact row.
- **Fewer text tiers.** The general advice was not specific enough to act on; sizes already follow DevPin (14 body, 13 dense rows, 12 metadata, nothing under 12).
- **A "View draft" artifact on the gate card.** The scripted `gate-demo` produces no draft to show; the card links to the run instead. A real draft link needs a stage output, which `gate-demo` does not have.

## Fonts

The Geist and Geist Mono files are not in the repo: their compressed bytes trip the forbidden-names scan by chance (they are byte-identical to the `geist` 1.10.0 npm package). To see the mock-ups in Geist, copy `Geist-Variable.woff2` and `GeistMono-Variable.woff2` from `node_modules/geist/dist/fonts/` into `devpin/fonts/`; they are git-ignored there. Without them the pages fall back to system fonts.
