// A small interpreter of the carrier's JSONata state machine, for tests: it walks the synthesized definition state by
// state, evaluating Arguments, Output, Assign and Choice conditions with the jsonata package (the language Step
// Functions evaluates), and asks the test what each Task returns. Retries are not simulated: a Task's answer is what is
// left after its Retry. It proves the routing and the variables; the real service behaviour is on the sandbox list.
// Two known gaps (M-5): a field whose expression is undefined is dropped here, where Step Functions may raise
// States.QueryEvaluationError; and States.ALL here catches every error, where Step Functions leaves some (States.Runtime,
// States.DataLimitExceeded) uncaught.
import jsonata from 'jsonata';

type Def = { QueryLanguage?: string; StartAt: string; States: Record<string, Record<string, unknown>> };

/** What a Task answers: its result, or an error (`States.Timeout`, `driver.terminated`, a Lambda's errorType, ...). */
export type TaskAnswer = { result: unknown } | { error: string; cause?: string };

/** One Task call: the state, its evaluated `Arguments.Payload` (or the Arguments), whether it waits for a token, and its evaluated `TimeoutSeconds`. */
export interface TaskCall {
  state: string;
  payload: Record<string, unknown>;
  callback: boolean;
  timeoutSeconds?: unknown;
}

export interface SimResult {
  status: 'SUCCEEDED' | 'FAILED';
  error?: string;
  cause?: string;
  /** The states entered, in order. */
  path: string[];
  calls: TaskCall[];
}

const isExpr = (v: unknown): v is string => typeof v === 'string' && v.startsWith('{%') && v.endsWith('%}');

async function evaluate(v: unknown, bind: Record<string, unknown>): Promise<unknown> {
  if (isExpr(v)) return jsonata(v.slice(2, -2)).evaluate({}, bind);
  if (Array.isArray(v)) return Promise.all(v.map((x) => evaluate(x, bind)));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const r = await evaluate(x, bind);
      if (r !== undefined) out[k] = r;
    }
    return out;
  }
  return v;
}

/** Whether a Catch's ErrorEquals takes `error`, as Step Functions matches them. */
function matches(names: string[], error: string): boolean {
  return names.some((n) => n === error || n === 'States.ALL' || (n === 'States.TaskFailed' && !error.startsWith('States.Timeout') && error !== 'States.HeartbeatTimeout')
    || (n === 'States.Timeout' && error === 'States.HeartbeatTimeout'));
}

/** Runs `def` on `input`, answering each Task with `answer(call)`; stops after `maxSteps` states (a loop the bounds missed). */
export async function simulate(def: Def, input: unknown, answer: (call: TaskCall) => TaskAnswer, maxSteps = 200): Promise<SimResult> {
  if (def.QueryLanguage !== 'JSONata') throw new Error('sim: the definition is not JSONata');
  const vars: Record<string, unknown> = {};
  const path: string[] = [];
  const calls: TaskCall[] = [];
  let name = def.StartAt;
  let data: unknown = input;
  let tokens = 0;
  for (let step = 0; step < maxSteps; step++) {
    path.push(name);
    const s = def.States[name];
    if (s === undefined) throw new Error(`sim: no state ${name}`);
    const context = { Execution: { Input: input }, Task: { Token: `token-${++tokens}` } };
    const bind = (extra: Record<string, unknown>) => ({ ...vars, states: { input: data, context, ...extra } });
    const assign = async (a: unknown, b: Record<string, unknown>) => {
      if (a === undefined) return;
      Object.assign(vars, await evaluate(a, b));
    };
    const next = (st: Record<string, unknown>): string | null => (st.End === true ? null : (st.Next as string));
    switch (s.Type) {
      case 'Pass': {
        const b = bind({});
        const out = s.Output === undefined ? data : await evaluate(s.Output, b);
        await assign(s.Assign, b);
        data = out;
        break;
      }
      case 'Succeed':
        return { status: 'SUCCEEDED', path, calls };
      case 'Fail': {
        const b = bind({});
        return { status: 'FAILED', error: (await evaluate(s.Error, b)) as string, cause: (await evaluate(s.Cause, b)) as string, path, calls };
      }
      case 'Choice': {
        const b = bind({});
        let to = s.Default as string | undefined;
        for (const c of s.Choices as { Condition: string; Next: string }[]) {
          if ((await evaluate(c.Condition, b)) === true) {
            to = c.Next;
            break;
          }
        }
        if (to === undefined) throw new Error(`sim: no choice of ${name} matched (States.NoChoiceMatched)`);
        await assign(s.Assign, b);
        name = to;
        continue;
      }
      case 'Task': {
        const args = (await evaluate(s.Arguments, bind({}))) as Record<string, unknown>;
        const callback = String(s.Resource).endsWith('.waitForTaskToken');
        const call: TaskCall = { state: name, payload: (args.Payload ?? args) as Record<string, unknown>, callback };
        if (s.TimeoutSeconds !== undefined) call.timeoutSeconds = await evaluate(s.TimeoutSeconds, bind({}));
        calls.push(call);
        const a = answer(call);
        if ('result' in a) {
          // A callback task's result is the token's output; a plain Lambda invoke's is the invoke response.
          const result = callback ? a.result : { Payload: a.result, StatusCode: 200 };
          const b = bind({ result });
          const out = s.Output === undefined ? result : await evaluate(s.Output, b);
          await assign(s.Assign, b);
          data = out;
          break;
        }
        const catcher = ((s.Catch ?? []) as { ErrorEquals: string[]; Next: string; Output?: unknown; Assign?: unknown }[]).find((c) => matches(c.ErrorEquals, a.error));
        if (catcher === undefined) return { status: 'FAILED', error: a.error, cause: a.cause, path, calls };
        const errorOutput = { Error: a.error, Cause: a.cause };
        const b = bind({ errorOutput });
        const out = catcher.Output === undefined ? errorOutput : await evaluate(catcher.Output, b);
        await assign(catcher.Assign, b);
        data = out;
        name = catcher.Next;
        continue;
      }
      default:
        throw new Error(`sim: state type ${String(s.Type)} is not simulated`);
    }
    const to = next(s);
    if (to === null) return { status: 'SUCCEEDED', path, calls };
    name = to;
  }
  throw new Error(`sim: more than ${maxSteps} states: ${path.slice(-12).join(' > ')}`);
}
