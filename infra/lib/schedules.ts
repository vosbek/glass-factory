// Schedule expressions: a tree's cron (SPEC.md §5.4: five fields, read in UTC, or a standard descriptor) as an
// EventBridge Scheduler expression, and the name of each trigger's schedule.
// @anchor support: turns each cron trigger's UTC cron into the EventBridge Scheduler expression that fires it
import { createHash } from 'node:crypto';

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const;

interface Field {
  name: string;
  min: number;
  max: number;
  /** Names a value may be written as, from `min` on (months JAN.., days SUN..). */
  names?: readonly string[];
}

const FIELDS: Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS },
  // 0 and 7 are both Sunday in cron.
  { name: 'day-of-week', min: 0, max: 7, names: DAYS },
];

const DESCRIPTORS: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};

const refuse = (cron: string, why: string): Error => new Error(`schedule.cron: "${cron}" cannot be an EventBridge Scheduler expression: ${why}`);

/** The values one cron field selects, or refuses the field naming it. */
function values(cron: string, f: Field, text: string): Set<number> {
  const bad = () => refuse(cron, `the ${f.name} field "${text}" is not a value, range, list or step from ${f.min} to ${f.max}`);
  const value = (s: string): number => {
    const i = f.names?.indexOf(s.toUpperCase() as never) ?? -1;
    if (i >= 0) return i + (f.min === 0 ? 0 : f.min);
    if (!/^\d+$/.test(s)) throw bad();
    const n = Number(s);
    if (n < f.min || n > f.max) throw bad();
    return n;
  };
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (m === null) throw bad();
    const [, range, stepText] = m;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) throw bad();
    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = f.min;
      hi = f.name === 'day-of-week' ? 6 : f.max;
    } else if (range!.includes('-')) {
      const [a, b, ...rest] = range!.split('-');
      if (rest.length > 0 || a === undefined || b === undefined) throw bad();
      lo = value(a);
      hi = value(b);
      if (lo > hi) throw bad();
    } else {
      lo = value(range!);
      hi = stepText === undefined ? lo : f.max;
    }
    for (let n = lo; n <= hi; n += step) out.add(f.name === 'day-of-week' ? n % 7 : n);
  }
  return out;
}

/** A set of values as EventBridge writes them: `*` for all, else a list, runs of three or more as a range. */
function render(set: Set<number>, f: Field): string {
  const all = f.name === 'day-of-week' ? 7 : f.max - f.min + 1;
  if (set.size === all) return '*';
  const label = (n: number) => (f.name === 'day-of-week' ? DAYS[n]! : String(n));
  const sorted = [...set].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    if (j - i >= 2) parts.push(`${label(sorted[i]!)}-${label(sorted[j]!)}`);
    else for (let k = i; k <= j; k++) parts.push(label(sorted[k]!));
    i = j + 1;
  }
  return parts.join(',');
}

/** `@every <duration>` (`1h30m`, `90s`) as `rate(n unit)`, in whole minutes of at least one. */
function every(cron: string, text: string): string {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text);
  if (text === '' || m === null) throw refuse(cron, `"${text}" is not a duration such as 30m or 1h30m`);
  const seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  if (seconds < 60) throw refuse(cron, 'a rate must be at least a minute');
  if (seconds % 60 !== 0) throw refuse(cron, 'a rate must be whole minutes');
  const minutes = seconds / 60;
  const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `rate(${n} ${unit}${n === 1 ? '' : 's'})`;
}

/**
 * The EventBridge Scheduler expression of a tree's cron, which SPEC.md §5.4 reads in UTC (the schedule sets timezone
 * UTC): five fields, or a standard descriptor (`@daily`, `@every 1h`).
 * - EventBridge needs `?` in exactly one of day-of-month and day-of-week, so the unrestricted one (`*`) becomes `?`.
 *   Cron fires when either restricted day field matches; EventBridge cannot say that, so both restricted is refused.
 * - Days of the week are written by name (SUN..SAT): cron counts 0-7 with Sunday as 0 and 7, EventBridge 1-7 with
 *   Sunday as 1, and names mean the same in both. Steps are written out as lists (EventBridge takes no step there).
 * Anything EventBridge cannot express is refused (`schedule.cron`), naming the cron.
 */
export function toScheduleExpression(cron: string): string {
  const text = cron.trim();
  if (text.startsWith('@')) {
    const [word, ...rest] = text.split(/\s+/);
    if (word === '@every') return every(cron, rest.join(''));
    const five = DESCRIPTORS[word!.toLowerCase()];
    if (five === undefined || rest.length > 0) throw refuse(cron, `${word} is not a descriptor Scheduler can express (@yearly, @monthly, @weekly, @daily, @hourly, @every <duration>)`);
    return toScheduleExpression(five);
  }
  const parts = text === '' ? [] : text.split(/\s+/);
  if (parts.length !== 5) throw refuse(cron, `a cron has five fields (minute hour day-of-month month day-of-week), not ${parts.length}`);
  const sets = parts.map((p, i) => values(cron, FIELDS[i]!, p));
  const [minute, hour, dom, month, dow] = sets.map((s, i) => render(s, FIELDS[i]!)) as [string, string, string, string, string];
  const domAll = parts[2] === '*';
  const dowAll = parts[4] === '*';
  if (!domAll && !dowAll) {
    throw refuse(cron, 'it restricts both day-of-month and day-of-week (cron fires when either matches; EventBridge needs ? in one of them)');
  }
  return dowAll ? `cron(${minute} ${hour} ${dom} ${month} ? *)` : `cron(${minute} ${hour} ? ${month} ${dow} *)`;
}

/**
 * The Scheduler name of a cron trigger's schedule: `<prefix>-<tree>-<automation>-<schedule>`, each character Scheduler
 * refuses as `-`, cut to fit 64, and the first 8 hex characters of the trigger's sha256 last, so two triggers that
 * read alike still get two names. The same trigger always gets the same name.
 */
export function scheduleName(prefix: string, s: { tree: string; automation: string; schedule: string | null }): string {
  const hash = createHash('sha256').update(`${s.tree}\n${s.automation}\n${s.schedule ?? ''}`).digest('hex').slice(0, 8);
  const body = [prefix, s.tree, s.automation, ...(s.schedule === null ? [] : [s.schedule])].join('-').replace(/[^0-9A-Za-z_.-]+/g, '-');
  return `${body.slice(0, 64 - hash.length - 1).replace(/-+$/, '')}-${hash}`;
}
