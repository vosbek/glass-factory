# Migration prompt: Glass Factory into your work organisation

Written against glass-factory `main` after plan 9a: the runtime code this prompt checks is the code at `main` once plan 9a (architecture anchors) merged.

## For you, before you paste

This page moves the Glass Factory repos from the account they were built under into your work organisation, on your
work machine, and checks that they run there. Open Claude Code in an empty working folder on the work machine and
paste everything under "The prompt" below. Claude Code asks you for the values it needs before it changes anything.

Each repo arrives in the work organisation as one fresh import commit of its current `main`, authored by you, with
no earlier history, so no personal account name travels with it (design §9.3).

Two things only you do:

1. When Claude Code asks, write the file `.forbidden-names` in the root of the new `glass-factory` folder: one name
   per line, the names that must never appear in these repos (your employer's name and anything else you choose).
   The file is git-ignored. Claude Code never opens it, prints it or quotes it.
2. Answer the questions at the start of the prompt: your work organisation, your work GitHub login, the account the
   repos come from, and the visibility of the new repos.

The AWS half of the move arrives with plan 4. It is listed at the end so you can see what is coming; Claude Code
does not attempt it.

---

## The prompt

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
  `GF_FORBIDDEN_NAMES` secret. You may pass the file to a command on standard input, as shown below, and nothing more.
- Never write the name of any company or employer anywhere: not in files, commits, branch names, pull requests,
  issues or secrets' names. Call it "your work organisation" or `<work-org>`.
- Do not write personal paths, email addresses or account ids into any file or commit.
- Do not call AWS. The AWS sandbox steps are not available yet (see the last section).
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
| `glass-factory-trees` | The factory trees; today only `minimal` | The owner (later also the factory's GitHub App) |
| `glass-factory-sample-app` | The small web app the `issue-desk` tree changes | The factory's GitHub App, after a gate |

`glass-factory-sample-app` is created when plan 6 starts. If `<source-account>/glass-factory-sample-app` does not
exist, skip it in every step below and tell the owner you did.

### 2. Prerequisites

Check each and stop, saying what is missing, if one fails:

- `gh auth status` shows a login with access to `<work-org>`, and the owner can create repositories there.
- `node --version` is 22 or newer; `npm` and `git` are on the path.
- `git var GIT_AUTHOR_IDENT` shows the owner's work identity, and the owner confirms its email is a verified email
  of the `<owner-login>` GitHub account. Step 7 depends on it. If it is not, ask the owner how to set it.
- The AWS CLI with the sandbox profile is installed. It is used only from plan 4 on; do not run it now.

### 3. Layout

Ask the owner for the absolute path of the working folder (an empty folder) and define `WORK` once:

```
set -euo pipefail
WORK="<the working folder>"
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

### 4. Point the files at the work organisation

In each source clone, on `main`, these files must name `<work-org>` (or `<owner-login>` for a code owner) instead
of `<source-account>`. Expect at least:

- `glass-factory`: `.github/workflows/ci.yml` (the trees repo in `git ls-remote` and in the second checkout),
  `.github/workflows/spec-watch.yml` (the trees checkout), `CODEOWNERS` (`* @<owner-login>`), and mentions in
  `docs/design/` and `docs/plans/`.
- `glass-factory-trees`: `.github/workflows/check.yml` (the runtime in `git ls-remote` and in the checkout),
  `CODEOWNERS` (`* @<owner-login>`), `README.md`.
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

Now ask the owner to write `.forbidden-names` in `$WORK/glass-factory`, and wait until they say it is there. Then
check that it exists and that Git ignores it, without reading it, and make the import commit. Windows drops the
executable bit of the pre-push hook (`core.fileMode=false`), so set it in the index before committing:

```
set -euo pipefail
: "${WORK:?WORK is not set; see step 3}"
cd "$WORK/glass-factory"
test -s .forbidden-names || { echo "STOP: .forbidden-names is missing or empty" >&2; exit 1; }
git check-ignore -q .forbidden-names || { echo "STOP: .forbidden-names is not ignored" >&2; exit 1; }
npm ci
git add -A
git update-index --chmod=+x tools/hooks/pre-push
if git ls-files --error-unmatch .forbidden-names >/dev/null 2>&1; then echo "STOP: the names file is staged" >&2; exit 1; fi
git commit -m "Import Glass Factory into the work organisation"
```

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
when asked; deleting the folder deletes it too.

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
gh run list --repo <work-org>/glass-factory --branch main --limit 1
gh run list --repo <work-org>/glass-factory-trees --branch main --limit 1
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

### 12. Report

Tell the owner: the repos created and their URLs; the secrets set (names only); branch protection and the Actions
setting; the CI status on `main` of each repo, and the `deviations-approvals` result; the results of steps 10 and 11
with their exit codes; and anything you skipped or could not do, with the reason. The `$WORK/source/` clones and the
`$WORK/protection-*.json` files can be deleted once the owner is satisfied.

### AWS sandbox: arrives with plan 4

Not yet available. Do not attempt any of these steps; they are listed so the owner knows what the next version of
this prompt adds (design §9.3):

1. Identity and region check: the sandbox profile's account and region are the ones the owner expects.
2. The sandbox checks of design §11: the harness accepts an inference-profile ARN; AgentCore Runtime availability in
   the region, one runtime per custom image, VPC mode with restricted egress, session resume after long waits;
   AgentCore Gateway auth from the harness's MCP client; the background model set to a profile ARN; session start
   time per child run; a real-harness run under the per-run cap; `reasoningLevel` mapped to an effort setting;
   skill scripts honouring the egress proxy.
3. Bedrock application inference profiles created, and their ARNs written to SSM Parameter Store under the logical
   model names in `conformance/vocabulary.yaml` (`models`).
4. CDK bootstrap and deploy of the stack.
5. The factory's GitHub App created and its private key stored.
6. A smoke run on the deployed stack.
7. The owner's first invite.
