// The carrier's AwaitGate task (Step Functions `.waitForTaskToken`, timing out after the gate wait limit): keep the
// task token where an answer to the run's open gate finds it, then return. The answer Lambda sends it on.
// @anchor deviation D-7: the carrier's gate wait: keeps the task token an approver's answer is sent to
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { RunStore } from '@glass-factory/runtime';
import { DynamoRunStore } from '../run-store.ts';
import { boot, consoleLog, isObj, need, note } from './common.ts';
import type { Env, Log } from './common.ts';
import { GateTokens } from './gate-tokens.ts';

export interface GateDeps {
  runs: RunStore;
  /** The runs table, where the gate waits are kept beside the runs. */
  table: string;
  doc: DynamoDBDocumentClient;
  /** Default: the system clock. */
  clock?: () => Date;
  log?: Log;
}

/**
 * The AwaitGate task's Lambda. Its input is `{ run, taskToken, … }`. Reads the stored run and keeps the token for each
 * gate open in it (normally one), keyed by (run, stage, gate), with the gate's `openedAt`. Throws `gate.none-open`
 * when the run is not stored, not waiting, or has no open gate: the carrier routes that task failure to a resume.
 */
export function makeAwaitGate(deps: GateDeps): (event: unknown) => Promise<{ stored: number }> {
  const tokens = new GateTokens(deps.table, deps.doc);
  const clock = deps.clock ?? (() => new Date());
  return async (event) => {
    const run = isObj(event) ? event.run : undefined;
    const taskToken = isObj(event) ? event.taskToken : undefined;
    if (typeof run !== 'string' || run === '' || typeof taskToken !== 'string' || taskToken === '') {
      throw new Error('gate.bad-input: the AwaitGate task needs "run" and "taskToken"');
    }
    const st = await deps.runs.load(run);
    const open = st?.status === 'waiting' ? st.gates.filter((g) => g.status === 'open') : [];
    if (st === null || open.length === 0) {
      note(deps.log, { lambda: 'await-gate', run, stored: 0, status: st?.status ?? 'unknown' });
      throw new Error(`gate.none-open: run "${run}" is ${st === null ? 'not stored' : `${st.status} with no open gate`}; there is no gate to wait on`);
    }
    const storedAt = clock().toISOString();
    for (const g of open) {
      await tokens.put({ run, stage: g.stage, gate: g.gate, taskToken, openedAt: g.openedAt ?? null, storedAt });
    }
    note(deps.log, { lambda: 'await-gate', run, stored: open.length, gates: open.map((g) => `${g.stage}/${g.gate}`) });
    return { stored: open.length };
  };
}

/** The deps of the gate Lambdas from the environment: `AWS_REGION`, `GF_RUNS_TABLE` and `GF_SESSIONS_BUCKET` (spilled states). */
export function gateDepsFromEnv(env: Env): GateDeps & { s3: S3Client } {
  const region = { region: need(env, 'AWS_REGION') };
  const table = need(env, 'GF_RUNS_TABLE');
  const bucket = need(env, 'GF_SESSIONS_BUCKET');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient(region), { marshallOptions: { removeUndefinedValues: true } });
  const s3 = new S3Client(region);
  return { runs: new DynamoRunStore(table, doc, { bucket, s3 }), table, doc, s3, log: consoleLog };
}

const live = boot(() => makeAwaitGate(gateDepsFromEnv(process.env)));
export const handler = (event: unknown): Promise<{ stored: number }> => live()(event);
