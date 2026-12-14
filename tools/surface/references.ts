// The resolver behind room references (Review Focus 6): a rule must be a statement of the spec graph, an event must be
// in the run it names, and an architecture key must be a node of either graph, with any definition or member present
// in that module's class detail. Whatever the caller sent besides the fields it names is dropped: the label is built
// here from the graphs, and the build is the one this server runs on, so a stored reference says which build it was
// made on. A run id is checked against its pattern before anything is read.
// @anchor support: resolves a room message's rule, event or architecture reference against the graphs, runs and code index
import path from 'node:path';
import { eventTitle, RULE_TITLES } from '@glass-factory/surface';
import type { ReferenceResolver, RoomReference, RunReader } from '@glass-factory/surface';
import { RUN_ID } from '../run/run-id.ts';
import type { ArchitectureData } from './architecture.ts';
import type { CodeIndex } from './code-index.ts';

/** The run ids a reference may name: exactly the ids `gf run` mints (ruling T6-1). */
export { RUN_ID };
const STATEMENT = /^S-\d{3,4}$/;
/** A definition or member name as the code index keys it (`static x`, `getter y` included). */
const NAME = /^(?:(?:static|getter|setter) )?[A-Za-z_$][\w$]{0,127}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

export class GraphReferenceResolver implements ReferenceResolver {
  private readonly architecture: ArchitectureData;
  private readonly reader: RunReader;
  private readonly codeIndex: CodeIndex;
  private readonly nodes: Map<string, { id: string; kind: string; label: string; source?: { file: string } }>;

  constructor(opts: { architecture: ArchitectureData; reader: RunReader; codeIndex: CodeIndex }) {
    this.architecture = opts.architecture;
    this.reader = opts.reader;
    this.codeIndex = opts.codeIndex;
    this.nodes = new Map([...opts.architecture.spec.nodes, ...opts.architecture.runtime.nodes].map((n) => [n.id, n]));
  }

  async resolve(input: unknown): Promise<RoomReference | null> {
    if (!isObj(input)) return null;
    const build = { runtimeCommit: this.architecture.commits.runtime, specCommit: this.architecture.commits.spec };
    switch (input.kind) {
      case 'rule': {
        const key = input.key;
        if (typeof key !== 'string' || !STATEMENT.test(key)) return null;
        const node = this.nodes.get(`spec:statement:${key}`);
        if (!node || node.kind !== 'statement') return null;
        const title = Object.hasOwn(RULE_TITLES, key) ? RULE_TITLES[key]! : node.label;
        return { kind: 'rule', key, label: `${key} ${title}`, build };
      }
      case 'event': {
        const { run, seq } = input;
        if (typeof run !== 'string' || !RUN_ID.test(run)) return null;
        if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
        const found = (await this.reader.events(run, seq)).find((e) => e.seq === seq);
        if (!found) return null;
        return { kind: 'event', run, seq, label: `Run ${run}, event ${seq}: ${eventTitle(found.kind)}`, build };
      }
      case 'architecture': {
        const { key, definition, member } = input;
        if (typeof key !== 'string') return null;
        const node = this.nodes.get(key);
        if (!node) return null;
        if (definition === undefined && member === undefined) return { kind: 'architecture', key, label: node.label, build };
        if (typeof definition !== 'string' || !NAME.test(definition)) return null;
        if (member !== undefined && (typeof member !== 'string' || !NAME.test(member))) return null;
        const file = node.source?.file;
        if (typeof file !== 'string') return null;
        const detail = await this.codeIndex(file);
        const def = detail?.definitions.find((d) => d.key === definition);
        if (!def) return null;
        if (member !== undefined && !def.members.some((m) => m.key === member)) return null;
        const name = member !== undefined ? `${definition}.${member}` : definition;
        return {
          kind: 'architecture',
          key,
          definition,
          ...(member !== undefined ? { member } : {}),
          label: `${name} in ${path.posix.basename(file)}`,
          build,
        };
      }
      default:
        return null;
    }
  }
}
