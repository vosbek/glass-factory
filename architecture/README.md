# Architecture anchors

Two generated graphs, committed here and checked in CI by `npm run gf -- anchors check --strict`:

- `spec.graph.json`: the vendored spec's structure. Sections of SPEC.md and `docs/*.md` (from their markdown syntax tree), every schema's resources, fields and `$defs` (a `$ref` is an edge), every statement of `conformance/statements.yaml` placed in its section or on its field, every `DEVIATIONS.md` entry, and the links in `spec-links.yaml`. A node's `source.file` is relative to `vendor/open-factory-spec/` (a deviation's to the repo).
- `runtime.graph.json`: our code, from the TypeScript syntax tree of each module under `packages/*/src`, `tools/` and `infra/`: packages, modules, exported symbols, ports and adapters, imports, `carries` edges from `statements.yaml` carriers, `proves` edges from statement tests, and `realizes` edges from `@anchor` deviation tags. Its nodes carry `source.file` only, never a line, so an edit that moves a declaration does not drift the graph. It also holds every resource of the synthesized CDK stacks (the stacks the cloud assembly's `manifest.json` lists; `gf anchors build` and `check` synthesize the example deployment, `infra/deploy.config.example.json` with the fixture trees, into `.glass/anchors-cdk.out` for it, and never read `infra/cdk.out`, where a real deploy's names land): one `aws` node each, in the `infra` package, with `data.type` (the CloudFormation type) and `data.anchor`, and a `carries` edge for each statement and a `realizes` edge for each deviation its `glass-factory:anchor` names. Only the stack, the logical id, the type and the anchor are read, never a property (asset hashes, the commit), so the graph is the same on every machine. Everything else (`npm test`, `show`, `gaps`, `html`) takes the AWS nodes from the committed graph and runs no synth.

Ids: `spec:root`, `spec:section:<file>#<slug>`, `spec:doc:<file>`, `spec:resource:<schema>`, `spec:def:<schema>#<pointer>`, `spec:field:<schema>#<pointer>`, `spec:statement:S-nnn`, `spec:deviation:D-n|L-n`; `rt:package:<dir>`, `rt:module:<path>`, `rt:symbol:<path>#<name>` (also ports and adapters), `rt:test:<path>`, `rt:check:<id>`, `rt:aws:<stack>/<logicalId>`. Paths are repo-relative with `/`.

Every module under `packages/*/src` and `tools/` (tests and `fixtures/` aside) that no statement names as its own carrier needs a tag line in its leading comment, before the first import; a package named as a carrier does not exempt its modules:

```ts
// @anchor support: <one line on what it supports>
// @anchor deviation D-1 D-2: <why: the DEVIATIONS.md entries this module realizes>
```

| Rule | Level | When |
|---|---|---|
| `anchors.drift` | error | A rebuilt graph differs from the committed file |
| `anchors.carrier-missing` / `-ambiguous` | error | A statement's carrier resolves to no module, or to more than one (or is not a non-empty string) |
| `anchors.untagged` | error | A module under `packages/*/src` or `tools/` that is not itself a carrier has no tag |
| `anchors.tag` | error | A tag is malformed, in a `/* */` or `///` comment, has no reason, or names an id `DEVIATIONS.md` lacks |
| `anchors.source` | error | A statement source points at no section or field; a spec node's source file is missing |
| `anchors.test` | error | A statement names a test file that does not exist, or a test id with an empty path |
| `anchors.aws-untagged` | error | A resource of a synthesized CDK template has no `glass-factory:anchor` metadata, or a blank one (a malformed anchor, or one naming an id `statements.yaml` or `DEVIATIONS.md` lacks, is `anchors.tag`) |
| `anchors.aws-not-carried` | warning | A resource's `glass-factory:anchor` names a statement that is not `carried`; a resource carries only carried statements, and names the deviation for the rest |
| `anchors.cdk-out` | error | The repo has a CDK app (`infra/cdk.json`) but its synth into `.glass/anchors-cdk.out` failed or left no readable cloud assembly |
| `anchors.carried-untested` | warning | A carried statement has no `proves` edge |

Commands: `gf anchors build` writes both graphs (run it and commit the result when `check` reports drift); `gf anchors show <id>` prints a node and its edges (`S-013`, `D-5` or a repo path also work); `gf anchors gaps [--milestone <n>]` lists planned statements by milestone, then the limits, gap-fills, extensions and deviations, each with its node id and the ids of its sections or fields. `show` and `gaps` rebuild the graphs from the working tree; `html` reads the committed graphs (and the live tags), so run `build` first when `check` reports drift. `gf anchors html --out <file>` writes a self-contained page of the two committed graphs side by side (spec sections and statements; packages, modules, ports, adapters, AWS resources by stack, and proofs): select a row to see what it links to, `#S-013` or `#m-<path slug>` in the URL selects one (`npm run gf -- anchors html --out .glass/anchors.html`).

**Every plan's header lists the anchor nodes it adds and the statements it carries, copied from `npm run gf -- anchors gaps --milestone <n>`.**

## What the graph does not see

The runtime graph reads syntax one file at a time, with no type checker, so it misses:

- a qualified `implements ns.X` (only a bare name is followed to a port);
- a re-export of a declaration that is not itself exported;
- imports of packages that are not in the graph (npm packages and Node built-ins);
- any directory named `fixtures/`; and it ignores `.gitignore`, so an untracked `.ts` file under a root drifts the graph on that machine only.

It reads an AWS resource's `glass-factory:anchor` only: what the resource does (its properties, its IAM policies) is not checked against the statements it names, and it sees only the example deployment's stacks: a tree or config of a real deploy can add resources the graph never shows.
