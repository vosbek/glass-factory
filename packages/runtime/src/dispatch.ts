// @anchor deviation D-6 D-16: matching keeps the event payload apart from the run prompt and compares trigger filter values as strings
import type { Tree } from '@glass-factory/tree';

export interface Entry {
  provider: string;
  event: string;
  fields: Record<string, string>;
  schedule?: string;
  text?: string;
  requester?: { id: string; name: string };
  excerpt?: string[];
}

export type Target = { kind: 'worker'; worker: string } | { kind: 'stage'; stage: string };

export interface Match {
  automation: string;
  target: Target;
  /** The automation body, unchanged. The triggering message never enters it (D-6). */
  prompt: string;
  payload: { requesterContent: true; text: string | null; requester: Entry['requester'] | null; excerpt: string[] };
  treeRef: { file: string };
}

const EXCERPT_CAP = 20;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const show = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(' | ') : String(v));

/** Why a filter does not hold for these fields, or null when it does. */
function filterWhyNot(filter: unknown, fields: Record<string, string>): string | null {
  if (!isRecord(filter)) return null;
  for (const [key, want] of Object.entries(filter)) {
    const have = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (have === undefined) return `filter key "${key}" wants "${show(want)}", but the entry has no field "${key}"`;
    const ok = Array.isArray(want) ? want.some((w) => String(w) === have) : String(want) === have;
    if (!ok) return `filter key "${key}" wants "${show(want)}", but the entry has "${have}"`;
  }
  return null;
}

/** Why one trigger does not match the entry (SPEC.md §5.4), or null when it does. */
function triggerWhyNot(trigger: unknown, entry: Entry): string | null {
  if (!isRecord(trigger)) return 'trigger is not a mapping';
  const label = `${String(trigger.provider)}/${String(trigger.event)}`;
  if (trigger.provider !== entry.provider || trigger.event !== entry.event) {
    return `trigger ${label} is not the entry ${entry.provider}/${entry.event}`;
  }
  if (entry.provider === 'schedule' && entry.event === 'cron_fired') {
    const name = isRecord(trigger.schedule) && typeof trigger.schedule.name === 'string' && trigger.schedule.name !== '' ? trigger.schedule.name : undefined;
    if (name !== entry.schedule) return `trigger ${label} has schedule name ${name === undefined ? '(none)' : `"${name}"`}, the entry has ${entry.schedule === undefined ? '(none)' : `"${entry.schedule}"`}`;
  }
  const f = filterWhyNot(trigger.filter, entry.fields);
  return f === null ? null : `trigger ${label}: ${f}`;
}

const triggersOf = (doc: Tree['automations'][string]): unknown[] => (Array.isArray(doc.meta.triggers) ? doc.meta.triggers : []);

/** One line per automation: whether it matches the entry and, when not, why (provider/event, filter key, disabled, schedule name). */
export function explainMatch(tree: Tree, entry: Entry): Array<{ automation: string; matched: boolean; reason: string }> {
  return Object.keys(tree.automations).sort().map((automation) => {
    const doc = tree.automations[automation]!;
    if (doc.meta.enabled === false) return { automation, matched: false, reason: 'disabled (enabled: false)' };
    const triggers = triggersOf(doc);
    if (triggers.length === 0) return { automation, matched: false, reason: 'no triggers' };
    const whys = triggers.map((t) => triggerWhyNot(t, entry));
    if (whys.some((w) => w === null)) return { automation, matched: true, reason: 'matches' };
    return { automation, matched: false, reason: whys.join('; ') };
  });
}

/** Match an incoming entry to the tree's automations (SPEC.md §5.4), in automation name order. */
export function matchEntry(tree: Tree, entry: Entry): Match[] {
  const foreman = Object.keys(tree.workers).sort().find((w) => tree.workers[w]!.meta.workerRole === 'foreman');
  const out: Match[] = [];
  for (const name of Object.keys(tree.automations).sort()) {
    const doc = tree.automations[name]!;
    if (doc.meta.enabled === false) continue;
    if (!triggersOf(doc).some((t) => triggerWhyNot(t, entry) === null)) continue;
    let target: Target;
    if (typeof doc.meta.stage === 'string') target = { kind: 'stage', stage: doc.meta.stage };
    else if (typeof doc.meta.worker === 'string') target = { kind: 'worker', worker: doc.meta.worker };
    else if (foreman !== undefined) target = { kind: 'worker', worker: foreman };
    else continue;
    out.push({
      automation: name,
      target,
      prompt: doc.body,
      payload: {
        requesterContent: true,
        text: entry.text ?? null,
        requester: entry.requester ?? null,
        excerpt: (entry.excerpt ?? []).slice(-EXCERPT_CAP),
      },
      treeRef: { file: `automations/${name}/automation.md` },
    });
  }
  return out;
}
