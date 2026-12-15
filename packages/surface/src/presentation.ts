// What a reviewer reads of the tree: a gate's prompt and the answers its `outputs` allow (S-081), and a stage's
// display label and description, which never replace its key (S-082). Every gate card and stage label of the read
// models comes from here.
// @anchor support: reviewer-facing projections of the compiled gate and the stage metadata in factory.yaml
import { gateAlternatives } from '@glass-factory/runtime';
import type { Gate } from '@glass-factory/runtime';

/** The gate's prompt exactly as the tree words it, and the alternatives its `outputs` declares. */
export function gateCard(gate: Pick<Gate, 'prompt' | 'outputs'>): { prompt: string; alternatives: string[] } {
  return { prompt: gate.prompt, alternatives: gateAlternatives(gate.outputs) };
}

/** Display metadata is optional. Lookup, event grouping and routes always use the mapping key. */
export function stageLabel(key: string, metadata: Record<string, unknown>): { key: string; label: string; description: string } {
  const { displayName, description } = metadata;
  return {
    key,
    label: typeof displayName === 'string' && displayName.trim() ? displayName : key,
    description: typeof description === 'string' ? description : '',
  };
}
