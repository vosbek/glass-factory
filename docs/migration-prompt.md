# Migration prompt: Glass Factory into your work organisation

Written against glass-factory 951c645 (plan 2).

## For you, before you paste

This page moves the Glass Factory repos from the account they were built under into your work organisation, on your
work machine, and checks that they run there. Open Claude Code in an empty working folder on the work machine and
paste everything under "The prompt" below. Claude Code asks you for the values it needs before it changes anything.

Two things only you do:

1. When Claude Code asks, write the file `.forbidden-names` in the root of the `glass-factory` clone: one name per
   line, the names that must never appear in these repos (your employer's name and anything else you choose). The
   file is git-ignored. Claude Code never opens it, prints it or quotes it.
2. Answer the questions at the start of the prompt: your work organisation, your work GitHub login, the account the
   repos come from, the visibility of the new repos, and how much history to carry.

The AWS half of the move arrives with plan 4. It is listed at the end so you can see what is coming; Claude Code
does not attempt it.

---

## The prompt

You are moving three Git repositories into the owner's work organisation on GitHub and checking that they build,
pass their checks and run locally. Work step by step, show the owner each command's result, and stop and ask when a
step fails. Never weaken, skip or disable a check to get past a failure; find the cause and tell the owner.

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
- Visibility of the new repos: public, internal or private. If not public, read the note in step 5.
- History: push the full history of `main` (the default; the old commits keep their original author names), or one
  import commit per repo (no earlier history). Do not choose for them.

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
- The AWS CLI with the sandbox profile is installed. It is used only from plan 4 on; do not run it now.

### 3. Layout

Clone the repos side by side in this working folder. Local runs and the tests expect the trees next to the runtime,
as `../glass-factory-trees` seen from `glass-factory`:

```
<working folder>/
  glass-factory/
  glass-factory-trees/
  glass-factory-sample-app/      (plan 6 on)
```

In CI it is the other way round: the runtime's CI checks the trees repo out at `./trees` inside its own checkout
(`.github/workflows/ci.yml`), and the trees repo's CI checks itself out at `./trees` and the runtime at `./runtime`
(`.github/workflows/check.yml`). Each picks the other repo's branch of the same name when it exists, else `main`.

```
gh repo clone <source-account>/glass-factory
gh repo clone <source-account>/glass-factory-trees
cd glass-factory && git checkout main && npm ci
```

### 4. The names list, and a scan before anything leaves this machine

Ask the owner to write `.forbidden-names` in the root of `glass-factory` now, and wait until they say it is there.
Check that Git ignores it, without reading it:

```
git check-ignore -q .forbidden-names && echo ignored
```

The runtime clone's file serves both repos. From `glass-factory`, scan the tracked files and every commit of `main`
in each repo. Each command must report 0 findings; it never prints a name, only where it found one.

```
npm run gf -- forbidden-names
npm run gf -- forbidden-names --commits main
npm run gf -- forbidden-names --root ../glass-factory-trees
npm run gf -- forbidden-names --root ../glass-factory-trees --commits main
```

A finding stops the move. Tell the owner where it is (the command gives the file and line, or `commit-<n>`), and let
them decide how to remove it.

### 5. Point the repos at the work organisation

These files name `<source-account>` and must name `<work-org>` (or `<owner-login>` for a code owner) instead. Find
every place with `git grep -n "<source-account>"` in each repo; expect at least:

- `glass-factory`: `.github/workflows/ci.yml` (the trees repo in `git ls-remote` and in the second checkout),
  `.github/workflows/spec-watch.yml` (the trees checkout), `CODEOWNERS` (`* @<owner-login>`), and mentions in
  `docs/design/` and `docs/plans/`.
- `glass-factory-trees`: `.github/workflows/check.yml` (the runtime in `git ls-remote` and in the checkout),
  `CODEOWNERS`, `README.md`.

Replace them all, so that no personal account name is carried in the files, and commit in each repo:
`chore: move to the work organisation`.

If the new repos are not public, the cross-repo steps in CI (`git ls-remote` over `https://github.com/...` and the
second `actions/checkout`) cannot read the other repo with the default token. Do not guess a fix: tell the owner the
choice (a read-only token or GitHub App installation token stored as a secret and passed to both steps) and make
only the change they choose.

### 6. Create the repos, set the secret and the settings, then push

Create each repo empty, with the visibility the owner chose (`--public`, `--internal` or `--private`):

```
gh repo create <work-org>/glass-factory-trees --<visibility>
gh repo create <work-org>/glass-factory --<visibility>
```

Set `GF_FORBIDDEN_NAMES` before the first push, or the first CI run fails at its first step (the check exits 2
without a list). Set it for Actions and for Dependabot, whose pull requests do not get Actions secrets. Run from
`glass-factory`; the file goes in on standard input and is never shown:

```
gh secret set GF_FORBIDDEN_NAMES --app actions    --repo <work-org>/glass-factory       < .forbidden-names
gh secret set GF_FORBIDDEN_NAMES --app dependabot --repo <work-org>/glass-factory       < .forbidden-names
gh secret set GF_FORBIDDEN_NAMES --app actions    --repo <work-org>/glass-factory-trees < .forbidden-names
gh secret set GF_FORBIDDEN_NAMES --app dependabot --repo <work-org>/glass-factory-trees < .forbidden-names
gh secret list --app actions --repo <work-org>/glass-factory      # names only
```

Turn on "Allow GitHub Actions to create and approve pull requests" for `glass-factory`; the daily spec watch opens
its pull request with it:

```
gh api -X PUT repos/<work-org>/glass-factory/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
```

If the organisation's own Actions settings refuse this, tell the owner: an organisation admin has to allow it first.

Push `main` of each repo, trees first (each CI reads the other repo's `main`). With full history:

```
git remote rename origin source
git remote add origin https://github.com/<work-org>/glass-factory.git
git push -u origin main
```

and the same in `glass-factory-trees`. With one import commit, make it on an orphan branch named `main` holding the
current files, committed as the owner, and push that.

### 7. Branch protection on `main`

After the first push, protect `main` in each repo: changes arrive by pull request, the CI job must pass on an
up-to-date branch, and only the owner may merge. The required check is `conformance` in `glass-factory` and `check`
in `glass-factory-trees`. Write this to a file outside the repos (for example in the system temp folder), with the
right check name, and apply it:

```json
{
  "required_status_checks": { "strict": true, "contexts": ["conformance"] },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 0, "require_code_owner_reviews": false },
  "restrictions": { "users": ["<owner-login>"], "teams": [], "apps": [] },
  "allow_force_pushes": false,
  "allow_deletions": false
}
```

```
gh api -X PUT repos/<work-org>/glass-factory/branches/main/protection --input <file>
```

Required code-owner review stays off until there is a second maintainer (`docs/conformance.md`); the commit check
on deviation approvals stays on.

### 8. Deviation approvals after the move

Every entry in `DEVIATIONS.md` is approved by a commit, and CI's `deviations-approvals` step checks through the
GitHub API that the commit that last changed each entry's Status and Approved by lines was authored by a code owner.
Check it once CI has run, or locally:

```
GH_TOKEN=$(gh auth token) npm run gf -- deviations-approvals
```

If it reports authors who are not code owners (the old commits were authored by `<source-account>`, and
`<owner-login>` is a different account), ask the owner before changing anything. With their go-ahead, make one
commit as the owner that changes every entry's `- **Approved by:**` line to
`owner, <YYYY-MM-DD>, owner instruction: solo training tool, agents may approve and merge; re-approved on the move to the work organisation`,
open a pull request, and check that the step passes. Do not touch any other line of an entry.

### 9. Install the pre-push hook

In each clone, after the first push (the hook compares with `origin/main`):

```
git config core.hooksPath tools/hooks
```

It runs the forbidden-names scans on the files and commits about to be pushed and stops the push on a finding. The
trees repo's hook uses the `glass-factory` clone beside it.

### 10. Check the runtime

From `glass-factory`:

```
npm ci && npm test && npm run gf -- check-tree ../glass-factory-trees/minimal
npm run typecheck
npm run gf -- statements
npm run gf -- deviations --strict --trees ../glass-factory-trees/minimal
npm run gf -- tree-names --trees ../glass-factory-trees/minimal
```

All must pass with 0 errors. Then confirm that the CI runs on `main` in both repos are green
(`gh run list --repo <work-org>/glass-factory --branch main`).

### 11. Run a tree locally

`gf run` runs a tree end to end with the scripted harness: a YAML script says what each worker does, and the runtime
checks every move against the tree. Lines marked `(not spec semantics)` came from the script, not a model. Runs are
written under `.glass/` (git-ignored). Exit codes: 0 completed, 10 waiting at a gate, 1 stopped (a cap, `idle`, or a
harness error), 2 an operator error (bad usage, no automation matches, unknown run or gate, gate not open).

The `minimal` tree (no blueprint). The first spawn is refused on purpose; expect exit 0 and a last line
`run r-...: completed`:

```
npm run gf -- run --tree ../glass-factory-trees/minimal --entry chat/command --field command=ask --text "hello" --script examples/scripts/minimal-ask.yaml
```

A gate. Expect exit 10, `run <id>: waiting`, and the `gf answer` command to use next:

```
npm run gf -- run --tree examples/trees/gate-demo --entry chat/command --field command=review --script examples/scripts/gate-approve.yaml
```

Answer with the run id it printed, through npm. An answer outside the gate's `outputs` is refused and the run keeps
waiting (exit 10); `approve` completes it (exit 0); answering it again is an operator error (exit 2):

```
npm run gf -- answer --run <id> --stage draft --gate approval --answer maybe --by "<owner name>" --reason "not sure" --script examples/scripts/gate-approve.yaml
npm run gf -- answer --run <id> --stage draft --gate approval --answer approve --by "<owner name>" --reason "looks right" --script examples/scripts/gate-approve.yaml
npm run gf -- runs
```

### 12. Report

Tell the owner: the repos created and their URLs; the secrets set (names only); branch protection and the Actions
setting; the CI status on `main` of each repo; the results of steps 10 and 11 with their exit codes; and anything you
skipped or could not do, with the reason.

### AWS sandbox: arrives with plan 4

Not yet available. Do not attempt any of these steps; they are listed so the owner knows what the next version of
this prompt adds (design §9.3):

1. Identity and region check: the sandbox profile's account and region are the ones the owner expects.
2. The sandbox checks of design §11: the harness accepts an inference-profile ARN; AgentCore Runtime availability in
   the region, one runtime per custom image, VPC mode with restricted egress, session resume after long waits;
   AgentCore Gateway auth from the harness's MCP client; the background model set to a profile ARN; session start
   time per child run; a real-harness run under the per-run cap; `reasoningLevel` mapped to an effort setting;
   skill scripts honouring the egress proxy.
3. Amazon Bedrock application inference profiles created, and their ARNs written to SSM Parameter Store under the
   logical model names in `conformance/vocabulary.yaml` (`models`).
4. CDK bootstrap and deploy of the stack.
5. The factory's GitHub App created and its private key stored.
6. A smoke run on the deployed stack.
7. The owner's first invite.
