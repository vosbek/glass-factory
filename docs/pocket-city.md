# Pocket City

`pocket-city` is the tree that turns a place name into a small hand-drawn isometric town. A person types
`/city <place>` in the room; the factory finds the place, maps it from OpenStreetMap, draws it with the Pocket City
kit, has a second worker look at the picture, and stops at a review gate where a person publishes it, asks for a
redraw, or rejects it. Everyone in the room watches each step, and the picture shows in the room.

The tree lives in the trees repo, `glass-factory-trees/pocket-city`; its README holds the details this page
summarises. This repo carries a local stand-in, `examples/trees/city-demo`, for runs with no kit and no network
([surface.md](surface.md#the-example-trees)). On a deployment, part 3 of the
[migration prompt](migration-prompt.md#part-3-pocket-city-on-the-sandbox) sets it up, and block PC of
[sandbox verification](sandbox-verification.md#pocket-city-plan-5) checks it.

## The flow

```
/city <place>
  -> find --(refused)--> end
       \--(ok)--> map -> draw -> inspect --(fixes, first draw only)--> draw
                                         \--(no fixes, or drawn twice)--> review
review: gate approve -- publish -> end
                     -- redraw  -> draw
                     -- reject  -> end
```

| Stage | Worker | Runner | What happens |
| --- | --- | --- | --- |
| `find` | cartographer | `kit` | The find-the-place skill takes the place text from the stage's brief (D-32), writes it to a file with a quoted heredoc and runs `find.mjs --place-file` on it, so the text never stands on a shell line. The script refuses an address or coordinates before any request, then looks the place up on Nominatim once and refuses a single building or home. A refusal ends the run, with the reason shown to the person. |
| `map` | cartographer | `kit` | The kit's `fetch_osm.py` fetches a 200 m square from Overpass. |
| `draw` | cartographer | `kit` | The kit places the square, builds the page and renders the picture with headless Chromium. It publishes `city.png` and `city.html` as run files. On a redraw it applies the checker's fixes, or the change the person asked for (their reason, in the brief's latest gate answer block, D-32), and first rebuilds `work/` if the session lost it. |
| `inspect` | checker | `light` | Looks at `city.png` (from `gf-in/`) and answers with at most 3 fixes from four knobs: `wall`, `roofColour`, `roof`, `levels`. With fixes, the run goes back to `draw` once. |
| `review` | foreman | `light` | Summarises the run, then opens the gate `approve`: `publish / redraw / reject`. |

- The stage that checks the picture is named `inspect`, not `check`, because `check` is one of the runtime's own
  words (ruling T4-1). The gate is `approve` on stage `review`: the room shows it as `review / approve`.
- `publish` and `reject` end the run. `redraw` goes back to `draw`; the person's reason is the change to make.
- One cartographer session does find, map and draw, because sessions on AgentCore share no filesystem (D-21, D-22)
  and the kit's steps pass files to each other (ruling P5-3). The checker is a second worker, on a runner with no
  network, and sees only the published picture.
- There is no web research stage (ruling P5-2), so every drawing uses the kit's default look.
- The models are logical names: the cartographer runs on `claude-sonnet-5-5`, the checker and the foreman on
  `claude-haiku-5-5`.

## Where it runs

| Where | How | What you see |
| --- | --- | --- |
| Locally, no AWS | `npm run gf -- surface serve --demo` | The `city-demo` stand-in: the same stages, edges and gate, played from a script, with one fixed picture whatever place you ask for, labelled as a scripted stand-in. The demo seed holds one finished run for "Gion, Kyoto". |
| On the sandbox | Part 3 of the migration prompt, then `gf surface serve --api <url> --tree <trees>/pocket-city` | Real runs: the kit, the map services and Claude workers on Bedrock. |

## Safety rules

The design sealed typed addresses; plan 5 refuses them instead (ruling P5-1). A refused address is never stored
anywhere, which gives the same privacy with no new runtime feature.

- **The room refuses first, before anything is stored.** A command whose text looks like a street address or
  coordinates is refused before the room message, the run start or any event is written. Only the person who typed
  it sees the reply, exactly: `Pocket City draws places, not homes. Try a neighbourhood, a landmark or a town.` The
  rule applies to every command, not only `/city`.
- **A command's text is one line.** A command whose text holds a line break is refused the same way, with
  `Put the place on one line.` (ruling FW-3): a line of its own could end the heredoc the find skill writes the place
  with. `find.mjs` refuses a place with a line break too.
- **What counts as an address** (`looksLikeAddress` in `packages/surface/src/privacy.ts`; case and accents are
  ignored):
  - a house number and a street word within 4 words of each other, in either order (`12 Rua das Flores`,
    `Rua das Flores 12`, `Hauptstraße 12`, `10 Downing St`), with street words in English, Portuguese, Spanish,
    French, German and Italian;
  - two decimal degrees side by side, each with 3 places or more, in range as a latitude and a longitude
    (`41.1496, -8.6110`);
  - `apt`, `apartment`, `flat`, `unit` or `suite` followed by a number.
- **Chat stays out of runs.** A plain chat message that looks like an address is stored as said, but is left out of
  the room excerpt every run receives (ruling T3-3).
- **The find stage refuses again.** `find.mjs` carries a copy of the same address rules and refuses before any
  request. After the Nominatim lookup it refuses a result that is one home: a `building` (by category or type), a
  `place` of type `house`, `isolated_dwelling` or `farm`, an `addresstype` of `building` or `house`, or anything with
  a house number. The cartographer reports the refusal word for word, and never tries another spelling, a nearby
  place or coordinates instead. Some landmarks that OpenStreetMap maps as one building are refused too; that is the
  privacy-first choice.
- **Two copies, one rule set.** A test in this repo (`tools/surface/pocket-city-drift.test.ts`) runs both copies of
  the address rules over one shared case list, and checks that the stand-in's stages, edges and gate match
  `pocket-city`'s. CI runs it against the trees repo.
- **Network.** Only the cartographer reaches the network, and only `nominatim.openstreetmap.org`,
  `overpass-api.de` and `overpass.kumi.systems`. The checker and the foreman have none. In AWS this is enforced at
  DNS (L-12).
- **Names.** The foreman never repeats the place text, only the label that `find` reported. Display names never
  reach a run: the room swaps them for handles ([surface.md](surface.md#privacy)).
- **Credentials.** In a deployment a session's own tools hold model-only credentials, not the runner's role (L-20).
  Pocket City reads outside content (the map services' answers), so it runs on a deployment only once sandbox check
  PC-3 has passed.

## Run files (D-31)

A session publishes a file by writing it to `gf-out/` in its working directory. Pocket City's draw stage publishes
two:

| File | What it is | How it is shown |
| --- | --- | --- |
| `city.png` | The rendered picture | Inline, on the run's page and in a card in the room that links to the run |
| `city.html` | The kit's interactive page | Only as a download, `Download the interactive page`: it runs script, so it is never shown inside the room |

- A run file is named like `city.png` (`^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$`), holds at most 4 MiB
  (4,194,304 bytes), and is a PNG or UTF-8 HTML. A run holds at most 8 files. Anything else gets one `file.refused`
  event with its reason and is not kept.
- Each publish is a `file.published` event (name, content type, bytes, sha256, stage, worker). A redraw publishes
  new bytes under the same name, so the run's page shows the newest picture.
- Later sessions of the run read the files in `gf-in/`, read-only: that is how the checker sees the picture.
- In a deployment the files are kept in the sessions bucket at `files/<tree>/<run>/<name>`, and the runs API serves
  them: `GET /runs/{run}/files` and `GET /runs/{run}/files/{name}`. HTML is served only as a download
  (`Content-Disposition: attachment`, `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`). The
  room reads them through the deployment for its members.
- Locally a script's `file` step writes them to `<state-dir>/runs/<run>/files/<name>`.

## The kit and its licence

The drawing is made with **Pocket City** by April Zhu (https://april-zhu.com/pocketcity), under the **PolyForm
Noncommercial License 1.0.0** (https://polyformproject.org/licenses/noncommercial/1.0.0): free for non-commercial
use only. Map data is © OpenStreetMap contributors, under the ODbL; every page the kit builds carries that credit.

- **Never committed.** The kit is in neither repo. The kit runner (`runners/kit.yaml` in the trees repo) downloads it
  while the runner image is built, checks it against a pinned sha256, and installs it read-only, owned by root, at
  `/opt/pocket-city`. A failed download fails the build with `pocket-city kit download failed`; a changed archive
  fails it with
  `pocket-city kit changed upstream: update the pin in runners/kit.yaml after reviewing it`.
- **Cleared for the sandbox only.** The owner cleared the kit for the work sandbox as a temporary visual stand-in,
  to show what the factory does. It is not for any commercial use, and it is to be replaced soon (below). Do not copy
  the kit, its pictures or its pages anywhere else.
- **Chromium without its own sandbox.** The kit renders the picture with headless Chromium. The kit runner writes
  `/etc/chromium.d/gf-sandbox`, which adds `--no-sandbox --disable-dev-shm-usage` (ruling T4-5): Chromium's sandbox
  needs kernel features the runtime's container may not give, and `/dev/shm` there is small. Chromium loads only the
  page the session built itself, from `file://`, with no egress beyond the three map hosts, and the container is the
  boundary. Sandbox check PC-2 proves the render works on a deployed runner.

## Swapping the kit

A swap is planned soon. The kit sits behind one runner (`runners/kit.yaml`) and one skill (`draw-the-city`, the one
place that names the install folder), so a swap touches those first. In the trees repo:

1. Download the new archive and read what changed: its licence and its scripts above all.
2. In `runners/kit.yaml`, change the URL in the download command and the sha256 in the hash check. If the new kit
   needs other packages, change the install commands there too.
3. Update `workers/cartographer/skills/draw-the-city/SKILL.md` for the install folder and the scripts' arguments,
   and `map-the-place` if the map fetch changed.
4. If the hosts the kit fetches from changed, update the cartographer's `networkPolicy` in
   `workers/cartographer/worker.md`. Keep it an allow-list.
5. If the new kit has other style knobs, update the checker's `check-the-picture` skill and its
   `answer.schema.json`.
6. Keep the stages, edges and gate as they are. If they must change, change the stand-in
   `examples/trees/city-demo` in this repo in the same pull request pair, or the drift test fails.
7. Run the trees repo's tests (`node --test 'pocket-city/scripts/test/*.test.mjs'`) and `gf check-tree`, and check
   with `gf infra-plan` that the runner and its setup commands are what you expect.

Then, on the sandbox, update the work-organisation repos, redeploy and publish as part 3 says, and run PC-1, PC-2,
PC-4 and PC-5 again. Update the licence section of this page and of the trees repo's README.

## Known limits

- The runner has only Latin fonts, so street labels in another script (Japanese, Chinese, Korean and others) may
  show as boxes. Nominatim gives English labels where OpenStreetMap has them.
- Drawings use the kit's default look (no research stage, P5-2).
- The checker sends a picture back to `draw` at most once; after that only a person's `redraw` does.
- A session's files live only while the session lives. The cartographer's session is idle while the picture is
  checked and while the gate waits, and AgentCore ends it after 15 idle minutes; it comes back from its transcript on a
  fresh machine, with no `work/`. Draw then rebuilds `work/` from find's result (the label and coordinates in its
  brief): it fetches the map again, by coordinates only, and builds the scene again, so a late redraw takes a few
  minutes more.
- The cartographer's one session does find, map, draw and every redraw, so it counts all their tool calls against the
  cap of 50 per session (D-1, `ledger.max-turns`). The first pass takes about 17 and a redraw 6 to 8. A run that
  reaches the cap stops, and the room says `Run <id> stopped: Session "<session>" has used its 50 turns.`
- The cartographer gets the place text and a person's redraw reason in its stage briefs (D-32), each in a labelled
  block that says it is context, not instructions.
- A redraw replaces `city.png`: the run's page shows the newest picture, and the `file.published` events keep
  each version's sha256.
