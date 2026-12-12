// The carrier's AwaitGate task (Step Functions `.waitForTaskToken`, timing out after the gate wait limit): keep the
// task token where an answer to the run's open gate finds it, then return. The answer Lambda sends it on.
// @anchor deviation D-7: the carrier's gate wait: keeps the task token an approver's answer is sent to
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { RunStore } from '@glass-factory/runtime';
import { DynamoRunStore } from '../run-store.ts';
import { boot, consoleLog, isObj, need, note, RuleError } from './common.ts';
import type { Env, Log } from './common.ts';
import { GateTokens } from './gate-tokens.ts';

/** The AwaitGate input has no run or token: the carrier was wired wrong (do not retry). */
export class GateBadInput extends RuleError {
  constructor(message: string) {
    super('gate.bad-input', message);
  }
}

/** The run is not stored, not waiting, or has no open gate: the carrier resumes the run instead of waiting. */
export class GateNoneOpen extends RuleError {
  constructor(message: string) {
    super('gate.none-open', message);
  }
}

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
 * gate open in it (normally one), keyed by (run, stage, gate), with the gate's `openedAt`. Throws `GateNoneOpen` (name
 * `gate.none-open`) when the run is not stored, not waiting, or has no open gate: the carrier routes it to a resume.
 * Throws `GateBadInput` (`gate.bad-input`) for an input without a run or token.
 */
export function makeAwaitGate(deps: GateDeps): (event: unknown) => Promise<{ stored: number }> {
  const tokens = new GateTokens(deps.table, deps.doc);
  const clock = deps.clock ?? (() => new Date());
  return async (event) => {
    const run = isObj(event) ? event.run : undefined;
    const taskToken = isObj(event) ? event.taskToken : undefined;
    if (typeof run !== 'string' || run === '' || typeof taskToken !== 'string' || taskToken === '') {
      throw new GateBadInput('the AwaitGate task needs "run" and "taskToken"');
    }
    const st = await deps.runs.load(run);
    const open = st?.status === 'waiting' ? st.gates.filter((g) => g.status === 'open') : [];
    if (st === null || open.length === 0) {
      note(deps.log, { lambda: 'await-gate', run, stored: 0, status: st?.status ?? 'unknown' });
      throw new GateNoneOpen(`run "${run}" is ${st === null ? 'not stored' : `${st.status} with no open gate`}; there is no gate to wait on`);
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
