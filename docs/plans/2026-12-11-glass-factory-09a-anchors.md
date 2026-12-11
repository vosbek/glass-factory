# Architecture anchors (plan 9a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two generated, CI-checked graphs: the spec's own structure (a syntax tree of SPEC.md, its docs and schemas, plus every normative statement and deviation) and our architecture (from the TypeScript syntax trees of the code), linked statement by statement. Every later plan is anchored to them.

**Architecture:** `tools/anchors/` builds `architecture/spec.graph.json` from a markdown syntax tree (mdast) of the vendored spec, its JSON schemas, `conformance/statements.yaml` and `DEVIATIONS.md`. It builds `architecture/runtime.graph.json` from the TypeScript compiler API over `packages/*/src` and `tools/`. Links come from one source of truth each: statement → carrier from `statements.yaml`, statement → tests from `statements.yaml`, module → deviation from `// @anchor` tags. `gf anchors check` regenerates both and fails on drift, untagged modules and unresolved links. `gf anchors gaps` lists, per milestone, what a later plan must carry. `gf anchors html` renders both graphs side by side, as the seed of the Architecture tab (plan 9b, built with the surface).

**Tech Stack:** Node 22, TypeScript strict NodeNext, vitest, `yaml` 2, `typescript` compiler API (already a dev dependency), `mdast-util-from-markdown` 2.0.2 (new dev dependency, exact pin).

**Spec:** `docs/design/2026-12-11-glass-factory-design.md` §8.1 (artefacts: `architecture.json`), §8.2 (check "Architecture: a resource is untagged; regenerated architecture.json differs from the committed one"), §8.3 (Architecture tab); `vendor/open-factory-spec/` is the authority the spec graph is built from.

**Owner direction (2026-12-11):** "architecture tab should be near the surface so we can have an ast graph of the spec, and our architecture and use those as anchors to do the remaining build too". New build order: 1, 2, **9a (this plan)**, 4 (AWS), 3 with 9b (surface with the Architecture tab, reviewed by the owner before it is finalized), 5, 6, 7, 8.

## Global Constraints

- No company or employer name anywhere (files, tests, commits, output). Never open `.forbidden-names`. Test fixtures use invented names (`acmecorp`, `widget`).
- Node 22, TypeScript strict NodeNext, ESM, `.ts` import extensions, vitest. No new runtime dependency in `packages/*`; tools-only dev dependencies, pinned exactly.
- Generated graph files are deterministic: nodes sorted by `id`, edges sorted by `from`, then `kind`, then `to`; JSON with 2-space indent and a trailing newline; repo-relative POSIX paths; identical output on Windows and Linux and for CRLF or LF input.
- `vendor/open-factory-spec/` is read only. Nothing in this plan edits it.
- Every `gf` command follows the existing conventions: findings printed as `<level> <rule> <where>: <message>`, exit 0 clean, 1 findings at error level (or warnings with `--strict`), 2 usage error.
- Commits: author `Matt <3382084+vosbek@users.noreply.github.com>`, trailers `Co-Authored-By: <your model> <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_018C6dP9hNhWwhvjUEW6KTSR`. `core.autocrlf` false.
- No AWS calls, no network calls in tests.

## Review Focus

1. **The spec watch re-vendors a spec whose lines moved.** The committed spec graph is then stale: `gf anchors check` must fail with `anchors.drift` and say to run `gf anchors build`; the spec-watch workflow must regenerate the graphs in its pull request. (Task 3)
2. **CRLF or a BOM in a vendored file** (`vendor/** -text` keeps upstream bytes): the graph must be byte-identical to the LF build. (Task 1)
3. **Two modules with the same base name** in one package (e.g. two `index.ts` under `packages/runtime/src`): a carrier id that matches both is refused with `anchors.carrier-ambiguous`, never resolved to one at random. (Task 3)
4. **A self-referencing or cyclic `$ref`** in a schema: the builder terminates; a `$ref` becomes a `refers` edge, never an expansion. (Task 1)
5. **Statement quotes containing `<`, `&` or backticks** rendered in the HTML report: they appear as text, never as markup. (Task 4)

---

## Shared model (all tasks)

```ts
// tools/anchors/graph.ts
export type NodeKind =
  | 'spec' | 'section' | 'doc' | 'resource' | 'def' | 'field' | 'statement' | 'deviation'   // spec graph
  | 'package' | 'module' | 'symbol' | 'port' | 'adapter' | 'test' | 'check';               // runtime graph
export type EdgeKind =
  | 'contains' | 'in' | 'constrains' | 'refers' | 'links' | 'deviates'                       // spec graph
  | 'imports' | 'implements' | 'carries' | 'proves' | 'realizes';                            // runtime graph
export interface GraphNode {
  id: string;            // namespaced: 'spec:…' or 'rt:…' (formats below)
  kind: NodeKind;
  label: string;
  source?: { file: string; line?: number; pointer?: string };   // spec nodes may give a line; runtime nodes give the file only (final review I3)
  data?: Record<string, unknown>;
}
export interface GraphEdge { from: string; to: string; kind: EdgeKind; label?: string }
export interface Graph { schemaVersion: 1; name: 'spec' | 'runtime'; pin?: string; nodes: GraphNode[]; edges: GraphEdge[] }
export function sortGraph(g: Graph): Graph;          // the sort order in Global Constraints; dedupes identical edges
export function serialize(g: Graph): string;          // JSON.stringify(sortGraph(g), null, 2) + '\n'
```

Node ids:

| Kind | Id | Example |
|---|---|---|
| spec root | `spec:root` | |
| section | `spec:section:<file>#<slug>` | `spec:section:SPEC.md#5-3-blueprint-factory-yaml-blueprint` |
| doc | `spec:doc:<file>` | `spec:doc:docs/blueprints.md` |
| resource | `spec:resource:<schema basename>` | `spec:resource:worker` |
| def | `spec:def:<schema basename>#<pointer>` | `spec:def:common#/$defs/harness` |
| field | `spec:field:<schema basename>#<pointer>` | `spec:field:worker#/properties/harness/properties/model` |
| statement | `spec:statement:<id>` | `spec:statement:S-013` |
| deviation | `spec:deviation:<id>` | `spec:deviation:D-5` |
| package | `rt:package:<dir>` | `rt:package:runtime`, `rt:package:tools` |
| module | `rt:module:<path>` | `rt:module:packages/runtime/src/engine.ts` |
| symbol | `rt:symbol:<path>#<name>` | `rt:symbol:packages/runtime/src/engine.ts#startRun` |
| port / adapter | as symbol, kind `port` / `adapter` | `rt:symbol:packages/runtime/src/store.ts#RunStore` |
| test | `rt:test:<path>` | `rt:test:packages/runtime/test/engine.test.ts` |
| check | `rt:check:<id>` | `rt:check:schema:factory` |

Slugs: GitHub style (lowercase; drop characters other than letters, digits, spaces and hyphens; spaces → `-`), suffixed `-1`, `-2` on repeats within a file.

---

### Task 1: Spec graph

**Files:**
- Create: `tools/anchors/graph.ts`, `tools/anchors/spec-graph.ts`, `architecture/spec-links.yaml`
- Test: `tools/anchors/spec-graph.test.ts`, fixtures under `tools/anchors/fixtures/spec/`
- Modify: `package.json` (dev dependency `mdast-util-from-markdown` exactly `2.0.2`)

**Interfaces:**
- Produces: the shared model above; `buildSpecGraph(opts: { vendorDir: string; statementsFile: string; deviationsFile: string; linksFile: string }): Graph`.

What the builder reads:
- **Sections:** `fromMarkdown(text)` per file (SPEC.md and every `docs/*.md`), after stripping a BOM and normalising CRLF/CR to LF. Each heading becomes a `section` node: `label` is the heading text, `source.line` its start line, `data.depth`. A section `contains` the following headings of greater depth until the next heading of equal or lesser depth. `spec:root` `contains` SPEC.md's top heading and each `doc` node; a `doc` `contains` its own top-level headings.
- **Schemas:** each `schemas/*.schema.json` is a `resource` node (label = its `title`, else the basename). Walk `properties`, `patternProperties` keys other than `^x-`, `items` and `additionalProperties` objects recursively. Each property is a `field` node with `data.required` (bool) and `data.description`; parent `contains` child. Each `$defs` entry is a `def` node. A `$ref` (`#/$defs/x` or `common.schema.json#/$defs/x`) adds a `refers` edge to that `def` node and is not walked through.
- **Statements:** each entry in `statements.yaml` is a `statement` node (`label` = `summary`, `data` = `{ status, kind, milestone?, carrier?, tests? }`). For each line source `<file>:<n>[-<m>]`: an `in` edge to the deepest section in that file whose range holds line `n`. For each schema source `schemas/<x>.schema.json#<pointer>`: a `constrains` edge to the `field` or `def` node at that pointer (error `anchors.source` if none exists).
- **Deviations:** each `## D-n` / `## L-n` entry of `DEVIATIONS.md`, loaded with `loadDeviations(file)` from `tools/conformance/deviations.ts`, is a `deviation` node with `data.class` and `data.status`. A statement with `deviation: X` gets a `deviates` edge from `spec:deviation:X` to it.
- **Links (`architecture/spec-links.yaml`):** the relationships between resources that SPEC.md states in prose. These are written by hand, and each one is checked. One entry each:
  ```yaml
  - from: worker        # resource basename
    to: runner
    label: runs on
    source: SPEC.md:107   # the line that states it
  ```
  Seed it with every relationship stated in SPEC.md §5.1–§5.8 (a stage names a worker; a worker names a runner; an automation targets a worker or a stage; a scorer targets a stage or worker; a benchmark configuration names a worker; a webhook feeds automations; a blueprint holds stages). Each entry needs a `links` edge, and its source line must contain both names, case-insensitive. If not, the builder throws `anchors.link: <entry> source line does not mention <name>`.
- `pin`: the `commit` from `vendor/open-factory-spec/PINNED.yaml`.

- [ ] **Step 1: Write failing tests** in `spec-graph.test.ts`, against a fixture vendor dir (a 30-line SPEC.md, one doc, a `worker` and a `common` schema, a 3-entry statements file, a 2-entry DEVIATIONS file, a links file):
  - `sections nest by depth`: the `### 5.2` section's parent edge is from the `## 5.` section; ids use the slug rule, with `-1` on a repeated heading.
  - `a line source lands in the deepest section`: `S-T1` with `SPEC.md:12` has an `in` edge to the `### 5.2` section.
  - `a schema source constrains its field`: `S-T2` at `schemas/worker.schema.json#/properties/harness` → `constrains` → `spec:field:worker#/properties/harness`.
  - `a $ref is an edge, not an expansion`: `worker#/properties/harness` → `refers` → `spec:def:common#/$defs/harness`, and no field node exists under the ref target path inside `worker`.
  - `a cyclic $ref terminates` (Review Focus 4): a def that refers to itself builds, with exactly one `refers` self-edge.
  - `CRLF and BOM give identical output` (Review Focus 2): `serialize(buildSpecGraph(crlfCopy))` equals `serialize(buildSpecGraph(lfFixture))`.
  - `a link whose source does not name both ends throws anchors.link`.
  - `deviation edges`: `spec:deviation:D-T1` → `deviates` → `spec:statement:S-T3`.
  - `serialize is deterministic`: two builds are byte-equal; nodes are sorted by id.
  - `the vendored spec builds`: `buildSpecGraph` on the real `vendor/open-factory-spec` succeeds. It has exactly one `statement` node per statements.yaml entry (127 today), and every statement has an `in` or `constrains` edge.
- [ ] **Step 2:** Run `npx vitest run tools/anchors/spec-graph.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement `graph.ts` and `spec-graph.ts`. Write `architecture/spec-links.yaml`, seeded as above.
- [ ] **Step 4:** Run the same command. Expected: PASS. Then run `npm run typecheck`. Expected: exit 0.
- [ ] **Step 5:** Commit: `feat(anchors): spec graph from the vendored spec's syntax tree, schemas and statements`.

### Task 2: Runtime graph

**Files:**
- Create: `tools/anchors/runtime-graph.ts`
- Test: `tools/anchors/runtime-graph.test.ts`, fixture project under `tools/anchors/fixtures/rt/` (two packages, `packages/alpha/src/{port.ts,file-store.ts,util/index.ts,index.ts}`, `packages/beta/src/index.ts`, `tools/x/cmd.ts`, a test file)

**Interfaces:**
- Consumes: the shared model (Task 1).
- Produces: `buildRuntimeGraph(opts: { repo: string; statementsFile: string; roots?: string[] }): { graph: Graph; tags: ModuleTag[] }` where `roots` defaults to `['packages/*/src', 'tools']` and `ModuleTag = { module: string; kind: 'support' | 'deviation'; ids: string[]; reason: string; line: number }`.

What the builder reads (with `ts.createSourceFile`, one file at a time, no type checker: syntax only, so it is fast and deterministic):
- **Modules:** every `.ts` file under the roots, except `*.test.ts`, `fixtures/` and `.d.ts`. `rt:package:<dir>` (`tools` counts as one package) `contains` each module.
- **Imports:** relative `import`/`export … from` specifiers resolved to a module node (`imports` edge). For workspace imports `@glass-factory/<pkg>`, the edge goes to `rt:package:<pkg>`.
- **Symbols:** exported function, class, interface, type alias and const declarations become `symbol` nodes, which the module `contains`. An exported interface that an exported class anywhere `implements` (by name, from a `implements` heritage clause) becomes kind `port`; the class becomes kind `adapter`, with an `implements` edge to the port. Names resolve through the importing module's import of that name. If the name is not imported, it resolves within the same module.
- **Tags:** a line comment `// @anchor support: <reason>` or `// @anchor deviation D-1 D-2: <reason>` in a module's leading comment block, before the first import or declaration. A deviation tag adds `realizes` edges from the module to `spec:deviation:<id>`. Tags are returned in `tags` for Task 3's checks.
- **Carriers and tests (from statements.yaml):** a `carrier` id resolves as follows:
  - `<pkg>` with no dot → `rt:package:<pkg>`;
  - `<pkg>.<name>` → the unique module named `<name>.ts` under `packages/<pkg>/src/**` or `tools/<pkg>/**`.
  
  It adds a `carries` edge from that node to `spec:statement:<id>`. Unresolved or ambiguous ids are not thrown here. They are returned on the graph as `data.unresolved` on `rt:package:tools` for Task 3 to report. Each test id `<path>::<name>` becomes `rt:test:<path>` with a `proves` edge to the statement. Other test ids (`schema:<x>`) become `rt:check:<id>` nodes with `proves` edges.

- [ ] **Step 1: Write failing tests:**
  - `modules and packages`: the fixture gives `rt:package:alpha`, `rt:package:beta` and `rt:package:tools`, with `contains` edges to their modules, and no test files or fixtures as modules.
  - `port and adapter`: `FileStore implements Store` (imported from `./port.ts`) gives `rt:symbol:packages/alpha/src/port.ts#Store` kind `port`, `…/file-store.ts#FileStore` kind `adapter`, and an `implements` edge between them.
  - `imports resolve`: `file-store.ts` → `imports` → `rt:module:packages/alpha/src/port.ts`, and `beta` importing `@glass-factory/alpha` → `imports` → `rt:package:alpha`.
  - `anchor tags`: `// @anchor deviation D-1: caps` gives a `realizes` edge to `spec:deviation:D-1` and one `ModuleTag`. A tag after the first import is ignored.
  - `carrier ids`: `alpha.file-store` → `carries` edge from the module. `alpha` → from the package. `alpha.index` (two `index.ts`) → not resolved, and listed in `data.unresolved` as `ambiguous` (Review Focus 3). `alpha.nope` → listed as `missing`.
  - `tests become proves edges`: `packages/alpha/test/a.test.ts::x > y` gives `rt:test:packages/alpha/test/a.test.ts` → `proves` → the statement. `schema:worker` gives `rt:check:schema:worker`.
  - `paths are POSIX and output deterministic` on this repo: two builds of the real repo give byte-equal output.
  - `the real repo resolves every carrier`: `buildRuntimeGraph` on this repo has an empty `unresolved` list.
- [ ] **Step 2:** Run `npx vitest run tools/anchors/runtime-graph.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `runtime-graph.ts`.
- [ ] **Step 4:** Run the same command, then `npm run typecheck`. Expected: PASS, exit 0.
- [ ] **Step 5:** Commit: `feat(anchors): runtime graph from the code's syntax trees, linked to statements and tests`.

### Task 3: Anchor checks, the `gf anchors` command, committed graphs, CI

**Files:**
- Create: `tools/anchors/check.ts`, `tools/anchors/commands.ts`, `architecture/spec.graph.json`, `architecture/runtime.graph.json` (generated), `architecture/README.md`
- Modify: `tools/commands.ts` (import the new commands), `.github/workflows/ci.yml`, `.github/workflows/spec-watch.yml`, every module under `packages/*/src` and `tools/` that carries no statement (add an `// @anchor` tag line to its leading comment), `docs/conformance.md`, `docs/design/2026-12-11-glass-factory-design.md` (§8.1 artefacts and §9.2 order)
- Test: `tools/anchors/check.test.ts`

**Interfaces:**
- Consumes: `buildSpecGraph` (Task 1), `buildRuntimeGraph` (Task 2).
- Produces: `checkAnchors(opts: { repo: string }): Finding[]` (reusing the `Finding` type from `@glass-factory/tree`); `gf anchors build | check [--strict] | show <id> | gaps [--milestone <n>]`; `ARCH_DIR = 'architecture'`.

Rules (`check.ts`):

| Rule | Level | When |
|---|---|---|
| `anchors.drift` | error | A regenerated graph differs from the committed file. The message names the file and ends "run `npm run gf -- anchors build` and commit the result". |
| `anchors.carrier-missing` | error | A statement's carrier id resolves to nothing. |
| `anchors.carrier-ambiguous` | error | A carrier id matches more than one module. The message lists them. |
| `anchors.untagged` | error | A module under `packages/*/src` has no `carries` edge to it or to its package, and no `@anchor` tag. |
| `anchors.tag` | error | A malformed `@anchor` line, an unknown deviation id, or a missing reason. |
| `anchors.source` | error | A statement source points at no section or field (from the Task 1 builder). |
| `anchors.carried-untested` | warning | A `carried` statement has no `proves` edge. `gf statements` already errors on this, so this is a consistency hint. |

Command behaviour:
- `gf anchors build` writes both graphs and prints `wrote architecture/spec.graph.json (<n> nodes, <m> edges)` and the same for the runtime graph.
- `gf anchors check [--strict]` follows the exit-code conventions in Global Constraints.
- `gf anchors show <id>` prints the node, then each edge in and out, as `<kind> <other id> (<label>)`. It accepts a bare statement or deviation id (`S-013`, `D-5`) or a repo path (`packages/runtime/src/engine.ts`) as shorthand. It exits 2 on an unknown id.
- `gf anchors gaps [--milestone <n>]` lists `planned` statements grouped by milestone, each with its section label and quote's first line. It then lists `limit`, `gap-fill`, `extension` and `deviation` statements with their deviation ids. This is the anchor list a later plan copies into its header.

- [ ] **Step 1: Write failing tests** in `check.test.ts` (temp copies of the fixtures from Tasks 1–2):
  - `drift is reported` (Review Focus 1): change one heading in the fixture SPEC.md after `build`; `check` gives `anchors.drift` naming `architecture/spec.graph.json`, with the remedy text.
  - `ambiguous and missing carriers are errors` (Review Focus 3).
  - `an untagged module is an error; a support tag clears it`.
  - `a tag naming an unknown deviation is anchors.tag`.
  - `gaps groups planned statements by milestone`: the fixture has two milestone 4 statements and one milestone 6 statement, and `--milestone 4` prints only the first two.
  - `show accepts shorthand`: `show S-T1` prints its `in` edge, and `show nope` exits 2.
  - `the repo is clean`: after Step 3, `checkAnchors({ repo })` on this repo returns no error findings.
- [ ] **Step 2:** Run `npx vitest run tools/anchors/check.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `check.ts` and `commands.ts`. Then tag the repo's modules: each module that carries nothing gets `// @anchor support: <one line on what it supports>`. Runtime additions get `// @anchor deviation <ids>: <why>`: the ledger (D-1), hooks (D-2), foreman tools (D-5), the engine's requester labelling (D-6), gate approver (D-7), and any other module whose behaviour a DEVIATIONS.md entry describes. Read DEVIATIONS.md and tag each one that applies. Run `npm run gf -- anchors build` and commit the two graphs.
- [ ] **Step 4:** Wire CI:
  - In `ci.yml`, add `- run: npm run gf -- anchors check --strict` after the `statements` step.
  - In `spec-watch.yml`, run `npm run gf -- anchors build` after re-vendoring and before the pull request is opened, so the spec-change pull request carries regenerated graphs. Its report should state the graph node and edge counts before and after.
  - `architecture/README.md` (≤40 lines): what each graph holds, the id formats, the `@anchor` tag syntax, and the rule that every plan's header lists the anchor nodes it adds and the statements it carries, copied from `gf anchors gaps --milestone <n>`.
  - `docs/conformance.md`: one paragraph pointing at it.
  - Design §8.1: replace "`architecture.json`: generated from the synthesized CDK template" with the two graph files, noting that plan 4 adds the AWS resources from the synthesized template to the runtime graph.
  - Design §9.2: add the new build order and the owner's direction quoted in this plan's header.
- [ ] **Step 5:** Run `npm test`, `npm run typecheck`, `npm run gf -- anchors check --strict`, `npm run gf -- statements --strict`, `npm run gf -- deviations --strict` and `npm run gf -- forbidden-names`. Expected: all exit 0.
- [ ] **Step 6:** Commit: `feat(anchors): gf anchors build/check/show/gaps, committed graphs, CI drift check`.

### Task 4: The side-by-side HTML view

**Files:**
- Create: `tools/anchors/html.ts`
- Modify: `tools/anchors/commands.ts` (add `html`)
- Test: `tools/anchors/html.test.ts`

**Interfaces:**
- Consumes: the two committed graphs.
- Produces: `renderAnchorsHtml(spec: Graph, runtime: Graph): string` and `gf anchors html --out <file>`. The output is one self-contained HTML document, with no external requests other than the Geist stylesheet from fonts.googleapis.com.

What the page shows:
- **Left column, the spec:** the section tree, with each section's statements under it as rows. Each row has its id, its summary, and a status pill: carried is green, planned grey, limit/gap-fill/extension/deviation amber.
- **Right column, our architecture:** packages, then modules, then ports and adapters. Each module shows how many statements it carries and its `@anchor` tags.
- **Selection:** selecting a statement highlights its carrier module, its tests and its deviation. Selecting a module highlights the statements it carries and the deviations it realizes. Selection is mirrored in `location.hash` as `#S-013` or `#m-<n>`.
- **Header:** counts by status, and the spec pin.
- **Search box:** filters both columns by id or text.

House style is DevPin: Geist, a white ground, one brand blue (`#1356c7`), state pills, light and dark themes through `light-dark()`. No emoji, gradients or tracked capitals. All graph text is inserted with `textContent`, or escaped before it joins an HTML string. The graph data goes in a `<script type="application/json">` block, with `<` escaped as `<`.

- [ ] **Step 1: Write failing tests:**
  - `escapes graph text` (Review Focus 5): a statement whose summary is `` <script>alert(1)</script> & `x` `` gives output with no `<script>alert` substring, and the JSON block parses back to the same summary.
  - `embeds both graphs`: the JSON block holds `spec` and `runtime` with their node counts.
  - `is self-contained`: the only `http` URLs are fonts.googleapis.com.
  - `gf anchors html --out` writes the file; with no `--out` it exits 2.
- [ ] **Step 2:** Run `npx vitest run tools/anchors/html.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement it.
- [ ] **Step 4:** Run the tests. Expected: PASS. Then run `npm run gf -- anchors html --out .glass/anchors.html` and open the file to check it renders at 1440px and 400px.
- [ ] **Step 5:** Commit: `feat(anchors): side-by-side spec and architecture view (seed of the Architecture tab)`.
