# Conformance checks

Glass Factory runs the Open Factory Spec (OFS). Conformance means: what we do with the spec is written down,
checked by code, and kept in step with upstream. Every check below runs in CI on each pull request and on pushes
to `main` and `plan-*` branches (`.github/workflows/ci.yml`).

## What each command proves

All commands run as `npm run gf -- <command>`.

| Command | What it proves |
| --- | --- |
| `spec-integrity` | The vendored spec in `vendor/open-factory-spec` matches `PINNED.yaml` (hashes match, no file added or missing). The spec watch also compares the vendored bytes with the pinned commit itself (see below). |
| `check-tree <dir...>` | A tree loads and passes the OFS schemas and the rules in SPEC.md. CI runs it on every pass fixture in `conformance/fixtures/pass`. A file the loader skips (a `webhooks/x.yml`, a `workers/x/` with no `worker.md`) is a `tree.ignored` warning. |
| `statements` | Every entry in `conformance/statements.yaml` is well formed, each quote still matches its source verbatim, each carried statement names a test that exists, and each limit, gap-fill, extension or deviation names a `DEVIATIONS.md` entry. A missing or proposed entry is a warning; `--strict` makes it an error. That every normative line (MUST, MUST NOT, SHOULD, SHOULD NOT, `required`) of SPEC.md and `docs/*.md` is the source of some statement is proved by a test in `tools/conformance/statements.test.ts`, which `npm test` runs. |
| `deviations` | `DEVIATIONS.md` is well formed and agrees with `statements.yaml`. With `--trees <dir...>`, trees use only names in `conformance/vocabulary.yaml`: x- keys, trigger providers, events and filter keys, webhook signature schemes, and logical model names in every `model` and `harness.model` (an ARN or any name not listed is an error whose message never shows the value). `--strict` fails on entries not yet approved. |
| `deviations-approvals` | Every `DEVIATIONS.md` entry that `deviations` reads as approved was approved by a commit authored by a code owner (see below). Without a GitHub token it is an error in CI and a warning locally. |
| `forbidden-names` | No tracked path or file contains a name from a private list: text files line by line, files with a UTF-16 BOM decoded, other binary files searched as latin1 and UTF-16LE. With `--commits [<range>]` it scans commit messages and author and committer names and emails instead (default range: commits not on `origin/main`) and reports a hit as `commit-<n>`, never by sha or text. The list is read from the `GF_FORBIDDEN_NAMES` secret (or a git-ignored `.forbidden-names` file locally). With no list configured it exits 2 and the job fails. |
| `tree-names --trees <dir...>` | Runtime code never names a worker, stage, skill, scorer or automation of a tree: as a whole string literal, or, for a compound name such as `alpha-stage`, also inside a string or as an identifier (`alphaStage`, `alpha_stage`). Tests are not runtime code: `test` and `e2e` directories, `*.test.ts` and `*.spec.ts` are skipped. |
| `spec-watch` | How upstream OFS has moved away from our pin (see below). |

CI runs `forbidden-names` first, on the tracked files and on the commits of the push or pull request, so a name
is caught before a later step prints tree content into a public log. CI also runs `npm run typecheck` and
`npm test`. Pull requests from forks fail `forbidden-names` by design: GitHub does not give them the secret.

CI only detects a name once it has been pushed, and these repos are public. Install the pre-push hook, which runs
both scans on what you are about to push and stops the push on a hit:

```
git config core.hooksPath tools/hooks
```

## statements.yaml

`conformance/statements.yaml` lists every normative statement of the pinned spec, one entry each: an id, where it
sits in SPEC.md (or which schema pointer), the verbatim quote, a status (`carried`, limit, gap-fill, extension,
deviation and so on), and the tests that prove it. It is the map between the spec and our code.

## Architecture anchors

`npm run gf -- anchors check --strict` rebuilds two graphs, the vendored spec's structure (`architecture/spec.graph.json`) and our code's (`architecture/runtime.graph.json`), and fails when either differs from the committed file (`anchors.drift`), a statement's carrier resolves to no module or to more than one (`anchors.carrier-missing`, `anchors.carrier-ambiguous`), a module under `packages/*/src` or `tools/` (tests and fixtures aside) is neither a statement's carrier nor tagged with `// @anchor` (`anchors.untagged`), a tag is malformed or names an unknown deviation (`anchors.tag`), a statement source points at nothing (`anchors.source`), or a statement names a test file that does not exist or a test id with an empty path (`anchors.test`), or a resource of the synthesized CDK templates has no `glass-factory:anchor` (`anchors.aws-untagged`; an anchor naming an id that `statements.yaml` or `DEVIATIONS.md` lacks is `anchors.tag`); a carried statement with no test is a warning (`anchors.carried-untested`), and so is a resource anchor naming a statement that is not carried (`anchors.aws-not-carried`). For the AWS resources, `gf anchors build` and `check` synthesize the example deployment themselves (`infra/deploy.config.example.json`, whose trees are the in-repo fixtures) into the git-ignored `.glass/anchors-cdk.out`, emptied first; a synth that fails is `anchors.cdk-out`. They never read `infra/cdk.out`, where a real deploy's prefix and tree names land. `npm test` needs no synth: its checks take the AWS resources from the committed graph. `gf anchors build` regenerates both graphs, `gf anchors show <id>` prints one node and its edges, and `gf anchors gaps --milestone <n>` gives the statements a plan carries, which its header copies. See `architecture/README.md` for the id formats, the tag syntax and what the graphs do not see.

## DEVIATIONS.md and approval

`DEVIATIONS.md` lists every way we differ from the spec. Each entry says what differs, why, and which statements
it touches. Until it is approved an entry is proposed, which is a warning from `gf deviations` and an error with
`--strict`. CI runs `--strict` on pull requests and on pushes to `main`, so an unapproved entry blocks merging;
pushes to `plan-*` branches run without it.

An entry is approved by a commit: a commit by a code owner (`CODEOWNERS`) that sets the entry's
`- **Status:** approved` and adds its `- **Approved by:** <name>, <YYYY-MM-DD>, <where>` line. A pull request
review cannot be the record: GitHub does not let the author of a pull request approve it, and the project has one
maintainer. This is a solo training project, and the owner has delegated approval to the build: its agents may
approve entries and merge on the owner's behalf, and their commits are authored as the owner. No signature is
required.

`gf deviations-approvals` checks the record. It finds approved entries with the same parser as `gf deviations`, so
the two always agree on which entries are approved. For each one it finds the commit that last changed the Status
line and the Approved by line (`git blame`) and looks up that commit's author through the GitHub API
(`gh api repos/<repo>/commits/<sha>`, with `GH_TOKEN` set from `GITHUB_TOKEN`). An author who is not a code owner,
or an approval that is not committed, is an error. In CI a missing token is an error; locally it is a warning,
"approval author not verified (no GitHub token)". In a pull request the code owners come from the base branch's
`CODEOWNERS` (`git show origin/<base>:CODEOWNERS`), falling back to the working copy when the base has none. CI
checks out full history so the blame sees the real commits. A later edit to either line needs a code owner's
commit again.

Required code-owner review on pull requests is turned on once there is a second maintainer (for example after the
move to the work organisation); the commit check stays.

## Repository hygiene

Dependabot (`.github/dependabot.yml`), CodeQL (`.github/workflows/codeql.yml`) and an actionlint step in CI are
repository hygiene, not part of OFS.

## The spec watch

`.github/workflows/spec-watch.yml` runs on manual dispatch only: Glass Factory stays on v0.1 (owner, 15 Dec 2026). It clones upstream, runs
`gf spec-watch --upstream <clone> --write`, and if anything changed opens a pull request titled
`Spec update available: OFS <from> → <to> (<short-sha>)`. The body is the change report, also saved in
`conformance/spec-changes/`. The pull request re-vendors the spec at the new commit and moves the pin. If the
report holds a breaking action (a carried, gap-fill or deviation statement changed or went away, a fixture fails
the new schemas, a new `schemaVersion`, or the vendored copy differs from the pinned commit), the body starts with
a line saying so.

Whenever the clone has the pinned commit, the watch compares the vendored files byte for byte with that commit,
even when upstream has not moved: `PINNED.yaml` hashes can be edited along with the files, the commit cannot. A
difference is breaking ("vendored copy differs from the pinned commit"); with upstream at the pin there is no
report to open, so the workflow fails instead.

The workflow regenerates the anchor graphs (`gf anchors build`, with their node and edge counts before and after in the body), then runs typecheck, tests, `spec-integrity`, `statements`, `anchors check --strict` and `check-tree` before pushing and puts the results at the top of the pull request body. Required CI does not start on a pull request opened by the workflow; close and reopen it, or push an empty commit, to run CI before merging.

The workflow never merges. A person reads "What we must do", updates `statements.yaml`, and merges only when
`spec-integrity`, `statements` and the tests pass. See `conformance/spec-changes/README.md` for the report format
and exit codes. If the pull request is not created, the repository setting "Allow GitHub Actions to create and
approve pull requests" is off.

## Run them locally

```
npm ci
npm run typecheck
npm test
npm run gf -- spec-integrity
npm run gf -- check-tree conformance/fixtures/pass/*
npm run gf -- statements
npm run gf -- anchors check --strict
npm run gf -- deviations
npm run gf -- deviations-approvals                                       # warns without GH_TOKEN (an error in CI)
GF_FORBIDDEN_NAMES="name-one,name-two" npm run gf -- forbidden-names   # or keep a .forbidden-names file
npm run gf -- forbidden-names --commits                                  # commits not on origin/main
```

To try the watch without changing anything, clone upstream next to this repo and run
`npm run gf -- spec-watch --upstream ../open-factory-spec`; add `--write` to also write the report and re-vendor.

## Local runs

`gf run`, `gf answer` and `gf runs` run a tree end to end on this machine with the scripted harness: a YAML script says what each worker does, turn by turn, and the runtime checks every move against the tree as it would for a model. Each event goes to `.glass/runs/<id>/events.jsonl` (the run state is beside it in `state.json`) and is printed as one line. A line marked `(not spec semantics)` came from the scripted harness: the script, not a model, produced it, so it shows the runtime's handling of the tree and proves nothing about what a model would do. A run that reaches a gate exits 10 and prints the `gf answer` command that carries it on.
