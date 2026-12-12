// The runner's one op: `session.step` hands a step of the step protocol to the worker host and answers with its
// response, synchronously. A step that failed answers with a step-error body that carries the events of what ran.
// @anchor support: the runner container's session.step op, which runs a step on the worker host
import { StepFailed } from '@glass-factory/runtime';
import type { StepErrorBody, StepHandler, StepRequest, StepResponse } from '@glass-factory/runtime';
import type { OpHandler } from './server.ts';

/**
 * `hostFor` finds the worker host for a step (in AWS: by the tree commit of the step's run). Every failure, finding the
 * host included, is a `step-error` body answered with 200, so the platform never turns it into a bare error and the
 * driver still records the events of the own tools that ran.
 */
export function runnerOps(hostFor: (req: StepRequest) => Promise<StepHandler>): Record<string, OpHandler> {
  return {
    'session.step': async (body): Promise<StepResponse | StepErrorBody> => {
      const req = body as unknown as StepRequest;
      try {
        return await (await hostFor(req)).handle(req);
      } catch (err) {
        if (err instanceof StepFailed) return { kind: 'step-error', message: err.message, events: err.events };
        return { kind: 'step-error', message: err instanceof Error ? err.message : String(err), events: [] };
      }
    },
  };
}
