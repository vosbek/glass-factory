import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ANCHOR_TAG } from '../lib/anchors.ts';
import { DRIVE_HEARTBEAT_SECONDS, GATE_TIMEOUT_MAX, SUPERSEDED_RESUMES, TERMINATED_RESUMES } from '../lib/carrier-stack.ts';
import { simulate } from './sfn-sim.ts';
import type { TaskAnswer, TaskCall } from './sfn-sim.ts';
import { build, definitionOf, exampleConfig, minimalPlan, ofType, resources } from './support.ts';

const START = {
  op: 'driver.start', run: 'run-1', tree: 'acme', treeCommit: 'c0ffee', mode: null,
  match: { automation: 'acme/ask', target: { kind: 'worker', name: 'boss' }, prompt: 'p', payload: {}, treeRef: {} }, entry: { provider: 'chat' },
};
/** The carrier's driver.stop, answered as the driver does for a run it stopped. */
const STOP: [string, TaskAnswer] = ['StopRun', { result: { status: 'stopped' } }];
const ANSWER = { op: 'driver.answer', run: 'run-1', stage: 'review', gate: 'ship', answer: 'yes', approver: { id: 'arn:x', name: 'ana' }, reason: 'looks good', openedAt: '2026-12-11T10:00:00.000Z' };

describe('carrier stack', () => {
  const built = build(minimalPlan());
  const def = definitionOf(built.carrier);
  const states = def.States;

  /** Answers each Task call in turn from `script` (state name and answer); a call the script does not expect fails the test. */
  const scripted = (script: [string, TaskAnswer][]) => (call: TaskCall): TaskAnswer => {
    const next = script.shift();
    if (next === undefined) throw new Error(`unscripted call to ${call.state}`);
    expect(call.state).toBe(next[0]);
    return next[1];
  };
  const run = (script: [string, TaskAnswer][]) => simulate(def, START, scripted(script));

  it('is a Standard state machine named <prefix>-carrier, logging ALL (without execution data) to a log group kept 365 days, with X-Ray on', () => {
    built.carrier.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineName: 'gf-carrier', StateMachineType: 'STANDARD', TracingConfiguration: { Enabled: true },
      LoggingConfiguration: { Level: 'ALL', IncludeExecutionData: false, Destinations: [{ CloudWatchLogsLogGroup: { LogGroupArn: Match.anyValue() } }] },
    });
    const groups = ofType(built.carrier, 'AWS::Logs::LogGroup').map(([, r]) => r.Properties!.RetentionInDays);
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.every((d) => d === 365)).toBe(true);
    expect(def.QueryLanguage).toBe('JSONata');
  });

  it('the Drive task uses waitForTaskToken', () => {
    const drive = states.Drive!;
    expect(drive.Type).toBe('Task');
    expect(String(drive.Resource)).toMatch(/:states:::lambda:invoke\.waitForTaskToken$/);
    expect(drive.HeartbeatSeconds).toBe(DRIVE_HEARTBEAT_SECONDS);
    expect(DRIVE_HEARTBEAT_SECONDS).toBe(1200);
    expect(JSON.stringify((drive.Arguments as Record<string, unknown>).Payload)).toContain('$states.context.Task.Token');
    const retry = drive.Retry as { ErrorEquals: string[]; MaxAttempts: number }[];
    const transient = retry.find((r) => r.ErrorEquals.includes('Lambda.ServiceException'))!;
    expect(transient.MaxAttempts).toBe(2);
    expect(transient.ErrorEquals).toEqual(expect.arrayContaining(['DriverInvokeError', 'Lambda.TooManyRequestsException']));
    // An invoke past the function timeout is retried too (M-9).
    expect(transient.ErrorEquals).toEqual(expect.arrayContaining(['Sandbox.Timedout', 'Lambda.Unknown']));
    // A refused op, or the driver's own failure, is never retried as it is.
    for (const name of ['DriverRefused', 'driver.terminated', 'engine.error', 'States.ALL', 'States.TaskFailed']) {
      expect(retry.some((r) => r.ErrorEquals.includes(name) && r.MaxAttempts > 0), name).toBe(false);
    }
    const catches = drive.Catch as { ErrorEquals: string[]; Next: string }[];
    expect(catches[0]!.ErrorEquals).toEqual(expect.arrayContaining(['driver.terminated', 'States.HeartbeatTimeout']));
    expect(catches.at(-1)!.ErrorEquals).toEqual(['States.ALL']);
    expect(catches.at(-1)!.Next).toBe('StopRun');
  });

  it('a driver op payload carries op, run and the task token, and the start op the whole execution input', async () => {
    const r = await run([['Drive', { result: { status: 'completed' } }], ['PublishEnd', { result: { published: 'run.completed' } }]]);
    expect(r.status).toBe('SUCCEEDED');
    expect(r.calls[0]!.payload).toEqual({ ...START, taskToken: expect.stringMatching(/^token-/) });
    expect(r.calls[0]!.callback).toBe(true);
    expect(r.calls[1]!).toEqual({ state: 'PublishEnd', callback: false, payload: { run: 'run-1', tree: 'acme', status: 'completed' } });
  });

  it('a stopped run publishes run.stopped with its reason and the execution succeeds', async () => {
    const r = await run([['Drive', { result: { status: 'stopped', stopReason: 'budget.run' } }], ['PublishEnd', { result: {} }]]);
    expect(r.status).toBe('SUCCEEDED');
    expect(r.calls[1]!.payload).toEqual({ run: 'run-1', tree: 'acme', status: 'stopped', stopReason: 'budget.run' });
  });

  it('waiting goes to AwaitGate with the run and a token; the answer drives op driver.answer', async () => {
    const r = await run([
      ['Drive', { result: { status: 'waiting' } }],
      ['AwaitGate', { result: { ...ANSWER, run: 'other-run', extra: 'dropped' } }],
      ['Drive', { result: { status: 'completed' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(r.status).toBe('SUCCEEDED');
    expect(r.calls[1]!).toMatchObject({ state: 'AwaitGate', callback: true });
    expect(r.calls[1]!.payload).toEqual({ run: 'run-1', taskToken: expect.stringMatching(/^token-/) });
    // The run is the execution's own, whatever the answer says; only the answer's fields are carried.
    const { op, stage, gate, answer, approver, reason, openedAt } = ANSWER;
    expect(r.calls[2]!.payload).toEqual({ op, run: 'run-1', stage, gate, answer, approver, reason, openedAt, taskToken: expect.any(String) });
  });

  it('AwaitGate times out after the gate wait the driver reports (gateTimeoutSeconds, from the tree), and routes to Drive expire', async () => {
    const gate = states.AwaitGate!;
    expect(String(gate.Resource)).toMatch(/:states:::lambda:invoke\.waitForTaskToken$/);
    // A tree with a 1-day gate gets a 1-day timer; a gate armed again gets only what is left of it.
    const r = await run([
      ['Drive', { result: { status: 'waiting', gateTimeoutSeconds: 86400 } }],
      ['AwaitGate', { error: 'gate.none-open' }],
      ['Drive', { result: { status: 'waiting', gateTimeoutSeconds: 3600 } }],
      ['AwaitGate', { error: 'States.Timeout' }],
      ['Drive', { result: { status: 'stopped', stopReason: 'gate.expired' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(r.calls[1]!.timeoutSeconds).toBe(86400);
    expect(r.calls[3]!.timeoutSeconds).toBe(3600);
    expect(r.calls[4]!.payload).toEqual({ op: 'driver.expire', run: 'run-1', taskToken: expect.any(String) });
    expect(r.status).toBe('SUCCEEDED');
    // Clamped to what Step Functions takes; no value (or not a number) falls back to the D-1 default of 7 days.
    for (const [sent, timer] of [[0, 1], [-5, 1], [0.2, 1], [1e12, GATE_TIMEOUT_MAX], [undefined, 7 * 86400], ['soon', 7 * 86400]] as const) {
      const t = await run([['Drive', { result: { status: 'waiting', gateTimeoutSeconds: sent } }], ['AwaitGate', { error: 'gate.bad-input' }], STOP, ['PublishStopped', { result: {} }]]);
      expect(t.calls[1]!.timeoutSeconds, String(sent)).toBe(timer);
    }
    expect(GATE_TIMEOUT_MAX).toBe(99999999);
    // The deployment no longer sets its own wait: the tree's is the only source.
    expect(JSON.stringify(gate.TimeoutSeconds)).toContain('gateTimeoutSeconds');
  });

  it('await-gate errors route by name: gate.none-open resumes (bounded), gate.bad-input stops the run, throttles are retried', async () => {
    const gate = states.AwaitGate!;
    const retry = gate.Retry as { ErrorEquals: string[]; MaxAttempts: number }[];
    const first = (name: string) => retry.find((x) => x.ErrorEquals.includes(name) || x.ErrorEquals.includes('States.TaskFailed'));
    expect(first('gate.none-open')!.MaxAttempts).toBe(0);
    expect(first('gate.bad-input')!.MaxAttempts).toBe(0);
    expect(first('ThrottlingException')!.MaxAttempts).toBeGreaterThan(0);
    const resumed = await run([
      ['Drive', { result: { status: 'waiting' } }],
      ['AwaitGate', { error: 'gate.none-open', cause: '{}' }],
      ['Drive', { result: { status: 'completed' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(resumed.calls[2]!.payload).toEqual({ op: 'driver.resume', run: 'run-1', taskToken: expect.any(String) });
    const looping = await run([
      ['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.none-open' }],
      ['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.none-open' }],
      ['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.none-open' }],
      STOP, ['PublishStopped', { result: {} }],
    ]);
    expect(looping).toMatchObject({ status: 'FAILED', error: 'gate.none-open' });
    expect(looping.calls.at(-1)!.payload).toEqual({ run: 'run-1', tree: 'acme', status: 'stopped', stopReason: 'gate.none-open' });
    const bad = await run([['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.bad-input' }], STOP, ['PublishStopped', { result: {} }]]);
    expect(bad).toMatchObject({ status: 'FAILED', error: 'gate.bad-input' });
  });

  it(`driver.terminated and a heartbeat timeout re-send the op that was in flight, ${TERMINATED_RESUMES} times in all, then stop the run`, async () => {
    expect(TERMINATED_RESUMES).toBe(2);
    const r = await run([
      ['Drive', { error: 'driver.terminated', cause: 'SIGTERM' }],
      ['Drive', { error: 'States.HeartbeatTimeout' }],
      ['Drive', { error: 'driver.terminated', cause: 'crash' }],
      STOP, ['PublishStopped', { result: {} }],
    ]);
    // A start that died is sent again as the same start (the driver meets a saved run as superseded, or starts it).
    expect(r.calls[1]!.payload).toEqual({ ...START, taskToken: expect.any(String) });
    expect(r.calls[2]!.payload).toEqual({ ...START, taskToken: expect.any(String) });
    expect(new Set(r.calls.slice(0, 3).map((c) => c.payload.taskToken)).size).toBe(3);
    expect(r).toMatchObject({ status: 'FAILED', error: 'driver.terminated', cause: 'crash' });
    expect(r.calls.at(-1)!.payload).toEqual({ run: 'run-1', tree: 'acme', status: 'stopped', stopReason: 'driver.terminated' });
    // In all: a report in between does not give the run more resumes.
    const spread = await run([
      ['Drive', { error: 'driver.terminated' }], ['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { result: ANSWER }],
      ['Drive', { error: 'driver.terminated' }], ['Drive', { error: 'driver.terminated' }], STOP, ['PublishStopped', { result: {} }],
    ]);
    expect(spread).toMatchObject({ status: 'FAILED', error: 'driver.terminated' });
  });

  it('a gate answer whose driver died is sent again, not dropped for a resume', async () => {
    const r = await run([
      ['Drive', { result: { status: 'waiting', gateTimeoutSeconds: 600 } }],
      ['AwaitGate', { result: ANSWER }],
      ['Drive', { error: 'States.HeartbeatTimeout' }],
      ['Drive', { result: { status: 'completed' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(r.status).toBe('SUCCEEDED');
    const { op, stage, gate, answer, approver, reason, openedAt } = ANSWER;
    const sent = { op, run: 'run-1', stage, gate, answer, approver, reason, openedAt, taskToken: expect.any(String) };
    expect(r.calls[2]!.payload).toEqual(sent);
    expect(r.calls[3]!.payload).toEqual(sent);
    expect(r.calls[3]!.payload.taskToken).not.toBe(r.calls[2]!.payload.taskToken);
  });

  it('a re-sent answer names the gate opening it answers; the next opening of the same gate gets the next answer', async () => {
    const reopened = { ...ANSWER, openedAt: '2026-12-11T11:00:00.000Z', answer: 'no' };
    const r = await run([
      ['Drive', { result: { status: 'waiting', gateTimeoutSeconds: 600 } }],
      ['AwaitGate', { result: ANSWER }],
      // The approval was taken and the stage looped back to the same gate; the driver died before reporting.
      ['Drive', { error: 'driver.terminated' }],
      // The re-sent answer (the first opening's) is dropped by the driver: the run waits on the new opening.
      ['Drive', { result: { status: 'waiting', gateTimeoutSeconds: 3600 } }],
      ['AwaitGate', { result: reopened }],
      ['Drive', { result: { status: 'completed' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(r.status).toBe('SUCCEEDED');
    expect(r.calls[2]!.payload.openedAt).toBe(ANSWER.openedAt);
    expect(r.calls[3]!.payload.openedAt).toBe(ANSWER.openedAt);
    expect(r.calls[4]!.timeoutSeconds).toBe(3600);
    expect(r.calls[5]!.payload).toMatchObject({ op: 'driver.answer', answer: 'no', openedAt: reopened.openedAt });
    // A gate saved without an opening time is answered with null, which the driver matches to it.
    const legacy = await run([['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { result: { ...ANSWER, openedAt: null } }], ['Drive', { result: { status: 'completed' } }], ['PublishEnd', { result: {} }]]);
    expect(legacy.calls[2]!.payload.openedAt).toBeNull();
  });

  it('a resume or an expiry whose driver died is sent again as itself', async () => {
    const resumed = await run([
      ['Drive', { result: { status: 'superseded' } }],
      ['Drive', { error: 'driver.terminated' }],
      ['Drive', { result: { status: 'completed' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(resumed.calls[1]!.payload).toEqual({ op: 'driver.resume', run: 'run-1', taskToken: expect.any(String) });
    expect(resumed.calls[2]!.payload).toEqual({ op: 'driver.resume', run: 'run-1', taskToken: expect.any(String) });
    const expired = await run([
      ['Drive', { result: { status: 'waiting' } }],
      ['AwaitGate', { error: 'States.Timeout' }],
      ['Drive', { error: 'driver.terminated' }],
      ['Drive', { result: { status: 'stopped', stopReason: 'gate.expired' } }],
      ['PublishEnd', { result: {} }],
    ]);
    expect(expired.calls[2]!.payload).toEqual({ op: 'driver.expire', run: 'run-1', taskToken: expect.any(String) });
    expect(expired.calls[3]!.payload).toEqual({ op: 'driver.expire', run: 'run-1', taskToken: expect.any(String) });
  });

  it(`superseded resumes the run, never fails or ends it, up to ${SUPERSEDED_RESUMES} times in a row`, async () => {
    const once = await run([['Drive', { result: { status: 'superseded' } }], ['Drive', { result: { status: 'completed' } }], ['PublishEnd', { result: {} }]]);
    expect(once.status).toBe('SUCCEEDED');
    expect(once.calls[1]!.payload).toEqual({ op: 'driver.resume', run: 'run-1', taskToken: expect.any(String) });
    expect(once.path).not.toContain('PublishStopped');
    const script: [string, TaskAnswer][] = Array.from({ length: SUPERSEDED_RESUMES + 1 }, () => ['Drive', { result: { status: 'superseded' } }] as [string, TaskAnswer]);
    const looping = await run([...script, STOP, ['PublishStopped', { result: {} }]]);
    expect(looping).toMatchObject({ status: 'FAILED', error: 'carrier.superseded' });
    // Not in a row: another status between resets the count.
    const apart = Array.from({ length: SUPERSEDED_RESUMES + 2 }, (_, i): [string, TaskAnswer][] => (i % 2 === 0
      ? [['Drive', { result: { status: 'superseded' } }]]
      : [['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { result: ANSWER }]])).flat();
    const ok = await run([...apart, ['Drive', { result: { status: 'completed' } }], ['PublishEnd', { result: {} }]]);
    expect(ok.status).toBe('SUCCEEDED');
  });

  it('a refused op or a driver failure publishes run.stopped, then fails the execution with the error', async () => {
    for (const error of ['DriverRefused', 'engine.error', 'run.unknown', 'DriverInvokeError']) {
      const r = await run([['Drive', { error, cause: 'why' }], STOP, ['PublishStopped', { result: {} }]]);
      expect(r, error).toMatchObject({ status: 'FAILED', error, cause: 'why' });
      expect(r.calls[2]!.payload).toEqual({ run: 'run-1', tree: 'acme', status: 'stopped', stopReason: error });
    }
    // A failed publish still fails the execution with the run's own error.
    const lost = await run([['Drive', { error: 'engine.error', cause: 'why' }], STOP, ['PublishStopped', { error: 'events.publish' }]]);
    expect(lost).toMatchObject({ status: 'FAILED', error: 'engine.error' });
  });

  it('every stop path saves the run as stopped through driver.stop before it publishes run.stopped (I-4)', async () => {
    const stop = states.StopRun!;
    expect(String(stop.Resource)).toMatch(/:states:::lambda:invoke\.waitForTaskToken$/);
    const paths: [string, [string, TaskAnswer][], string][] = [
      ['a driver failure', [['Drive', { error: 'engine.error', cause: 'boom' }]], 'engine.error'],
      ['a refused op', [['Drive', { error: 'model.unknown', cause: 'worker "boss" uses model x' }]], 'model.unknown'],
      ['the driver terminated too often', [['Drive', { error: 'driver.terminated' }], ['Drive', { error: 'driver.terminated' }], ['Drive', { error: 'driver.terminated', cause: 'crash' }]], 'driver.terminated'],
      ['await-gate refused its input', [['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.bad-input', cause: 'no token' }]], 'gate.bad-input'],
      ['no open gate, too often', [['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.none-open' }], ['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.none-open' }], ['Drive', { result: { status: 'waiting' } }], ['AwaitGate', { error: 'gate.none-open' }]], 'gate.none-open'],
      ['superseded too often', Array.from({ length: SUPERSEDED_RESUMES + 1 }, (): [string, TaskAnswer] => ['Drive', { result: { status: 'superseded' } }]), 'carrier.superseded'],
      ['a status the carrier does not route', [['Drive', { result: { status: 'running' } }]], 'carrier.bad-status'],
    ];
    for (const [what, script, rule] of paths) {
      const r = await run([...script, ['StopRun', { result: { status: 'stopped', stopReason: rule } }], ['PublishStopped', { result: {} }]]);
      expect(r, what).toMatchObject({ status: 'FAILED', error: rule });
      const call = r.calls.at(-2)!;
      expect(call.state, what).toBe('StopRun');
      expect(call.callback).toBe(true);
      expect(call.payload, what).toEqual({
        op: 'driver.stop', run: 'run-1', tree: 'acme', treeCommit: 'c0ffee', automation: 'acme/ask', rule, message: expect.any(String), taskToken: expect.stringMatching(/^token-/),
      });
      expect(r.calls.at(-1)!.payload, what).toEqual({ run: 'run-1', tree: 'acme', status: 'stopped', stopReason: rule });
    }
    // A driver.stop that fails (or the driver is gone) still publishes run.stopped and fails the execution with the run's error.
    for (const error of ['driver.terminated', 'States.HeartbeatTimeout', 'DriverRefused', 'engine.error']) {
      const r = await run([['Drive', { error: 'engine.error', cause: 'boom' }], ['StopRun', { error }], ['PublishStopped', { result: {} }]]);
      expect(r, error).toMatchObject({ status: 'FAILED', error: 'engine.error', cause: 'boom' });
      expect(r.calls.at(-1)!.payload).toEqual({ run: 'run-1', tree: 'acme', status: 'stopped', stopReason: 'engine.error' });
    }
    // A run that completed meanwhile is published as completed, not stopped.
    const done = await run([['Drive', { result: { status: 'superseded' } }], ['Drive', { result: { status: 'superseded' } }], ['Drive', { result: { status: 'superseded' } }],
      ['Drive', { result: { status: 'superseded' } }], ['StopRun', { result: { status: 'completed' } }], ['PublishEnd', { result: {} }]]);
    expect(done.status).toBe('SUCCEEDED');
    expect(done.calls.at(-1)!.payload).toEqual({ run: 'run-1', tree: 'acme', status: 'completed' });
    // driver.stop is retried as Drive is; it is a driver op invoke-driver sends.
    const retry = stop.Retry as { ErrorEquals: string[]; MaxAttempts: number }[];
    expect(retry.find((x) => x.ErrorEquals.includes('DriverInvokeError'))!.MaxAttempts).toBe(2);
    expect(stop.HeartbeatSeconds).toBe(DRIVE_HEARTBEAT_SECONDS);
  });

  it('a run end that cannot be published fails the execution naming the run\'s own status (task 10 M-2)', async () => {
    const r = await run([['Drive', { result: { status: 'completed' } }], ['PublishEnd', { error: 'events.publish', cause: 'bus down' }]]);
    expect(r).toMatchObject({ status: 'FAILED', error: 'events.publish' });
    expect(r.cause).toContain('run run-1 completed');
    expect(r.cause).toContain('bus down');
    expect(r.path.at(-1)).toBe('PublishFailed');
  });

  it('any other status fails the run through PublishEnd of run.stopped', async () => {
    for (const status of ['running', 'nonsense', undefined]) {
      const r = await run([['Drive', { result: { status } }], STOP, ['PublishStopped', { result: {} }]]);
      expect(r, String(status)).toMatchObject({ status: 'FAILED', error: 'carrier.bad-status' });
    }
  });

  it('PublishEnd retries events.publish, not events.bad-input', () => {
    for (const name of ['PublishEnd', 'PublishStopped']) {
      const retry = states[name]!.Retry as { ErrorEquals: string[]; MaxAttempts: number }[];
      const first = (e: string) => retry.find((x) => x.ErrorEquals.includes(e));
      expect(first('events.publish')!.MaxAttempts, name).toBeGreaterThanOrEqual(2);
      expect(first('events.bad-input')?.MaxAttempts ?? 0, name).toBe(0);
      expect(String(states[name]!.Resource)).toMatch(/:states:::lambda:invoke$/);
    }
    expect(states.PublishStopped!.Next).toBe('RunFailed');
    expect(states.RunFailed!.Type).toBe('Fail');
    expect(states.PublishEnd!.Next).toBe('Done');
    expect(states.Done!.Type).toBe('Succeed');
  });

  it('each Lambda gets only what it calls: the driver runtime, the runs table and spill, the event bus, and the data key', () => {
    const policies = ofType(built.carrier, 'AWS::IAM::Policy').map(([id, r]) => [id, JSON.stringify(r.Properties!.PolicyDocument)] as const);
    const of = (prefix: string) => policies.filter(([id]) => id.startsWith(prefix)).map(([, d]) => d).join('\n');
    expect(of('InvokeDriverRole')).toContain('bedrock-agentcore:InvokeAgentRuntime');
    expect(of('InvokeDriverRole')).toContain('/runtime-endpoint/*');
    expect(of('InvokeDriverRole')).not.toMatch(/dynamodb|s3:|kms:/);
    for (const a of ['dynamodb:GetItem', 'dynamodb:PutItem', 's3:GetObject', 'kms:Decrypt', 'kms:GenerateDataKey']) expect(of('AwaitGateRole'), a).toContain(a);
    expect(of('AwaitGateRole')).not.toMatch(/dynamodb:DeleteItem|dynamodb:\*|s3:PutObject|states:/);
    expect(of('PublishEndRole')).toContain('events:PutEvents');
    expect(of('PublishEndRole')).toContain(':event-bus/default');
    expect(of('PublishEndRole')).not.toMatch(/dynamodb|s3:|kms:/);
    built.carrier.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: { GF_DRIVER_RUNTIME_ARN: Match.anyValue() } } });
    built.carrier.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: { GF_RUNS_TABLE: Match.anyValue(), GF_SESSIONS_BUCKET: Match.anyValue() } } });
  });

  it('every resource anchored', () => {
    for (const [id, r] of Object.entries(resources(built.carrier))) {
      expect(r.Metadata?.[ANCHOR_TAG], `${id} (${r.Type})`).toMatch(/^(support|([SDL]-\d+)( [SDL]-\d+)*)$/);
    }
    // The gate wait carries D-7; the state machine the carrier's D-1.
    const [, sm] = ofType(built.carrier, 'AWS::StepFunctions::StateMachine')[0]!;
    expect(String(sm.Metadata?.[ANCHOR_TAG])).toContain('D-1');
    expect(exampleConfig().prefix).toBe('gf');
  });
});
