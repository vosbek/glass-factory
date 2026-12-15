# Pocket City on the AWS sandbox (plan 5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person in the shared room types `/city <place>`. A deployed Glass Factory on the AWS sandbox then does the following:
- finds the place, maps it from OpenStreetMap and draws it with the Pocket City kit;
- has a second worker check the picture, redrawing once if needed;
- pauses at a review gate;
- publishes the drawing.

Everyone in the room watches each step, tool call, cost and the picture itself.

**Architecture:** The plan adds five things.
1. **The `pocket-city` tree**, in `glass-factory-trees`. Its kit runner image downloads the kit at build time, pinned by sha256. The kit is never committed.
2. **Run files (D-31).** What a session writes to `gf-out/` is published to S3 with an event. Later sessions of the run see those files in `gf-in/`, and the API serves them.
3. **Model-only credentials for sessions.** This closes L-20, which must be fixed before a tree reads outside content.
4. **The surface's AWS adapter.** `gf surface serve --deployment` runs on the operator's machine. It drives the deployed API with the operator's signed credentials, so the room shows deployment runs. This narrows L-21.
5. **Docs and a sandbox checklist** for the owner's work sandbox.

**Tech Stack:** Node 22, TypeScript strict NodeNext, vitest 2.1, AWS CDK v2 (as plan 4), `@aws-sdk/*` v3 (as plan 4). The kit itself is Python 3 with shapely 2, Node 22, and Chromium. Add no new npm dependency without a ruling.

**Spec:**
- The design doc `docs/design/2026-12-11-glass-factory-design.md`: §6.1 `pocket-city`, §9.2 item 5, §9.4, §11 (to verify in the sandbox).
- `docs/surface.md` "What plan 5 adds".
- `DEVIATIONS.md` L-20 and L-21.
- `vendor/open-factory-spec/` (v0.1, pinned a2e08ab) is the authority for tree semantics.

**Anchors:** `gf anchors gaps --milestone 5` on main 8994e4d lists **no planned statements**. New code carries `@anchor` tags: `deviation D-31` for run files, and `support` for the rest. `anchors check --strict` stays clean.

## Owner context (15 Dec 2026)

- **Goal:** "get us to a working spot so we can prove the value of this on aws sandboxes".
- **Kit licence:** the owner cleared the Pocket City kit (PolyForm Noncommercial) for this sandbox demo: "it is not for work specifically and we will be changing it out immediately. we just need some visualization skill". So:
  - the kit sits behind one skill boundary (`skills/draw-the-city`) and one runner (`runners/kit.yaml`), so a later swap touches only those two;
  - its licence file ships in the image;
  - the README says what it is and where it comes from.
- **No vendor features.** Glass Factory stays on Open Factory Spec v0.1.
- **Deferred:** scorers, benchmarks and the improvement loop wait for plan 7. The tree declares none.

## Global Constraints

**Privacy and naming**
- Never write the work organisation's name anywhere. The tests use the invented names `acmecorp`, `widget`, "Ana Lima" and "Sam Ortiz".
- No bare provider model id, ARN, account id or key in any committed file. `111122223333` is allowed in tests and docs.

**Models and AWS**
- Models are reached through Bedrock only, by logical model name. No direct Anthropic API.
- Never deploy or call AWS from the build machine. Every AWS-facing behaviour is tested with fakes, and real checks go in the sandbox checklist.

**Commits and gates**
- Commit author is `Matt <3382084+vosbek@users.noreply.github.com>`. Every commit ends with the session's trailer lines.
- `npm test`, `tsc -b`, `npm run gf -- anchors check --strict`, the forbidden-names check and the tree-names check must all be green after every task.

**The kit**
- Download from `https://april-zhu.com/pocketcity/skill/pocket-city.tar.gz`, pinned at sha256 `de9665b98d108c536b262c2f6ddd8e1bb2e41f82db99e25c6f0fe3280d9ecc59` (1,387,865 bytes, fetched 15 Dec 2026). A hash mismatch fails the image build with the message `pocket-city kit changed upstream: update the pin in runners/kit.yaml after reviewing it`.
- Install at `/opt/pocket-city`, owned by root and world-readable.

**Hosts and limits**
- The only hosts the tree allows out: `nominatim.openstreetmap.org`, `overpass-api.de`, `overpass.kumi.systems`.
- Run files:
  - allowed names match `^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$`;
  - each file is at most 4 MiB (4,194,304 bytes); amended by ruling T2-2, because a synchronous Lambda response is capped at 6 MB and base64 adds a third;
  - a run holds at most 8 files;
  - content types are `image/png` and `text/html; charset=utf-8`.
- The kit's HTML runs script, so it is never served inline from an origin that holds a session. The API and the surface serve it only as a download, with `Content-Disposition: attachment`, `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`.

**Addresses**
- The room refuses, before anything is stored, a command whose text looks like a street address or coordinates.
- The refusal copy is exactly `Pocket City draws places, not homes. Try a neighbourhood, a landmark or a town.`
- The rule applies to every command, not just `/city`.

## Rulings carried by this plan (my calls under the owner's "get to a working spot"; each can be undone)

- **P5-1 · Refuse addresses instead of sealing them.** The design (§6.1) seals typed addresses. This plan refuses them in the room instead, and the `find` stage refuses again if the geocoder returns a house or building.
  - Why: a refused address is never stored at all, which is the same privacy outcome as sealing, with no new runtime feature.
  - Cost if wrong: sealing can be added later behind the same refusal.
- **P5-2 · No research stage.** The kit's research step needs open web egress and a web-search tool, and Bedrock offers no server-side web search. Drawings use the kit's defaults.
  - Why: this keeps egress to three OpenStreetMap hosts.
  - Cost: plainer drawings until §10.1 ("make the drawings look good, later").
- **P5-3 · One cartographer session does find, map and draw.** Sessions on AgentCore do not share a filesystem (D-21, D-22), and the kit's steps pass files to each other.
  - The checker is a second worker on the light runner with no egress. It sees the picture through `gf-in/` (run files).
  - Why: this keeps the handoff honest and visible.
- **P5-4 · The surface stays on the operator's machine.** It drives the deployment through its signed API: `gf surface serve --deployment`.
  - Teammates join by invite as today. Binding is loopback unless `--host` widens it.
  - Hosting the surface itself on AWS (WebSocket API, CloudFront) moves to a later plan.
  - Why: it is the fastest working demo, and the ports were built for exactly this adapter (`packages/surface/src/ports.ts`).
- **P5-5 · Room identity on deployment answers.** The answer-gate body gains an optional `for` handle. The approver stays the IAM principal (D-29), and its name becomes `<handle> via <principal name>`. This amends D-29.
- **P5-6 · L-20 is fixed by privilege separation.** The agent host runs as root. Claude Code and every tool it starts run as `agent` (uid 10001), launched through `setpriv`. The session environment gets only model-only role credentials, from a role whose policy allows nothing but model calls, renewed before each step.
  - If the sandbox shows a tool can still reach the runner role's credentials (checklist PC-3), L-20 stays open, and the doc says the demo takes only the owner's and teammates' own input.

## Review Focus

1. **A typed home address reaches storage.** A command text like `12 Rua das Flores, Porto` or `41.1496, -8.6110` must be refused before the room message, the run start or any event is written. The test asserts that the room store, the launcher and the event sink saw nothing.
2. **A kit HTML file opened in the room runs script with the room's cookies.** Every route that serves a run file sends `attachment`, `sandbox` and `nosniff` for HTML. The surface links HTML only as a download and never puts it in an `<iframe>` or `<img>`.
3. **A session's tool lifts the runner role.** The session environment holds no `AWS_CONTAINER_*` variables and no host credentials. `/proc/<host pid>/environ` is unreadable to uid 10001, which is an image test. The model-only policy allows exactly three actions.
4. **A run file path escapes.** Names like `../x.png`, `a/b.png`, `x.PNG`, an 8th file, a 7 MiB file, a symlink in `gf-out/`, or a file that is not a regular file must all be refused with an event (`file.refused`) and never uploaded.
5. **The deployment room lies about state.** When the API is unreachable or answers 5xx, the room shows `Can't reach the deployment. Retrying.` and keeps the last known state. It never shows a run as ended because a poll failed.

---

## File structure

| Path | Responsibility |
|---|---|
| `packages/agent-host/src/model-credentials.ts` (new) | Model-only role session: assume, cache, renew 5 minutes before expiry, export as env |
| `packages/agent-host/src/run-files.ts` (new) | Collect `gf-out/`, check, upload, emit; place earlier files in `gf-in/` |
| `packages/agent-host/src/runner-dockerfile.ts` | Host as root, `setpriv` wrapper for Claude Code as `agent` |
| `packages/harness-claude/src/env.ts` | Session env built from an allow-list; model credentials only |
| `packages/runtime/src/events/envelope.ts` | Event types `file.published`, `file.refused` |
| `packages/runtime/src/harness/scripted.ts` (or where the script steps live) | Script step `file: { name, from }` for local runs |
| `packages/aws/src/run-files.ts` (new) | S3 keys `files/<tree>/<run>/<name>`, put, get, list |
| `packages/aws/src/lambdas/runs-api.ts` | `GET /runs/{run}/files`, `GET /runs/{run}/files/{name}` |
| `packages/aws/src/lambdas/answer-gate.ts` | Optional `for` handle (P5-5) |
| `infra/lib/agents-stack.ts`, `infra/lib/api-stack.ts`, `infra/lib/models-stack.ts` | Model-only role, grants, routes |
| `packages/surface/src/privacy.ts` | `looksLikeAddress(text)` and the room refusal |
| `tools/surface/aws-launcher.ts`, `tools/surface/aws-reader.ts`, `tools/surface/aws-tailer.ts` (new) | The surface's AWS adapter |
| `tools/surface/commands.ts`, `tools/surface/server.ts` | `--deployment <file>` and `/api/runs/:run/files/:name` |
| `packages/surface-app/src/run.ts`, `room.ts` | Picture inline (PNG), HTML as download |
| `glass-factory-trees/pocket-city/**` | The tree, its skills, scripts and tests |
| `glass-factory-trees/.github/workflows/check.yml` | `node --test` on tree scripts |
| `docs/pocket-city.md` (new), `docs/migration-prompt.md` part 3, `DEVIATIONS.md`, `docs/aws.md`, `docs/surface.md` | Docs |

---

### Task 1: Model-only credentials for sessions (closes L-20)

**Files:**
- Create: `packages/agent-host/src/model-credentials.ts`, `packages/agent-host/test/model-credentials.test.ts`
- Modify: `packages/agent-host/src/runner-dockerfile.ts`, `packages/agent-host/src/worker.ts`, `packages/harness-claude/src/env.ts`, `infra/lib/agents-stack.ts`, `infra/lib/models-stack.ts`, and their tests

**Interfaces:**
- Produces:
  - `class ModelCredentials { constructor(deps: { sts: StsLike; roleArn: string; sessionName: string; now?: () => number }); env(): Promise<Record<'AWS_ACCESS_KEY_ID'|'AWS_SECRET_ACCESS_KEY'|'AWS_SESSION_TOKEN'|'AWS_REGION', string>> }`;
  - `sessionEnv(base: NodeJS.ProcessEnv, model: Record<string,string>, extra: Record<string,string>): Record<string,string>`, an allow-list;
  - `MODEL_ONLY_ACTIONS = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:GetInferenceProfile']` plus `bedrock-agentcore:InvokeGateway` on the gateway route only.

- [ ] **Step 1: Write failing tests**
  - `model-credentials.test.ts`:
    - the first `env()` assumes the role with `DurationSeconds: 3600`;
    - a second call within 55 minutes returns the cache without calling STS;
    - at 55 minutes it assumes again;
    - an STS failure throws `model credentials unavailable` with no secret in the message.
  - `env.test.ts`:
    - given a base env holding `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`, `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`, `AWS_ACCESS_KEY_ID=host`, `GF_TABLES=…` and `PATH`, `sessionEnv` keeps only `PATH`, `HOME`, `LANG`, `TZ` and the model credentials and extras;
    - it never carries an `AWS_CONTAINER_*` key or the host's own `AWS_*`.
  - `runner-dockerfile.test.ts`:
    - the image's final `USER` is `root`;
    - `/usr/local/bin/gf-claude` exists, mode 0755, owned by root, and its body is `exec setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs -- "$GF_CLAUDE_BIN" "$@"`;
    - `util-linux` is installed.
  - `agents-stack.test.ts`:
    - one `ModelOnlyRole` per deployment, trusted only by the runner roles;
    - its inline policy allows exactly `MODEL_ONLY_ACTIONS`, on the deployment's inference profiles and foundation models, plus `InvokeGateway` on the gateway when the route is `gateway`;
    - each runner role may `sts:AssumeRole` on it and nothing else new.
- [ ] **Step 2: Run them and see them fail.** `npx vitest run packages/agent-host packages/harness-claude infra/test/agents-stack.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
  - The worker asks `ModelCredentials.env()` before each step, beside the D-27 worker-role renewal, and starts Claude Code through `pathToClaudeCodeExecutable: '/usr/local/bin/gf-claude'` with `GF_CLAUDE_BIN` set to the SDK's bundled binary.
  - The redaction list gains the model credentials.
  - `D-27` worker-role credentials still reach tools through the `gf-worker` profile file, now written mode 0600 and owned by uid 10001.
- [ ] **Step 4: Run the tests and see them pass.** Then run `npm test`, `tsc -b` and `npm run gf -- anchors check --strict`: all green.
- [ ] **Step 5: Docs.**
  - `DEVIATIONS.md` L-20: **Status: resolved in code, pending sandbox check PC-3**. Say what remains if PC-3 fails.
  - `docs/aws.md` "The model route": one paragraph on the model-only role.
- [ ] **Step 6: Commit.** `feat(agent-host): model-only credentials and a separate uid for sessions (L-20)`

### Task 2: Run files (D-31): out of a session, into later ones, and through the API

**Files:**
- Create:
  - `packages/agent-host/src/run-files.ts` and its test;
  - `packages/aws/src/run-files.ts` and its test.
- Modify:
  - `packages/runtime/src/events/envelope.ts`;
  - the scripted harness, with a `file` step;
  - `packages/aws/src/lambdas/runs-api.ts`;
  - `infra/lib/agents-stack.ts` and `infra/lib/api-stack.ts`;
  - `DEVIATIONS.md` (new D-31), `docs/aws.md`.

**Interfaces:**
- Produces:
  - events `file.published { name, contentType, bytes, sha256, stage, worker }` and `file.refused { name, reason: 'name'|'type'|'size'|'count'|'not-regular' }`;
  - `RunFileStore { put(tree, run, name, bytes, contentType): Promise<void>; get(tree, run, name): Promise<{ bytes: Buffer; contentType: string } | null>; list(tree, run): Promise<string[]> }`, with keys `files/<tree>/<run>/<name>` in the sessions bucket;
  - `collectRunFiles(workdir, published: Set<string>, store, emit): Promise<void>`, called after each step;
  - `placeRunFiles(workdir, names, store)`, which writes `gf-in/<name>` read-only before each turn (ruling T2-3);
  - API routes `GET /runs/{run}/files` → `{ files: [{ name, contentType, bytes }] }`, and `GET /runs/{run}/files/{name}` → bytes (base64 body, Lambda proxy). For HTML the response adds `Content-Disposition: attachment; filename="<name>"`, `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. For PNG it adds `nosniff` and `Cache-Control: private, max-age=300`.

- [ ] **Step 1: Write failing tests**
  - In `run-files.test.ts` (agent-host), each Review Focus 4 case gives one `file.refused` and no `put`:
    - `../x.png`, `a/b.png`, `X.PNG`, `.png`;
    - a 6,291,457-byte file;
    - a 9th file;
    - a symlink;
    - a directory named `x.png`.
  - A valid `city.png` gives one `put` and one `file.published` with the right sha256. Collecting again does not upload it twice.
  - `placeRunFiles` writes `gf-in/city.png` with mode 0444.
  - `runs-api.test.ts`:
    - the two routes, with HTML headers exactly as above;
    - 404 `files.not-found`;
    - a name failing the regex gives 400 `files.bad-name`.
  - Scripted harness test: a script step `file: { name: city.png, from: fixtures/city.png }` emits `file.published` locally and stores the file at `<stateDir>/runs/<id>/files/city.png`.
  - Infra test: the runner role may `PutObject` and `GetObject` on `files/<tree>/*` of its own tree only. The runs-api role may `GetObject` on `files/*`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Then add D-31 to `DEVIATIONS.md` (class gap-fill, statements none):
  - The spec has no file outputs, so a session's files under `gf-out/` are published with an event.
  - Later sessions of the run read them in `gf-in/`.
  - The API serves them.
- [ ] **Step 4: Run the tests and see them pass, then the full gates.**
- [ ] **Step 5: Commit.** `feat: run files out of sessions, into later sessions and through the API (D-31)`

### Task 3: Room address refusal and the `for` handle on deployment answers

**Files:**
- Modify:
  - `packages/surface/src/privacy.ts`, `packages/surface/src/room.ts`;
  - `packages/aws/src/lambdas/answer-gate.ts`;
  - their tests;
  - `DEVIATIONS.md` D-29.

**Interfaces:**
- Produces:
  - `looksLikeAddress(text: string): boolean`;
  - the room's command refusal `ADDRESS_REFUSAL` (exact copy in Global Constraints);
  - the answer-gate body field `for?: string`, a handle matching the surface's handle pattern.

- [ ] **Step 1: Write failing tests** (`privacy.test.ts`).
  - These are addresses (true):
    - `12 Rua das Flores, Porto`
    - `Rua das Flores 12`
    - `221B Baker Street`
    - `41.1496, -8.6110`
    - `41.1496 -8.6110`
    - `apt 4, 10 Main St`
    - `10 Downing St`
  - These are not (false):
    - `Gion, Kyoto`
    - `Porto Ribeira`
    - `Times Square`
    - `the 5th arrondissement`
    - `Route 66 diner`
    - `Area 51`
    - `Paris 1900`
  - `room.test.ts`: `/city 12 Rua das Flores, Porto` returns the refusal. The store's messages, the launcher's `start` calls and the event sink all stay empty. The refusal is shown only to the sender.
  - `answer-gate.test.ts`:
    - `for: "ana-lima"` gives approver name `ana-lima via <session name>`, with the id still the ARN;
    - an invalid `for` gives 400 `gate.bad-for`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** The detector is pure code:
  - a house number next to a street word (a list of street words in English, Portuguese, Spanish, French, German and Italian, in a const array), in either order;
  - or two decimal coordinates in range;
  - or `apt|flat|unit|suite` plus a number.

  Port the old prototype's `fence.mjs` house-number patterns as reference, never wholesale. Then amend D-29 with P5-5.
- [ ] **Step 4: Run the tests and see them pass, then the full gates.**
- [ ] **Step 5: Commit.** `feat(surface): refuse addresses before storing; record the room handle on deployment answers`

### Task 4: The `pocket-city` tree, the kit runner and the safety scripts (repo `glass-factory-trees`, branch `plan-5-pocket-city`)

**Files (all new, under `pocket-city/`):**
- `factory.yaml`
- `runners/light.yaml`, `runners/kit.yaml`
- `workers/foreman/worker.md`, `workers/cartographer/worker.md`, `workers/checker/worker.md`
- `automations/city/automation.md`
- `skills/find-the-place/SKILL.md` + `scripts/find.mjs`
- `skills/map-the-place/SKILL.md`
- `skills/draw-the-city/SKILL.md`
- `skills/check-the-picture/SKILL.md` + `answer.schema.json`
- `scripts/test/*.test.mjs`
- `README.md`

Also modify `.github/workflows/check.yml`, adding the `node --test pocket-city/scripts/test` step.

**The tree:**
- `factory.yaml`, `schemaVersion: "0.1"`:
  - `repositories: [{ owner: vosbek, name: glass-factory-trees }]`;
  - `workerDefaults` harness `claude-code`, model `claude-haiku-5-5`, auth `environment`, runner `light`;
  - `networkPolicy: {}`, so deny is the default.
- The blueprint:
  - its `worker` is `foreman`, `start → find`;
  - stages `find` → `map` → `draw` → `check` all go to worker `cartographer`, except `check`, which goes to `checker`;
  - `find` edges: `to: end` when the stage result says refused, else `map`;
  - `check` edges, ordered: `to: draw` when the checker listed fixes and no redraw has happened yet (D-20 loop, once), else `to: review`;
  - `review` is an inline stage. Its gate `approve` has `outputs` `publish` / `redraw` / `reject`. `publish → end`, `redraw → draw`, `reject → end`.
- `workers/cartographer/worker.md`:
  - model `claude-sonnet-5-5`, runner `kit`;
  - `networkPolicy` allows exactly the three hosts in Global Constraints;
  - skills `find-the-place`, `map-the-place`, `draw-the-city`.
- `workers/checker/worker.md`: runner `light`, no egress, skill `check-the-picture`. It reads `gf-in/city.png` and answers per `answer.schema.json`: at most 3 fixes, from the knobs `wall`, `roofColour`, `roof`, `levels`.
- `automations/city/automation.md`:
  - trigger `{ provider: chat, event: command, filter: { command: city } }`;
  - `displayName: Pocket City · supervised`.
- `runners/kit.yaml`: `platform.linux.dockerImage: node:22-bookworm-slim`, plus these `setupCommands`:
  1. `apt-get update && apt-get install -y --no-install-recommends python3 python3-venv chromium fonts-dejavu-core ca-certificates curl && rm -rf /var/lib/apt/lists/*`
  2. `python3 -m venv /opt/kit-venv && /opt/kit-venv/bin/pip install --no-cache-dir "shapely>=2,<3"`
  3. `curl -fsSL -o /tmp/kit.tgz https://april-zhu.com/pocketcity/skill/pocket-city.tar.gz && echo "de9665b98d108c536b262c2f6ddd8e1bb2e41f82db99e25c6f0fe3280d9ecc59  /tmp/kit.tgz" | sha256sum -c - || { echo "pocket-city kit changed upstream: update the pin in runners/kit.yaml after reviewing it"; exit 1; }`
  4. `mkdir -p /opt && tar xzf /tmp/kit.tgz -C /opt && rm /tmp/kit.tgz && chmod -R a+rX /opt/pocket-city`
- `skills/draw-the-city/SKILL.md` is the only place that names `/opt/pocket-city`. It runs the kit's `plot.py`, `prep.py`, `build.py` and `render.mjs`, with `PYTHON=/opt/kit-venv/bin/python` and `CHROME=/usr/bin/chromium`. It writes `gf-out/city.png` (the iso view) and `gf-out/city.html`, and it must keep the OpenStreetMap credit on the page.
- `scripts/find.mjs`:
  - reads the place text from argv;
  - refuses addresses with the same rules as Task 3 (a copy, with a comment naming the source);
  - calls Nominatim `/search?format=jsonv2&limit=1` with a `User-Agent: glass-factory-demo` header and a 20 s timeout;
  - refuses a result whose `category`/`type` is `building`, `place=house`, or that has `address.house_number`;
  - prints `{"verdict":"ok","label":…,"lat":…,"lon":…}` or `{"verdict":"refused","reason":…}`.
- `README.md` states the kit's author and licence (PolyForm Noncommercial 1.0.0), that the kit is downloaded at image build and never committed, and how to swap it.

- [ ] **Step 1: Write failing tests** `scripts/test/find.test.mjs`, with `fetch` stubbed:
  - the Task 3 address cases are refused before any fetch;
  - a stubbed `building` result is refused;
  - `Gion, Kyoto` → ok with label;
  - a timeout → `{"verdict":"refused","reason":"The map service did not answer. Try again in a minute."}`.
- [ ] **Step 2: Run** `node --test pocket-city/scripts/test` → FAIL.
- [ ] **Step 3: Write the tree and the script.**
- [ ] **Step 4: Check.**
  - `node --test` passes.
  - In `glass-factory`, `npm run gf -- check-tree ../glass-factory-trees/pocket-city` gives 0 errors.
  - `npm run gf -- infra-plan` with the example config lists a `kit` runtime with the egress policy.
  - The rendered kit Dockerfile carries the four setup commands in order.
- [ ] **Step 5: Commit** in `glass-factory-trees`. `feat(pocket-city): tree, kit runner and the place check`

### Task 5: Local scripted run of `pocket-city`, so the room shows it without AWS

**Files:**
- Create:
  - `examples/scripts/pocket-city/city.yaml`, `city@publish.yaml`, `city@redraw.yaml`;
  - `examples/scripts/pocket-city/fixtures/city.png`, a 1200×750 PNG under 200 KB with a "scripted stand-in" label, drawn by a test helper. It is not a kit render.
- Modify:
  - `tools/surface/seed.ts`, so the demo seed adds one finished pocket-city run;
  - `docs/surface.md`.

- [ ] **Step 1: Failing test** `seed.test.ts`: the seed has a pocket-city run whose events include `file.published` for `city.png`, a gate opening on `review` and an answer `publish`.
- [ ] **Step 2: Run it and see it fail.** Then write the scripts (D-31 `file` step from Task 2).
- [ ] **Step 3: Pass, then the full gates.**
- [ ] **Step 4: Commit.** `feat(surface): scripted pocket-city run for local mode and the demo seed`

### Task 6: The surface's AWS adapter: `gf surface serve --deployment <file>`

**Files:**
- Create: `tools/surface/aws-launcher.ts`, `aws-reader.ts`, `aws-tailer.ts`, and their tests (with a fake API on loopback).
- Modify: `tools/surface/commands.ts`, `tools/surface/server.ts`, `DEVIATIONS.md` L-21, `docs/surface.md`.

**Interfaces:**
- Consumes:
  - `RunLauncher` and `RunReader` from `packages/surface/src/ports.ts`;
  - the SigV4 signer `packages/aws/src/sigv4.ts`, as `gf smoke` uses it;
  - `--deployment <file>`, the file `gf deploy` writes, holding the API URL and region;
  - credentials from the default provider chain, which is the operator's profile.
- Produces:
  - `AwsLauncher implements RunLauncher`:
    - `commands()` comes from the locally loaded trees, as today;
    - `start` → `POST /runs` with `{ tree, entry: { provider: 'chat', event: 'command', fields: { command }, text, excerpt: [excerpt], requester: { id: handle, name: handle } } }` and an `Idempotency-Key` of `room-<message id>`;
    - `answer` → `POST /runs/{run}/gates/{stage}/{gate}` with `{ answer, reason, openedAt, for: handle }`, mapping 409 `gate.answer-stale` to `not-open`.
  - `AwsReader implements RunReader` over `GET /runs`, `/runs/{run}`, `/runs/{run}/events?from=`.
  - `AwsTailer` has the same listener API as `EventTailer`. It polls every 2 s for runs not ended and every 30 s for the list.
  - Server route `GET /api/runs/:run/files/:name` proxies the signed `GET /runs/{run}/files/{name}`. It requires a member session and copies the security headers exactly.

- [ ] **Step 1: Failing tests**
  - Start and answer bodies are exact. The idempotency key is stable across a retry.
  - A 5xx or a network error on a poll keeps the last state and emits a `deployment.unreachable` notice once. Recovery emits `deployment.reachable` (Review Focus 5).
  - An HTML file through the proxy carries `attachment`, `sandbox` and `nosniff`.
  - A non-member gets 401 from the file route.
  - `--deployment` together with `--demo` is refused with `--deployment and --demo cannot be used together`.
  - No request carries a credential in its URL. The log lines never print headers.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement.** Then reword L-21: the surface still runs only on the operator's machine, but with `--deployment` it shows and drives that deployment's runs through the signed API. Hosting it on AWS waits for a later plan.
- [ ] **Step 4: Pass, then the full gates.**
- [ ] **Step 5: Commit.** `feat(surface): drive a deployment from the room (gf surface serve --deployment)`

### Task 7: The picture in the room and on the run page

**Files:**
- Modify: `packages/surface-app/src/run.ts`, `room.ts`, `api.ts`, `trace.css`; the surface core's run read model (run files from `file.published` events); and tests, including Playwright.

- [ ] **Step 1: Failing tests**
  - The run page shows a figure with `<img src="/api/runs/<run>/files/city.png" alt="Pocket City drawing of <label>">` when a `file.published` PNG event exists.
  - HTML is a `<a download href=…>` labelled `Download the interactive page`, never an `<iframe>`.
  - The room posts one card per published PNG, linking to the run.
  - The Playwright demo spec sees the seeded picture and has no console errors.
  - R-15 holds: no stat tiles, and the tab row does not move.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement**, in DevPin tokens only.
- [ ] **Step 4: Pass**: app vitest, Playwright 9+1, full gates.
- [ ] **Step 5: Commit.** `feat(surface-app): show a run's picture; offer the page as a download`

### Task 8: Docs, the sandbox checklist and the owner's run book

**Files:** Create `docs/pocket-city.md`. Modify `docs/migration-prompt.md` (new "Part 3: Pocket City on the sandbox"), `docs/sandbox-verification.md` (new block PC), `README.md`, `docs/aws.md`.

**The sandbox checklist (block PC):**

| Check | What it covers |
|---|---|
| PC-1 | The kit image builds on the sandbox; the hash pin holds. |
| PC-2 | `chromium` starts headless as uid 10001 inside AgentCore. |
| PC-3 | From a session's Bash tool: `env \| grep -c AWS_CONTAINER` is 0; `cat /proc/1/environ` is denied; `aws sts get-caller-identity` shows the model-only role; `aws dynamodb put-item` on the ledger is denied. If any fails, L-20 stays open. |
| PC-4 | Nominatim and Overpass are reachable from the cartographer; `example.com` is not. |
| PC-5 | `/city Gion, Kyoto` runs to the review gate, with `city.png` shown in the room. |
| PC-6 | `redraw` loops once; `publish` ends the run. |
| PC-7 | `/city 10 Downing St` is refused in the room, with no run and no event. |
| PC-8 | The run's cost is under the D-1 per-run cap. |

- [ ] **Step 1:** Write the docs.
  - Part 3 follows part 2's style: steps, the stops for the owner, and the expected output.
  - `docs/pocket-city.md` gives the flow, the stages, the safety rules (P5-1), the licence note and how to swap the kit.
- [ ] **Step 2:** Run `npm run gf -- anchors check --strict`, the docs link check if present, and the forbidden-names check: all green.
- [ ] **Step 3:** Commit. `docs: Pocket City on the sandbox (part 3) and checklist PC`

## Done means

- Both repos' CI are green on `plan-5-pocket-city`. Then merge the trees repo first, then the runtime repo.
- The demo seed shows a Pocket City run with a picture locally.
- The owner can follow part 3 on the work sandbox and tick PC-1 to PC-8.
