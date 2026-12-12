// The carrier's PublishEnd task: announce a run's end on EventBridge (`run.completed` or `run.stopped`, from source
// `glass-factory`), for whatever listens: notifications now, the Room later.
// @anchor support: publishes a run's end to EventBridge as run.completed or run.stopped
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { boot, consoleLog, isObj, need, note, RuleError } from './common.ts';
import type { Env, Log } from './common.ts';

export const EVENT_SOURCE = 'glass-factory';

export interface PublishEndDeps {
  client: EventBridgeClient;
  /** The event bus (`GF_EVENT_BUS`, default `default`). */
  eventBus: string;
  log?: Log;
}

/** The input is not a finished run: the carrier was wired wrong (do not retry). */
export class EventsBadInput extends RuleError {
  constructor(message: string) {
    super('events.bad-input', message);
  }
}

/** EventBridge did not take the event: worth a retry. */
export class EventsPublish extends RuleError {
  constructor(message: string) {
    super('events.publish', message);
  }
}

const badInput = (message: string) => new EventsBadInput(message);

/**
 * The PublishEnd task's Lambda. Its input is `{ run, tree, status, stopReason? }` with status `completed` or `stopped`;
 * it puts one event, detail-type `run.<status>`, detail `{ run, tree, status, stopReason }` (null when none). Throws
 * `EventsBadInput` (name `events.bad-input`) for anything else, and `EventsPublish` (`events.publish`) when EventBridge
 * did not take the event (the task retries that one).
 */
export function makePublishEnd(deps: PublishEndDeps): (event: unknown) => Promise<{ published: string }> {
  return async (event) => {
    if (!isObj(event)) throw badInput('the input is not an object');
    const { run, tree, status, stopReason } = event;
    if (typeof run !== 'string' || run === '') throw badInput('"run" is missing');
    if (typeof tree !== 'string' || tree === '') throw badInput(`run "${run}" has no "tree"`);
    if (status !== 'completed' && status !== 'stopped') throw badInput(`run "${run}" ended with status ${JSON.stringify(status)}, not completed or stopped`);
    if (stopReason !== undefined && stopReason !== null && typeof stopReason !== 'string') throw badInput(`run "${run}" has a stopReason that is not a string`);
    const detailType = `run.${status}`;
    const res = await deps.client.send(
      new PutEventsCommand({
        Entries: [{
          Source: EVENT_SOURCE, DetailType: detailType, EventBusName: deps.eventBus,
          Detail: JSON.stringify({ run, tree, status, stopReason: stopReason ?? null }),
        }],
      }),
    );
    if ((res.FailedEntryCount ?? 0) > 0) {
      const e = res.Entries?.[0];
      throw new EventsPublish(`EventBridge did not take ${detailType} of run "${run}": ${e?.ErrorCode ?? 'unknown'} ${e?.ErrorMessage ?? ''}`.trim());
    }
    note(deps.log, { lambda: 'publish-end', run, tree, status, published: detailType });
    return { published: detailType };
  };
}

/** The deps from the environment: `AWS_REGION` and `GF_EVENT_BUS` (optional). */
export function publishEndDepsFromEnv(env: Env): PublishEndDeps {
  const region = need(env, 'AWS_REGION');
  const bus = env.GF_EVENT_BUS?.trim();
  return { client: new EventBridgeClient({ region }), eventBus: bus === undefined || bus === '' ? 'default' : bus, log: consoleLog };
}

const live = boot(() => makePublishEnd(publishEndDepsFromEnv(process.env)));
export const handler = (event: unknown): Promise<{ published: string }> => live()(event);
