// The schedule Lambda: the target of one EventBridge Scheduler schedule per cron trigger. Its input is
// `{ tree, automation, scheduledTime }`, where the schedule sets `scheduledTime` from `<aws.scheduler.scheduled-time>`.
// It starts the named automation's run with a schedule entry (`schedule/cron_fired`), and only that automation's, at
// the tree's published commit. Scheduler delivers at least once, so `tree/automation/scheduledTime` is the start's
// idempotency key: a repeated delivery of one firing names the same run and starts nothing new.
// @anchor support: the EventBridge Scheduler target that starts a schedule automation's run, once per firing
import { createHash } from 'node:crypto';
import type { Entry } from '@glass-factory/runtime';
import { boot, isObj, note, RuleError } from './common.ts';
import { entryDepsFromEnv, EntryRefused, loadPublishedTree, startRunFromEntry } from './start-run.ts';
import type { EntryDeps } from './start-run.ts';

/** What a firing did: started its run, met a run it already started (`duplicate`), or skipped a disabled automation. */
export interface ScheduleResult {
  status: 'started' | 'duplicate' | 'skipped';
  runs: string[];
}

const badInput = (message: string) => new RuleError('schedule.bad-input', message);

/** The firing the schedule sent, or `schedule.bad-input`. */
function parseInput(v: unknown): { tree: string; automation: string; scheduledTime: string } {
  if (!isObj(v)) throw badInput('the schedule input must be { tree, automation, scheduledTime }');
  const { tree, automation, scheduledTime } = v;
  if (typeof tree !== 'string' || tree === '') throw badInput('the schedule input has no "tree"');
  if (typeof automation !== 'string' || automation === '') throw badInput('the schedule input has no "automation"');
  if (typeof scheduledTime !== 'string' || scheduledTime.length > 64 || !Number.isFinite(Date.parse(scheduledTime))) {
    throw badInput('the schedule input needs "scheduledTime", an ISO-8601 time (the schedule sets it from <aws.scheduler.scheduled-time>)');
  }
  return { tree, automation, scheduledTime };
}

const isCron = (t: unknown): t is Record<string, unknown> => isObj(t) && t.provider === 'schedule' && t.event === 'cron_fired';

/** The start's idempotency key for one firing: a hash of `tree/automation/scheduledTime`, always a valid key. */
export const firingIdempotencyKey = (tree: string, automation: string, scheduledTime: string): string =>
  `schedule:${createHash('sha256').update(`${tree}/${automation}/${scheduledTime}`, 'utf8').digest('hex')}`;

/**
 * Starts the named automation's run for one firing. Refuses, as an error whose name is the rule (what Scheduler's
 * retry policy and dead-letter queue record): a malformed input (`schedule.bad-input`), an automation the tree does
 * not have or that has no schedule trigger (`schedule.unknown-automation`), and every refusal of the start
 * (`tree.unpublished`, `run.infra-stale`, `run.start-failed`, …). A disabled automation is skipped, not refused: its
 * schedule lives until the next deploy removes it.
 */
export function makeSchedule(deps: EntryDeps): (input: unknown) => Promise<ScheduleResult> {
  return async (input) => {
    const firing = parseInput(input);
    const { tree, automation, scheduledTime } = firing;
    try {
      const pinned = await loadPublishedTree(deps, tree);
      const doc = Object.hasOwn(pinned.tree.automations, automation) ? pinned.tree.automations[automation] : undefined;
      const cron = Array.isArray(doc?.meta.triggers) ? doc.meta.triggers.find(isCron) : undefined;
      if (doc === undefined || cron === undefined) {
        throw new RuleError('schedule.unknown-automation', `tree "${tree}" at ${pinned.commit} has no schedule automation "${automation}"; redeploy to remove its schedule`);
      }
      if (doc.meta.enabled === false) {
        note(deps.log, { lambda: 'schedule', tree, automation, scheduledTime, skipped: 'automation.disabled' });
        return { status: 'skipped', runs: [] };
      }
      const name = isObj(cron.schedule) && typeof cron.schedule.name === 'string' && cron.schedule.name !== '' ? cron.schedule.name : undefined;
      const entry: Entry = { provider: 'schedule', event: 'cron_fired', fields: {}, ...(name === undefined ? {} : { schedule: name }) };
      const started = await startRunFromEntry(deps, tree, entry, undefined, {
        pinned, only: automation, idempotencyKey: firingIdempotencyKey(tree, automation, scheduledTime),
      });
      return { status: 'started', runs: started.runs };
    } catch (err) {
      if (err instanceof EntryRefused) {
        // The run of this firing exists already: a repeated delivery, after the run may have ended.
        if (err.rule === 'run.duplicate' && Array.isArray(err.extra.runs)) {
          note(deps.log, { lambda: 'schedule', tree, automation, scheduledTime, duplicate: true });
          return { status: 'duplicate', runs: err.extra.runs as string[] };
        }
        note(deps.log, { lambda: 'schedule', tree, automation, scheduledTime, refused: err.rule });
        throw new RuleError(err.rule, err.message);
      }
      throw err;
    }
  };
}

const get = boot(() => makeSchedule(entryDepsFromEnv(process.env)));

/** The Scheduler target. A configuration error fails every firing with its rule (`config.missing`, …). */
export const handler = (input: unknown): Promise<ScheduleResult> => get()(input);
