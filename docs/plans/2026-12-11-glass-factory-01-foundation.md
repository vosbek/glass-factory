# Glass Factory, plan 1 of 9: Foundation and conformance

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two new repos. In them, the vendored OFS v0.1 spec is pinned and watched upstream, every factory tree is validated against the spec's schemas and cross-file rules, every normative statement is mapped in `statements.yaml`, every difference from the spec is gated by `DEVIATIONS.md`, and the `minimal` tree passes all of it in CI.

**Architecture:** A TypeScript npm-workspace repo (`glass-factory`) holds the vendored spec, a `tree` package (loader, schema validation, §4 resolver, §5 cross-file rules), the conformance fixtures and data, and a small `gf` CLI that CI runs. A second repo (`glass-factory-trees`) holds the trees; its CI checks out `glass-factory` and runs `gf check-tree`. The tree code is ported from the old project's `runtime/tree/*.mjs` (read it as reference; do not copy its names or its pocket-specific rules).

**Tech Stack:** Node 22, TypeScript 5 (strict, ESM), npm workspaces, vitest, `yaml` 2, `ajv` 8 (Ajv2020), `tsx` for the CLI, GitHub Actions.

**Spec:** `docs/design/2026-12-11-glass-factory-design.md` (sections 3, 8, 9.3, 9.4 drive this plan). Moved there from `C:\devl\workspace\factory-spec\docs\superpowers\specs\` in Task 1.

## Global Constraints

- OFS v0.1, pinned commit `a2e08ab586c0c962b19a74cec89781c8bd6f88fa`, upstream `https://github.com/warpdotdev/open-factory-spec`. The vendored files are byte-identical to that commit.
- No company name, company data or company reference in any file, path, commit message or test. Never type the employer's name into the repo, not even in the forbidden-names check (Task 8 reads the list from outside the repo).
- No reference to the old project name ("Pocket Factory") in code, tests or data. The tree name `pocket-city` and the kit name "Pocket City" are allowed: they name the drawing kit.
- Runtime code never names a tree's stage, worker or skill (checked in Task 8).
- Extension namespace: `x-glass-factory`. Default agent harness: `claude-code`. Harness types this runtime supports: `claude-code`, `pi`.
- Models in trees are logical names (`claude-haiku-5-5`, `claude-sonnet-5-5`); never an ARN, never an account number.
- Repos (owner `vosbek`, public): `glass-factory`, `glass-factory-trees`. Local clones at `C:\devl\workspace\glass-factory` and `C:\devl\workspace\glass-factory-trees`.
- Nothing is deployed and no AWS call is made in this plan.
- Commit messages: conventional (`feat:`, `test:`, `ci:`, `docs:`), written normally.

## Review Focus

1. **Windows line endings and BOMs in tree files.** A `worker.md` saved with CRLF or a BOM must load exactly like LF. Test in Task 2.
2. **Symlinks inside a tree.** They must produce a visible warning finding, not be silently skipped. Test in Task 2.
3. **Duplicate YAML keys.** SPEC.md:44 says they MUST be rejected; a `factory.yaml` with a repeated key must give a `parse` error. Test in Task 2.
4. **Spec watch when the pinned commit is missing upstream** (force push, rewritten history). The report must say so plainly and still list the current upstream state; it must not crash. Test in Task 9.
5. **A quoted statement that spans several lines or moved lines.** `statements.yaml` sources support line ranges, and the watch reports "moved" (found at another line) separately from "changed" (not found). Tests in Tasks 6 and 9.

---

### Task 1: Repos and workspace skeleton

**Files:**
- Create: `glass-factory/package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, `.gitattributes`, `README.md`, `LICENSE` (MIT), `CODEOWNERS`
- Create: `glass-factory/packages/tree/package.json`, `packages/tree/tsconfig.json`, `packages/tree/src/index.ts`
- Create: `glass-factory/tools/gf.ts`
- Move: the design doc to `glass-factory/docs/design/2026-12-11-glass-factory-design.md`; this plan to `glass-factory/docs/plans/`
- Test: `glass-factory/tools/gf.test.ts`

**Interfaces:**
- Produces: `npm test` (vitest, all packages and tools), `npm run typecheck` (`tsc -b`), `npm run gf -- <command> [...args]` (runs `tsx tools/gf.ts`). `tools/gf.ts` exports `main(argv: string[]): Promise<number>` (exit code) and dispatches commands registered by later tasks through `register(name: string, run: (args: string[]) => Promise<number>)`.

- [ ] **Step 1: Ask the owner to confirm, then create both public repos.** Run `gh repo create vosbek/glass-factory --public --description "A faithful Open Factory Spec runtime on AWS, with a shared surface that shows how a factory works"` and the same for `vosbek/glass-factory-trees` ("Factory trees run by Glass Factory"). Clone both into `C:\devl\workspace\`. Do not create them without the owner's yes in this session.
- [ ] **Step 2: Write the failing test** `tools/gf.test.ts`: `main(['nope'])` resolves to `2` and writes `unknown command: nope` to stderr; `main(['help'])` resolves to `0` and lists registered commands.
- [ ] **Step 3: Run** `npm test -- tools/gf.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 4: Implement** the workspace (`"workspaces": ["packages/*"]`, `"type": "module"`, `"engines": {"node": ">=22"}`), strict `tsconfig.base.json` (`"module": "NodeNext"`, `"strict": true`, `"noUncheckedIndexedAccess": true`), and `tools/gf.ts` with `main` and `register`. `.gitattributes`: `* text=auto eol=lf`, and `vendor/** -text` so vendored bytes are never normalised. `CODEOWNERS`: `* @vosbek`.
- [ ] **Step 5: Run** `npm test` and `npm run typecheck`. Expected: PASS, no type errors.
- [ ] **Step 6: Commit** `chore: workspace skeleton, gf CLI, design and plan` and push.

### Task 2: Vendor the spec, pin it, check its integrity

**Files:**
- Create: `vendor/open-factory-spec/**` (copied from upstream at the pin), `vendor/open-factory-spec/PINNED.yaml`
- Create: `tools/spec/pin.ts`, `tools/spec/integrity.ts`
- Test: `tools/spec/integrity.test.ts`

**Interfaces:**
- Produces: `PINNED.yaml` shape `{ upstream: string, commit: string, date: string /* ISO commit date */, schemaVersion: string, files: Record<string /* path relative to vendor dir */, string /* sha256 hex */> }`.
- Produces: `readPin(vendorDir: string): Pin`; `checkIntegrity(vendorDir: string): Finding[]` (rule `spec.integrity`, one finding per missing, extra or changed file); `writePin(vendorDir: string, upstreamClone: string, commit: string): Pin` (copies `SPEC.md`, `LICENSE`, `docs/**`, `schemas/**` at `commit` and records hashes). `Finding` is defined in Task 3; until then use its shape `{rule, file, path?, message, spec, level}`.
- Produces: `gf spec-integrity` (exit 1 on any finding) and `gf spec-pin --upstream <clone> --commit <sha>` (calls `writePin`).

- [ ] **Step 1: Write failing tests:** a fresh pin of a temp copy has no findings; changing one byte of `SPEC.md` gives exactly one `spec.integrity` finding naming `SPEC.md` and "changed"; deleting `schemas/runner.schema.json` gives "missing"; adding `notes.md` gives "extra"; `schemaVersion` is read from the `schemaVersion: "x"` statement in `SPEC.md` (expect `"0.1"`).
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** `pin.ts` and `integrity.ts`. `writePin` uses `git -C <clone> archive <commit>` (or `git show`) so the bytes are upstream's, never a working tree's.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Vendor for real:** clone the upstream to a temp dir and run `npm run gf -- spec-pin --upstream <clone> --commit a2e08ab586c0c962b19a74cec89781c8bd6f88fa`. Expected: `PINNED.yaml` lists every file under `SPEC.md`, `LICENSE`, `docs/` (including `docs/assets/`) and `schemas/` with its hash, the file list matches `git -C <clone> ls-tree -r --name-only <commit>` for those paths, and `gf spec-integrity` exits 0.
- [ ] **Step 6: Commit** `feat: vendor OFS v0.1 at a2e08ab with an integrity pin`.

### Task 3: Tree loader

**Files:**
- Create: `packages/tree/src/types.ts`, `packages/tree/src/load.ts`
- Test: `packages/tree/test/load.test.ts`, fixtures under `packages/tree/test/fixtures/`

**Interfaces:**
- Produces (`types.ts`):
  - `type Level = 'error' | 'warning'`
  - `interface Finding { rule: string; file: string; path?: string; message: string; spec: string; level: Level }`
  - `interface Skill { name: string; dir: string; meta: Record<string, unknown>; body: string; scripts: string[] }`
  - `interface Doc { meta: Record<string, unknown>; body: string }`
  - `interface Tree { name: string; root: string; factory: Record<string, unknown>; workers: Record<string, Doc & { dir: string; skills: Skill[] }>; skills: Skill[]; automations: Record<string, Doc>; runners: Record<string, unknown>; scorers: Record<string, Doc>; benchmarks: Record<string, { suite: unknown; tasks: Record<string, unknown> }>; webhooks: Record<string, unknown>; files: string[]; parseErrors: Finding[] }`
- Produces (`load.ts`): `parseFrontmatter(text: string, file: string, opts?: { required?: boolean }): Doc` (throws an `Error` naming the file); `loadTree(dir: string): Tree` (throws only when `factory.yaml` is missing).
- Port from the old `runtime/tree/load.mjs`. Drop its `answer.schema.json` handling. Parse YAML with `uniqueKeys: true`.

- [ ] **Step 1: Write failing tests:** loads a small fixture tree into the shape above; a CRLF + BOM `worker.md` gives the same `meta` and `body` as its LF twin; a `factory.yaml` with a duplicate key gives a `parse` finding at level `error` citing `SPEC.md §3`; a symlink inside the tree gives a finding `{rule: 'tree.symlink', level: 'warning'}` naming the link and is not followed; a `worker.md` without an opening `---` gives a `parse` error; `skills/` nested at any depth are found and sorted; missing `factory.yaml` throws `no factory.yaml in <dir>`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `load.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(tree): load an OFS tree into a typed Tree`.

### Task 4: Schema validation

**Files:**
- Create: `packages/tree/src/schema.ts`
- Test: `packages/tree/test/schema.test.ts`

**Interfaces:**
- Consumes: `Tree`, `Finding` (Task 3).
- Produces: `validateSchemas(tree: Tree, schemaDir?: string): Finding[]` (default `schemaDir` is `<repo>/vendor/open-factory-spec/schemas`; the parameter lets the spec watch validate against a new upstream version). Rule id `schema`; `spec` is `schemas/<name>.schema.json`. Port the old `schema.mjs`, including `pruneErrors` and the plain-English `describe`.

- [ ] **Step 1: Write failing tests:** a valid tree gives `[]`; an unknown top-level key in `factory.yaml` gives `unknown field "<key>" at /`; an `x-glass-factory` key is accepted; a file that already has a `parse` finding is skipped; passing another `schemaDir` uses those schemas.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(tree): validate every tree file against the vendored schemas`.

### Task 5: §4 resolver, §5 cross-file rules, vocabulary, conformance fixtures

**Files:**
- Create: `packages/tree/src/resolve.ts`, `packages/tree/src/crossfile.ts`, `packages/tree/src/check.ts`, `packages/tree/src/vocabulary.ts`
- Create: `conformance/vocabulary.yaml`
- Create: `conformance/fixtures/pass/<case>/…`, `conformance/fixtures/fail/<rule-id>/…` (port from the old `conformance/`)
- Test: `packages/tree/test/resolve.test.ts`, `packages/tree/test/crossfile.test.ts`, `packages/tree/test/conformance.test.ts`

**Interfaces:**
- Produces (`vocabulary.ts`): `interface Vocabulary { harnessTypes: string[]; providers: Record<string, { events: string[]; filterKeys: string[] }>; signatureSchemes: string[]; extensions: Record<string /* x- key */, string[] /* allowed sub-keys */> }`; `loadVocabulary(file?: string): Vocabulary`.
- `conformance/vocabulary.yaml` starts as: `harnessTypes: [claude-code, pi]`; providers `chat` (events `command`, `mention`; filter keys `command`, `mode`), `schedule` (event `cron_fired`), `github` (events `issues_opened`, `issue_comment_created`, `pull_request_review_submitted`; filter keys `repository`, `label`), `webhook` (event `delivery`); `signatureSchemes: [github-sha256]`; `extensions: { x-glass-factory: [limits, fences] }`.
- Produces (`resolve.ts`): `DEFAULT_HARNESS = 'claude-code'`; `interface Resolved { harness: { type: string | null; model: string | null; reasoningLevel: string | null; auth: unknown | null }; runner: string | null; secrets: string[]; mcpServers: Record<string, unknown>; networkPolicy: unknown | null; requiredRepos: Array<{ owner: string; name: string; codeForge?: string }>; sources: Record<string, string> }`; `resolveWorker(tree: Tree, name: string, automation?: string | null, overrides?: Record<string, unknown>): Resolved`; `resolveScorer(tree: Tree, name: string): Resolved`. Port the old resolver, keep its null-inherits reading of §4 with its comment, and **fix the dropped `networkPolicy`**: it must cascade `workerDefaults` → worker (a worker's object replaces; `null` inherits).
- Produces (`crossfile.ts`): `RULE_IDS: string[]`; `checkCrossFile(tree: Tree, vocabulary?: Vocabulary): Finding[]`. Port the old rule table, minus `runtime.skill-missing` and `runtime.skill-ambiguous` (they belonged to the removed script harness). `runtime.harness-unsupported` reads `vocabulary.harnessTypes`.
- Produces (`check.ts`): `checkTree(dir: string, vocabulary?: Vocabulary): { tree: Tree; findings: Finding[]; ok: boolean }` (`ok` = no finding at level `error`). `gf check-tree <dir...>` prints findings as `<level> <rule> <file>[<path>]: <message> (<spec>)` and exits 1 if any tree is not ok.

- [ ] **Step 1: Port the fixtures.** Copy the old `conformance/pass/*` and `conformance/fail/*` (44 fail cases after dropping the two skill rules). Replace every `bedrock-converse` or `pocket-script` harness with `claude-code`, and every model id with a logical name. Grep the result for `pocket` and `bedrock-converse` (case-insensitive): expect no match.
- [ ] **Step 2: Write failing tests:**
  - `resolve.test.ts`: the old resolver tests ported (inheritance order, `model:` shorthand selects `claude-code` and clears `reasoningLevel` and `auth`, scorers skip `workerDefaults`, additive `requiredRepos`). New: `networkPolicy` from `workerDefaults` reaches a worker that declares none; a worker's own policy replaces it; `sources.networkPolicy` names the level.
  - `conformance.test.ts`: every `pass/<case>` has no error finding; every `fail/<rule>` is reported by a rule in its `expect.json`; every rule id has a fail case; every fail case names a known rule; each fail case is caught by its own rule, not only by `schema`.
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement** `vocabulary.ts`, `resolve.ts`, `crossfile.ts`, `check.ts`, and register `gf check-tree`.
- [ ] **Step 5: Run** `npm test` and `npm run gf -- check-tree conformance/fixtures/pass/*`. Expected: all PASS; the CLI exits 0.
- [ ] **Step 6: Commit** `feat(tree): §4 resolver, §5 cross-file rules and the conformance fixtures`.

### Task 6: `statements.yaml`, seeded and linted

**Files:**
- Create: `conformance/statements.yaml`
- Create: `tools/conformance/statements.ts`, `tools/conformance/seed.ts` (one-off; delete after use or keep under `tools/conformance/` with a note)
- Test: `tools/conformance/statements.test.ts`

**Interfaces:**
- Produces: `statements.yaml` is a list of `Statement`:
  - `id: string` (`S-001`…)
  - `section: string` (`1-3`, `4`, `5.1` … `5.8`)
  - `sources: string[]`, each one of `SPEC.md:<line>`, `SPEC.md:<from>-<to>`, `docs/<file>.md:<line or range>`, `schemas/<file>.schema.json#<json-pointer>`
  - `quote: string` (verbatim: the source line(s) trimmed, or the schema `description` at the pointer)
  - `summary: string` (plain-language)
  - `kind: 'format' | 'cross-file' | 'execution' | 'prose-judged' | 'silent'`
  - `status: 'carried' | 'planned' | 'limit' | 'gap-fill' | 'extension' | 'deviation'`
  - `milestone?: number` (1–9; required when `planned`)
  - `carrier?: string` (component id; required when `carried`)
  - `tests?: string[]` (test ids: `crossfile:<rule-id>`, `schema:<schema-name>`, or `<test file>::<test name>`; at least one when `carried`)
  - `deviation?: string` (`D-n` or `L-n`; required when status is `limit`, `gap-fill`, `extension` or `deviation`)
- Produces: `loadStatements(file?: string): Statement[]`; `lintStatements(statements: Statement[], vendorDir: string, opts: { strict: boolean; testIds: Set<string>; deviationIds: Map<string, 'approved' | 'proposed'> }): Finding[]` (rule ids `statements.quote`, `statements.fields`, `statements.tests`, `statements.deviation`); `gf statements [--strict]`.
- Seed: the 122 rows in `C:\devl\workspace\factory-spec\docs\superpowers\specs\2026-12-11-spec-alignment-review.html`, lines 822–952, each `[section, source, summary, target, shownBy, status]`. Status `met` → `planned` (with the milestone from design section 9.2) unless this plan's Tasks 3–5 carry it (format and cross-file statements → `carried`, carrier `tree`, tests from the conformance fixtures); `limit` → `limit` with a new `L-n`. `quote` is filled by the seed script from the source, never typed by hand.

- [ ] **Step 1: Write failing tests:** a quote that matches its line passes; a quote that does not gives `statements.quote` naming the id and the source; a range source (`SPEC.md:145-147`) matches its joined lines; a schema pointer source matches the `description` there; `carried` without `tests` gives `statements.tests`; a test id that is not in `testIds` gives `statements.tests`; `limit` without `deviation` gives `statements.deviation`; with `strict: true`, a statement whose deviation is `proposed` gives an error, and with `strict: false` a warning.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `statements.ts` and register `gf statements`. `testIds` is built from `RULE_IDS` (as `crossfile:<id>`), the schema names (as `schema:<name>`), and vitest's list of test names (`vitest list --json`).
- [ ] **Step 4: Run the seed script**, then read the output against SPEC.md for ten random statements. Fix any row whose source line was off by one in the review page.
- [ ] **Step 5: Run** `npm test` and `npm run gf -- statements`. Expected: PASS; the CLI prints totals by status, for example `carried 41 · planned 73 · limit 8` (actual numbers will differ).
- [ ] **Step 6: Commit** `feat(conformance): every spec statement mapped in statements.yaml`.

### Task 7: `DEVIATIONS.md` and the deviation lint

**Files:**
- Create: `DEVIATIONS.md`
- Create: `tools/conformance/deviations.ts`
- Test: `tools/conformance/deviations.test.ts`

**Interfaces:**
- Consumes: `Vocabulary` (Task 5), `Statement` (Task 6), `loadTree` (Task 3).
- Produces: `DEVIATIONS.md` format. One entry per `## <id> · <title>` heading (`D-n` for deviations, gap-fills and extensions; `L-n` for limits), followed by exactly these bullets: `- **Class:** limit | gap-fill | extension | deviation`, `- **What differs:** …`, `- **Why:** …`, `- **Statements:** S-0xx, …`, `- **Status:** approved | proposed`, `- **Approved by:** <name>, <date>, <where>` (required when approved).
- Produces: `loadDeviations(file?: string): Deviation[]`; `lintDeviations(deviations: Deviation[], statements: Statement[], trees: Tree[], vocabulary: Vocabulary, opts: { strict: boolean }): Finding[]` (rule ids `deviations.format`, `deviations.unlogged`, `deviations.vocabulary`); `gf deviations [--strict] [--trees <dir>...]`.
- Initial entries, from design section 8.5: D-1 (caps and limits; extension and gap-fill), D-2 (fences as hooks; extension), D-3 (tree-version benchmark comparison; deviation), D-4 (twilight self-merge; deviation), all `approved`, "Approved by: owner, 2026-12-11, design review". D-5 (foreman orchestration tools and stated reasons), D-6 (event payload beside the run prompt), D-7 (approver recorded on gate answers), D-8 (`${NAME}` placeholders resolved from SSM), all `proposed`. L-1… for each `limit` statement from Task 6, `proposed`.

- [ ] **Step 1: Write failing tests:** a malformed entry (missing `Why`) gives `deviations.format`; a statement pointing at a `D-n` that does not exist gives `deviations.unlogged`; a tree using `x-other: {}` gives `deviations.vocabulary`; a tree using an `x-glass-factory` sub-key not in the vocabulary gives `deviations.vocabulary`; an automation trigger with a provider, event or filter key outside the vocabulary gives `deviations.vocabulary`; a `proposed` entry is a warning unless `strict`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** and write `DEVIATIONS.md`, with a two-paragraph preface in plain language: what counts as a difference, and that approval is a code-owner review on the pull request that adds or changes an entry.
- [ ] **Step 4: Run** `npm test`, `npm run gf -- deviations`, `npm run gf -- statements`. Expected: PASS; warnings list D-5 to D-8 and the limits as proposed.
- [ ] **Step 5: Commit** `feat(conformance): deviation log and its lint`.

### Task 8: Name checks

**Files:**
- Create: `tools/names/forbidden.ts`, `tools/names/tree-names.ts`
- Test: `tools/names/names.test.ts`

**Interfaces:**
- Produces: `findForbidden(root: string, names: string[]): Finding[]` (rule `names.forbidden`; scans every tracked file path and every text file's contents, case-insensitive, whole-word; skips binary files and `vendor/`); `gf forbidden-names` reads names from the environment variable `GF_FORBIDDEN_NAMES` (comma-separated) or the git-ignored file `.forbidden-names`, and fails if neither is set, so the check can never pass by being empty.
- Produces: `findTreeNames(codeRoots: string[], trees: Tree[]): Finding[]` (rule `names.tree-in-runtime`; every worker, stage, skill, scorer and automation name of the given trees must not appear as a whole word in string literals or identifiers under `packages/`, apart from `foreman`, `start` and `end`, which are spec words); `gf tree-names --trees <dir>...`.

- [ ] **Step 1: Write failing tests:** a fixture file containing a forbidden name in any case is reported with file and line; a forbidden name inside a longer word is not; a file path containing it is reported; with no names configured the command exits 2 with `no forbidden names configured`; a stage name in a string literal under `packages/` is reported; `foreman` is not.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** both and register the commands. Add `.forbidden-names` to `.gitignore`. The owner supplied the names on 2026-12-11; they are recorded only in the controller's private memory. The controller writes the local git-ignored `.forbidden-names` and sets the `GF_FORBIDDEN_NAMES` secret with `gh secret set`; implementers never put the names in a tracked file, a test or a commit (tests use made-up names such as `acmecorp`).
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(conformance): forbidden-name and tree-name checks`.

### Task 9: Spec watch and the change report

**Files:**
- Create: `tools/spec/watch.ts`, `tools/spec/report.ts`
- Create: `conformance/spec-changes/README.md`
- Test: `tools/spec/watch.test.ts`

**Interfaces:**
- Consumes: `readPin`, `writePin` (Task 2); `loadStatements` (Task 6); `checkTree`, `validateSchemas` with `schemaDir` (Tasks 4–5); `loadDeviations` (Task 7).
- Produces: `interface SpecChange { pinned: string; upstream: string; pinnedFound: boolean; schemaVersion: { from: string; to: string }; commits: Array<{ sha: string; date: string; subject: string }>; files: Array<{ path: string; change: 'added' | 'modified' | 'deleted' }>; sections: Array<{ heading: string; added: string[]; removed: string[] }>; statements: Array<{ id: string; state: 'unchanged' | 'moved' | 'changed' | 'removed'; newSource?: string }>; newNormative: Array<{ source: string; text: string }>; treeImpact: Array<{ tree: string; findings: Finding[] }>; actions: Array<{ rank: 'breaking' | 'new-feature' | 'wording'; text: string }> }`.
- Produces: `diffSpec(vendorDir: string, upstreamClone: string, ref?: string): SpecChange`; `renderReport(change: SpecChange): string` (markdown); `gf spec-watch --upstream <clone> [--write]`: prints "spec is current" and exits 0 when upstream equals the pin; otherwise writes `conformance/spec-changes/<date>-<short-sha>.md` and, with `--write`, re-vendors at upstream HEAD (Task 2's `writePin`) so a pull request can carry both.
- A normative line is one containing `MUST`, `MUST NOT`, `SHOULD`, `SHOULD NOT`, `required`, or a schema `required` array entry. "New normative" means not covered by any statement source after mapping moved lines.
- `actions` ranking: a changed or removed statement that is `carried`, a schema change that makes any tree or pass fixture fail, or a `schemaVersion` change → `breaking`; a new normative statement → `new-feature`; anything else → `wording`.

- [ ] **Step 1: Write failing tests** against a temp git repo built in the test: commit A = a copy of the vendored spec; commit B changes one quoted line's wording, moves another quoted paragraph down by three lines, adds the line `A webhook MUST declare a timeout.` under §5.6, and changes `schemaVersion: "0.1"` to `"0.2"`. Assert: `schemaVersion` `{from: '0.1', to: '0.2'}`; the reworded statement is `changed`, the moved one is `moved` with its new line; the new line is in `newNormative`; `actions` holds at least one `breaking` and one `new-feature`. A second test pins a commit that does not exist in the clone: `pinnedFound` is `false` and the report's first line says `The pinned commit <sha> is not in upstream history; compared against the current upstream only.`
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `watch.ts` and `report.ts`. The report opens with a five-line summary (versions, commit count, breaking/new/wording counts), then sections in this order: what changed (per section, before and after), statements affected, new normative statements, impact on trees and fixtures, what we must do (ranked), commits.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(spec): upstream watch with a spec change report`.

### Task 10: CI for `glass-factory`

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/spec-watch.yml`
- Create: `docs/conformance.md` (how the checks work, in plain language; links to `statements.yaml` and `DEVIATIONS.md`)

**Interfaces:**
- `ci.yml` on pull request and push to `main`: `npm ci`, `npm run typecheck`, `npm test`, `gf spec-integrity`, `gf check-tree conformance/fixtures/pass/*`, `gf statements`, `gf deviations`, `gf forbidden-names` (with `GF_FORBIDDEN_NAMES` from secrets), and a checkout of `vosbek/glass-factory-trees` at `main` for `gf deviations --trees` and `gf tree-names --trees`.
- `spec-watch.yml`: daily at 06:00 UTC plus `workflow_dispatch`. Clones upstream; runs `gf spec-watch --upstream <clone> --write`; if files changed, opens a pull request titled `Spec update available: OFS <from> → <to> (<short-sha>)` whose body is the report, using `gh pr create` with `GITHUB_TOKEN`. Never merges.

- [ ] **Step 1: Write both workflows** and `docs/conformance.md`.
- [ ] **Step 2: Lint the workflows** with `npx --yes @action-validator/cli .github/workflows/ci.yml` (and the same for `spec-watch.yml`). Expected: no errors.
- [ ] **Step 3: Push** and watch the CI run with `gh run watch`. Expected: green. (The trees checkout step fails until Task 11 is pushed; push Task 11 first if needed, or mark that step `continue-on-error` only until then and remove it in Task 11's last step.)
- [ ] **Step 4: Ask the owner** to turn on branch protection for `main` on `glass-factory`: require the CI check and a code-owner review. Do not change repo settings yourself.
- [ ] **Step 5: Commit** `ci: conformance checks on every change and a daily spec watch`.

### Task 11: The `minimal` tree and its CI

**Files (in `glass-factory-trees`):**
- Create: `minimal/factory.yaml`, `minimal/workers/{foreman,planner,writer,reviewer}/worker.md`, `minimal/runners/light.yaml`, `minimal/automations/ask/automation.md`
- Create: `README.md` (what the repo holds; each tree in one line), `LICENSE` (MIT), `.github/workflows/check.yml`, `CODEOWNERS`

**Interfaces:**
- `factory.yaml`: `schemaVersion: "0.1"`, `name: minimal`, a one-line `description`, `repositories: [{ owner: vosbek, name: glass-factory-trees }]`, `workerDefaults: { harness: { type: claude-code, model: claude-haiku-5-5, auth: { source: environment } }, runner: light }`. No `blueprint`.
- Workers: `foreman` (`workerRole: foreman`; body tells it to route each request by judgment and say why), `planner`, `writer`, `reviewer`, each with a one-line `description`, `spawnableBy` lists that make one spawn illegal (`reviewer` spawnable only by `writer`), so the carrier has something to refuse later.
- `runners/light.yaml`: Linux, a public Node 22 image, no setup commands, `networkPolicy` with an empty allow list.
- `automations/ask/automation.md`: trigger `provider: chat`, `event: command`, `filter: { command: ask }`; body: the run prompt for a question asked in the room.
- `check.yml`: checks out `vosbek/glass-factory` at `main`, `npm ci`, then `gf check-tree minimal`, `gf deviations --strict --trees minimal`, `gf tree-names --trees minimal` (from the runtime checkout), and `gf forbidden-names`.

- [ ] **Step 1: Write the tree.**
- [ ] **Step 2: Run locally** from `glass-factory`: `npm run gf -- check-tree ../glass-factory-trees/minimal` and `npm run gf -- deviations --strict --trees ../glass-factory-trees/minimal`. Expected: no findings.
- [ ] **Step 3: Break it once on purpose** (set `spawnableBy: [nobody]` on `planner`), run `check-tree` again, and confirm the finding `workers.spawnable-by-unknown`. Revert.
- [ ] **Step 4: Commit and push** `feat: minimal tree, no blueprint, foreman routes by judgment`; watch `check.yml` go green with `gh run watch`. Then remove any temporary `continue-on-error` from `glass-factory`'s CI and confirm its run is green too.
- [ ] **Step 5: Ask the owner** to protect `main` on `glass-factory-trees`: require the check; require code-owner review for now. Twilight merges, which need tree paths to merge without a review, are set up in plan 8.

---

## What the next plans cover

2. Runtime core, local: dispatcher, foreman driving through its tools, carrier move validation, inline and child runs, gates, a versioned event envelope also written as JSONL telemetry, with a scripted harness labelled "not spec semantics".
3. Surface, local: Room, Runs, Factory; demo seed; invite sign-in.
4. AWS stack in CDK: AgentCore Runtime for every agent, the carrier, the event pipeline, the ledger, `architecture.json` tagging; the migration and onboarding prompt.
5. `pocket-city` end to end, supervised.
6. `issue-desk`, the sample app repo, the GitHub App, previews, three workflows.
7. Scorers, benchmarks, the supervised improvement loop, the Improvement tab; telemetry export to S3 and Athena, derived views, the `observatory` tree and the `baseline/` starter tree.
8. Twilight and dark modes.
9. The generated Architecture tab against the deployed stack.

Each is written when the one before it is merged, so it can use the real interfaces.
