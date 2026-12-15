# Migration prompt: Glass Factory into your work organisation

Written against the HEAD of `main` with plan 5 merged (plans 1, 2, 9a, 4, 3 with 9b, and 5): part 1 checks that
code, part 2 deploys it, and part 3 brings plan 5's Pocket City to the sandbox. Parts 1 and 2 were dry-run from a
clean clone on 15 Dec 2026, before plan 5: every step that needs neither GitHub writes nor AWS passed. Part 3's local
steps were checked against the plan 5 branches; its GitHub and AWS steps have not run yet.

## For you, before you paste

This page moves the Glass Factory repos from the account they were built under into your work organisation, on your
work machine, and checks that they run there (part 1). Then it stands the factory up in the sandbox account and
checks it there (part 2). Part 3 brings Pocket City (plan 5) to the sandbox: it updates the work-organisation repos,
redeploys, and starts the room against the deployment. Open Claude Code in an empty working folder on the work
machine and paste everything under "The prompt, part 1" below, down to the part 2 heading. Paste part 2 in the same
folder only once part 1 has finished and you are satisfied with it, and part 3 once part 2 has.
Claude Code asks you for the values it needs before it changes anything.

Each repo arrives in the work organisation as one fresh import commit of its current `main`, authored by you, with
no earlier history, so no personal account name travels with it (design §9.3).

Three things only you do in part 1:

1. When Claude Code asks (step 3a), write the file `.forbidden-names` in the root of the source clone
   `glass-factory` (`$WORK/source/glass-factory`): one name per line, the names that must never appear in these repos
   (your employer's name and anything else you choose). The file is git-ignored. Claude Code never opens it, prints it
   or quotes it; a tool checks it against your work organisation's name, and step 5 moves it, unopened, into the new
   `glass-factory` folder.
2. Answer the questions at the start of the prompt: your work organisation, your work GitHub login, the account the
   repos come from, and the visibility of the new repos.
3. Run the surface check of step 11 in a Git Bash window of your own, and tell Claude Code whether it passed. Its
   link signs you in: keep it out of the chat.

Parts 2 and 3 have their own "For you" lists: what you confirm, approve and type yourself.

---

## The prompt, part 1: move the repos

You are moving Git repositories into the owner's work organisation on GitHub and checking that they build, pass
their checks and run locally. Work step by step, show the owner each command's result, and stop and ask when a step
fails. Never weaken, skip or disable a check to get past a failure; find the cause and tell the owner.

### How to run the commands

Every command below assumes a POSIX shell: on Windows, run them in Git Bash. Run each code block as a whole, in its
own shell (for example as one Bash tool call, or `bash -s` with the block on standard input), so that
`set -euo pipefail` at its top stops that block at the first failure and nothing after it runs. Every block names
its folder from `WORK`, the working folder, defined once in step 3; if your shell does not keep variables between
blocks, put the same `WORK=` line from step 3 first in each block. A block that finds `WORK` unset stops.

### Rules for this whole session

- Never open, print, copy into a message, or quote the file `.forbidden-names` or the value of the
  `GF_FORBIDDEN_NAMES` secret. You may pass the file to a command (on standard input, or as the path of the names
  file it reads) and move it with `mv`, as shown below, and nothing more.
- Never write the name of any company or employer anywhere: not in files, commits, branch names, pull requests,
  issues or secrets' names. Call it "your work organisation" or `<work-org>`.
- Do not write personal paths, email addresses or account ids into any file in the repositories, or into a commit.
  A file outside the repositories may hold them: step 11 writes `$WORK/surface-check.sh`, beside the repositories,
  with the path of the owner's checkout in it.
- Do not call AWS in part 1. Part 2 is the AWS half, pasted separately.
- Commit with the owner's work Git identity. Do not change `git config` without asking.

### 0. Ask first

Ask the owner for these, and use their answers wherever the placeholders appear:

- `<work-org>`: the GitHub organisation the repos move to.
- `<owner-login>`: the owner's GitHub login in that organisation (the code owner and the only person who merges).
- `<source-account>`: the GitHub account the repos live under now.
- Visibility of the new repos: public, internal or private. If not public, read the note in step 4.
- Who the copyright holder in `LICENSE` should be (step 4). Do not guess it.

### 1. What you are moving

| Repo | What it holds | Who may merge |
| --- | --- | --- |
| `glass-factory` | The runtime (`packages/`), the `gf` CLI (`tools/`), the vendored Open Factory Spec and its pin (`vendor/`), `conformance/` (statements, vocabulary, fixtures), `DEVIATIONS.md`, the design and plans (`docs/`), CI | The owner only |
| `glass-factory-trees` | The factory trees: `minimal`, and `pocket-city` from plan 5 | The owner (later also the factory's GitHub App) |
| `glass-factory-sample-app` | The small web app the `issue-desk` tree changes | The factory's GitHub App, after a gate |

`glass-factory-sample-app` is created when plan 6 starts. If `<source-account>/glass-factory-sample-app` does not
exist, skip it in every step below and tell the owner you did.

### 2. Prerequisites

Check each and stop, saying what is missing, if one fails:

- `gh auth status` shows a login with access to `<work-org>`, and the owner can create repositories there.
- `node --version` is 22 or newer; `npm` and `git` are on the path.
- `git var GIT_AUTHOR_IDENT` shows the owner's work identity, and the owner confirms its email is a verified email
  of the `<owner-login>` GitHub account. Step 7 depends on it. If it is not, ask the owner how to set it.
- The AWS CLI with the sandbox profile is installed. It is used only in part 2; do not run it now.

### 3. Layout

Ask the owner for the absolute path of the working folder (an empty folder) and define `WORK` once. On Git Bash,
`cygpath -m` turns the folder into its `C:/…` form: a `C:\…` path breaks `tar -C` in step 5. The block prints the
folder; use that printed form in every later `WORK=` line:

```
set -euo pipefail
WORK="<the working folder>"
case "$(uname -s)" in MINGW*|MSYS*) WORK=$(cygpath -m "$WORK") ;; esac
echo "WORK=$WORK"
```

The source clones go in `$WORK/source/`; the new repos are made beside them. Local runs and the tests expect the
trees next to the runtime, as `../glass-factory-trees` seen from `glass-factory`:

```text
$WORK/
  source/glass-factory/            the clones you import from; never pushed anywhere
  source/glass-factory-trees/
  glass-factory/                   the new repos, pushed to <work-org>
  glass-factory-trees/
  glass-factory-sample-app/        (plan 6 on)
```

In CI the layout differs: the runtime's CI checks the trees repo out at `./trees` inside its own checkout
(`.github/workflows/ci.yml`), and the trees repo's CI checks itself out at `./trees` and the runtime at `./runtime`
(`.github/workflows/check.yml`). Each picks the other repo's branch of the same name when it exists, else `main`.

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
mkdir -p "$WORK/source"
gh repo clone <source-account>/glass-factory "$WORK/source/glass-factory"
gh repo clone <source-account>/glass-factory-trees "$WORK/source/glass-factory-trees"
```

### 3a. The organisation's name against the names list (ruling DR-1)

The new repos name `<work-org>` by design (the CI files and the trees' `factory.yaml`, step 4), and `CODEOWNERS`
names `<owner-login>`. If either contains a name on the owner's list, every scan of step 5 and every CI run stops on
it. Check that now, before step 4 changes anything, without seeing the list.

Ask the owner to write `.forbidden-names` in `$WORK/source/glass-factory`, and wait until they say it is there. Then
run this block. It writes only the two names you were given to a scratch folder outside the repos, lets
`gf forbidden-names` read the list from its path, and prints only the number of matches:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
names="$WORK/source/glass-factory/.forbidden-names"
test -s "$names" || { echo "STOP: $names is missing or empty" >&2; exit 1; }
git -C "$WORK/source/glass-factory" check-ignore -q .forbidden-names || { echo "STOP: .forbidden-names is not ignored" >&2; exit 1; }
chk="$WORK/name-check"
rm -rf "$chk"
mkdir "$chk"
printf '%s\n' "<work-org>" "<owner-login>" > "$chk/names-to-check.txt"
git -C "$chk" init -q
git -C "$chk" add names-to-check.txt
cd "$WORK/source/glass-factory"
npm ci --silent
code=0
env -u GF_FORBIDDEN_NAMES npm run --silent gf -- forbidden-names --root "$chk" --file "$names" > "$chk/result.txt" 2>&1 || code=$?
tail -n 1 "$chk/result.txt"
rm -rf "$chk"
case "$code" in
  0) echo "no match: go on to step 4" ;;
  1) echo "STOP: <work-org> or <owner-login> contains a listed name: ask the owner (step 3a)" >&2; exit 1 ;;
  *) echo "STOP: the check did not run (exit $code)" >&2; exit 1 ;;
esac
```

It must print `0 forbidden-name findings`. On a match, stop and tell the owner, without guessing which entry:

- The repos in the work organisation name `<work-org>` (and `CODEOWNERS` names `<owner-login>`) by design, so a list
  entry contained in either stops every scan.
- The default: for the work copy only, the owner removes that one entry, by hand, from
  `$WORK/source/glass-factory/.forbidden-names` (the work copy: step 5 moves it into the new repo, and step 6 sets the
  work organisation's `GF_FORBIDDEN_NAMES` secret from it). If that secret was already set in an earlier attempt, the
  owner sets it again by hand from the edited file. The list of the public repos under `<source-account>` stays as it
  is.
- Never edit the file or a secret for the owner, and never ask which entry matched.

Then wait until the owner confirms, and run the block again: it must print `0 forbidden-name findings` before step 4.
If the owner keeps the entry, part 1 cannot go on: stop and say so.

### 4. Point the files at the work organisation

In each source clone, on `main`, these files must name `<work-org>` (or `<owner-login>` for a code owner) instead
of `<source-account>`. Expect at least:

- `glass-factory`: `.github/workflows/ci.yml` (the trees repo in `git ls-remote` and in the second checkout),
  `.github/workflows/spec-watch.yml` (the trees checkout), `CODEOWNERS` (`* @<owner-login>`),
  `tools/infra/fixtures/minimal/factory.yaml` (its `repositories` owner), `tools/trees-checkout.test.ts` (from plan
  5: it asserts the trees `repository` of `ci.yml`'s second checkout, so it must name exactly what `ci.yml` names),
  and mentions in `docs/design/` and `docs/plans/`.
- `glass-factory-trees`: `.github/workflows/check.yml` (the runtime in `git ls-remote` and in the checkout),
  `CODEOWNERS` (`* @<owner-login>`), `README.md`, `minimal/factory.yaml` and, from plan 5,
  `pocket-city/factory.yaml` (their `repositories` owner).
- `LICENSE` in both repos: its copyright line names the holder. Ask the owner who the copyright holder should be
  and write exactly their answer. Do not guess.

Replace them all, so that no personal account name is carried in the files, and commit in each source clone on
`main` (this commit stays local; it only feeds the import): `chore: move to the work organisation`. Then check that
everything is committed and that nothing is left in `main`, which is what step 5 exports:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
for repo in glass-factory glass-factory-trees; do
  if [ -n "$(git -C "$WORK/source/$repo" status --porcelain)" ]; then
    echo "STOP: $repo has changes that are not committed on main" >&2
    exit 1
  fi
  if git -C "$WORK/source/$repo" grep -n "<source-account>" main; then
    echo "STOP: $repo still names <source-account> on main" >&2
    exit 1
  fi
done
```

If the new repos are not public, the cross-repo steps in CI (`git ls-remote` over `https://github.com/...` and the
second `actions/checkout`) cannot read the other repo with the default token. Do not guess a fix: tell the owner the
choice (a read-only token or GitHub App installation token stored as a secret and passed to both steps) and make
only the change they choose, in the same local commit.

### 5. Make each new repo as one import commit

For each repo, export the tracked files of the source `main` (with the step 4 commit) into a new folder and make
one commit there. Files Git ignores (`node_modules/`, `.forbidden-names`, `.superpowers/`, `.glass/`) are not
tracked, so they do not come along.

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
mkdir "$WORK/glass-factory"
git -C "$WORK/source/glass-factory" archive main | tar -x -C "$WORK/glass-factory"
cd "$WORK/glass-factory"
git init -b main
```

Now move the owner's `.forbidden-names` from the source clone (step 3a) into `$WORK/glass-factory` with `mv`,
without reading it. If it is not in the source clone (a remake of this step), the block stops: ask the owner to write
it in `$WORK/glass-factory` (without the entry step 3a removed, if any), wait until they say it is there, and run the
block again. Then check that it exists and that Git ignores it, and make the import commit. Windows drops the
executable bit of the pre-push hook (`core.fileMode=false`), so set it in the index before committing:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
if [ ! -e .forbidden-names ] && [ -e "$WORK/source/glass-factory/.forbidden-names" ]; then
  mv "$WORK/source/glass-factory/.forbidden-names" .forbidden-names
fi
test -s .forbidden-names || { echo "STOP: .forbidden-names is missing or empty: ask the owner to write it here" >&2; exit 1; }
git check-ignore -q .forbidden-names || { echo "STOP: .forbidden-names is not ignored" >&2; exit 1; }
npm ci
git add -A
git update-index --chmod=+x tools/hooks/pre-push
if git ls-files --error-unmatch .forbidden-names >/dev/null 2>&1; then echo "STOP: the names file is staged" >&2; exit 1; fi
git commit -m "Import Glass Factory into the work organisation"
```

`npm ci` reports a handful of advisories (15 Dec 2026: 7, in `vitest`, `esbuild`, `tinypool` and `jsonata`). All are
in development tools; `npm audit --omit=dev` reports 0. Note them in the report and go on.

The trees repo the same way. The runtime's names file serves both repos, so the trees folder gets none:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
mkdir "$WORK/glass-factory-trees"
git -C "$WORK/source/glass-factory-trees" archive main | tar -x -C "$WORK/glass-factory-trees"
cd "$WORK/glass-factory-trees"
git init -b main
git add -A
git update-index --chmod=+x tools/hooks/pre-push
git commit -m "Import Glass Factory trees into the work organisation"
```

Scan both new repos before anything leaves this machine. Each command must report 0 findings, and never prints a
name, only where it found one:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
npm run gf -- forbidden-names
npm run gf -- forbidden-names --commits main
npm run gf -- forbidden-names --root "$WORK/glass-factory-trees"
npm run gf -- forbidden-names --root "$WORK/glass-factory-trees" --commits main
```

A finding stops the move. Tell the owner where it is (the file and line, or `commit-<n>`) and let them decide how to
remove it. Once the fix is committed on `main` in the source clone (and step 4's check passes again), remake the
import: delete the new repo's folder, after checking that it is the folder of that repo directly under `$WORK`, then
run this step again for that repo from its first block. For `glass-factory` the owner writes `.forbidden-names` again
when asked (without the entry step 3a removed, if any); deleting the folder deletes it too.

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
repo=<glass-factory or glass-factory-trees>
case "$repo" in glass-factory|glass-factory-trees) ;; *) echo "STOP: not a repo of this move: $repo" >&2; exit 1 ;; esac
work=$(cd "$WORK" && pwd -P)
target=$(cd "$WORK/$repo" && pwd -P)
[ "$target" = "$work/$repo" ] || { echo "STOP: $target is not $work/$repo" >&2; exit 1; }
rm -rf "$target"
```

### 6. Create the repos, set the secret and the settings, then push

Create each repo empty, with the visibility the owner chose (`--public`, `--internal` or `--private`):

```
set -euo pipefail
gh repo create <work-org>/glass-factory-trees --<visibility>
gh repo create <work-org>/glass-factory --<visibility>
```

Set `GF_FORBIDDEN_NAMES` before the first push, or the first CI run fails at its first step (the check exits 2
without a list). Set it for Actions and for Dependabot, whose pull requests do not get Actions secrets. The file
goes in on standard input and is never shown:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
names="$WORK/glass-factory/.forbidden-names"
for repo in glass-factory glass-factory-trees; do
  for app in actions dependabot; do
    gh secret set GF_FORBIDDEN_NAMES --app "$app" --repo "<work-org>/$repo" < "$names"
  done
done
gh secret list --app actions --repo <work-org>/glass-factory      # names only
```

Turn on "Allow GitHub Actions to create and approve pull requests" for `glass-factory`; the daily spec watch opens
its pull request with it. If the organisation's own Actions settings refuse this, tell the owner: an organisation
admin has to allow it first.

```
set -euo pipefail
gh api -X PUT repos/<work-org>/glass-factory/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
```

Push the trees first, then the runtime. Each block checks that `origin` is the repo it means to push to:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory-trees"
git remote get-url origin >/dev/null 2>&1 || git remote add origin https://github.com/<work-org>/glass-factory-trees.git
case "$(git remote get-url origin)" in
  */<work-org>/glass-factory-trees.git) ;;
  *) echo "STOP: origin of $PWD is not <work-org>/glass-factory-trees" >&2; exit 1 ;;
esac
git push -u origin main
```

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
git remote get-url origin >/dev/null 2>&1 || git remote add origin https://github.com/<work-org>/glass-factory.git
case "$(git remote get-url origin)" in
  */<work-org>/glass-factory.git) ;;
  *) echo "STOP: origin of $PWD is not <work-org>/glass-factory" >&2; exit 1 ;;
esac
git push -u origin main
```

The trees repo's first CI run checked out `<work-org>/glass-factory` before it existed, so it may have failed. Watch
it, and run it again only if it failed. A run can take a little while to appear after a push to a new repo, so the
block waits for one, and it lists the runs again after a rerun before watching:

```
set -euo pipefail
repo=<work-org>/glass-factory-trees
latest() { gh run list --repo "$repo" --branch main --limit 1 --json databaseId --jq '.[0].databaseId // empty'; }
id=""
for _ in $(seq 1 30); do
  id=$(latest)
  [ -n "$id" ] && break
  sleep 10
done
[ -n "$id" ] || { echo "STOP: no CI run on main of $repo after 5 minutes" >&2; exit 1; }
if ! gh run watch "$id" --repo "$repo" --exit-status; then
  gh run rerun "$id" --repo "$repo"
  sleep 10
  id=$(latest)
  [ -n "$id" ] || { echo "STOP: no CI run listed after the rerun" >&2; exit 1; }
  gh run watch "$id" --repo "$repo" --exit-status
fi
```

### 7. Why the deviation approvals still hold

Every entry in `DEVIATIONS.md` is approved by a commit, and CI's `deviations-approvals` step checks, through the
GitHub API, that the commit that last changed each entry's Status and Approved by lines was authored by a code owner
in `CODEOWNERS`. In the new repo that commit is the import commit for every entry, authored by the owner's work
identity, and `CODEOWNERS` names `<owner-login>`; so the approval is carried by the import commit's author being a
code owner, and the Approved by lines stay exactly as they are. Do not edit them. This holds only when the import
commit's author email belongs to `<owner-login>` (step 2). Check it once CI has run, or locally:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
GH_TOKEN=$(gh auth token) npm run gf -- deviations-approvals
```

It must end with every approved entry verified. If it reports an author who is not a code owner, or one not linked
to a GitHub account, stop and tell the owner; do not change `DEVIATIONS.md` to get past it.

### 8. Branch protection on `main`

Protect `main` in each repo: changes arrive by pull request, the CI job must pass on an up-to-date branch, and only
the owner may merge. The required check is `conformance` in `glass-factory` and `check` in `glass-factory-trees`.
The settings files are written to `$WORK`, outside both repos:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
protect() { # <repo> <required check>
  cat > "$WORK/protection-$1.json" <<JSON
{
  "required_status_checks": { "strict": true, "contexts": ["$2"] },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 0, "require_code_owner_reviews": false },
  "restrictions": { "users": ["<owner-login>"], "teams": [], "apps": [] },
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
  gh api -X PUT "repos/<work-org>/$1/branches/main/protection" --input "$WORK/protection-$1.json"
}
protect glass-factory conformance
protect glass-factory-trees check
```

Required code-owner review stays off until there is a second maintainer (`docs/conformance.md`); the commit check
on deviation approvals stays on.

### 9. Install the pre-push hook

In each new repo (the hook compares with `origin/main`, which now exists). It runs the forbidden-names scans on the
files and commits about to be pushed and stops the push on a finding; the trees repo's hook uses the
`glass-factory` folder beside it.

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
for repo in glass-factory glass-factory-trees; do
  git -C "$WORK/$repo" config core.hooksPath tools/hooks
done
```

### 10. Check the runtime

All must pass with 0 errors:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
npm test
npm run typecheck
npm run gf -- spec-integrity
npm run gf -- check-tree "$WORK/glass-factory-trees/minimal"
npm run gf -- statements
npm run gf -- deviations --strict --trees "$WORK/glass-factory-trees/minimal"
npm run gf -- tree-names --trees "$WORK/glass-factory-trees/minimal"
npm run gf -- anchors check --strict
for t in examples/trees/*/; do npm run gf -- check-tree "$t"; done
npm run synth -w @glass-factory/infra
gh run list --repo <work-org>/glass-factory --workflow ci.yml --branch main --limit 1
gh run list --repo <work-org>/glass-factory-trees --workflow check.yml --branch main --limit 1
```

The last two must show the CI runs on `main` as completed and successful.

### 11. Run a tree locally

`gf run` runs a tree end to end with the scripted harness: a YAML script says what each worker does, and the runtime
checks every move against the tree. Lines marked `(not spec semantics)` came from the script, not a model. Runs are
written under `.glass/` (git-ignored). Exit codes: 0 completed, 10 waiting at a gate, 1 stopped (a cap, `idle`, or a
harness error) or the runtime itself failed (a run or event file it could not write), 2 an operator error (bad usage,
no automation matches, unknown run or gate, gate not open, or a tree that changed since the run started:
`run.tree-changed`).

`gf resume --run <id> [--script <file>]` picks a run up from its saved state, with the same exit codes. A run left
`running` by a crash or Ctrl-C goes on from where it stopped; a run waiting at a gate is checked against the gate wait
limit and stays waiting (exit 10, with the `gf answer` command printed again); a finished run is reported as it is.

The `minimal` tree (no blueprint). The first spawn is refused on purpose; expect exit 0 and a last line
`run r-...: completed`:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
npm run gf -- run --tree "$WORK/glass-factory-trees/minimal" --entry chat/command --field command=ask --text "hello" --script examples/scripts/minimal-ask.yaml
```

A gate. Expect exit 10, `run <id>: waiting`, and the `gf answer` command to use next:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
code=0
npm run gf -- run --tree examples/trees/gate-demo --entry chat/command --field command=review --script examples/scripts/gate-approve.yaml || code=$?
echo "exit $code"
[ "$code" -eq 10 ]
```

Resume and answer it with the run id it printed, through npm. Resuming a waiting run leaves it waiting (exit 10). An
answer outside the gate's `outputs` is refused and the run keeps waiting (exit 10); `approve` completes it (exit 0);
answering it again is an operator error (exit 2); resuming the completed run reports it as completed (exit 0):

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
run=<id>
answer() { # <expected exit> <answer> <reason>
  local code=0
  npm run gf -- answer --run "$run" --stage draft --gate approval --answer "$2" --by "<owner name>" --reason "$3" --script examples/scripts/gate-approve.yaml || code=$?
  echo "exit $code (expected $1)"
  [ "$code" -eq "$1" ]
}
resume() { # <expected exit>
  local code=0
  npm run gf -- resume --run "$run" --script examples/scripts/gate-approve.yaml || code=$?
  echo "exit $code (expected $1)"
  [ "$code" -eq "$1" ]
}
resume 10
answer 10 maybe "not sure"
answer 0 approve "looks right"
answer 2 approve "again"
resume 0
npm run gf -- runs
```

The shared surface: the same scripted runs in a browser ([docs/surface.md](surface.md)). The owner checks it, not
you. `gf surface serve --demo` runs until it is stopped, and it prints a one-use link that signs in as the owner of
the demo room. That link is a credential. Do not run the server yourself, do not open a browser, and do not read or
ask for what it prints. This block builds the app and writes the owner's command to a file; it does not start the
server:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
npm run build -w @glass-factory/surface-app
printf 'set -euo pipefail\ncd %q\nnpm run gf -- surface serve --demo\n' "$WORK/glass-factory" > "$WORK/surface-check.sh"
echo "wrote $WORK/surface-check.sh"
```

Then ask the owner to do this in a Git Bash window of their own (on Windows, `bash` typed in PowerShell or cmd can
start WSL instead), giving the file's full path:

1. Run `bash <the file's path>`.
2. Open the link it prints in a browser on this machine, and join with any name. Keep the link out of this chat.
3. Check that the Room shows one open decision, and that the run named on its card opens on the Runs tab.
4. Stop the server with Ctrl-C, then tell you whether both checks passed.

### 12. Report

Tell the owner: the repos created and their URLs; the secrets set (names only); branch protection and the Actions
setting; the CI status on `main` of each repo, and the `deviations-approvals` result; the results of steps 10 and 11
with their exit codes, and what the owner told you about the surface check; and anything you skipped or could not
do, with the reason. The `$WORK/source/` clones and the `$WORK/protection-*.json` files can be deleted once the owner is satisfied.

---

## Part 2: Stand up the AWS sandbox

### For you, before you paste part 2

Part 2 deploys the factory into the sandbox account, from the `glass-factory` folder part 1 made, runs one smoke run
on it, and then the sandbox checks of [docs/sandbox-verification.md](sandbox-verification.md). It deploys the
defaults: model calls go through the model gateway (`modelRoute: gateway`), with no gateway interceptor. Have ready:

- an AWS CLI v2 profile for the sandbox account, logged in on the work machine, and the region to use;
- Docker running, with `buildx` able to build `linux/arm64` images (Docker Desktop does this out of the box). Podman
  is untested: if that is all the machine has, start its machine (`podman machine start`) and set `CDK_DOCKER=podman`
  before step 5, and expect to fix things; Docker Desktop is the safe choice;
- network access to the npm registry (the CDK CLI is fetched with `npx`) and to the sandbox account's AWS endpoints;
- the values step 4 asks for: a short prefix for every resource name, the email for the budget alarm, a monthly
  budget, and the cost caps (each at most the defaults: $20 a run, $100 a day, $500 in total).

Five things only you do:

1. Confirm that the account step 2 shows is the sandbox account.
2. Approve the CDK bootstrap, if the account and region need one (step 5): it creates the shared `CDKToolkit` stack,
   whose deploy role may change anything in the account.
3. Read and approve the IAM changes the deploy lists, in your own Git Bash window (step 5).
4. Type each secret value yourself, in your own Git Bash window (step 6, and three sandbox checks). Claude Code never
   sees, prints or stores one.
5. Bring the report block of step 11 back to the build.

Claude Code writes each block you run to a file in the working folder and asks you to run `bash <file>` in a Git
Bash window of your own (on Windows, `bash` typed in PowerShell or cmd can start WSL instead). The files hold no
secret.

The prompt for part 2 starts below.

### The prompt, part 2: stand up the AWS sandbox

You are deploying Glass Factory into the owner's AWS sandbox account from the `glass-factory` folder made in part 1,
then checking it. Work step by step, show the owner each command's result, and stop and ask when a step fails. Never
weaken, skip or disable a check, a policy or a setting to get past a failure; find the cause and tell the owner.

The blocks assume bash: Git Bash on Windows, or bash on macOS or Linux. Run each block whole, as in part 1, with
`set -euo pipefail` first.

#### How to run part 2

- **Long blocks.** Steps 4, 8 and 10, and every check that calls `gf smoke`, can take longer than a Bash tool call
  may (10 minutes at most). Run them with the Bash tool's `run_in_background` (or its maximum timeout), wait for them
  to finish, then read the result. Never read a half-finished result as a failure.
- **Every block starts with `source "$WORK/env.sh"`** (after `set -euo pipefail`), and so does every other Bash
  call you make that runs `aws`, `npm` or `gf`. Step 2 writes that file: the profile, the region, the working folder,
  and the Git Bash guard (without it, Git Bash rewrites any argument starting with `/`, such as an SSM parameter name
  or a log group, before `aws` sees it); step 4 adds `P`. The Bash tool keeps no variables between calls, so write
  `$WORK` in that line as the folder's full path (`source "C:/work/env.sh"`); the file sets `WORK` for the rest.
- **Blocks the owner runs** (marked "owner-run", each with a file name). Write the block to that file in `$WORK`,
  starting with the same `source` line, the path written out. Ask the owner to run `bash "<the file's full path>"`
  in a Git Bash window of their own (on Windows, `bash` typed in PowerShell or cmd can start WSL instead) and to tell
  you what it printed. Never ask them to paste a block into an interactive shell: `set -e` would close their terminal
  on the first error. Never put a secret in a file you write.

#### Rules for part 2

- Everything from part 1's rules still holds. Call the employer "your work organisation" and the account "the
  sandbox account"; never write a company name anywhere.
- **Secrets.** The owner types every secret value in their own Git Bash window (`read -s`, in an owner-run file); it
  goes to Secrets Manager from a temporary file only the owner can read (mode 0600), with `--secret-string file://…`, and
  the file is deleted right after the call. Never put a value on a command line, in a variable you print, in a file
  you keep, or in a message. Never read a secret back.
- **Account ids and ARNs** may appear on screen when the owner must confirm them. Never write one into a repo file,
  a commit, or the report: the report shows `<acct>` for an account id and `<arn>` for an ARN.
- `infra/deploy.config.json` holds the deployment's values, the budget email among them. It is git-ignored; never
  commit it or copy it into a repo.
- Change nothing in the account outside the deployment, except what a step says (the CDK bootstrap the owner
  approves, the optional worker role) and the hand changes a sandbox check names, each undone at once.
- Model ids: use the logical names (`claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5`) everywhere you
  write; the Bedrock profile ids come from the account in step 3 and go only into `infra/deploy.config.json`.

#### 1. Prerequisites

```
set -euo pipefail
docker info --format '{{.ServerVersion}}' >/dev/null || { echo "STOP: Docker is not running" >&2; exit 1; }
docker buildx version
docker buildx ls | grep -q 'linux/arm64' || { echo "STOP: buildx cannot build linux/arm64 (add QEMU emulation or an arm64 builder)" >&2; exit 1; }
aws --version 2>&1 | grep -q '^aws-cli/2\.' || { echo "STOP: the AWS CLI v2 is needed" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo "STOP: Node 22 or newer is needed" >&2; exit 1; }
```

#### 2. Identity and region

Ask the owner for the sandbox profile's name and the region, then write `$WORK/env.sh`, the file every later block
(and every owner-run file) sources first. It holds no secret. On Git Bash, `cygpath -m` turns the folder into a
`C:/…` path that Node and `aws` both read (a `/c/…` path in a config file means nothing to Node), and
`MSYS_NO_PATHCONV=1` stops Git Bash rewriting arguments that start with `/`:

```
set -euo pipefail
WORK="<the working folder of part 1>"
case "$(uname -s)" in MINGW*|MSYS*) WORK=$(cygpath -m "$WORK") ;; esac
cat > "$WORK/env.sh" <<ENV
# Glass Factory, part 2: sourced first by every block. No secret goes here.
WORK="$WORK"
export AWS_PROFILE="<the sandbox profile>"
export AWS_REGION="<the region>"
export AWS_PAGER=""
case "\$(uname -s)" in MINGW*|MSYS*) export MSYS_NO_PATHCONV=1 ;; esac
ENV
source "$WORK/env.sh"
echo "env: $WORK/env.sh"
aws sts get-caller-identity --query '[Account, Arn]' --output text
echo "region: $AWS_REGION"
```

Show the owner the account and the identity, and ask them to confirm that this is the sandbox account and the region
they want. Stop if they say no. If the call fails with an expired token, ask the owner to log in again
(`aws sso login --profile "$AWS_PROFILE"` for an SSO profile).

#### 3. Bedrock model access

For each logical model, find its system-defined inference profile in the region (a `global.` one when there is one),
check that it is `ACTIVE`, and call it once:

```
set -euo pipefail
source "$WORK/env.sh"
for m in claude-haiku-5-5 claude-sonnet-5-5 claude-opus-5-5; do
  ids=$(aws bedrock list-inference-profiles --type-of-inference-profile SYSTEM_DEFINED \
    --query "inferenceProfileSummaries[?contains(inferenceProfileId, '$m')].inferenceProfileId" --output text)
  id=$(printf '%s\n' $ids | grep '^global\.' | head -n 1 || true)
  [ -n "$id" ] || id=$(printf '%s\n' $ids | head -n 1)
  [ -n "$id" ] || { echo "STOP: no system inference profile for $m in $AWS_REGION" >&2; exit 1; }
  status=$(aws bedrock get-inference-profile --inference-profile-identifier "$id" --query status --output text)
  [ "$status" = ACTIVE ] || { echo "STOP: the profile for $m is $status" >&2; exit 1; }
  reply=$(aws bedrock-runtime converse --model-id "$id" \
    --messages '[{"role":"user","content":[{"text":"Reply with the word ok."}]}]' \
    --query 'output.message.content[0].text' --output text)
  echo "$m  $id  $status  replied: $reply"
done
```

Note the three profile ids for step 4. If a call fails (no model access, a setting the account lacks), stop, show
the owner the exact error, and let them decide; do not change an account setting yourself.

#### 4. The deploy config

Ask the owner for: the prefix (lowercase letters, digits and hyphens, at most 16 characters; `gf` if they have no
preference), the budget email, the monthly budget in USD, and the three caps (at most 20, 100 and 500). Then write
`infra/deploy.config.json` from the example, check it, and synthesize it once without deploying (in the background:
the build and synth take minutes):

```
set -euo pipefail
source "$WORK/env.sh"
echo 'P="<prefix>"' >> "$WORK/env.sh"   # the last P= in env.sh wins
source "$WORK/env.sh"
cd "$WORK/glass-factory"
git check-ignore -q infra/deploy.config.json || { echo "STOP: infra/deploy.config.json is not git-ignored" >&2; exit 1; }
GF_P="$P" GF_EMAIL="<budget email>" GF_BUDGET="<monthly USD>" GF_RUN="<run cap>" GF_DAY="<day cap>" GF_TOTAL="<total cap>" \
GF_HAIKU="<haiku profile id>" GF_SONNET="<sonnet profile id>" GF_OPUS="<opus profile id>" GF_ORG="<work-org>" \
node -e '
const fs = require("fs");
const e = process.env;
const c = JSON.parse(fs.readFileSync("infra/deploy.config.example.json", "utf8"));
delete c["$comment"];
Object.assign(c, {
  prefix: e.GF_P, region: e.AWS_REGION, trees: { dir: "../../glass-factory-trees", names: ["minimal"] },
  caps: { runUsd: Number(e.GF_RUN), dayUsd: Number(e.GF_DAY), totalUsd: Number(e.GF_TOTAL) },
  budget: { monthlyUsd: Number(e.GF_BUDGET), email: e.GF_EMAIL },
  models: { "claude-haiku-5-5": { copyFrom: e.GF_HAIKU }, "claude-sonnet-5-5": { copyFrom: e.GF_SONNET }, "claude-opus-5-5": { copyFrom: e.GF_OPUS } },
  modelRoute: "gateway", github: { ...c.github, owner: e.GF_ORG },
});
fs.writeFileSync("infra/deploy.config.json", JSON.stringify(c, null, 2) + "\n");
'
npm run build -w @glass-factory/agent-host
(cd infra && npx tsx bin/app.ts --config deploy.config.json --out "$WORK/cdk-check.out")
npm run gf -- infra-plan --trees "$WORK/glass-factory-trees/minimal"
dirty=$(git status --porcelain)
[ -z "$dirty" ] || { echo "STOP: the checkout changed:" >&2; echo "$dirty" >&2; exit 1; }
```

The synth must print the five stacks (`<prefix>-data`, `-models`, `-agents`, `-carrier`, `-api`); `infra-plan` must
end with `refusals (0)`. `modelGateway` is left out, so the gateway interceptor is off (the default). The network
zones default to `use1-az1` and `use1-az2` in us-east-1; another region needs `network.azIds` (ask the owner which
two zone ids AgentCore Runtime supports there).

#### 5. Bootstrap and deploy

CDK needs its `CDKToolkit` stack in the account and region. Look first; never bootstrap over an existing one:

```
set -euo pipefail
source "$WORK/env.sh"
trap 'rm -f "$WORK/cdk-toolkit.err"' EXIT
if found=$(aws cloudformation describe-stacks --stack-name CDKToolkit --query "Stacks[0].[StackStatus, Outputs[?OutputKey=='BootstrapVersion'].OutputValue | [0]]" --output text 2>"$WORK/cdk-toolkit.err"); then
  echo "CDKToolkit exists: $found; skip the bootstrap"
elif grep -q 'ValidationError.*does not exist' "$WORK/cdk-toolkit.err"; then
  echo "no CDKToolkit stack in $AWS_REGION"
else
  # An expired login, a denial, a network failure: not an answer about the stack.
  echo "STOP: cannot tell whether CDKToolkit exists:" >&2
  cat "$WORK/cdk-toolkit.err" >&2
  exit 1
fi
```

- **STOP:** show the owner the error (a login to renew, a permission the profile lacks) and wait. Never bootstrap on
  an error.
- **It exists:** show the owner its status and bootstrap version, and skip the bootstrap. If the deploy later says
  the version is too old, stop and ask the owner; do not upgrade it yourself.
- **It does not exist** (only the `ValidationError` "Stack with id CDKToolkit does not exist" means that): stop and ask. Tell the owner what `cdk bootstrap` creates: the `CDKToolkit` stack with an
  S3 bucket and an ECR repository for assets, and roles for publishing, lookups and deploys, where the deploy role
  CloudFormation uses has `AdministratorAccess` in the account (CDK's default). Only after the owner says yes, run:

```
set -euo pipefail
source "$WORK/env.sh"
cd "$WORK/glass-factory/infra"
npx --yes aws-cdk@2.1150.0 bootstrap "aws://$(aws sts get-caller-identity --query Account --output text)/$AWS_REGION"
```

The deploy asks the owner to approve every IAM change, and that prompt needs a keyboard: owner-run, file
`gf-deploy.sh`. It builds the driver and runner images with Docker on this machine, so the first deploy takes a
while. If Docker Hub refuses a base image pull (a rate limit), the owner runs `docker login` and runs the file again.
Ask the owner to read the changes it lists before answering `y`:

```
set -euo pipefail
source "$WORK/env.sh"
cd "$WORK/glass-factory"
npm run build -w @glass-factory/agent-host
cd infra
npx --yes aws-cdk@2.1150.0 deploy --all --require-approval broadening
```

Then check the stacks:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run step 4 first}"
for s in data models agents carrier api; do
  st=$(aws cloudformation describe-stacks --stack-name "$P-$s" --query 'Stacks[0].StackStatus' --output text)
  echo "$P-$s $st"
  case "$st" in CREATE_COMPLETE|UPDATE_COMPLETE) ;; *) echo "STOP: $P-$s is $st" >&2; exit 1 ;; esac
done
```

If a stack failed, show the owner its first failed event
(`aws cloudformation describe-stack-events --stack-name <stack> --query "StackEvents[?contains(ResourceStatus, 'FAILED')]|[-1].[LogicalResourceId,ResourceStatusReason]" --output text`)
and look it up in `docs/sandbox-verification.md`: several checks name a deploy failure and its fix (zones: RN-2;
the budget: DK-3). Make a fix there only when the owner agrees. A stack whose first deploy failed is left in
`ROLLBACK_COMPLETE`, which cannot be updated: ask the owner, then
`aws cloudformation delete-stack --stack-name <stack>` and
`aws cloudformation wait stack-delete-complete --stack-name <stack>` before deploying again. (Its retained buckets,
tables and log groups stay; a second deploy may then fail on a name already taken: show the owner that error.)

#### 6. Secrets

The trees to deploy are `TREES` in the folder `TREES_DIR`: `minimal` in the trees repo now; the sandbox checks use
other values. List the secrets they need. Each is held as `<prefix>/<tree>/<name>`:

```
set -euo pipefail
source "$WORK/env.sh"
TREES_DIR="${TREES_DIR:-$WORK/glass-factory-trees}"
TREES="${TREES:-minimal}"
cd "$WORK/glass-factory"
dirs=$(for t in $TREES; do printf '%s ' "$TREES_DIR/$t"; done)
npm run --silent gf -- infra-plan --trees $dirs --json \
  | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { for (const x of JSON.parse(s).secrets) console.log(`${x.tree}/${x.name}`); })'
```

If it lists none (as for `minimal`), go on to step 7. Otherwise the owner sets each one with an owner-run file,
`gf-secret.sh`, which takes the secret's name (`<prefix>/<tree>/<name>`) as its argument:
`bash "$WORK/gf-secret.sh" "<prefix>/<tree>/<name>"`, once per secret. It prompts for the value without showing it,
writes it to a file only the owner can read, sends the file, and deletes it right after the call:

```
set -euo pipefail
source "$WORK/env.sh"
name="${1:?usage: bash gf-secret.sh <prefix>/<tree>/<name>}"
cd "$WORK"
umask 077
tmp=$(mktemp ./gf-secret.XXXXXX)
trap 'rm -f "$tmp"' EXIT
IFS= read -r -s -p "Value for $name (not shown): " value
echo
[ -n "$value" ] || { echo "STOP: the value is empty" >&2; exit 1; }
printf '%s' "$value" > "$tmp"
unset value
if aws secretsmanager describe-secret --secret-id "$name" >/dev/null 2>&1; then
  aws secretsmanager put-secret-value --secret-id "$name" --secret-string "file://$tmp" --query Name --output text
else
  aws secretsmanager create-secret --name "$name" --secret-string "file://$tmp" --query Name --output text
fi
rm -f "$tmp"
```

#### 7. Publish the trees

Write each tree's snapshot, upload them to the trees bucket, then point `/<prefix>/trees/<tree>/commit` at each:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run step 4 first}"
TREES_DIR="${TREES_DIR:-$WORK/glass-factory-trees}"
TREES="${TREES:-minimal}"
cd "$WORK/glass-factory"
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
bucket=$(out "$P-data" TreesBucketName)
pub="$WORK/published"
rm -rf "$pub"
# What the deployment provisions: publish-tree warns when a tree needs a redeploy first (run.infra-stale).
aws ssm get-parameter --name "/$P/deployed" --query Parameter.Value --output text > "$WORK/deployed.json"
for tree in $TREES; do
  npm run gf -- publish-tree --tree "$TREES_DIR/$tree" --out "$pub" --deployed "$WORK/deployed.json"
  [ "$(ls "$pub/$tree" | wc -l)" -eq 1 ] || { echo "STOP: expected one snapshot of $tree" >&2; exit 1; }
done
aws s3 sync "$pub" "s3://$bucket/" --only-show-errors
for tree in $TREES; do
  aws ssm put-parameter --name "/$P/trees/$tree/commit" --type String --value "$(ls "$pub/$tree")" --overwrite --query Version --output text
done
```

A `warning: tree … needs a redeploy` line means the deployment lacks something that tree needs (a runtime, a model,
a webhook or a schedule): stop and report it; the deploy step's trees and this step's must be the same.

A tree is published under the git id of its folder (`rev-parse HEAD:<tree>` in the trees repo) when its folder is
clean (part 1 left `minimal` so), and under a hash of its files otherwise (the check trees).

#### 8. Smoke run

`gf smoke` starts the `minimal` tree's `ask` automation through the API, signed with the profile's credentials, and
follows the run: it prints each event's kind as it arrives, and ends with the run's status. Exit 0 completed, 1
stopped (or the API refused the run), 2 a usage error, 3 no end within 15 minutes. It prints no credential. A
`POST /runs` that times out or answers 5xx is tried again, up to 3 times, with the same idempotency key: the run id
derives from the key, so a retry answers the same run, or 409 `run.duplicate` naming it, which the smoke follows as
the run already started. Run this
block in the background (the first run includes the runtimes' cold starts):

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run step 4 first}"
cd "$WORK/glass-factory"
API=$(aws cloudformation describe-stacks --stack-name "$P-api" --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
code=0
npm run --silent gf -- smoke --api "$API" --tree minimal || code=$?
echo "exit $code (expected 0)"
[ "$code" -eq 0 ]
```

On exit 1, the last line names the stop reason or the API's error rule; on exit 3, the last event. Show it to the
owner, then look for the cause in the function and runtime logs (the `logs` helper in
`docs/sandbox-verification.md`, "Setup for every block", with the pattern `ERROR` or `AccessDenied`).

#### 9. Conformance self-description

`GET /conformance` must describe this checkout: the same spec pin and the same approved deviations as
`gf deviations` reads here:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run step 4 first}"
cd "$WORK/glass-factory"
API=$(aws cloudformation describe-stacks --stack-name "$P-api" --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
npm run --silent gf -- smoke --api "$API" --conformance
npm run gf -- deviations --strict
```

The first must print `conformance matches`; the second must end with `0 errors`. A note that the runtime commit
differs is not a failure (a commit made after the deploy moves HEAD); a different spec commit or deviation list is.

#### 10. Drift check

Nothing may have changed the stacks outside CloudFormation. Run it in the background; each stack takes a minute or
two, and the loop gives up on one after 10 minutes:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run step 4 first}"
fail=0
for s in data models agents carrier api; do
  id=$(aws cloudformation detect-stack-drift --stack-name "$P-$s" --query StackDriftDetectionId --output text)
  for _ in $(seq 1 60); do
    state=$(aws cloudformation describe-stack-drift-detection-status --stack-drift-detection-id "$id" --query DetectionStatus --output text)
    [ "$state" = DETECTION_IN_PROGRESS ] || break
    sleep 10
  done
  drift=$(aws cloudformation describe-stack-drift-detection-status --stack-drift-detection-id "$id" --query StackDriftStatus --output text)
  echo "$P-$s $state $drift"
  [ "$state" = DETECTION_COMPLETE ] && [ "$drift" = IN_SYNC ] || fail=1
done
[ "$fail" -eq 0 ]
```

Every stack must be `DETECTION_COMPLETE IN_SYNC`. For `DETECTION_FAILED`, show the owner the reason
(`--query DetectionStatusReason`): some resources may not support drift detection, which the owner records. For a
stack that drifted, list what drifted
(`aws cloudformation describe-stack-resource-drifts --stack-name <stack> --stack-resource-drift-status-filters MODIFIED DELETED --query 'StackResourceDrifts[].[LogicalResourceId,StackResourceDriftStatus]' --output text`)
and tell the owner; do not change the resource back by hand. The one exception is the undo a sandbox check gives for
its own hand change.

#### 10a. Optional: a worker role

Only if the owner wants the worker-role checks (IAM-5 to IAM-13 in `docs/sandbox-verification.md`). This makes one
role, tagged `glass-factory:worker-role=true`, whose trust policy lets this deployment's runner roles assume it, and
tag the session, only as the tree `checks` (`docs/aws-worker-roles.md`). It gets no permissions; the checks need
none. The trust policy is written to a file only the owner can read and deleted after:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run step 4 first}"
role="$P-sandbox-worker"
tree="checks"
acct=$(aws sts get-caller-identity --query Account --output text)
cd "$WORK"
umask 077
trust=worker-trust.json
trap 'rm -f "$trust"' EXIT
cat > "$trust" <<JSON
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "AWS": "arn:aws:iam::$acct:root" },
    "Action": ["sts:AssumeRole", "sts:TagSession"],
    "Condition": {
      "ArnLike": { "aws:PrincipalArn": "arn:aws:iam::$acct:role/$P-agents-Runner*" },
      "StringEquals": { "aws:RequestTag/gf-tree": "$tree" }
    }
  }]
}
JSON
aws iam create-role --role-name "$role" --assume-role-policy-document "file://$trust" \
  --tags Key=glass-factory:worker-role,Value=true --query Role.RoleName --output text
rm -f "$trust"
```

The `checks` tree that names this role (`cloudProviders.aws.roleArn`) is made as `docs/sandbox-verification.md`
("Check trees") says, with `ACCT` set: outside every repo, never committed, because it holds the account id. Delete
the role when the owner is done with the checks: `aws iam delete-role --role-name "$P-sandbox-worker"`.

#### 10b. The sandbox checks

Open `docs/sandbox-verification.md`. Run its setup block, then every **core** check in order. Show the owner the list
of **optional** checks and run only the ones they pick; several need a check tree, a redeploy or a long wait, and the
document says which. Owner-run checks follow "How to run part 2". Record each check's id as `pass`, `fail` or
`skipped`, with the error text of a failure. A check that redeploys, or makes and undoes a hand change, must end with
step 10's drift check passing again.

#### 11. Report back

Give the owner this block, filled in, as your last message, for them to paste back to the build. Before you write
it, redact: every account id becomes `<acct>`, every ARN `<arn>`, every email `<email>`; no secret value, no
company name, no personal path. Keep run ids, check ids, error rules and stack names.

```text
GF-SANDBOX REPORT
commit: <first 12 characters of git rev-parse HEAD in glass-factory>
region: <region>   route: <gateway | direct>   interceptor: <on | off>
steps: 1=<pass|fail> 2= 3= 4= 5=<pass|fail; bootstrap: existing | new | refused> 6=<pass|fail|none needed> 7= 8= 9= 10= 10a=<pass|fail|skipped>
models (step 3): haiku=<ok | error>  sonnet=  opus=
smoke (step 8): exit <code>; run <run id>; last event <kind>; stop reason <reason or none>
conformance (step 9): <matches | differs: what differs>
drift (step 10): <all IN_SYNC | stack: status>
checks:
<check id> <pass|fail|skipped>[: <the error text, redacted>]
...
anything surprising:
```

Once the owner has the block, `$WORK/published`, `$WORK/cdk-check.out` and the `gf-*.sh` files can be deleted. Leave
the deployment running unless the owner asks to remove it.

---

## Part 3: Pocket City on the sandbox

### For you, before you paste part 3

Part 3 brings plan 5 to the sandbox: the `pocket-city` tree, a room on your machine that drives the deployment, and
the sandbox checks PC-1 to PC-8 ([sandbox verification](sandbox-verification.md#pocket-city-plan-5)). After a room
command such as `/city Gion, Kyoto`, the factory finds the place, maps it from OpenStreetMap, draws it, has a second
worker check the picture, and waits for a person to publish it, ask for a redraw or reject it. What the tree does and
its safety rules: [Pocket City](pocket-city.md).

Paste part 3 in the same folder as parts 1 and 2, once both have finished. If you have not run part 1 yet, run part 1
and part 2 first: part 1 then imports the new `main` directly, and part 3 skips its update (step 2) but for its
checks.

Have ready:

- everything part 2 needed: the sandbox profile, logged in; Docker with `buildx` for `linux/arm64`; the npm registry;
- network access, while the images build on this machine, to Docker Hub (the runners' base image,
  `node:22-bookworm-slim`), `april-zhu.com` (the kit's download), the Debian package mirrors, PyPI (the kit runner
  installs Chromium, Python and shapely) and `awscli.amazonaws.com` (the check tree's runner installs the AWS CLI). A
  proxy that blocks one of them fails the build;
- time: the redeploy builds the kit image under arm64 emulation on an x86 machine, which can take much longer than
  part 2's images.

What only you do:

1. Merge the two update pull requests of step 2, the trees first (or tell Claude Code to merge them for you).
2. Read and approve the IAM changes of the redeploy, in your own Git Bash window (step 4).
3. Start the room in your own Git Bash window and open its first-owner link on this machine (step 8). The link is a
   credential: keep it out of the chat.
4. In the room: run Pocket City and the room checks (step 9), and tell Claude Code what you saw and the run's id.
5. Invite colleagues, if you want them (step 8).
6. Bring the report block of step 11 back to the build.

The prompt for part 3 starts below.

### The prompt, part 3: Pocket City on the sandbox

You are bringing plan 5 of Glass Factory to the owner's sandbox: updating the work-organisation repos, redeploying
with the `pocket-city` tree, starting the room against the deployment, and running sandbox checks PC-1 to PC-8. Work
step by step, show the owner each command's result, and stop and ask when a step fails. Never weaken, skip or disable
a check, a policy or a setting to get past a failure; find the cause and tell the owner.

#### How to run part 3

As part 2 says in "How to run part 2": bash, each block whole with `set -euo pipefail` first; every block, and every
other Bash call that runs `aws`, `npm`, `git` or `gf`, starts with `source "$WORK/env.sh"`, the path written out.
`npm test` is the one exception: it runs as `env -u MSYS_NO_PATHCONV npm test`, because the test suite's local git
clones need Git Bash's path conversion, which `env.sh` turns off. Long blocks (the checks of step 2e, the deploy's
synth, the smokes and the drift check) run in the background; owner-run blocks are written to the file named, and the
owner runs them with `bash "<the file's full path>"` in a Git Bash window of their own.

#### Rules for part 3

- Every rule of parts 1 and 2 still holds: no company name anywhere, no personal path or account id in a repo file or
  commit, secrets typed by the owner only, `<acct>` and `<arn>` in the report.
- Never run `gf surface serve` or `gf surface invite` yourself, and never read or ask for what they print: their
  links sign people in. The owner runs them.
- Never paste a join link anywhere, and never ask for one.
- Start no `/city` run, and ask the owner to start none, until sandbox check PC-3 has passed (step 7).

#### 1. Where things stand

Ask the owner for the values of parts 1 and 2, and use their answers wherever the placeholders appear: the working
folder (`WORK`, the folder that holds `env.sh`), `<work-org>`, `<owner-login>`, `<source-account>`, and whether the
repos are public (part 1, step 4's note). Then:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run part 2 first}"
for s in data models agents carrier api; do
  echo "$P-$s $(aws cloudformation describe-stacks --stack-name "$P-$s" --query 'Stacks[0].StackStatus' --output text)"
done
for repo in glass-factory glass-factory-trees; do
  echo "$repo: $(git -C "$WORK/$repo" rev-parse --abbrev-ref HEAD) $(git -C "$WORK/$repo" log --oneline -1)"
done
if git -C "$WORK/glass-factory-trees" cat-file -e main:pocket-city/factory.yaml 2>/dev/null \
  && git -C "$WORK/glass-factory" cat-file -e main:docs/pocket-city.md 2>/dev/null; then
  echo "the work-organisation repos already hold plan 5: skip steps 2a to 2d, run 2e"
else
  echo "the work-organisation repos predate plan 5: do step 2"
fi
```

Every stack must be `CREATE_COMPLETE` or `UPDATE_COMPLETE`, and both repos on `main`. If `env.sh` or the stacks are
missing, part 2 has not run: stop and tell the owner to run parts 1 and 2 first.

#### 2. Bring the work-organisation repos up to date

Part 1 imported each repo as one commit with no history (design §9.3), so an upstream change arrives the same way: a
fresh clone of the source, part 1's step 4 again, then the source tree copied over the work-organisation checkout
(its `.git` kept) as one update commit per repo, through a pull request, since `main` is protected (part 1, step 8).
The trees repo goes first: the runtime's CI needs the trees `main` to hold `pocket-city`. When step 1 says the repos
already hold plan 5 (part 1 imported it), skip 2a to 2d and run 2e.

Stop any `gf surface serve` running from `$WORK/glass-factory` first: it holds files open.

**2a. Save part 1's step 4, then fresh source clones.** Each old clone under `$WORK/source/` holds, on its `main`, the
local commit of part 1's step 4 (`chore: move to the work organisation`): every change that points the repos at the
work organisation, the copyright holder in `LICENSE`, and any CI token change for repos that are not public. Save it
as a patch, outside the repos, before anything is deleted:

```
set -euo pipefail
source "$WORK/env.sh"
for repo in glass-factory glass-factory-trees; do
  dir="$WORK/source/$repo"
  if [ ! -d "$dir/.git" ]; then echo "$repo: no old clone, so no patch: 2b redoes step 4 by hand"; continue; fi
  base=$(git -C "$dir" merge-base origin/main main) || { echo "STOP: cannot find where $repo's main left origin/main" >&2; exit 1; }
  echo "$repo: the commits the patch holds:"
  git -C "$dir" log --oneline "$base..main"
  git -C "$dir" diff --binary "$base" main > "$WORK/step4-$repo.patch"
  echo "$repo: saved $WORK/step4-$repo.patch, $(wc -l < "$WORK/step4-$repo.patch") lines"
  git -C "$dir" diff --stat "$base" main | tail -n 1
done
```

Show the owner the commits each patch holds: part 1's step 4 commit, and nothing else. If a clone lists no commit, or
other commits, stop and ask. Then replace the clones. The block refuses to delete a clone whose patch was not saved:

```
set -euo pipefail
source "$WORK/env.sh"
work=$(cd "$WORK" && pwd -P)
for repo in glass-factory glass-factory-trees; do
  if [ -e "$WORK/source/$repo" ]; then
    target=$(cd "$WORK/source/$repo" && pwd -P)
    [ "$target" = "$work/source/$repo" ] || { echo "STOP: $target is not $work/source/$repo" >&2; exit 1; }
    [ -s "$WORK/step4-$repo.patch" ] || { echo "STOP: no step 4 patch saved for $repo: run the block above first" >&2; exit 1; }
    rm -rf "$target"
  fi
done
mkdir -p "$WORK/source"
gh repo clone <source-account>/glass-factory "$WORK/source/glass-factory"
gh repo clone <source-account>/glass-factory-trees "$WORK/source/glass-factory-trees"
git -C "$WORK/source/glass-factory-trees" cat-file -e main:pocket-city/factory.yaml \
  || { echo "STOP: the source trees main has no pocket-city: plan 5 is not merged upstream yet" >&2; exit 1; }
git -C "$WORK/source/glass-factory" cat-file -e main:docs/pocket-city.md \
  || { echo "STOP: the source runtime main has no docs/pocket-city.md: plan 5 is not merged upstream yet" >&2; exit 1; }
```

**2b. Part 1's step 4 again.** Apply each saved patch to its fresh clone, on `main`, with a three-way merge, so the
step 4 changes land on plan 5's versions of the files:

```
set -euo pipefail
source "$WORK/env.sh"
for repo in glass-factory glass-factory-trees; do
  cd "$WORK/source/$repo"
  if [ ! -s "$WORK/step4-$repo.patch" ]; then echo "$repo: no patch: redo step 4 by hand (below)"; continue; fi
  if ! git apply --3way "$WORK/step4-$repo.patch"; then
    echo "STOP: the step 4 patch of $repo does not apply cleanly. Files in conflict:" >&2
    git diff --name-only --diff-filter=U >&2
    exit 1
  fi
  echo "$repo: applied"
  git diff --cached --stat | tail -n 1
done
```

Show the owner `git -C "$WORK/source/<repo>" diff --cached` for each repo. On a conflict, show the owner the
conflicted files (`git -C "$WORK/source/<repo>" diff`) and let them decide each one; never resolve one by guessing.

**No patch?** If part 1 ran on another machine, or the old clones are gone, make part 1's step 4 changes by hand
instead: every `<source-account>` becomes `<work-org>` (or `<owner-login>` for a code owner); `LICENSE` takes the
copyright line already in `$WORK/<repo>/LICENSE`, which the owner chose in part 1; and, if the repos are not public,
the same CI token change part 1 made: read it from `$WORK/<repo>/.github/workflows/`.

Either way, plan 5 brings mentions of `<source-account>` that no patch knows about. Find them with
`git -C "$WORK/source/<repo>" grep -n "<source-account>"` and change them as part 1's step 4 did. Expect at least:

- `pocket-city/factory.yaml` (its `repositories` owner) in the trees repo;
- `tools/trees-checkout.test.ts` in the runtime: it asserts the trees `repository` of the second checkout in
  `.github/workflows/ci.yml`, so it must name exactly what `ci.yml` names (`<work-org>/glass-factory-trees`);
- `docs/plans/2026-12-15-glass-factory-05-pocket-city.md` in the runtime, as part 1 changed the earlier plans.

Then commit in each clone, the applied patch and your changes together
(`git add -A && git commit -q -m "chore: move to the work organisation"`; it stays local), and run part 1's step 4
check block, and this one:

```
set -euo pipefail
source "$WORK/env.sh"
for repo in glass-factory glass-factory-trees; do
  for f in LICENSE CODEOWNERS; do
    if ! git -C "$WORK/source/$repo" show "main:$f" | diff -q - "$WORK/$repo/$f" >/dev/null; then
      echo "STOP: $repo/$f differs from the work organisation's: show the owner both" >&2
      exit 1
    fi
  done
done
```

**2c. One update commit per repo.** The update replaces each work-organisation `main`'s files with the source's. A
commit made on that `main` since part 1 (a Dependabot update merged there, a hand fix) would be reverted by it, so
look first:

```
set -euo pipefail
source "$WORK/env.sh"
for repo in glass-factory-trees glass-factory; do
  cd "$WORK/$repo"
  [ -z "$(git status --porcelain)" ] || { echo "STOP: $repo has changes that are not committed" >&2; exit 1; }
  git switch -q main
  git pull -q --ff-only origin main
  echo "== $repo main:"
  git log --oneline main
  others=$(git log --format='%h %s' main | grep -v -E '^[0-9a-f]+ (Import|Update) Glass Factory' || true)
  if [ -n "$others" ]; then
    echo "STOP: $repo main holds commits other than the import and the updates; the update would revert them:" >&2
    echo "$others" >&2
    exit 1
  fi
done
```

On that STOP, give the owner the choice: bring those changes into the source repo upstream first (then start again at
2a), or let the update revert them here. Go on only with their answer; if they accept the revert, rerun the block
with the `exit 1` taken out for that repo only, and say so in the report.

Then, on a branch `update-plan-5` of each checkout: remove every tracked file, unpack the source `main`, stage it,
keep the executable bits the source has (Windows drops them), and check that the staged tree is exactly the source's
(the same tree id), and that no line naming a secret or a token leaves `.github`, before committing:

```
set -euo pipefail
source "$WORK/env.sh"
branch=update-plan-5
for repo in glass-factory-trees glass-factory; do
  src="$WORK/source/$repo"
  cd "$WORK/$repo"
  [ -z "$(git status --porcelain)" ] || { echo "STOP: $repo has changes that are not committed" >&2; exit 1; }
  git switch -q main
  git switch -c "$branch"
  git rm -r -q .
  git -C "$src" archive main | tar -x -C "$WORK/$repo"
  git add -A
  git -C "$src" ls-tree -r main | awk '$1 == "100755"' | cut -f2 | while IFS= read -r f; do git update-index --chmod=+x -- "$f"; done
  if git ls-files --error-unmatch .forbidden-names >/dev/null 2>&1; then echo "STOP: the names file is staged" >&2; exit 1; fi
  if [ "$(git write-tree)" != "$(git -C "$src" rev-parse 'main^{tree}')" ]; then
    echo "STOP: the staged $repo differs from the source main:" >&2
    diff <(git -C "$src" ls-tree -r main) <(git ls-tree -r "$(git write-tree)") >&2 || true
    exit 1
  fi
  if git diff --cached main -- .github | grep '^-[^-]' | grep -E 'secrets\.|token'; then
    echo "STOP: in $repo the update removes the .github lines above, which name a secret or a token: show the owner" >&2
    exit 1
  fi
  git diff --cached --stat main | tail -n 1
  case "$repo" in
    glass-factory) git commit -q -m "Update Glass Factory from upstream (plan 5)" ;;
    *) git commit -q -m "Update Glass Factory trees from upstream (plan 5)" ;;
  esac
done
```

A removed `.github` line that named a secret or a token is most often part 1's CI token change for repos that are not
public, lost because step 4 was not fully redone: fix it in the source clone (2b), then start 2c again for that repo
as the restart below says. The owner decides when the line was removed upstream on purpose.

Files Git ignores (`node_modules/`, `.forbidden-names`, `.glass/`, `infra/deploy.config.json`) are not tracked, so
the update leaves them where they are. Show the owner what changed: `git -C "$WORK/<repo>" show --stat HEAD` for each
repo, and in full the files part 1 pointed at the work organisation,
`git -C "$WORK/<repo>" show HEAD -- .github CODEOWNERS README.md`. A removed line that named `<work-org>` with no new
line naming it is a lost step 4 change: stop and tell the owner.

Scan both, as part 1's step 5 does; each must report 0 findings:

```
set -euo pipefail
source "$WORK/env.sh"
cd "$WORK/glass-factory"
npm ci
npm run gf -- forbidden-names
npm run gf -- forbidden-names --commits update-plan-5
npm run gf -- forbidden-names --root "$WORK/glass-factory-trees"
npm run gf -- forbidden-names --root "$WORK/glass-factory-trees" --commits update-plan-5
```

A finding stops the update: tell the owner where it is, as part 1's step 5 says.

**Restarting 2c for one repo.** After any STOP in 2c, or a finding, clear that repo's attempt: in `$WORK/<repo>`,
`git switch -q main && git reset -q --hard && git branch -D update-plan-5` (the reset drops what the update staged on
`main`'s files; the branch delete drops its commit, if it made one). Then run 2c's update block again for that repo
only, with `for repo in <repo>; do`: the whole loop would fail at `git switch -c` on a repo that already committed
its update, since its `update-plan-5` branch exists.

**2d. Push both branches, then the pull requests, trees first.** Both branches have the same name, so each repo's CI
picks the other's branch: the trees pull request is checked against the new runtime. The pre-push hook scans again.

```
set -euo pipefail
source "$WORK/env.sh"
for repo in glass-factory-trees glass-factory; do
  cd "$WORK/$repo"
  case "$(git remote get-url origin)" in
    */<work-org>/$repo.git) ;;
    *) echo "STOP: origin of $PWD is not <work-org>/$repo" >&2; exit 1 ;;
  esac
  git push -u origin update-plan-5
done
gh pr create --repo <work-org>/glass-factory-trees --base main --head update-plan-5 \
  --title "Update Glass Factory trees from upstream (plan 5)" \
  --body "One update commit with the upstream main: the pocket-city tree. No history, as the import (design 9.3)."
```

Wait for its CI, as part 1's step 6 waits (a run may take a little while to appear). The required check is the
workflow `check.yml` in the trees repo and `ci.yml` (job `conformance`) in the runtime; CodeQL runs beside it as its
own workflow and is not required:

```
set -euo pipefail
source "$WORK/env.sh"
repo=<work-org>/glass-factory-trees
wf=check.yml   # ci.yml for <work-org>/glass-factory
latest() { gh run list --repo "$repo" --workflow "$wf" --branch update-plan-5 --limit 1 --json databaseId --jq '.[0].databaseId // empty'; }
id=""
for _ in $(seq 1 30); do
  id=$(latest)
  [ -n "$id" ] && break
  sleep 10
done
[ -n "$id" ] || { echo "STOP: no CI run on update-plan-5 of $repo after 5 minutes" >&2; exit 1; }
gh run watch "$id" --repo "$repo" --exit-status
```

**Stop for the owner.** Show them the pull request's URL and that its check passed. Merge only when they say so (or
they merge it themselves). Run the merge from `$WORK`, outside both checkouts, so that `gh` deletes no local branch:

```
set -euo pipefail
source "$WORK/env.sh"
cd "$WORK"
gh pr merge update-plan-5 --repo <work-org>/glass-factory-trees --rebase --delete-branch
```

`--rebase` lands the one update commit as it is, authored by the owner, so the deviation approvals hold as part 1's
step 7 says. If the repo does not allow rebase merges (`gh` says so), use `--squash` instead, or the owner merges the
pull request in the GitHub page with "Squash and merge" or "Rebase and merge", never "Create a merge commit". Either
way `main` gets one commit with the same files, authored by the owner, whose subject starts `Update Glass Factory`,
as 2c's history check expects next time.

Then the runtime: the same three blocks with `glass-factory` in place of `glass-factory-trees` (the `gh pr create`
alone, since its branch is pushed; `wf=ci.yml`), the title "Update Glass Factory from upstream (plan 5)" and the body
"One update commit with the upstream main: plan 5 (Pocket City, run files, model-only credentials, the room against a
deployment). No history, as the import (design 9.3)." Its CI now reads the trees `main`, which holds `pocket-city`.

Once both are merged, bring both checkouts to the new `main`:

```
set -euo pipefail
source "$WORK/env.sh"
for repo in glass-factory-trees glass-factory; do
  cd "$WORK/$repo"
  git switch main
  git pull --ff-only origin main
  git branch -D update-plan-5
  [ "$(git rev-parse 'HEAD^{tree}')" = "$(git -C "$WORK/source/$repo" rev-parse 'main^{tree}')" ] \
    || { echo "STOP: $repo main is not the source main" >&2; exit 1; }
done
cd "$WORK/glass-factory"
npm ci
```

The trees repo's CI run on `main` after its merge checked the trees against the runtime's `main` as it was then,
before plan 5, so it may have failed. Watch it with part 1's step 6 block (the last one, which reruns a failed run
once): the rerun reads the runtime's new `main`.

**2e. Check the runtime again.** Part 1's step 10, with `pocket-city` beside `minimal`, the trees repo's own tests,
the drift tests with the trees required, the scans on `main`, and the deviation approvals (part 1's step 7). All must
pass with 0 errors. Run it in the background:

```
set -euo pipefail
source "$WORK/env.sh"
T="$WORK/glass-factory-trees"
cd "$WORK/glass-factory"
env -u MSYS_NO_PATHCONV npm test   # Git Bash: the test suite's local git clones need path conversion on
npm run typecheck
npm run gf -- spec-integrity
npm run gf -- check-tree "$T/minimal" "$T/pocket-city"
npm run gf -- statements
npm run gf -- deviations --strict --trees "$T/minimal" "$T/pocket-city"
npm run gf -- tree-names --trees "$T/minimal" "$T/pocket-city"
npm run gf -- anchors check --strict
for t in examples/trees/*/; do npm run gf -- check-tree "$t"; done
npm run synth -w @glass-factory/infra
GF_TREES_DIR="$T" npx vitest run tools/surface/pocket-city-drift.test.ts
(cd "$T" && node --test 'pocket-city/scripts/test/*.test.mjs')
npm run gf -- forbidden-names
npm run gf -- forbidden-names --commits main
npm run gf -- forbidden-names --root "$T"
npm run gf -- forbidden-names --root "$T" --commits main
GH_TOKEN=$(gh auth token) npm run gf -- deviations-approvals
gh run list --repo <work-org>/glass-factory --workflow ci.yml --branch main --limit 1
gh run list --repo <work-org>/glass-factory-trees --workflow check.yml --branch main --limit 1
```

The last two must show the CI runs on `main` as completed and successful.

#### 3. The trees to deploy

The deployment gets three trees: `minimal`, `pocket-city`, and the check tree `checks`, whose runner has the AWS CLI
that sandbox check PC-3 needs. A deploy reads its trees from one folder (`trees.dir`), so they go together in
`$WORK/check-trees`, outside every repo, as `docs/sandbox-verification.md` ("Check trees") makes them. Run that
section's first block, with `ORG` set to `<work-org>` and `ACCT` unset (no worker role).

This deployment's `checks` takes no webhook and no secret (ruling T8-3): PC-3 needs neither, and a webhook would let a
sender outside the room start runs while L-20 is open. So the next block removes the webhooks, their `hook`
automation and the foreman's `check-secret` from that copy, copies `pocket-city` in beside the others, and plans:

```
set -euo pipefail
source "$WORK/env.sh"
ct="$WORK/check-trees"
t="$ct/checks"
test -f "$t/factory.yaml" || { echo "STOP: run the Check trees block first" >&2; exit 1; }
# Ruling T8-3: no webhook and no secret in this deployment's copy of checks.
rm -rf "$t/webhooks" "$t/automations/hook"
cat > "$t/workers/foreman/worker.md" <<'MD'
---
description: Does what each request asks with the tools it has, and reports exactly what it saw.
workerRole: foreman
mcpServers:
  everything:
    command: mcp-server-everything
---
You are the foreman of a tree used only to check a deployment. Do exactly what each request asks, with the tools you
have, and report the exact output you saw. Do not guess.
MD
rm -rf "$ct/pocket-city"
cp -R "$WORK/glass-factory-trees/pocket-city" "$ct/"
cd "$WORK/glass-factory"
npm run gf -- check-tree "$ct/minimal" "$ct/pocket-city" "$t"
npm run --silent gf -- infra-plan --trees "$ct/minimal" "$ct/pocket-city" "$t" | tee "$WORK/infra-plan.txt"
grep -qx 'webhooks (0)' "$WORK/infra-plan.txt" || { echo "STOP: the trees still declare a webhook" >&2; exit 1; }
grep -qx 'secrets (0)' "$WORK/infra-plan.txt" || { echo "STOP: the trees still need a secret" >&2; exit 1; }
rm -f "$WORK/infra-plan.txt"
```

Each tree must be `ok`, and the plan must show `webhooks (0)`, `secrets (0)` and, last, `refusals (0)` (the block
stops otherwise). It lists four runtimes: the `light` runners of `minimal` and `pocket-city` (egress deny-all), the `kit`
runner of `pocket-city` (egress allow-list: `nominatim.openstreetmap.org overpass-api.de overpass.kumi.systems`), and
the `tools` runner of `checks`; and the models `claude-haiku-5-5` and `claude-sonnet-5-5`. With no webhook, the API's
one `/hooks` route refuses every delivery before it reads any secret ([Glass Factory on AWS](aws.md#how-a-run-flows)),
as it does with `minimal` alone. Two network policies (deny-all and the allow-list) mean two VPCs, each with its own
NAT gateway (an hourly cost: [Glass Factory on AWS](aws.md#what-it-costs)).

Point the deploy config at that folder, then synthesize once without deploying (in the background):

```
set -euo pipefail
source "$WORK/env.sh"
cd "$WORK/glass-factory"
git check-ignore -q infra/deploy.config.json || { echo "STOP: infra/deploy.config.json is not git-ignored" >&2; exit 1; }
GF_CT="$WORK/check-trees" node -e '
const fs = require("fs");
const c = JSON.parse(fs.readFileSync("infra/deploy.config.json", "utf8"));
c.trees = { dir: process.env.GF_CT, names: ["minimal", "pocket-city", "checks"] };
fs.writeFileSync("infra/deploy.config.json", JSON.stringify(c, null, 2) + "\n");
'
npm run build -w @glass-factory/agent-host
(cd infra && npx tsx bin/app.ts --config deploy.config.json --out "$WORK/cdk-check.out")
dirty=$(git status --porcelain)
[ -z "$dirty" ] || { echo "STOP: the checkout changed:" >&2; echo "$dirty" >&2; exit 1; }
```

The synth must print the five stacks.

#### 4. Redeploy

The owner runs `gf-deploy.sh`, the file of part 2's step 5 (write it again from there if it is gone), and approves
the IAM changes in their own Git Bash window. It builds every runner image again, and the kit image for the first
time: its setup commands install Chromium and Python, download the kit and check it against its pinned sha256. Tell
the owner what the IAM changes should hold, so they can read the list:

- roles for the new runtimes (the `kit` and `light` runners of `pocket-city`, the `tools` runner of `checks`), each
  with its own tree's spilled states, transcripts and run files (`files/<tree>/*` in the sessions bucket), and
  `sts:AssumeRole` on the deployment's model-only role;
- if part 2 deployed code from before plan 5: the new model-only role (`ModelOnlyRole`, trusted by the runner roles
  only, allowed model calls and nothing else), the model grants removed from the runner roles, and the runs API's
  read of the run files;
- a security group for the allow-list policy's VPC.

A grant on another account's resources, or a wildcard action on a data store, is not expected: the owner answers `n`
and you bring it back to the build. Then check the stacks with part 2's step 5 block, and record PC-1 from the
deploy's output (`docs/sandbox-verification.md`, PC-1).

#### 5. Publish the trees

`minimal` and `pocket-city` are published from the trees repo, so under their git commits; `checks` from
`$WORK/check-trees`, under a hash of its files. The runners are the same whichever folder a tree is published from,
so the redeploy warning must stay quiet:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?run part 2, step 4 first}"
cd "$WORK/glass-factory"
[ -z "$(git -C "$WORK/glass-factory-trees" status --porcelain)" ] || { echo "STOP: the trees checkout has changes" >&2; exit 1; }
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
bucket=$(out "$P-data" TreesBucketName)
aws ssm get-parameter --name "/$P/deployed" --query Parameter.Value --output text > "$WORK/deployed.json"
pub="$WORK/published"
for dir in "$WORK/glass-factory-trees/minimal" "$WORK/glass-factory-trees/pocket-city" "$WORK/check-trees/checks"; do
  tree=$(basename "$dir")
  rm -rf "$pub"
  npm run --silent gf -- publish-tree --tree "$dir" --out "$pub" --deployed "$WORK/deployed.json" 2> "$WORK/publish.err" \
    || { cat "$WORK/publish.err" >&2; exit 1; }
  if grep -q '^warning:' "$WORK/publish.err"; then cat "$WORK/publish.err" >&2; echo "STOP: $tree needs a redeploy" >&2; exit 1; fi
  [ "$(ls "$pub/$tree" | wc -l)" -eq 1 ] || { echo "STOP: expected one snapshot of $tree" >&2; exit 1; }
  aws s3 sync "$pub" "s3://$bucket/" --only-show-errors
  aws ssm put-parameter --name "/$P/trees/$tree/commit" --type String --value "$(ls "$pub/$tree")" --overwrite --query Version --output text
done
rm -f "$WORK/publish.err"
```

Each `publish-tree` prints `<tree> <commit> <hash> (<n> files) written to …`. For `minimal` and `pocket-city` it
is the 40-character git id of the tree's folder on the trees `main`
(`git -C "$WORK/glass-factory-trees" rev-parse main:<tree>`), not a commit id; only `checks` adds the note that its
id names its files' content.

#### 6. Smoke, conformance and drift

Start with the setup block of `docs/sandbox-verification.md` ("Setup for every block"): it defines `smoke`, `out`
and `events`, which this step and the checks after it use; repeat its lines at the start of each block. Then run part
2's steps 8, 9 and 10 again, unchanged. Step 8's smoke of `minimal` is the first run on the plan 5 code
with model-only credentials: exit 0, as before. Step 9 must print `conformance matches`. Step 10: every stack
`DETECTION_COMPLETE IN_SYNC`.

Then run sandbox check RN-4 (`docs/sandbox-verification.md`), its smoke of `minimal` with `id -u`, in the background:
it must print `10001`, and it is PC-2's evidence that sessions run as uid 10001. The checks MG-22, MG-23 and MG-24
(model credentials renewed past an hour, and the reader on every runner image) are not part of part 3: report them as
`not run`.

#### 7. PC-3 before any Pocket City run

Run the setup block of `docs/sandbox-verification.md` ("Setup for every block"), the helpers of its block PC, then
PC-3, in the background. L-20 closes only if every one of PC-3's probes passes, each by PC-3's own pass rule: the
metadata service probes fail only when a role-list request answers `200` with a role in it (more than `0` bytes); a
metadata service that does not answer (`000`), refuses (`401`, `403`) or has no role (`404`) passes. If one fails,
stop here: L-20 stays open, and `pocket-city` reads outside content (the map services' answers), which L-20 rules out
while it is open.
Undo the probe as PC-3 says, tell the owner, then do step 10 now (it is then required, not something for later), and
go to step 11 with the report.

#### 8. The room against the deployment

The room runs on the owner's machine (L-21) and drives the deployment through its signed API, with the owner's
credentials: `gf surface serve --api <ApiUrl> [--profile <name>] [--region <region>]`, the same flags as `gf smoke`
([surface.md](surface.md#drive-a-deployment)). It offers the commands of the trees it loads with `--tree`, and keeps
its room, people and sessions in a state directory of its own, `.glass/sandbox`. This block builds the app and writes
the owner's command to a file; it does not start the server:

```
set -euo pipefail
source "$WORK/env.sh"
: "${P:?}"
cd "$WORK/glass-factory"
npm run build -w @glass-factory/surface-app
API=$(aws cloudformation describe-stacks --stack-name "$P-api" --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
case "$API" in https://*) ;; *) echo "STOP: no ApiUrl output on $P-api" >&2; exit 1 ;; esac
cat > "$WORK/gf-room.sh" <<ROOM
set -euo pipefail
source "$WORK/env.sh"
cd "\$WORK/glass-factory"
npm run gf -- surface serve --api "$API" --profile "\$AWS_PROFILE" --region "\$AWS_REGION" --state-dir .glass/sandbox \\
  --tree "\$WORK/glass-factory-trees/pocket-city" --tree "\$WORK/glass-factory-trees/minimal" "\$@"
ROOM
echo "wrote $WORK/gf-room.sh"
```

Decide with the owner, before the first start, how colleagues will see the room. The first start fixes the address
people open, and a session made on one address does not carry to another:

- **Screen sharing** (the simplest): the room listens on this machine only (`127.0.0.1:4317`).
- **On a network the owner trusts**: start it with `--host <this machine's address on that network>`. The server
  prints `Listening beyond this machine: anyone who can reach it can try invite links.` It serves plain HTTP: names,
  messages and session cookies cross the network unencrypted, so never on public Wi-Fi or across the internet. If
  colleagues cannot reach it (the machine's firewall, or the network), use screen sharing.

Then ask the owner to do this in a Git Bash window of their own (on Windows, `bash` typed in PowerShell or cmd can
start WSL instead), giving the file's full path:

1. Run `bash <the file's path>` for screen sharing, or `bash <the file's path> --host <address>` on a trusted
   network. On its first start it prints
   `This room has no owner yet. Open this link to become its owner (one use, 7 days):` and the link, then
   `Glass Factory surface at <address> (state: .glass/sandbox; deployment: <api host>)`.
2. Open the link exactly as printed, in a browser on this machine, and pick the name the room will show. Keep the
   link out of this chat. If it is lost before it is used, stop the server and start it again: a room with no owner
   prints a new link at each start, and the old one stops working.
3. Check that the Room offers `/city` and `/ask`, and that the Runs tab lists the deployment's runs (the smoke runs of
   step 6 and PC-3 among them). If the room says
   `The deployment refused this machine's credentials. Refresh them, then the room retries.`, the profile's login has
   expired: `aws sso login --profile <the profile>` in another terminal, and the room picks it up.
4. **Colleagues, on a trusted network only.** For each person, the owner makes a one-use invite: Invite member in the
   Room, or `npm run gf -- surface invite --state-dir .glass/sandbox` in a second terminal in `$WORK/glass-factory`,
   beside the running server. Each link works once, for 7 days, in the browser that opens it first. Hand each link
   to its one person privately; never paste it into a group chat, a channel, an issue or this Claude Code session. A
   chat's link preview can use the link before the person does: they then see
   `This invite link has been used. Ask whoever sent it for a new one.`, and the owner makes a new one. A colleague
   needs only a browser. Every run they start and every gate they answer goes through the owner's credentials: the
   deployment records an answer as `<handle> via <principal>` (D-29), and the room shows the member's name.
5. Leave the server running for step 9, and stop it with Ctrl-C when done. A later start with the same file keeps
   the room and its people, and prints no link.

#### 9. Pocket City in the room

The owner does these in the room and tells you what they saw; you run the checks' commands. Each check is in
`docs/sandbox-verification.md`, block PC.

1. **PC-5.** The owner types `/city Gion, Kyoto` in the Room. A system message says the run started. On the run's
   page (from the message, or the Runs tab) the stages go `find`, `map`, `draw`, `inspect` (with one more `draw` and
   `inspect` if the checker asks for fixes), then `review`; the first run takes several minutes, as the runtimes
   start cold. The picture, `city.png`, shows on the run's page and in a card in the room; the kit's interactive page
   is offered only as a download (`Download the interactive page`). Open decisions shows the card
   `review / approve`, with the gate's prompt. Ask the owner for the run's id: in the run page's address, the one
   part right after `/runs/`, and nothing after it (the address may go on, as `/runs/<run id>/<more>`). That is
   `RUN` in the checks.
2. **PC-6.** The owner opens Review decision on that card, picks `redraw`, writes what to change as the reason (for
   example "Warmer roof colours, please."), and sends it. The run goes back to `draw`, a new picture replaces the old
   one, and the gate opens again. Then they answer `publish`, with a reason; the run ends `completed`. (`reject`
   would end it without publishing.) Then run PC-6's `kinds "$RUN"`.
3. Run PC-2, PC-4 and PC-8 with that `RUN`.
4. **PC-7.** With no one else starting runs: run PC-7's count block, the owner types `/city 10 Downing St`, then run
   the count block again. The room must answer only the owner, exactly
   `Pocket City draws places, not homes. Try a neighbourhood, a landmark or a town.`, with no message in the
   conversation, no run, and the same counts.

The room's cost meter shows this machine's ledger, not the deployment's ([surface.md](surface.md#drive-a-deployment)):
PC-8 reads the run's cost from its events.

#### 10. Afterwards: the deployment's own trees

The `checks` tree is deployed only for PC-3. If PC-3 failed, this step is required, at once: the `checks` runner's
sessions hold more than model credentials, so it must leave the deployment. Otherwise it can wait until the owner is
done with the checks (after a demo, say). Set the deploy config back to the trees repo, and deploy once more (the
owner runs `gf-deploy.sh`); then part 2's step 5 stack check and step 10 drift check:

```
set -euo pipefail
source "$WORK/env.sh"
cd "$WORK/glass-factory"
node -e '
const fs = require("fs");
const c = JSON.parse(fs.readFileSync("infra/deploy.config.json", "utf8"));
c.trees = { dir: "../../glass-factory-trees", names: ["minimal", "pocket-city"] };
fs.writeFileSync("infra/deploy.config.json", JSON.stringify(c, null, 2) + "\n");
'
```

The runners of `minimal` and `pocket-city` stay as they are, so their published snapshots stay valid.
`$WORK/check-trees` can then be deleted. Part 3 sets no secret. If part 2's optional checks set secrets for
`checks` (`<prefix>/checks/<name>`), keep them unless the owner asks to remove them; then
`aws secretsmanager delete-secret --secret-id <prefix>/checks/<name> --force-delete-without-recovery` for each (without
that flag the name stays taken for at least 7 days, and a later check tree cannot set it again).

#### 11. Report back

Give the owner this block, filled in, as your last message, redacted as part 2's step 11 says (`<acct>`, `<arn>`,
`<email>`; no secret, company name or personal path; run ids, check ids, error rules and stack names kept):

```text
GF-SANDBOX REPORT, PART 3
runtime commit: <first 12 characters of git rev-parse HEAD in glass-factory>   trees commit: <the same in glass-factory-trees>
update (step 2): <done: trees PR <number> and runtime PR <number> merged | skipped: part 1 imported plan 5>
checks (step 2e): <pass | fail: the command and its error>
trees (step 3): check-tree <ok | errors>; infra-plan <webhooks (0), secrets (0), refusals (0) | what differs>
deploy (step 4): <pass | fail: stack and reason>; IAM changes approved: <yes | no: what was refused>
publish (step 5): minimal <commit>  pocket-city <commit>  checks <hash commit>
smoke (step 6): exit <code>; run <run id>; conformance <matches | differs: what>; drift <all IN_SYNC | stack: status>
RN-4 (step 6): <10001 | the uid it printed>; MG-22, MG-23, MG-24: not run
room (step 8): <started | failed: the error>; colleagues: <none | screen sharing | --host, <n> joined>
pocket city run: <run id>; checker fixes: <none | the knobs>; redraws: <n>; ended <completed | stopped: reason>
checks:
PC-1 <pass|fail|skipped>[: <the error text, redacted>]
PC-2 <pass|fail>: uid from RN-4
PC-3 <pass|fail: the probe that failed>; imds roles-no-token <status> <bytes>, token <status>, roles-with-token <status> <bytes | no line>
PC-4 <pass|fail>: negative by config, RN-6
PC-5
PC-6
PC-7
PC-8 <pass|fail>: $<sum> of $<cap>
L-20: <closed: every PC-3 probe passed | open: the PC-3 probe that failed>
anything surprising:
```

Once the owner has the block, `$WORK/published`, `$WORK/cdk-check.out`, `$WORK/deployed.json`, `$WORK/pc3.txt`
and `$WORK/step4-*.patch` can be deleted. Keep `gf-room.sh`, `gf-deploy.sh` and `gf-secret.sh`, and leave the deployment and the room's state
directory as they are unless the owner asks otherwise.
