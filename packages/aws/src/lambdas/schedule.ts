// The schedule Lambda: the target of one EventBridge Scheduler schedule per cron trigger. Its input is
// `{ tree, automation, schedule?, scheduledTime }`: `schedule` is the trigger's `schedule.name` (absent for the one
// unnamed schedule an automation may have), and the schedule sets `scheduledTime` from `<aws.scheduler.scheduled-time>`.
// It starts the named automation's run with a schedule entry (`schedule/cron_fired`) under that trigger's name, and
// only that automation's, at the tree's published commit. Scheduler delivers at least once, so
// `tree/automation/scheduledTime[/schedule]` is the start's idempotency key: a repeated delivery of one firing names the
// same run and starts nothing new, while two schedules of one automation firing at the same instant are two runs.
// @anchor support: the EventBridge Scheduler target that starts a schedule automation's run, once per firing
import { createHash } from 'node:crypto';
import type { Entry } from '@glass-factory/runtime';
import { boot, isObj, note, ruleOf, RuleError } from './common.ts';
import { entryDepsFromEnv, EntryRefused, isTreeName, loadPublishedTree, startRunFromEntry } from './start-run.ts';
import type { EntryDeps } from './start-run.ts';

/** What a firing did: started its run, met a run it already started (`duplicate`), or skipped a disabled automation. */
export interface ScheduleResult {
  status: 'started' | 'duplicate' | 'skipped';
  runs: string[];
}

const badInput = (message: string) => new RuleError('schedule.bad-input', message);

/** An ISO-8601 time in UTC, as Scheduler writes `<aws.scheduler.scheduled-time>` (`2026-12-11T02:00:00Z`). */
const UTC_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;

/**
 * The firing's instant in canonical form (`toISOString`, milliseconds always written), or undefined when `s` is not
 * an ISO-8601 UTC time or names an impossible one (`2026-02-30`, `24:00:00`): it must round-trip to the same fields.
 */
function canonicalTime(s: string): string | undefined {
  const m = UTC_TIME.exec(s);
  if (m === null) return undefined;
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return undefined;
  const iso = new Date(t).toISOString();
  return iso === `${m[1]}.${(m[2] ?? '').padEnd(3, '0')}Z` ? iso : undefined;
}

/** The firing the schedule sent, or `schedule.bad-input`. */
function parseInput(v: unknown): { tree: string; automation: string; schedule: string | undefined; scheduledTime: string } {
  if (!isObj(v)) throw badInput('the schedule input must be { tree, automation, schedule?, scheduledTime }');
  const { tree, automation, schedule, scheduledTime } = v;
  if (typeof tree !== 'string' || !isTreeName(tree)) throw badInput('the schedule input has no "tree", or it is not a tree name');
  if (typeof automation !== 'string' || automation === '') throw badInput('the schedule input has no "automation"');
  if (schedule !== undefined && (typeof schedule !== 'string' || schedule === '')) throw badInput('"schedule", when given, is the trigger\'s schedule name');
  const canonical = typeof scheduledTime === 'string' ? canonicalTime(scheduledTime) : undefined;
  if (canonical === undefined) {
    throw badInput('the schedule input needs "scheduledTime", a real ISO-8601 time in UTC such as 2026-12-11T02:00:00Z (the schedule sets it from <aws.scheduler.scheduled-time>)');
  }
  return { tree, automation, schedule, scheduledTime: canonical };
}

const isCron = (t: unknown): t is Record<string, unknown> => isObj(t) && t.provider === 'schedule' && t.event === 'cron_fired';

/** A cron trigger's `schedule.name`, or undefined for an unnamed schedule. */
const scheduleName = (t: Record<string, unknown>): string | undefined =>
  isObj(t.schedule) && typeof t.schedule.name === 'string' && t.schedule.name !== '' ? t.schedule.name : undefined;

/**
 * The start's idempotency key for one firing (`scheduledTime` in canonical `toISOString` form, so two spellings of
 * one instant are one firing): a hash of `tree/automation/scheduledTime`, plus `/<schedule>` for a
 * named schedule, so it is always a valid key and two schedules of one automation never share a firing.
 */
export const firingIdempotencyKey = (tree: string, automation: string, scheduledTime: string, schedule?: string): string =>
  `schedule:${createHash('sha256').update(`${tree}/${automation}/${scheduledTime}${schedule === undefined ? '' : `/${schedule}`}`, 'utf8').digest('hex')}`;

/**
 * Starts the named automation's run for one firing. Refuses, as an error whose name is the rule (what Scheduler's
 * retry policy and dead-letter queue record): a malformed input (`schedule.bad-input`), an automation the tree does
 * not have, or with no cron trigger of the firing's schedule name (`schedule.unknown-automation`; an absent name picks
 * the automation's unnamed schedule), and every refusal of the start
 * (`tree.unpublished`, `run.infra-stale`, `run.start-failed`, …). A disabled automation is skipped, not refused: its
 * schedule lives until the next deploy removes it.
 */
export function makeSchedule(deps: EntryDeps): (input: unknown) => Promise<ScheduleResult> {
  return async (input) => {
    const firing = parseInput(input);
    const { tree, automation, schedule, scheduledTime } = firing;
    try {
      const pinned = await loadPublishedTree(deps, tree);
      const doc = Object.hasOwn(pinned.tree.automations, automation) ? pinned.tree.automations[automation] : undefined;
      const cron = Array.isArray(doc?.meta.triggers) ? doc.meta.triggers.find((t) => isCron(t) && scheduleName(t) === schedule) : undefined;
      if (doc === undefined || cron === undefined) {
        const which = schedule === undefined ? 'an unnamed schedule' : `schedule "${schedule}"`;
        throw new RuleError('schedule.unknown-automation', `tree "${tree}" at ${pinned.commit} has no automation "${automation}" with ${which}; redeploy to remove its schedule`);
      }
      if (doc.meta.enabled === false) {
        note(deps.log, { lambda: 'schedule', tree, automation, schedule, scheduledTime, skipped: 'automation.disabled' });
        return { status: 'skipped', runs: [] };
      }
      const entry: Entry = { provider: 'schedule', event: 'cron_fired', fields: {}, ...(schedule === undefined ? {} : { schedule }) };
      const started = await startRunFromEntry(deps, tree, entry, undefined, {
        pinned, only: automation, idempotencyKey: firingIdempotencyKey(tree, automation, scheduledTime, schedule),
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

/**
 * The Scheduler target. A configuration error fails every firing with its rule as the error's name (`config.missing`,
 * …), so the Lambda reports it as the `errorType`.
 */
export async function handler(input: unknown): Promise<ScheduleResult> {
  let run: (input: unknown) => Promise<ScheduleResult>;
  try {
    run = get();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const rule = /^[a-z][\w-]*(?:\.[\w-]+)+: /.test(message) ? ruleOf(err) : 'config.error';
    throw new RuleError(rule, message.startsWith(`${rule}: `) ? message.slice(rule.length + 2) : message);
  }
  return run(input);
}
