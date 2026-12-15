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

Run part 2 only after part 1 has finished cleanly.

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
- **The room (Room, Runs, Factory, Architecture).** It runs on your machine with `gf surface serve`. It still shows
  local scripted runs only, not the deployment's runs (limit L-21). To show it to colleagues:
  - share your screen; or
  - start it with `--host` on a network you trust, and send each person a one-use invite (`gf surface invite`). It
    serves plain HTTP, so only do this on a trusted network.

## Coming with plan 5 (building now, branch `plan-5-pocket-city`)

- `gf surface serve --deployment <file>`: the room starts and follows the deployment's runs. A colleague types a
  command, and everyone sees the real run.
- The `pocket-city` tree: `/city <place>` maps and draws the place, and a second worker checks the picture. A person
  approves at a gate, and the picture shows in the room.
- Model-only credentials for sessions, which closes L-20. Until then a deployment should take only your own and your
  colleagues' input. The `minimal` tree allows no outbound network, so that holds today.

When plan 5 merges, part 3 of the migration prompt covers it.

## If something fails

Stop, and bring the exact error and the step number back to the build session. The guide never asks you to paste a
secret, a join link or a token anywhere; keep them out of the chat.
