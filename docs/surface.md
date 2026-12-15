# The shared surface

The surface is a web app for a small team. People talk in a room, start a factory run with a command, answer the
gates a run opens, and then look at what the run did and at the spec and code behind it. It runs on one machine: with
scripted runs in place of a model (L-9), or driving a deployment's runs through its signed API (`--api`, L-21).

It has five tabs: Room, Runs, Factory, Architecture and Guide. The room is the landing page; its header has a
"New here?" button that opens the Guide.

The Guide tab (`/guide`) explains Glass Factory in plain words, for business readers and engineers alike: the factory
floor, the recipe folder, one job from request to picture, the safety layers, how closely we follow the spec, where the
project stands, and a glossary. It links to the real screens (the pocket-city recipe on the Factory tab, the Runs
tab) rather than showing samples. It also lists every guide of the repository, grouped as "Use and understand" and
"Install and operate", and shows each one in the app at `/guide/<slug>`, with a table of contents for long ones. The
Markdown files stay where they are: the app build reads them, so each build shows the documents of its own commit.

## Run it

Build the app once, then start the server. Both commands run from the repository root.

```
npm run build -w @glass-factory/surface-app
npm run gf -- surface serve --demo
```

`--demo` loads the two example trees and seeds `.glass/demo` with a room the first time: three invented people (Demo
owner, Ana Lima and Sam Ortiz), a few messages and five real engine runs. One is approved, one rejected, one waits at
its gate, one stopped, and one is a finished Pocket City run for "Gion, Kyoto": its draw stage published `city.png`
and a member answered `publish` at its review gate. The seed never writes an event by hand: each run is one the
engine ran with the scripted harness. Every later start reuses the seeded room.

The server prints a one-use link that signs in as an owner of the demo room. Open it in a browser on the same
machine and pick the name your teammates will see. The link is a credential: do not paste it into a chat, an issue or
a log.

Options of `gf surface serve`:

| Option | What it does |
| --- | --- |
| `--state-dir <dir>` | Where the room, people, sessions and runs live. Default `.glass`, or `.glass/demo` with `--demo`. One server per state directory: a second one is refused. |
| `--tree <dir>` | Load a tree. Repeat it for more. With no `--tree`, the example trees are loaded. |
| `--script <tree>/<automation>[@<answer>]=<file>` | The script the harness plays for that automation. `@<answer>` names the script played after a gate is answered with that word, for example `case/review@reject`. |
| `--port <n>` | Default 4317. |
| `--host <addr>` | Default `127.0.0.1`. Anything wider prints a warning, and listening on every address needs `--public-url`. |
| `--public-url <url>` | The address people will open. Invite links and the Host check use it. |
| `--api <url>` | Drive this deployment instead of local runs: see [Drive a deployment](#drive-a-deployment). Not with `--demo` or `--script`. |
| `--profile <name>`, `--region <region>` | With `--api`: the credential profile and region to sign with, as `gf smoke` takes them. |

Other commands:

- `gf surface invite [--role member|owner]` prints a new invite link, made as the room's earliest owner. It may run
  beside a running server on the same state directory.
- `gf surface seed [--state-dir <dir>]` seeds a demo state directory without starting a server.
- `gf surface shots [--demo] [--out <dir>]` starts the demo (its only source, so `--demo` is optional) on a temp state
  directory and a free port, and writes a screenshot of the join page, every tab and a run's page at 1440, 1024, 720
  and 390 px wide to `<dir>/<width>/<screen>.png` (default
  `.glass/shots`).
- `gf surface scan-artifacts <dir>` fails when any file under `<dir>` holds a join link or a session cookie, or is an
  archive it cannot read through. CI runs it on the end-to-end suite's failure output before uploading it.

The server queues every write to its state directory's cost ledger, so runs started or answered at the same moment
each book their cost. That queue is per process: `gf run`, `gf answer` and `gf resume` on a state directory a server
holds are a second writer that neither the queue nor the one-server lock covers, and can lose a ledger update. Stop
the server first, or use another state directory.

A room with real trees and no owner prints a first-owner link once, when the server starts. After that, owners make
invites from the Room.

## Sign in and invites

There are no passwords. An owner makes an invite in the Room (Invite member) or from the person menu. The link works
once, for 7 days, in the browser that opens it first. The person picks a display name of 1 to 40 letters, numbers or
spaces, with at least 3 letters, that nobody in the room already uses. A name the room would swap into a gate answer
of a loaded tree is refused: the whole answer (such as "Approve") or a word of one ("Request", against
`request-changes`), since that answer would reach the run as the person's handle. The session lasts 30 days in that
browser.

A used, expired or mistyped link shows a plain refusal that says what to do instead. An owner can remove a member
from the person menu. The member's open tabs sign out within 30 seconds, and every request they make after that is
refused. Their messages stay in the room. An owner cannot be removed.

A lost session (cleared cookies, another browser) cannot be recovered in place: there are no passwords. A member asks
an owner to remove their old entry from the person menu and send a new invite; with the old entry removed, the name is
free again. An owner with no other owner to ask makes an owner invite with `gf surface invite --role owner` on the
machine that runs the room and opens it there, then joins under a different name, since an owner's entry cannot be
removed.

## Room

The Room is where work starts and where gates are answered.

- **Open decisions.** Each open gate is a card: the request, who asked, `stage / gate`, the gate's prompt as the tree
  writes it, and a link to the prompt's line in `factory.yaml`. Review decision opens the form: the alternatives the
  gate's `outputs` list, a required reason of at most 500 characters, and the declared routes in order. A gate whose `outputs` lists fewer than
  two alternatives asks for a written answer instead, of at most 500 characters, as the engine then takes any
  non-empty answer. Everyone in the room can read the
  answer and the reason. When two people answer the same gate at once, one answer is recorded and the other person
  sees who answered first, and when.
- **Team conversation.** Messages, and the system messages a run posts: started, answered, completed, stopped. Type
  `/` in the composer for the room's commands; each starts the automation whose trigger names that command. The
  Decisions filter shows only gate answers.
- **Start work** lists every command with its tree and mode.
- **Run path** shows the newest run's recorded steps, each a link to its event, and its refused moves.
- **Trace a review** walks through the newest waiting run: what started it, where it paused, what the reviewer saw,
  why a move was refused, and the rule behind the pause.

A message can carry a reference to a rule, an event or a method, attached with Discuss from the Runs or Architecture
tab. A reference names the build it was made on, so a reference from an earlier build still opens and says so.

## Runs

The Runs tab lists every run of the room in one table: request, automation, requester, status, events, cost and start
time. The status tabs above it carry their counts. The filters (tree, workflow, mode, person and text) are part of the
URL, so a filtered list can be shared as a link.

A run's page has:

- **The header**: status, mode, the request, who asked, the simulated cost, the worker transcript, and Review decision
  when a gate is open.
- **The path strip**: the stages and gates the run went through, then its refused moves and the spec, tree and runtime
  commits it ran on.
- **The event timeline**, grouped by stage, 200 events at a time, with a filter.
- **The event inspector** for the selected event: what happened, its tool call and result (at most 2,000 characters,
  with the full size given), the gate prompt, and the full event envelope as recorded.

The inspector keeps two kinds of link apart:

- **Cited by the event** is exactly the event's own `spec` list: the spec sections, and any logged difference
  (`DEVIATIONS.md`), that the runtime recorded on the event. Each opens on the Architecture tab.
- **Related rule and code** is a suggestion the surface adds: a rule and a method worth reading beside the event. It
  is curated by hand (L-23), labelled "Suggested reading, not part of the event", and never mixed into what the event
  cites.

The inspector also shows the factory definition the event points to. "Recorded by the event" means the event names
the file and line. "Located by gate key" (or by the stage key, an edge, or the automation name) means the surface
found the line from what the event names. It shows the component of the runtime that emitted the event too.

A run started on an earlier revision of its tree says so. Its open gate cannot be answered from this server.

## Factory

The Factory tab shows the loaded trees as their files say, with three views for each tree:

- **Walkthrough**: the trigger and its command, the workers' instructions, then each stage in declared order with its
  gates and routes, each with a link to its line in Source. Beside it, the tree's automations by mode and its
  history (subject, date and PR number; no git author names).
- **Blueprint**: the blueprint drawn as a graph. Choose a run to see the path it took. The Architecture tab's §5.3
  node links here, and this view links back to §5.3.
- **Source**: every file of the tree but hidden ones (a name that starts with `.`, such as `.env`), with numbered
  lines and, in the gutter, the spec field of each key. Markdown is drawn from its syntax tree; links, images and raw
  HTML in it are shown as plain text.

A tree that fails its checks is listed with its findings, and its commands are refused.

## Architecture

The Architecture tab sets the spec beside this runtime. It has three views.

- **Spec & app.** The spec map on the left and the application map on the right, both drawn from the committed graphs
  (`architecture/spec.graph.json` and `architecture/runtime.graph.json`). Select an item on either side to see its
  evidence: the rule, the module that carries it, the tests, and any logged difference. Full outline shows the same
  items as an expandable tree. Class detail shows a module's declarations and call sites. While a run is going, the
  component behind each new event lights up for 1.5 seconds.
- **Follow a review**, at the top of Spec & app, is the guided review. Five steps follow a gate review through the
  code: Match request, Enter stage, Show prompt, Pause for review, Choose route. Pick an example run and each step
  names the event of that run where it happened, or says the run did not record that step. The steps are curated
  (L-23) and checked against the graphs by a test. The page labels them "Curated walk-through".
- **Conformance.** The scorecard of every statement in `conformance/statements.yaml` with its status, and the
  deviation log from `DEVIATIONS.md`.
- **Versions.** Read from local git, never the GitHub API: the spec pins this repository has adopted, each compared
  with the one before; what the latest runtime graph commit changed; recent application commits and local changes;
  the loaded trees' commits; and any vendored spec file that differs from the pin.

## Local mode labels

Everything a scripted run produces is labelled, because a script, not a model, chose it.

- The bar under the tabs says "Local factory / Scripted workers · simulated costs · not spec semantics".
- "not spec semantics" marks scripted output: an event, a timeline row, a message or a drawing. Where every item of a
  list is scripted, it is said once, above the list. Where scripted and other items are mixed, each scripted item
  carries it.
- Costs are the harness's simulated costs, marked "simulated" on a run's page.
- A mode badge shows the automation's mode (`supervised`, `twilight` or `dark`, from its display name), or "no mode".
  A dark run says "This run is dark: no gate on its route can open." on every view of it.

## When files change

The server reads the trees, graphs, spec pin, scripts and source files once, when it starts. It does not reload them.

- While a page is open, the server checks the watched files and the git HEAD every 10 seconds. When they change, every
  page shows "The files behind this room changed. Restart the surface to load them." After a `git pull`, restart the
  server.
- A run keeps the tree commit it started on. After the tree changes, its open gate cannot be answered. The answer is
  refused with "This factory changed after the run started. Restore that revision to answer.", and the run keeps
  waiting.
- The room, people and runs are in the state directory, so a restart keeps them. A gate that was waiting is still
  waiting after a restart, and can be answered.

## The example trees

Both trees are in `examples/trees`, and their scripts are in `examples/scripts`.

| Tree | Command | What it does | Scripts |
| --- | --- | --- | --- |
| `gate-demo` (named `case`) | `/review` | Stage `draft` opens the `approval` gate with `approve or reject`. Approve goes on to `ship`, then ends. Reject ends without shipping. | `gate-approve.yaml`, and `gate-reject.yaml` after a reject answer. The seed also uses `demo-stop.yaml`, whose every move is refused, for its stopped run. |
| `city-demo` | `/city <place>` | A local stand-in for the trees repo's `pocket-city` (ruling PF-2), on the light runner only: no kit, no network. The same stages (`find`, `map`, `draw`, `inspect`, `review`), edges and gate: `review` opens `approve` with `publish / redraw / reject`. Publish and reject end the run; redraw goes back to `draw`. `draw` publishes the run file `city.png`. | `pocket-city/city.yaml`, and `city@publish.yaml` or `city@redraw.yaml` after those answers; `city.yaml` also ends the run on reject. One redraw is scripted. |

The stand-in's picture is `examples/scripts/pocket-city/fixtures/city.png`: the same fixed picture on every run,
whatever place was asked for, with a banner that says it is a scripted stand-in and not a kit render. A script's
`file` step publishes it (D-31) to `<state-dir>/runs/<run>/files/city.png`, where the room's
`/api/runs/<run>/files/city.png` reads it. `tools/surface/stand-in-png.ts` draws it in plain Node; run
`npx tsx tools/surface/stand-in-png.ts` to write it again, and a test checks the committed file against it.

Two tests keep the stand-in in step with the trees repo (`tools/surface/pocket-city-drift.test.ts`): the stand-in's
stage names, edges (with their `when` text), gate names and outputs must equal `pocket-city`'s, and `find.mjs`'s copy
of the address detector must agree with the room's `looksLikeAddress` on one shared case list. They look for the trees
repo at `./trees`, then `../glass-factory-trees`, and skip with a message when it is not there, so `npm test` passes
without it. With `GF_TREES_DIR` set (a path, relative to this repo or absolute) they look only there and fail when the
tree is missing. CI sets it in its "tests against trees" step, after it checks the trees repo out at `./trees`; that
step also runs the minimal tree end to end (`tools/run/commands.test.ts`).

## Privacy

A member's display name never reaches a run. Runs see a handle: `member-` and six lowercase letters or digits. The
text after a command and the excerpt of recent room messages (at most the 20 newest and 4,000 characters) have every
member's full name replaced by their handle before the run receives them, and so do a gate's answer and its reason.
The surface turns handles back into names when it shows them. Gate answers record the handle as the approver. The
full event envelope in the inspector shows the handles as recorded.

A first name typed alone is not replaced (L-22). If a member's name is a gate answer anyway (they joined before the
tree offered it), an answer that starts with it and so names none of the gate's alternatives is refused with a
message that says so: rename the gate's outputs in the tree, or choose a different answer. Any other refusal, such as
a changed tree, keeps its own message.

The room text, the trees' files and the events are shown as text, never as HTML. The server answers only requests
whose Host is the address it was started for, and it serves only files from the lists it read at start.

## Drive a deployment

```
npm run gf -- surface serve --api https://<api id>.execute-api.<region>.amazonaws.com --tree ../glass-factory-trees/pocket-city [--profile <name>] [--region <region>]
```

With `--api`, the room shows and drives that deployment's runs. The server still runs on your machine (L-21), and every
request it makes to the deployment is signed with your own credentials, from the default chain or `--profile`, as
`gf smoke` signs them. The region comes from `--region`, else from the API's address, else from `AWS_REGION`.

- **Commands** are the chat-command automations of the trees you load with `--tree`. Load the trees the deployment
  has published. With no `--tree`, the room offers no commands; the example trees are not loaded.
- **A command** starts a run with `POST /runs`, with every name in it replaced by a handle. Its idempotency key comes
  from the room message, so a retry never starts a second run.
- **A gate answer** goes to the deployment with the member's handle. The deployment records your credentials'
  principal as the approver, named `<handle> via <principal>` (P5-5). The room shows only the handle, or `operator`
  for an answer given outside the room; the principal's ARN never reaches a browser (T6-5). Every event and run
  state the server reads, in any mode, has each approver reduced so, and every ARN in it cut to `arn:…:<resource
  type>`, before any page, inspector or live update sees it.
- **Runs** are read from the deployment: the list every 30 seconds, and every 2 seconds each run that has not ended.
  The Runs list never waits for a run's first read: a run not yet read shows what the list says of it, is read in
  the background, a few at a time, and its row updates when the read lands. Nothing of them is written to the state
  directory. The room, the people and the sessions still live there, so use
  a state directory of its own for each deployment.
- **A run's files** (a picture, a page) are read through the deployment for members only. A page is only ever a
  download, in a sandbox.
- **When the deployment cannot be reached** (no answer, or a 5xx, two reads in a row), the room says `Can't reach the
  deployment. Retrying.` once, keeps every run as it last saw it, and says so again when the deployment answers. A run
  is never shown as ended because a read failed. While it waits, it reads less often: 4, 8, 16, then every 30 seconds.
- **When the deployment refuses the credentials** (a 401 or 403, for example once they expire), the room says `The
  deployment refused this machine's credentials. Refresh them, then the room retries.` Refresh them (for example
  `aws sso login --profile <name>`); the room picks them up at its next read.
- **The cost meter** shows this machine's ledger, not the deployment's.

`--api` cannot be used with `--demo` or `--script`. No credential or header is ever printed or logged.

## What plan 5 adds

Plan 5 drives a deployment from the room (`--api`, above), so a deployment's supervised gates can be answered from
the surface, with model runs in place of scripts. Hosting the surface itself on AWS, behind a WebSocket API, waits for
a later plan (L-21).
