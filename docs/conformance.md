# Conformance checks

Glass Factory runs the Open Factory Spec (OFS). Conformance means: what we do with the spec is written down,
checked by code, and kept in step with upstream. Every check below runs in CI on each pull request and on pushes
to `main` and `plan-*` branches (`.github/workflows/ci.yml`).

## What each command proves

All commands run as `npm run gf -- <command>`.

| Command | What it proves |
| --- | --- |
| `spec-integrity` | The vendored spec in `vendor/open-factory-spec` is byte-identical to the commit pinned in `PINNED.yaml` (hashes match, no file added or missing). |
| `check-tree <dir...>` | A tree loads and passes the OFS schemas and the rules in SPEC.md. CI runs it on every pass fixture in `conformance/fixtures/pass`. |
| `statements` | Every normative line of SPEC.md has an entry in `conformance/statements.yaml`, each quote still exists at its source, and each carried statement names a test. `--strict` also fails on statements still undecided. |
| `deviations` | `DEVIATIONS.md` is well formed and agrees with `statements.yaml`. With `--trees <dir...>`, trees use only names in `conformance/vocabulary.yaml`. `--strict` fails on entries not yet approved. |
| `forbidden-names` | No tracked file contains a name from a private list. The list is read from the `GF_FORBIDDEN_NAMES` secret (or a git-ignored `.forbidden-names` file locally). With no list configured it exits 2 and the job fails. |
| `tree-names --trees <dir...>` | Runtime code never names a stage, worker or skill of a tree, and trees stay inside the published vocabulary. |
| `spec-watch` | How upstream OFS has moved away from our pin (see below). |

CI also runs `npm run typecheck` and `npm test`. Pull requests from forks fail `forbidden-names` by design: GitHub does not give them the secret.

## statements.yaml

`conformance/statements.yaml` lists every normative statement of the pinned spec, one entry each: an id, where it
sits in SPEC.md (or which schema pointer), the verbatim quote, a status (`carried`, limit, gap-fill, extension,
deviation and so on), and the tests that prove it. It is the map between the spec and our code.

## DEVIATIONS.md and approval

`DEVIATIONS.md` lists every way we differ from the spec. Each entry says what differs, why, and which statements
it touches. An entry is approved when a code owner approves the pull request that adds or changes it
(`CODEOWNERS`); the `Approved by` line records who and where. Until then the entry is proposed, which is a
warning from `gf deviations` and an error with `--strict`.
CI runs `--strict` on pull requests and on pushes to `main`, so an unapproved entry blocks merging; pushes to `plan-*` branches run without it.

## The spec watch

`.github/workflows/spec-watch.yml` runs daily at 06:00 UTC (and on manual dispatch). It clones upstream, runs
`gf spec-watch --upstream <clone> --write`, and if anything changed opens a pull request titled
`Spec update available: OFS <from> → <to> (<short-sha>)`. The body is the change report, also saved in
`conformance/spec-changes/`. The pull request re-vendors the spec at the new commit and moves the pin. If the
report holds a breaking action (a carried statement changed or went away, a fixture fails the new schemas, a new
`schemaVersion`), the body starts with a line saying so.

The workflow runs typecheck, tests, `spec-integrity`, `statements` and `check-tree` before pushing and puts the results at the top of the pull request body. Required CI does not start on a pull request opened by the workflow; close and reopen it, or push an empty commit, to run CI before merging.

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
npm run gf -- deviations
GF_FORBIDDEN_NAMES="name-one,name-two" npm run gf -- forbidden-names   # or keep a .forbidden-names file
```

To try the watch without changing anything, clone upstream next to this repo and run
`npm run gf -- spec-watch --upstream ../open-factory-spec`; add `--write` to also write the report and re-vendor.
