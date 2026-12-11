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

function filterMatches(filter: unknown, fields: Record<string, string>): boolean {
  if (!isRecord(filter)) return true;
  return Object.entries(filter).every(([key, want]) => {
    const have = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (have === undefined) return false;
    return Array.isArray(want) ? want.some((w) => String(w) === have) : String(want) === have;
  });
}

function triggerMatches(trigger: unknown, entry: Entry): boolean {
  if (!isRecord(trigger) || trigger.provider !== entry.provider || trigger.event !== entry.event) return false;
  if (entry.provider === 'schedule' && entry.event === 'cron_fired') {
    const name = isRecord(trigger.schedule) && typeof trigger.schedule.name === 'string' && trigger.schedule.name !== '' ? trigger.schedule.name : undefined;
    if (name !== entry.schedule) return false;
  }
  return filterMatches(trigger.filter, entry.fields);
}

/** Match an incoming entry to the tree's automations (SPEC.md §5.4), in automation name order. */
export function matchEntry(tree: Tree, entry: Entry): Match[] {
  const foreman = Object.keys(tree.workers).sort().find((w) => tree.workers[w]!.meta.workerRole === 'foreman');
  const out: Match[] = [];
  for (const name of Object.keys(tree.automations).sort()) {
    const doc = tree.automations[name]!;
    if (doc.meta.enabled === false) continue;
    const triggers = Array.isArray(doc.meta.triggers) ? doc.meta.triggers : [];
    if (!triggers.some((t) => triggerMatches(t, entry))) continue;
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
        excerpt: (entry.excerpt ?? []).slice(0, EXCERPT_CAP),
      },
      treeRef: { file: `automations/${name}/automation.md` },
    });
  }
  return out;
}
