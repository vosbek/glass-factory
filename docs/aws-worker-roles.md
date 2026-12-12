# Worker roles (`cloudProviders.aws.roleArn`)

A tree that declares `cloudProviders.aws.roleArn` gives each of its worker sessions that role's credentials (S-046).
The deployment's overview is [Glass Factory on AWS](aws.md).

## What the runtime does

- When a session opens on its runner, the runner calls `sts:AssumeRole` on the role, as its own execution role. The
  role session is named `gf-<session id>` and lasts one hour, the most a chained role session can (the runner's role
  is itself an assumed role). It is tagged `gf-tree`, `gf-run` and `gf-worker`.
- The credentials go to the session's own credentials file as the profile `gf-worker`, with mode 0600 (D-27). A tool
  acts as the role with `--profile gf-worker`; Claude Code's own Bedrock calls keep the runner's role. The values are
  never in the environment or a log. A tool that prints them has them redacted, unless the tool fails (L-17), and
  what the model repeats of them does not leave the runner: a runtime call holding one is refused (`secret.in-output`), and turn text is redacted.
- Before each step, and when a paused session goes on, credentials that expire within 15 minutes are renewed and the
  file is replaced whole.
- A refusal fails the step with `role.assume-denied`, naming the role and the worker. Throttling and network errors
  are retried 3 times, then fail the step with `role.assume-failed`.
- A `roleArn` that is not an IAM role ARN (an unresolved `${NAME}` placeholder too) is refused at `gf infra-plan` and
  at run start (`cloudProviders.aws-role-arn`), and so is a tree whose name the `gf-tree` tag would alter (over 256
  characters, or a character STS refuses: `cloudProviders.aws-tree-name`), so no two trees share a tag value.
  `cloudProviders.gcp` is refused there as well (L-3).

## What the runner roles may do

A runner may assume a role in any account that carries the tag `glass-factory:worker-role=true`, and no other. It may
tag the session only with its own tree (`aws:RequestTag/gf-tree` is the runner's tree) and only with the keys
`gf-tree`, `gf-run` and `gf-worker` (`aws:TagKeys`). A runner serves one tree, so no other tree's runner can present a
role with `gf-tree` set to your tree.

## Making a role usable

1. Tag the role `glass-factory:worker-role` = `true`.
2. Give it a trust policy that lets the deployment's runner roles assume it and tag the session, and only as the tree
   that names it. The runner roles are named by CloudFormation after the agents stack and their logical ids, so they
   start with `<prefix>-agents-Runner`. Name the account in `Principal`, match the role names with `aws:PrincipalArn`,
   and require the tree with `aws:RequestTag/gf-tree`. With the example account `111122223333`, the prefix `gf` and the
   tree `acme-tree`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "AWS": "arn:aws:iam::111122223333:root" },
       "Action": ["sts:AssumeRole", "sts:TagSession"],
       "Condition": {
         "ArnLike": { "aws:PrincipalArn": "arn:aws:iam::111122223333:role/gf-agents-Runner*" },
         "StringEquals": { "aws:RequestTag/gf-tree": "acme-tree" }
       }
     }]
   }
   ```

   For a role in another account, the `Principal` and the pattern name the deployment's account, not the role's.
3. Give the role the permissions the tree's workers need, and no more. Any worker of the tree can use it: a worker's
   tool can also assume it by hand with the runner's role (D-27). Under a deny-all network policy the runner reaches
   only the platform's endpoints (STS among them), so a tool reaches a service as the role only if the policy allows
   that service's host.
