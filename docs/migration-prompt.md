# Migration prompt: Glass Factory into your work organisation

Written against the HEAD of `main` (plans 1, 2, 9a, 4 and 3 with 9b are merged): part 1 checks that code and part 2
deploys it. Dry-run from a clean clone on 15 Dec 2026: every step that needs neither GitHub writes nor AWS passed.

## For you, before you paste

This page moves the Glass Factory repos from the account they were built under into your work organisation, on your
work machine, and checks that they run there (part 1). Then it stands the factory up in the sandbox account and
checks it there (part 2). Open Claude Code in an empty working folder on the work machine and paste everything under
"The prompt, part 1" below, down to the part 2 heading. Paste part 2 in the same folder only once part 1 has finished
and you are satisfied with it.
Claude Code asks you for the values it needs before it changes anything.

Each repo arrives in the work organisation as one fresh import commit of its current `main`, authored by you, with
no earlier history, so no personal account name travels with it (design §9.3).

Three things only you do in part 1:

1. When Claude Code asks, write the file `.forbidden-names` in the root of the new `glass-factory` folder: one name
   per line, the names that must never appear in these repos (your employer's name and anything else you choose).
   The file is git-ignored. Claude Code never opens it, prints it or quotes it.
2. Answer the questions at the start of the prompt: your work organisation, your work GitHub login, the account the
   repos come from, and the visibility of the new repos.
3. Run the surface check of step 11 in your own terminal, and tell Claude Code whether it passed. Its link signs you
   in: keep it out of the chat.

Part 2 has its own "For you" list: what you confirm, approve and type yourself.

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
  `GF_FORBIDDEN_NAMES` secret. You may pass the file to a command on standard input, as shown below, and nothing more.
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
- The AWS CLI with the sandbox profile is installed. It is used only in part 2; do not run it now.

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
  `.github/workflows/spec-watch.yml` (the trees checkout), `CODEOWNERS` (`* @<owner-login>`),
  `tools/infra/fixtures/minimal/factory.yaml` (its `repositories` owner), `docs/migration-prompt.md` itself, and
  mentions in `docs/design/` and `docs/plans/`.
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
npm run gf -- anchors check --strict
for t in examples/trees/*/; do npm run gf -- check-tree "$t"; done
npm run synth -w @glass-factory/infra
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

Then ask the owner to do this in their own terminal, giving the file's full path:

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
3. Read and approve the IAM changes the deploy lists, in your own terminal (step 5).
4. Type each secret value yourself, in your own terminal (step 6, and three sandbox checks). Claude Code never sees,
   prints or stores one.
5. Bring the report block of step 11 back to the build.

Claude Code writes each block you run to a file in the working folder and asks you to run `bash <file>` in your own
terminal. The files hold no secret.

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
  starting with the same `source` line, the path written out. Ask the owner to run
  `bash "$WORK/<file>"` in their own terminal and to tell you what it printed. Never ask them to paste a block into
  an interactive shell: `set -e` would close their terminal on the first error. Never put a secret in a file you write.

#### Rules for part 2

- Everything from part 1's rules still holds. Call the employer "your work organisation" and the account "the
  sandbox account"; never write a company name anywhere.
- **Secrets.** The owner types every secret value in their own terminal (`read -s`, in an owner-run file); it goes
  to Secrets Manager from a temporary file only the owner can read (mode 0600), with `--secret-string file://…`, and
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

A tree is published under its git commit when its folder is clean (part 1 left `minimal` so), and under a hash of
its files otherwise (the check trees).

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
