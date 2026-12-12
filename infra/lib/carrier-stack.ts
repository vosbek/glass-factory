// The carrier stack: the Step Functions state machine `<prefix>-carrier` that carries a run from its start to its end
// (Drive the driver runtime with a task token, Route on the status it reports, AwaitGate for an answer, StopRun for a run it gives up on, PublishEnd),
// and its three Lambdas: invoke-driver, await-gate and publish-end.
// @anchor support: the Step Functions run lifecycle: drive, route, gate waits, resumes and the end event
import { Aws, CfnElement, Duration, Fn, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import {
  Choice, Condition, DefinitionBody, Fail, IntegrationPattern, LogLevel, Pass, QueryLanguage, StateMachine, StateMachineType, Succeed, TaskInput, Timeout,
} from 'aws-cdk-lib/aws-stepfunctions';
import type { TaskStateBase } from 'aws-cdk-lib/aws-stepfunctions';
import { LambdaInvoke } from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { SPILL_PREFIX } from '@glass-factory/aws';
import { DEFAULT_LIMITS } from '@glass-factory/runtime';
import type { AgentsStack } from './agents-stack.ts';
import { anchor } from './anchors.ts';
import type { DeployConfig } from './config.ts';
import { acknowledgeFunction, dataBucketName, repoFunction } from './data-stack.ts';
import type { DataStack } from './data-stack.ts';

/** The Drive task's heartbeat: the driver beats every 5 minutes (agent-host HEARTBEAT_MS), so four missed beats end it. */
export const DRIVE_HEARTBEAT_SECONDS = 1200;
/** How many times in all the op in flight is sent again after its driver was terminated (or went silent); the next one stops the run. */
export const TERMINATED_RESUMES = 2;
/**
 * How many `superseded` reports in a row are resumed; the next one stops the run (a loop the driver's bound missed).
 * `superseded` means no engine of the run runs in the driver and the run stayed `running` past the driver's bound (an op
 * that finds an engine of its run running waits for it there), so the resume replaces a dead engine. It is safe even if
 * one still lives in an ended driver session: the resume claims the run by its version first, and its steps' newer
 * epoch takes the run's sessions over on the runners (I-1).
 */
export const SUPERSEDED_RESUMES = 3;
/** How many `gate.none-open` in a row are resumed; the next one stops the run (a driver that says waiting with no gate). */
export const NO_GATE_RESUMES = 2;

/** Step Functions' largest TimeoutSeconds: AwaitGate's timer is clamped to it. */
export const GATE_TIMEOUT_MAX = 99_999_999;
/** AwaitGate's timer when the driver reports no gate wait: the D-1 default, the most a tree may have. */
export const GATE_TIMEOUT_FALLBACK = DEFAULT_LIMITS.gateWaitDays * 86400;

/** Why a function may read every spilled run state (its cdk-nag IAM5 acknowledgement). */
export const SPILL_ACK_REASON = `Run states too large for their item spill to content-addressed keys ${SPILL_PREFIX}/<tree>/<run>/v<version>-<sha256>.json.gz of the sessions bucket; only that prefix is readable (GetObject only).`;

/** Errors of the Lambda service itself, worth a retry. */
const LAMBDA_TRANSIENT = [
  'Lambda.ServiceException', 'Lambda.AWSLambdaException', 'Lambda.SdkClientException', 'Lambda.ClientExecutionTimeoutException', 'Lambda.TooManyRequestsException',
];

export interface CarrierStackProps extends StackProps {
  config: DeployConfig;
  data: DataStack;
  agents: AgentsStack;
}

/** A Catch's assignments that keep its error as the run's failure (`$failError`, `$failCause`): what run.stopped and Fail report. */
const keepFailure = {
  failError: '{% $states.errorOutput.Error %}',
  failCause: '{% $type($states.errorOutput.Cause) = "string" ? $states.errorOutput.Cause : "" %}',
};

export class CarrierStack extends Stack {
  readonly stateMachine: StateMachine;
  readonly invokeDriver: NodejsFunction;
  readonly awaitGate: NodejsFunction;
  readonly publishEnd: NodejsFunction;

  constructor(scope: Construct, id: string, props: CarrierStackProps) {
    super(scope, id, props);
    const { config, data, agents } = props;
    anchor(this, 'support');

    // The Lambdas, each with only what it calls.
    // By its export name (the stack depends on the agents stack for it): see AgentsStack.driverArnExport.
    const driverArn = Fn.importValue(agents.driverArnExport);
    this.addStackDependency(agents, 'the driver runtime ARN export');
    this.invokeDriver = repoFunction(this, 'InvokeDriver', 'packages/aws/src/lambdas/invoke-driver.ts', { GF_DRIVER_RUNTIME_ARN: driverArn });
    this.invokeDriver.addToRolePolicy(new PolicyStatement({
      sid: 'DriverOps', actions: ['bedrock-agentcore:InvokeAgentRuntime'], resources: [driverArn, `${driverArn}/runtime-endpoint/*`],
    }));
    acknowledgeFunction(this.invokeDriver, [[
      `AwsSolutions-IAM5[Resource::${agents.driverArnExport}/runtime-endpoint/*]`,
      'invoke-driver sends each carrier op to the driver runtime through its endpoints, which AgentCore creates (DEFAULT and per version); only the driver runtime\'s endpoints are granted.',
    ]]);

    this.awaitGate = anchor(repoFunction(this, 'AwaitGate', 'packages/aws/src/lambdas/await-gate.ts', {
      GF_RUNS_TABLE: data.runsTable.tableName, GF_SESSIONS_BUCKET: data.sessionsBucket.bucketName,
    }), ['D-7']);
    this.awaitGate.addToRolePolicy(new PolicyStatement({ sid: 'RunsAndGateWaits', actions: ['dynamodb:GetItem', 'dynamodb:PutItem'], resources: [data.runsTable.tableArn] }));
    this.awaitGate.addToRolePolicy(new PolicyStatement({ sid: 'SpilledStates', actions: ['s3:GetObject'], resources: [spillObjects(config)] }));
    this.awaitGate.addToRolePolicy(new PolicyStatement({ sid: 'DataKey', actions: ['kms:Decrypt', 'kms:GenerateDataKey'], resources: [data.key.keyArn] }));
    acknowledgeFunction(this.awaitGate, [[`AwsSolutions-IAM5[Resource::${nagSpillObjects(config)}]`, SPILL_ACK_REASON]]);

    this.publishEnd = repoFunction(this, 'PublishEnd', 'packages/aws/src/lambdas/publish-end.ts', {});
    this.publishEnd.addToRolePolicy(new PolicyStatement({
      sid: 'RunEnds', actions: ['events:PutEvents'], resources: [`arn:${Aws.PARTITION}:events:${Aws.REGION}:${Aws.ACCOUNT_ID}:event-bus/default`],
    }));
    acknowledgeFunction(this.publishEnd, []);

    // The states (in a scope of their own: their ids are the state names). Variables: $run, $tree (the execution's),
    // $op (the op Drive sends: the start, a resume, an expiry or a gate answer), the three counters, and the run's failure.
    const states = new Construct(this, 'States');
    const transient = (t: TaskStateBase) => t.addRetry({ errors: LAMBDA_TRANSIENT, maxAttempts: 2, interval: Duration.seconds(2), backoffRate: 2 });

    const runFailed = Fail.jsonata(states, 'RunFailed', { comment: 'The run stopped on a failure: its error and cause', error: '{% $failError %}', cause: '{% $failCause %}' });
    const publishStopped = LambdaInvoke.jsonata(states, 'PublishStopped', {
      comment: 'run.stopped for a run the carrier stops on a failure, with the error as stopReason',
      lambdaFunction: this.publishEnd, retryOnServiceExceptions: false,
      payload: TaskInput.fromText('{% {"run": $run, "tree": $tree, "status": "stopped", "stopReason": $failError} %}'),
    });
    const done = Succeed.jsonata(states, 'Done');
    const publishEnd = LambdaInvoke.jsonata(states, 'PublishEnd', {
      comment: 'run.completed or run.stopped for a run the driver ended',
      lambdaFunction: this.publishEnd, retryOnServiceExceptions: false,
      payload: TaskInput.fromText('{% {"run": $run, "tree": $tree, "status": $states.input.status, "stopReason": $states.input.stopReason} %}'),
    });
    for (const p of [publishEnd, publishStopped]) {
      p.addRetry({ errors: ['events.bad-input'], maxAttempts: 0 });
      p.addRetry({ errors: ['events.publish'], maxAttempts: 3, interval: Duration.seconds(2), backoffRate: 2 });
      transient(p);
    }
    // A run.stopped that cannot be published still fails the execution with the run's own failure.
    publishStopped.addCatch(runFailed, { errors: ['States.ALL'] });
    publishStopped.next(runFailed);
    publishEnd.next(done);
    // A run end that cannot be published fails the execution, naming the run's own end (task 10 M-2): the run store has it.
    const publishFailed = Fail.jsonata(states, 'PublishFailed', {
      comment: 'The run ended, but its end event could not be published',
      error: '{% $failError %}',
      cause: '{% "run " & $run & " " & $endStatus & ", but its run." & $endStatus & " event was not published: " & $failCause %}',
    });
    publishEnd.addCatch(publishFailed, { errors: ['States.ALL'], assign: { ...keepFailure, endStatus: '{% $string($states.input.status) %}' } });

    // Before run.stopped is published, the driver saves the run as stopped with the carrier's error (I-4): driver.stop.
    // A run it finds completed meanwhile is published as completed; a driver.stop that fails still publishes run.stopped.
    const stopRun = LambdaInvoke.jsonata(states, 'StopRun', {
      comment: 'driver.stop: save the run as stopped with the carrier\'s error ($failError, $failCause) before run.stopped is published',
      lambdaFunction: this.invokeDriver, integrationPattern: IntegrationPattern.WAIT_FOR_TASK_TOKEN, retryOnServiceExceptions: false,
      payload: TaskInput.fromText(
        '{% {"op": "driver.stop", "run": $run, "tree": $tree, "treeCommit": $treeCommit, "automation": $automation, "rule": $failError, "message": $failCause, "taskToken": $states.context.Task.Token} %}',
      ),
      heartbeatTimeout: Timeout.duration(Duration.seconds(DRIVE_HEARTBEAT_SECONDS)),
    });
    stopRun.addRetry({ errors: ['DriverInvokeError', 'Sandbox.Timedout', 'Lambda.Unknown', ...LAMBDA_TRANSIENT], maxAttempts: 2, interval: Duration.seconds(2), backoffRate: 2 });
    stopRun.addCatch(publishStopped, { errors: ['States.ALL'] });
    stopRun.next(Choice.jsonata(states, 'Stopped', { comment: 'The run as driver.stop left it' })
      .when(Condition.jsonata('{% $states.input.status = "completed" %}'), publishEnd)
      .otherwise(publishStopped));

    const drive = LambdaInvoke.jsonata(states, 'Drive', {
      comment: 'The op in $op with a task token; the driver acks, heartbeats, and reports { status, stopReason?, gateTimeoutSeconds? } to the token',
      lambdaFunction: this.invokeDriver, integrationPattern: IntegrationPattern.WAIT_FOR_TASK_TOKEN, retryOnServiceExceptions: false,
      payload: TaskInput.fromText('{% $merge([$op, {"taskToken": $states.context.Task.Token}]) %}'),
      heartbeatTimeout: Timeout.duration(Duration.seconds(DRIVE_HEARTBEAT_SECONDS)),
      assign: { superseded: '{% $states.result.status = "superseded" ? $superseded + 1 : 0 %}' },
    });
    const resume = Pass.jsonata(states, 'Resume', { comment: 'Pick the run up again: driver.resume', assign: { op: '{% {"op": "driver.resume", "run": $run} %}' } });
    resume.next(drive);
    const expire = Pass.jsonata(states, 'Expire', { comment: 'The gate wait ran out: driver.expire', assign: { op: '{% {"op": "driver.expire", "run": $run} %}' } });
    expire.next(drive);

    // The op in flight is sent again as it was ($op is unchanged): a start, an answer, a resume or an expiry is not lost.
    const terminated = Choice.jsonata(states, 'Terminated', { comment: `driver.terminated or a silent driver: send the op again, ${TERMINATED_RESUMES} times in all` })
      .when(Condition.jsonata(`{% $terminated <= ${TERMINATED_RESUMES} %}`), drive)
      .otherwise(stopRun);
    // An invoke past invoke-driver's timeout (a slow cold start) is retried too (M-9): a token the driver has is deduped, and an
    // op under a new one waits in the driver for the first op's engine (one engine per run there), then meets the run as
    // that engine left it: a start sees a RunConflict and reports the run's status, an answer a gate no longer open.
    drive.addRetry({ errors: ['DriverInvokeError', 'Sandbox.Timedout', 'Lambda.Unknown', ...LAMBDA_TRANSIENT], maxAttempts: 2, interval: Duration.seconds(2), backoffRate: 2 });
    drive.addCatch(terminated, {
      errors: ['driver.terminated', 'States.HeartbeatTimeout', 'States.Timeout'], assign: { terminated: '{% $terminated + 1 %}', ...keepFailure },
    });
    drive.addCatch(stopRun, { errors: ['States.ALL'], assign: keepFailure });

    const awaitGate = LambdaInvoke.jsonata(states, 'AwaitGate', {
      comment: 'Keep a task token where the gate answer finds it; the answer is the next op, driver.answer, naming the gate opening it answers',
      lambdaFunction: this.awaitGate, integrationPattern: IntegrationPattern.WAIT_FOR_TASK_TOKEN, retryOnServiceExceptions: false,
      payload: TaskInput.fromObject({ run: '{% $run %}', taskToken: '{% $states.context.Task.Token %}' }),
      // The seconds left of the gate's wait, as the driver reports them from the tree (D-1): its only source.
      taskTimeout: Timeout.jsonata(`{% $type($states.input.gateTimeoutSeconds) = "number" ? $max([1, $min([${GATE_TIMEOUT_MAX}, $ceil($states.input.gateTimeoutSeconds)])]) : ${GATE_TIMEOUT_FALLBACK} %}`),
      assign: {
        op: '{% {"op": "driver.answer", "run": $run, "stage": $states.result.stage, "gate": $states.result.gate, "answer": $states.result.answer, "approver": $states.result.approver, "reason": $states.result.reason, "openedAt": $states.result.openedAt} %}',
        noGate: 0,
      },
    });
    awaitGate.next(drive);
    const noGate = Choice.jsonata(states, 'NoOpenGate', { comment: `No open gate to wait on: resume, ${NO_GATE_RESUMES} times in a row` })
      .when(Condition.jsonata(`{% $noGate <= ${NO_GATE_RESUMES} %}`), resume)
      .otherwise(stopRun);
    // Named errors route; a refused input is never retried; anything else the Lambda throws (a throttle) is retried.
    awaitGate.addRetry({ errors: ['gate.none-open', 'gate.bad-input'], maxAttempts: 0 });
    transient(awaitGate);
    awaitGate.addRetry({ errors: ['States.TaskFailed'], maxAttempts: 2, interval: Duration.seconds(2), backoffRate: 2 });
    awaitGate.addCatch(expire, { errors: ['States.Timeout'], assign: { noGate: 0 } });
    awaitGate.addCatch(noGate, { errors: ['gate.none-open'], assign: { noGate: '{% $noGate + 1 %}', ...keepFailure } });
    awaitGate.addCatch(stopRun, { errors: ['States.ALL'], assign: keepFailure });

    const tooManySuperseded = Pass.jsonata(states, 'TooManySuperseded', {
      comment: 'superseded past the bound',
      assign: { failError: 'carrier.superseded', failCause: `the driver reported superseded more than ${SUPERSEDED_RESUMES} times in a row` },
    });
    tooManySuperseded.next(stopRun);
    const unknownStatus = Pass.jsonata(states, 'UnknownStatus', {
      comment: 'A status the carrier does not route',
      assign: { failError: 'carrier.bad-status', failCause: '{% "the driver reported status " & $string($states.input.status) %}' },
    });
    unknownStatus.next(stopRun);
    const route = Choice.jsonata(states, 'Route', { comment: 'On the status the driver reported' })
      .when(Condition.jsonata('{% $states.input.status = "waiting" %}'), awaitGate)
      .when(Condition.jsonata('{% $states.input.status in ["completed", "stopped"] %}'), publishEnd)
      .when(Condition.jsonata(`{% $states.input.status = "superseded" and $superseded <= ${SUPERSEDED_RESUMES} %}`), resume)
      .when(Condition.jsonata('{% $states.input.status = "superseded" %}'), tooManySuperseded)
      .otherwise(unknownStatus);
    drive.next(route);

    const begin = Pass.jsonata(states, 'Begin', {
      comment: 'The execution input is the driver.start op the entry built',
      assign: {
        op: '{% $states.input %}', run: '{% $states.input.run %}', tree: '{% $states.input.tree %}',
        // What driver.stop needs for a run never saved (a start refused before its first save): its minimal record.
        treeCommit: '{% $type($states.input.treeCommit) = "string" ? $states.input.treeCommit : "" %}',
        automation: '{% $type($states.input.match.automation) = "string" ? $states.input.match.automation : "" %}',
        terminated: 0, superseded: 0, noGate: 0, failError: '', failCause: '', endStatus: '',
      },
    });
    begin.next(drive);

    const logs = new LogGroup(this, 'CarrierLogs', {
      logGroupName: `/aws/vendedlogs/states/${config.prefix}-carrier`, retention: RetentionDays.ONE_YEAR, removalPolicy: RemovalPolicy.RETAIN,
    });
    this.stateMachine = anchor(new StateMachine(this, 'Carrier', {
      stateMachineName: `${config.prefix}-carrier`, stateMachineType: StateMachineType.STANDARD, queryLanguage: QueryLanguage.JSONATA,
      comment: `${config.prefix}: carries a run from its start to its end`,
      definitionBody: DefinitionBody.fromChainable(begin), tracingEnabled: true,
      // ALL events, never their data: inputs and outputs carry task tokens, entry text and gate answers.
      logs: { destination: logs, level: LogLevel.ALL, includeExecutionData: false },
    }), ['D-1']);
    this.acknowledgeCarrierRole();
  }

  private acknowledgeCarrierRole(): void {
    const policy = this.stateMachine.role.node.tryFindChild('DefaultPolicy');
    if (policy === undefined) throw new Error('carrier: the state machine role has no policy to acknowledge on');
    const fnArn = (f: NodejsFunction) => `AwsSolutions-IAM5[Resource::<${this.getLogicalId(f.node.defaultChild as CfnElement)}.Arn>:*]`;
    for (const f of [this.invokeDriver, this.awaitGate, this.publishEnd]) {
      Validations.of(policy).acknowledge({
        id: fnArn(f),
        reason: `Granted by the Step Functions Lambda task: invoking function ${f.node.id} by any of its versions or aliases (ARN:*); only that function is granted.`,
      });
    }
    Validations.of(policy).acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason: 'Granted by the state machine construct: CloudWatch Logs delivery (logs:CreateLogDelivery and its siblings) and X-Ray trace writes take no resource.',
    });
  }
}

/** The spilled run states, by the sessions bucket's fixed name (no cross-stack import: its cdk-nag finding reads the same every synth). */
export const spillObjects = (config: DeployConfig): string => `arn:${Aws.PARTITION}:s3:::${dataBucketName(config.prefix, 'sessions', config.region)}/${SPILL_PREFIX}/*`;
export const nagSpillObjects = (config: DeployConfig): string => `arn:<AWS::Partition>:s3:::${config.prefix}-sessions-<AWS::AccountId>-${config.region}/${SPILL_PREFIX}/*`;

