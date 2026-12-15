// `POST /runs/{run}/gates/{stage}/{gate}`: a person answers a gate the run waits on. The answer is checked against the
// stored run and the pinned tree first (the gate is open, the answer is one of its outputs, a reason and an approver
// are given), then sent to that gate's own waiting task. A wait that already ended (it timed out, or the gate was
// answered) is a 409 `gate.closed`, never a 500 (Review Focus 3). An answer made in the room for a member carries
// their handle as `for`, and the approver's name says both (plan 5 ruling P5-5).
// @anchor deviation D-7 D-15 D-29 D-30: the gate answer API: records the IAM caller as approver (named for a room member when `for` gives one), refuses an answer outside the gate's outputs, and binds the answer to the gate opening
import { SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { Carrier, compileGraph, gateAlternatives } from '@glass-factory/runtime';
import { gateDepsFromEnv } from './await-gate.ts';
import type { GateDeps } from './await-gate.ts';
import { bootHttp, callerArn, guarded, jsonBody, need, note, pathParam, Refusal, reply, runParam, s3TreeLoader } from './common.ts';
import type { Env, HttpEvent, HttpResult, TreeLoader } from './common.ts';
import { GateTokens } from './gate-tokens.ts';

export interface AnswerGateDeps extends GateDeps {
  sfn: SFNClient;
  trees: TreeLoader;
}

/** The errors that say the waiting task is gone: it timed out, or its token was used or never existed. */
const GONE = new Set(['TaskTimedOut', 'InvalidToken', 'TaskDoesNotExist']);

/**
 * The approver of an IAM principal ARN: the ARN as its id, and as its name the last part of the resource (an assumed
 * role's session name, a user's name, a role's name; `root` for the account root). Null without an ARN. The principal
 * stays the approver when the room answers for a member: `for` only adds the member's handle to the name (P5-5).
 */
export function approverOf(arn: string | undefined): { id: string; name: string } | null {
  if (arn === undefined || arn.trim() === '') return null;
  const resource = arn.split(':').slice(5).join(':');
  const name = resource.split('/').filter((p) => p !== '').at(-1) ?? '';
  return name === '' ? null : { id: arn, name };
}

/**
 * A room member's handle: `member-` plus 6 characters of the RFC 4648 base32 alphabet, lowercased. A mirror of `HANDLE`
 * in packages/surface/src/privacy.ts (the aws package does not depend on the surface); a test checks the two agree.
 */
export const ROOM_HANDLE = /^member-[a-z2-7]{6}$/;

const closed = (message: string) => new Refusal(409, 'gate.closed', message);

/** The most an answer and its reason may hold together. */
export const MAX_ANSWER_BYTES = 32 * 1024;

/**
 * Answers `{ answer, reason, openedAt?, for? }` for the caller (the HTTP API's IAM authorizer: `requestContext.authorizer.iam.userArn`).
 * The approver's id is the caller's ARN; its name is the principal's name, or `<handle> via <principal name>` when `for`
 * gives the room member the caller answers for (P5-5: the caller's word, not checked against any room).
 * In order, before anything is sent: a run id that cannot be one 400 `request.bad-path`; no caller 403
 * `gate.approver-missing`; a body that is not `{ answer: string, reason: string }` 400 `request.bad-body`; a `for` that is
 * not a room handle (ROOM_HANDLE) 400 `gate.bad-for`; a blank reason
 * 422 `gate.reason-missing`; an answer and reason over `MAX_ANSWER_BYTES` 413 `request.too-large`; an unknown run 404 `run.unknown`;
 * a run not waiting on that gate 409 `gate.closed`; an `openedAt` that is not the open gate's 409 `gate.answer-stale`
 * (ruling T6-4: the answer was made for an earlier opening); an answer the carrier refuses 422 with its rule and the gate's
 * `alternatives`; no wait stored for exactly this (run, stage, gate), or one stored for an earlier opening of the gate,
 * 409 `gate.closed`. Then `SendTaskSuccess(token, { op: 'driver.answer', run, stage, gate, answer, approver, reason, openedAt })`,
 * the carrier's next Drive input. A gone task is 409 `gate.closed` and its wait is deleted; any other send failure is
 * 503 `gate.send-failed` and the wait is kept. A sent answer deletes the wait and answers 202.
 */
export function makeAnswerGate(deps: AnswerGateDeps): (e: HttpEvent) => Promise<HttpResult> {
  const tokens = new GateTokens(deps.table, deps.doc);
  return guarded('answer-gate', deps.log, async (ev) => {
    const run = runParam(ev);
    const stage = pathParam(ev, 'stage');
    const gate = pathParam(ev, 'gate');
    const principal = approverOf(callerArn(ev));
    if (principal === null) throw new Refusal(403, 'gate.approver-missing', 'a gate answer needs an approver: sign the request with IAM credentials');
    const body = jsonBody(ev);
    if (typeof body.answer !== 'string' || typeof body.reason !== 'string') throw new Refusal(400, 'request.bad-body', 'the body must be { answer: string, reason: string }');
    const openedAt = body.openedAt;
    if (openedAt !== undefined && typeof openedAt !== 'string') throw new Refusal(400, 'request.bad-body', '"openedAt" must be the gate opening\'s time, as a string');
    const member = body.for;
    if (member !== undefined && (typeof member !== 'string' || !ROOM_HANDLE.test(member))) {
      throw new Refusal(400, 'gate.bad-for', 'for must be a room member\'s handle: member- and 6 of a-z, 2-7');
    }
    const approver = member === undefined ? principal : { id: principal.id, name: `${member} via ${principal.name}` };
    const answer = body.answer;
    const reason = body.reason;
    if (reason.trim() === '') throw new Refusal(422, 'gate.reason-missing', 'a gate answer needs a non-empty reason');
    // Step Functions takes a task output of at most 256 KiB, and the driver puts both in the run's events and state.
    if (Buffer.byteLength(answer) + Buffer.byteLength(reason) > MAX_ANSWER_BYTES) {
      throw new Refusal(413, 'request.too-large', `the answer and reason together are over ${MAX_ANSWER_BYTES} bytes`);
    }

    const st = await deps.runs.load(run);
    if (st === null) throw new Refusal(404, 'run.unknown', `there is no run "${run}"`);
    const rec = st.gates.find((g) => g.stage === stage && g.gate === gate && g.status === 'open');
    if (st.status !== 'waiting' || rec === undefined) {
      throw closed(`gate "${gate}" of stage "${stage}" is not open in run "${run}" (the run is ${st.status})`);
    }
    // An answer made for one opening of the gate never lands on a later one (ruling T6-4).
    if (openedAt !== undefined && openedAt !== (rec.openedAt ?? '')) {
      throw new Refusal(409, 'gate.answer-stale', `gate "${gate}" of stage "${stage}" has opened again since ${openedAt}; answer the opening that is open now`);
    }
    const tree = await deps.trees(st.tree, st.treeCommit);
    const graph = compileGraph(tree);
    const d = new Carrier(tree, graph).validateGateAnswer(stage, gate, answer);
    if (!d.ok) {
      const outputs = graph?.stages.get(stage)?.gates.find((g) => g.name === gate)?.outputs;
      throw new Refusal(422, d.rule, d.message, { alternatives: outputs === undefined ? [] : gateAlternatives(outputs) });
    }

    const wait = await tokens.get(run, stage, gate);
    if (wait === null || wait.stage !== stage || wait.gate !== gate || wait.openedAt !== (rec.openedAt ?? null)) {
      throw closed(`gate "${gate}" of stage "${stage}" of run "${run}" has no wait for this opening: it ended, or has not started yet; try again shortly`);
    }
    // The gate instance answered (its openedAt, from the wait): the driver applies the answer to that opening only.
    const output = { op: 'driver.answer', run, stage, gate, answer, approver, reason, openedAt: wait.openedAt };
    try {
      await deps.sfn.send(new SendTaskSuccessCommand({ taskToken: wait.taskToken, output: JSON.stringify(output) }));
    } catch (e) {
      const name = (e as { name?: unknown } | null)?.name;
      if (typeof name === 'string' && GONE.has(name)) {
        await tokens.drop(run, stage, gate, wait.taskToken).catch(() => note(deps.log, { lambda: 'answer-gate', run, stage, gate, dropped: false }));
        note(deps.log, { lambda: 'answer-gate', run, stage, gate, sent: false, gone: name });
        throw closed(`the wait ended on gate "${gate}" of stage "${stage}" (${name}): it timed out, or an answer was already taken; check the run`);
      }
      note(deps.log, { lambda: 'answer-gate', run, stage, gate, sent: false, error: typeof name === 'string' ? name : 'unknown' });
      throw new Refusal(503, 'gate.send-failed', `the answer could not be sent to the run (${typeof name === 'string' ? name : 'error'}); try again`);
    }
    // The answer is sent: a used wait left behind (a failed delete) is answered 409 by Step Functions next time.
    await tokens.drop(run, stage, gate, wait.taskToken).catch(() => note(deps.log, { lambda: 'answer-gate', run, stage, gate, dropped: false }));
    note(deps.log, { lambda: 'answer-gate', run, stage, gate, sent: true, approver: approver.id });
    return reply(202, { run, stage, gate, approver, accepted: true });
  });
}

/** The deps from the environment: the gate deps' variables and `GF_TREES_BUCKET`. */
export function answerGateDepsFromEnv(env: Env): AnswerGateDeps {
  const base = gateDepsFromEnv(env);
  const bucket = need(env, 'GF_TREES_BUCKET');
  return { ...base, sfn: new SFNClient({ region: need(env, 'AWS_REGION') }), trees: s3TreeLoader(bucket, base.s3) };
}

export const handler = bootHttp(() => makeAnswerGate(answerGateDepsFromEnv(process.env)));
