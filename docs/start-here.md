# Start here: Glass Factory on your work AWS sandbox

This page gives the order to do things in, how long each part takes, and what you and two colleagues can do once the
factory is up. The detailed steps are in [migration-prompt.md](migration-prompt.md). Paste its parts into Claude Code
on the work machine.

## What the machine needs

- Node 22 or newer, git, and `gh` logged in to your work GitHub. On Windows, use Git Bash.
- AWS CLI v2 with a profile for the sandbox account, logged in.
- Docker running, with `buildx` able to build `linux/arm64` (Docker Desktop does this out of the box). Podman is
  untested.
- Access to the npm registry. The CDK CLI is fetched with `npx`.

## The order

| Step | What | Time | Where you stop and act |
|---|---|---|---|
| 1 | Part 1 of the migration prompt: move both repos into your work organisation, then check they build, test and run locally | 30 to 45 min | Write `.forbidden-names`; answer the four questions; run the local room check in your own terminal |
| 2 | Part 2: deploy to the sandbox account, one smoke run with a real Claude worker on Bedrock, then the sandbox checks | 60 to 90 min, mostly the first deploy and its image builds | Confirm the account; approve the CDK bootstrap; approve the IAM changes; type each secret yourself |
| 3 | Bring part 2's report block back to the build session | 5 min | Paste it |
| 4 | Part 3: bring the repos up to date with plan 5, redeploy with the `pocket-city` tree, start the room against the deployment, then sandbox checks PC-1 to PC-8 | 90 to 150 min, mostly the redeploy (the kit image installs Chromium under arm64 emulation) | Merge the two update pull requests; type three test secrets; approve the IAM changes; start the room and open its link; run Pocket City in the room |
| 5 | Bring part 3's report block back to the build session | 5 min | Paste it |

Run part 2 only after part 1 has finished cleanly, and part 3 only after part 2. If plan 5 was merged before you ran
part 1, part 1 already imports it, and part 3 skips its update step.

## What works once part 2 is done

- **Real runs on AWS.** `gf smoke` starts the `minimal` tree's `ask` automation through the deployed API. A foreman and
  its workers run as Claude Code sessions on AgentCore Runtime, calling Bedrock through your account's inference
  profiles. You see every event: steps, tool calls, cost and the final answer.

  ```
  npm run --silent gf -- smoke --api "$API" --tree minimal --text "Write a haiku about the harbour"
  ```

- **Colleagues on the deployment.** Anyone with an IAM principal in the sandbox account that may call the runs API can
  start runs and answer gates the same way, from their own clone, with `--profile <their profile>`. Their gate answers
  are recorded under their IAM principal (D-29).
- **The room (Room, Runs, Factory, Architecture).** It runs on your machine with `gf surface serve`. After part 2 it
  shows local scripted runs only; part 3 points it at the deployment (below).

## What part 3 adds

- **The room against the deployment.** `npm run gf -- surface serve --api <ApiUrl> [--profile <name>] [--region <region>] --tree <trees>/pocket-city`
  (the same flags as `gf smoke`) starts the room on your machine and drives the deployment's runs through its signed
  API, with your credentials (L-21: the room itself still runs on your machine). A colleague types a command, and
  everyone sees the real run: its steps, tool calls, cost and pictures. Part 3 writes the exact command to a file
  for you. To show it to colleagues:
  - share your screen; or
  - start it with `--host` on a network you trust, and give each person their own one-use invite (Invite member in
    the Room, or `gf surface invite`), privately. It serves plain HTTP, so only on a trusted network. Never paste a
    join link into a chat.
- **Pocket City.** `/city <place>` in the room finds the place, maps it from OpenStreetMap, draws it with the Pocket
  City kit, and has a second worker check the picture. A person answers the review gate with `publish`, `redraw` or
  `reject`, and the picture shows in the room. Addresses and single homes are refused before anything is stored.
  The kit is free for non-commercial use only (PolyForm Noncommercial): you cleared it for the sandbox as a stand-in,
  to be swapped soon. See [pocket-city.md](pocket-city.md).
- **Model-only credentials for sessions.** A session's own tools now hold credentials that can only call models, not
  the runner's role: L-20 is resolved in code, pending sandbox check PC-3, which part 3 runs before any Pocket City
  run. Until PC-3 passes, a deployment should take only your own and your colleagues' input, and Pocket City (which
  reads the map services' answers) waits.

## If something fails

Stop, and bring the exact error and the step number back to the build session. The guide never asks you to paste a
secret, a join link or a token anywhere; keep them out of the chat.
