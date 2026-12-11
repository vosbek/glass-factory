# Spec change reports

Each file here is a report on how upstream Open Factory Spec moved away from the commit we vendor in
`vendor/open-factory-spec` (pinned in `PINNED.yaml`). The name is `<date>-<short sha>.md`: the UTC date the
watch ran and the upstream commit it compared against.

## How they are made

`npm run gf -- spec-watch --upstream <clone of open-factory-spec>` compares the vendored files with the clone's
`HEAD` (read from git objects, never the working tree). Whenever the clone has the pinned commit, it also
compares the vendored files byte for byte with that commit; any difference is a breaking action ("vendored
copy differs from the pinned commit"), since the hashes in `PINNED.yaml` can be edited along with the files. If
upstream is still at the pin it prints `spec is current` and writes nothing, or, when the vendored copy differs,
says so and exits 3. Otherwise it writes a report here. With `--write` it also re-vendors the
spec at upstream `HEAD`, so one pull request carries the report and the new vendored files. Add
`--trees <dir>...` to check trees beyond the pass fixtures. The command never pushes or opens pull requests.

If the pinned commit is gone from upstream history (a force push, or a shallow clone), the report says so on
its first line and compares the vendored files against upstream directly. `--write` then refuses to re-vendor
(the clone may be stale and move the pin backwards) unless `--force` is given.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | spec is current, or a report was written with no breaking action |
| 1 | error, or `--write` refused |
| 2 | usage |
| 3 | a report was written and at least one action is breaking, or upstream is at the pin and the vendored copy differs from the pinned commit (no report) |

## What to do with one

1. Read "What we must do". Breaking items come first: a vendored copy that differs from the pinned commit, a
   carried, gap-fill or deviation statement that changed or went away, a tree or pass fixture that fails the new
   schemas, or a new `schemaVersion`. A changed limit or extension statement is a new feature: upstream may now
   offer or define what the `DEVIATIONS.md` entry logs.
2. For each new normative statement, add it to `conformance/statements.yaml` and decide its status.
3. Update the sources and quotes of moved and changed statements in `conformance/statements.yaml`.
4. Re-pin (`--write`), then `gf spec-integrity`, `gf statements` and the full test suite must pass before merge.

Keep the report in the pull request that re-pins; it is the record of why the pin moved.
