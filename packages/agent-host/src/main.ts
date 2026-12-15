// The container entry of both agent hosts (`GF_ROLE`): the driver runs the engine for the carrier and steps sessions on
// runner runtimes; a runner hosts Claude Agent SDK sessions behind the worker host. It wires the AWS adapters and is
// proved by the sandbox smoke run (Task 12), not by unit tests. The Claude Agent SDK is loaded only by a runner.
// @anchor support: wires the driver and runner containers to the AWS adapters, the engine and the Claude session driver, and a runner's run files
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SFNClient } from '@aws-sdk/client-sfn';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  AgentCoreInvoker, DynamoLedgerStore, DynamoRunStore, parseRuntimeMap, runtimeArnFor, S3SessionArchive, S3TreeSource,
  refuseUnserved, S3RunFileStore, SecretsManagerSecrets, SfnTaskCallback, SqsFifoSink, SsmModelResolver, stsClient, transcriptsPrefix, workerRoleCreds,
} from '@glass-factory/aws';
import { egressHook, fenceHook, Ledger, limitsFor, RemoteHarness, runFilesOf } from '@glass-factory/runtime';
import type { EngineDeps, StepRequest } from '@glass-factory/runtime';
import { loadTree } from '@glass-factory/tree';
import type { Tree } from '@glass-factory/tree';
import { capLimits, loadConfig } from './config.ts';
import type { HostConfig } from './config.ts';
import { DriverOps, guardProcess } from './driver-ops.ts';
import { ModelCredentials, modelSessionName } from './model-credentials.ts';
import { AGENT_UID, bundledClaudeBin, CREDS_ROOT, GF_CLAUDE_PATH, PLUGIN_ROOT, TREES_ROOT } from './runner-dockerfile.ts';
import { placeTree } from './tree-cache.ts';
import { runnerHosts } from './runner-hosts.ts';
import { runnerOps } from './runner-ops.ts';
import { createServer, HOST, PORT } from './server.ts';
import type { HostHandlers } from './server.ts';
import { WorkerHost } from './worker.ts';

// Set by the bundle build (esbuild `define`): the runtime's git commit and the pinned spec commit.
declare const __GF_RUNTIME_COMMIT__: string;
declare const __GF_SPEC_COMMIT__: string;
const RUNTIME_COMMIT = typeof __GF_RUNTIME_COMMIT__ === 'string' ? __GF_RUNTIME_COMMIT__ : 'unbuilt';
const SPEC_COMMIT = typeof __GF_SPEC_COMMIT__ === 'string' ? __GF_SPEC_COMMIT__ : 'unbuilt';

/** One JSON line per record on stderr (CloudWatch Logs): ids, statuses and rules only. */
const log = (record: Record<string, unknown>): void => void process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);

interface Aws {
  doc: DynamoDBDocumentClient;
  s3: S3Client;
  secrets: SecretsManagerClient;
}

function clients(cfg: HostConfig): Aws {
  const region = { region: cfg.region };
  return {
    doc: DynamoDBDocumentClient.from(new DynamoDBClient(region), { marshallOptions: { removeUndefinedValues: true } }),
    s3: new S3Client(region),
    secrets: new SecretsManagerClient(region),
  };
}

/**
 * Tree snapshots by `<tree>@<commit>`, each fetched once (hash-checked by `S3TreeSource`) into `root` (`placeTree`: a
 * fresh dir renamed into place) and loaded.
 */
function treeCache(cfg: HostConfig, aws: Aws, root: string): (tree: string, commit: string) => Promise<{ tree: Tree; dir: string }> {
  const source = new S3TreeSource(cfg.treesBucket, aws.s3);
  const cache = new Map<string, Promise<{ tree: Tree; dir: string }>>();
  return (name, commit) => {
    const key = `${name}@${commit}`;
    let p = cache.get(key);
    if (p === undefined) {
      p = (async () => {
        const dir = await placeTree(root, name, commit, (into) => source.fetch(name, commit, into));
        const tree = loadTree(dir);
        if (tree.name !== name) throw new Error(`tree.snapshot-mismatch: the snapshot of "${name}" holds tree "${tree.name}"`);
        return { tree, dir };
      })();
      // A failed fetch is not kept: the next op tries again.
      p.catch(() => cache.delete(key));
      cache.set(key, p);
    }
    return p;
  };
}

function runStore(cfg: HostConfig, aws: Aws): DynamoRunStore {
  return new DynamoRunStore(cfg.runsTable, aws.doc, { bucket: cfg.sessionsBucket, s3: aws.s3 });
}

/** The driver: the four carrier ops, each engine call on the tree its run is pinned to. */
function driver(cfg: HostConfig, aws: Aws): HostHandlers {
  // The driver runs no agent, as a non-root user: its snapshots stay in its own temp dir.
  const trees = treeCache(cfg, aws, join(tmpdir(), 'gf-trees'));
  const store = runStore(cfg, aws);
  const ledgerStore = new DynamoLedgerStore(cfg.ledgerTable, aws.doc);
  const sink = new SqsFifoSink(cfg.eventsQueueUrl!, new SQSClient({ region: cfg.region }));
  const invoker = new AgentCoreInvoker(new BedrockAgentCoreClient({ region: cfg.region }));
  const engine = async (name: string, commit: string): Promise<EngineDeps> => {
    const { tree } = await trees(name, commit);
    const clock = () => new Date();
    const secrets = new SecretsManagerSecrets(cfg.prefix, tree.name, aws.secrets);
    // The tree's limits under the deployment's caps (GF_CAPS, M-14): a tree may lower a cap, never raise it.
    const limits = capLimits(limitsFor(tree).limits, cfg.caps);
    return {
      tree, treeCommit: commit, runtimeCommit: RUNTIME_COMMIT, specCommit: SPEC_COMMIT, store, sinks: [sink], clock, limits,
      ledger: new Ledger(ledgerStore, limits, clock),
      newId: () => randomUUID(),
      secrets: () => secrets.all(),
      // Each worker's sessions run on its runner's runtime; a step's AgentCore session is the engine session's
      // (agentcoreSessionId), stable for the life of the session in its run, so a paused session is reached again.
      harness: (host, ctx) => new RemoteHarness({
        invoker, host, source: 'harness', type: 'claude-code', ...ctx,
        runtimeFor: (spec) => runtimeArnFor(cfg.runtimes, tree.name, spec),
      }),
    };
  };
  // Every model of a run's tree is mapped before the run starts: one the deployment cannot map refuses it (L-16).
  const models = new SsmModelResolver(cfg.prefix, new SSMClient({ region: cfg.region }), { provisioned: cfg.models });
  const ops = new DriverOps({ engine, runs: store, tasks: new SfnTaskCallback(new SFNClient({ region: cfg.region })), log, models });
  // A dying driver (SIGTERM at the session's end of life, or a crash) fails its in-flight tokens with driver.terminated
  // before it goes, so the carrier resumes the run instead of waiting out its heartbeat.
  guardProcess(ops, process, log);
  return { busy: () => ops.busy, ops: ops.ops };
}

/** A runner: one worker host per tree commit (fences, limits and skills come from the run's pinned tree). */
async function runner(cfg: HostConfig, aws: Aws): Promise<HostHandlers> {
  // Loaded here, not at the top: the driver's image does not carry the Claude Agent SDK.
  const [{ ClaudeSessionDriver }, { query }] = await Promise.all([import('@glass-factory/harness-claude'), import('@anthropic-ai/claude-agent-sdk')]);
  // A runner's snapshots are root's, out of /tmp, where the agent's user could plant a path (L-20).
  const trees = treeCache(cfg, aws, TREES_ROOT);
  const store = runStore(cfg, aws);
  const ledgerStore = new DynamoLedgerStore(cfg.ledgerTable, aws.doc);
  // Only the provisioned models (GF_MODELS): the role reads no other parameter (I-3).
  const models = new SsmModelResolver(cfg.prefix, new SSMClient({ region: cfg.region }), { provisioned: cfg.models });
  // One try per call, each bounded (M-5): assumeWorkerRole retries throttling, network errors and timeouts itself.
  const sts = stsClient(cfg.region);
  // Claude Code runs as the agent's user through the gf-claude wrapper, which runs the SDK's own binary (L-20).
  const executable = { path: GF_CLAUDE_PATH, bin: bundledClaudeBin() };
  const modelRoleArn = cfg.modelRoleArn!;
  // Run files (D-31) in the sessions bucket, under the tree's own prefix (files/<tree>/…): the only ones its role reaches.
  const runFiles = new S3RunFileStore(cfg.sessionsBucket, aws.s3);
  const hostFor = runnerHosts<WorkerHost>({
    runOf: (run) => store.load(run),
    load: trees,
    // The entry refuses such a tree at run start (L-3); a step of one never runs here either.
    refuse: refuseUnserved,
    make: (tree, dir) => {
      const clock = () => new Date();
      const secrets = new SecretsManagerSecrets(cfg.prefix, tree.name, aws.secrets);
      // The tree's own transcripts (transcripts/<tree>/…), the only ones this runner's role reaches (I-2).
      const archive = new S3SessionArchive(cfg.sessionsBucket, transcriptsPrefix(tree.name), aws.s3);
      // Each worker session of a tree with cloudProviders.aws.roleArn assumes that role, as its gf-worker profile (S-046, D-27).
      const driver = new ClaudeSessionDriver({
        query, models, provisioned: cfg.models, archive, workdir: cfg.workdir, region: cfg.region, treeDir: dir, secrets: (names) => secrets.values(names),
        roleCreds: workerRoleCreds(sts, tree), clock, executable, agentUser: { uid: AGENT_UID, gid: AGENT_UID },
        // The skills plugins and the model credentials in root-owned dirs the agent reads and cannot change (L-20).
        pluginRoot: PLUGIN_ROOT, credsRoot: CREDS_ROOT,
      });
      return new WorkerHost({
        driver, hooks: () => [fenceHook(tree), egressHook()], ledger: new Ledger(ledgerStore, capLimits(limitsFor(tree).limits, cfg.caps), clock),
        secrets: () => secrets.all(), clock,
        // Each session's model calls are signed by a role session of the model-only role, its own, renewed before each step
        // and during a long one, and read by Claude Code through its gf-model profile's credential_process (L-20).
        modelCredentials: (session) => new ModelCredentials({ sts, roleArn: modelRoleArn, sessionName: modelSessionName(session) }),
        // What a session writes to gf-out/ is published to its run's files; earlier ones wait in its gf-in/ (D-31).
        runFiles: (run) => runFilesOf(runFiles, tree.name, run), warn: log,
      });
    },
  });
  const ready: WorkerHost[] = [];
  const track = async (req: StepRequest) => {
    const h = await hostFor(req);
    if (!ready.includes(h)) ready.push(h);
    return h;
  };
  return { busy: () => ready.some((h) => h.busy), ops: runnerOps(track) };
}

async function main(): Promise<void> {
  const cfg = loadConfig(process.env, { parseRuntimeMap });
  const aws = clients(cfg);
  const handlers = cfg.role === 'driver' ? driver(cfg, aws) : await runner(cfg, aws);
  const server = createServer(handlers);
  server.listen(PORT, HOST, () => log({ event: 'host.listening', role: cfg.role, port: PORT, runtimeCommit: RUNTIME_COMMIT }));
}

main().catch((err: unknown) => {
  log({ event: 'host.failed', message: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
