// ONE-OFF, KEPT FOR THE RECORD. This script created conformance/statements.yaml on 2026-12-11 from the 122-point
// spec alignment table (the review page's `C` array, lines 822-952: [section, source, summary, target, shownBy,
// status]). It is not a gf command and is not meant to be run again: statements.yaml is now edited by hand and
// guarded by `gf statements`. Run as: npx tsx tools/conformance/seed.ts <review.html>
//
// What it does:
// - turns each row's source into the statements.yaml source forms (several sources; schema pointers), fixing the
//   rows whose source was off (see FIXES below and the task 6 report);
// - applies the per-row status, kind, milestone, carrier and tests decided in DECISIONS (from the review's `met`
//   / `limit`, the brief's status rules and the controller's rulings);
// - inserts the statements added after walking SPEC.md §1-§5.8 (ADDED);
// - reads every quote from the vendored spec with sourceText(). No quote is typed here.
// @anchor support: the one-off seed that created statements.yaml, kept for the record
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { sourceText, STATEMENTS_FILE, VENDOR_DIR } from './statements.ts';
import type { Statement } from './statements.ts';

type Row = [section: string, source: string, summary: string, target: string, shownBy: string, status: string];
type Decision = Partial<Omit<Statement, 'id' | 'quote' | 'section'>> & Pick<Statement, 'kind' | 'status'>;

// ---- test ids used below -----------------------------------------------------------------------------------
const LOAD = 'packages/tree/test/load.test.ts::';
const SCHEMA = 'packages/tree/test/schema.test.ts::validateSchemas > ';
const RES = 'packages/tree/test/resolve.test.ts::resolveWorker > ';
const RES_NP = 'packages/tree/test/resolve.test.ts::resolveWorker networkPolicy > ';
const RES_SC = 'packages/tree/test/resolve.test.ts::resolveScorer > ';
const RES_ROOT = 'packages/tree/test/resolve.test.ts::factory root level (top-level secrets, mcpServers, networkPolicy) > ';
const PASS = 'packages/tree/test/conformance.test.ts::conformance pass > ';
const FAIL = 'packages/tree/test/conformance.test.ts::conformance fail > ';
const cf = (...ids: string[]) => ids.map((i) => `crossfile:${i}`);

const tree = (tests: string[], kind: Statement['kind'] = 'format'): Decision => ({ kind, status: 'carried', carrier: 'tree', tests });
const resolve = (tests: string[], kind: Statement['kind'] = 'execution'): Decision => ({ kind, status: 'carried', carrier: 'tree.resolve', tests });
const planned = (milestone: number, kind: Statement['kind'] = 'execution'): Decision => ({ kind, status: 'planned', milestone });
const limit = (deviation: string, kind: Statement['kind'] = 'execution'): Decision => ({ kind, status: 'limit', deviation });

// ---- source fixes: the review row's source -> the sources it really has -------------------------------------
// Rows whose source was a schema file plus a property name, two lines, or a line that is not where the text is.
const FIXES: Record<number, string[]> = {
  6: ['SPEC.md:21-31'], // the review said 21-32; line 32 is the closing ``` fence, the eleven paths are 21-31
  27: ['schemas/common.schema.json#/$defs/harnessCommon/properties/model', 'schemas/common.schema.json#/$defs/clearableString'],
  28: ['schemas/common.schema.json#/$defs/harnessCommon/properties/reasoningLevel'],
  29: ['schemas/common.schema.json#/$defs/harnessAuth/properties/source'],
  30: ['schemas/common.schema.json#/$defs/harnessAuth/properties/source', 'schemas/common.schema.json#/$defs/harnessAuth/properties/secretName'],
  42: ['schemas/common.schema.json#/$defs/networkPolicy/properties/allowedHosts', 'schemas/common.schema.json#/$defs/networkPolicy/properties/deniedHosts'],
  // factory.schema.json#/properties/mcpServers is a bare $ref with no description; the text is at its target
  43: ['schemas/common.schema.json#/$defs/mcpServers'],
  // cloudProviders.aws and .gcp carry no description of their own; the one at #/$defs/cloudProviders covers both
  44: ['schemas/factory.schema.json#/$defs/cloudProviders'],
  45: ['schemas/factory.schema.json#/$defs/cloudProviders'],
  46: ['schemas/factory.schema.json#/properties/integrations', 'schemas/factory.schema.json#/properties/integrations/items/properties/type'],
  47: ['schemas/factory.schema.json#/properties/scorerDefaults'],
  // "blueprint (optional)": optional because SPEC.md:96 lists the required keys and blueprint is not one of them
  55: ['SPEC.md:96', 'schemas/factory.schema.json#/$defs/blueprint'],
  71: ['schemas/factory.schema.json#/$defs/blueprintEdges/oneOf/1/items/properties/when'],
  78: ['schemas/factory.schema.json#/$defs/blueprintGate/properties/prompt'],
  79: ['schemas/factory.schema.json#/$defs/blueprintStage/properties/displayName', 'schemas/factory.schema.json#/$defs/blueprintStage/properties/description'],
  // "automation.schema.json": the schema root says nothing of overrides; the chain (SPEC.md:70) and the list of
  // per-run overrides (SPEC.md:134) do
  83: ['SPEC.md:70', 'SPEC.md:134'],
  88: ['schemas/automation.schema.json#/properties/enabled'],
  92: ['schemas/runner.schema.json#/properties/platform/properties/linux/properties/registryCredentialSecretName'],
  93: ['schemas/runner.schema.json#/properties/setupCommands'],
  94: ['schemas/runner.schema.json#/properties/instanceShape'],
  95: ['schemas/runner.schema.json#/properties/platform/properties/arch'],
  99: ['schemas/runner.schema.json#/properties/capabilities/properties/computerUse'],
  102: ['SPEC.md:145', 'SPEC.md:147'],
  105: ['schemas/webhook.schema.json#/properties/enabled'],
  112: ['schemas/scorer.schema.json#/properties/passingScore'],
  114: ['schemas/scorer.schema.json#/properties/model', 'SPEC.md:71'],
  118: [
    'schemas/benchmark-task.schema.json#/properties/title',
    'schemas/benchmark-task.schema.json#/properties/prompt',
    'schemas/benchmark-task.schema.json#/properties/successCriteria',
    'schemas/benchmark-task.schema.json#/properties/tags',
  ],
  119: ['schemas/benchmark-suite.schema.json#/properties/correctnessScorer'],
};

// ---- per-row decisions (1-based row number in the review's order) -------------------------------------------
const DECISIONS: Record<number, Decision> = {
  // §1-§3
  1: tree(['schema:factory']),
  2: tree(['schema:factory', `${SCHEMA}reports an unknown top-level key in factory.yaml with its location`]),
  3: tree([`${SCHEMA}accepts x-glass-factory extension keys`]),
  4: tree([`${LOAD}loadTree > loads a small tree into the Tree shape`, `${LOAD}loadTree > missing factory.yaml throws`]),
  5: tree([`${LOAD}symlinks > a symlink in the tree is a tree.symlink warning and is not followed`, `${LOAD}symlinks > a linked factory.yaml is not followed, so the tree has no factory.yaml and loading throws`]),
  6: tree([`${LOAD}loadTree > loads a small tree into the Tree shape`, `${LOAD}loadTree > finds skills/ nested at any depth, sorted by directory`, `${SCHEMA}maps every resource kind to its schema`]),
  7: tree([`${LOAD}loadTree > loads a small tree into the Tree shape`]),
  8: tree(cf('scorers.name-unique', 'benchmarks.name-unique'), 'cross-file'),
  9: tree(cf('benchmarks.tasks-match'), 'cross-file'),
  10: tree([
    `${LOAD}loadTree > a duplicate key in factory.yaml is a parse error citing SPEC.md §3`,
    `${LOAD}loadTree > duplicate keys are rejected in every YAML file and in frontmatter`,
    `${LOAD}loadTree > a YAML file that is not a single mapping is a parse error`,
  ]),
  11: tree([
    `${LOAD}loadTree > a worker.md without an opening --- is a parse error, and the tree still loads`,
    `${LOAD}loadTree > automation.md and scorer.md also require the opening fence; SKILL.md does not`,
    `${LOAD}loadTree > an unclosed fence and non-mapping frontmatter are parse errors`,
    `${LOAD}parseFrontmatter > splits meta and body; empty frontmatter is {}`,
  ]),
  12: tree([`${LOAD}parseFrontmatter > splits meta and body; empty frontmatter is {}`]),
  13: planned(2),
  14: planned(2),
  15: tree(cf('scorers.body-empty'), 'cross-file'),
  16: tree([`${LOAD}loadTree > a CRLF + BOM worker.md loads exactly like its LF twin`, `${LOAD}loadTree > a CRLF + BOM factory.yaml loads like its LF twin`]),
  // §4
  17: resolve([`${RES}automation level overrides the worker; model and harness are exclusive per level`, `${RES}omitted inherits (§4 "Omitted field: Inherits from the parent level")`]),
  18: resolve([`${RES_SC}scorers do not inherit model from workerDefaults`, `${RES_SC}scorer inherits model, runner, secrets, mcpServers from scorerDefaults; scorer level replaces`]),
  19: resolve([`${RES}omitted inherits (§4 "Omitted field: Inherits from the parent level")`]),
  20: resolve([`${RES}null on model, runner, networkPolicy and harness.type inherits`]),
  21: resolve([`${RES}null on reasoningLevel and auth clears the inherited value`]),
  22: resolve([`${RES}mcpServers declared lower replaces, {} clears; secrets likewise, [] clears`]),
  23: resolve([`${RES}automation requiredRepos add to the worker's, deduped by owner/name/codeForge`]),
  24: tree(['schema:common', 'schema:factory', `${RES}automation level overrides the worker; model and harness are exclusive per level`]),
  25: resolve([`${RES}DEFAULT_HARNESS is claude-code`, `${RES}model shorthand selects the default harness`]),
  26: resolve([`${RES}a sparse harness override changes only the fields it names`, ...cf('runtime.harness-unsupported')]),
  27: {
    kind: 'execution', status: 'gap-fill', deviation: 'D-10', carrier: 'tree.resolve',
    tests: [`${RES}harness model "" keeps "" (the harness default)`, `${RES}null on model, runner, networkPolicy and harness.type inherits`],
    summary: '`harness.model` names the model; `""` defers to the harness default. The property says null inherits, but the `clearableString` it refers to says null clears. The resolver follows the property and §4 prose: null inherits.',
  },
  28: planned(2),
  29: planned(4),
  30: { ...limit('L-1'), summary: '`auth.source: secret` with `secretName` uses a managed secret. Not offered: the sandbox allows no model key, so a tree that uses it is refused in plain words.' },
  31: tree([`${LOAD}loadTree > finds skills/ nested at any depth, sorted by directory`]),
  32: planned(2),
  33: planned(2, 'prose-judged'),
  34: planned(2),
  // §5.1
  35: tree(['schema:factory']),
  36: { ...limit('L-2'), summary: 'A tree may name any code forge. This runtime prepares repositories through GitHub only, so a tree on another forge is valid but not deployable here.' },
  37: planned(6),
  38: tree(cf('factory.required-repos-match'), 'cross-file'),
  39: planned(4),
  40: planned(4),
  41: resolve([`${RES}null on model, runner, networkPolicy and harness.type inherits`, `${RES_NP}the factory-level networkPolicy (where the schema puts it) reaches a worker that declares none`, `${RES}nothing declared resolves to explicit nulls with source default`]),
  42: planned(4),
  43: {
    kind: 'silent', status: 'gap-fill', deviation: 'D-9', carrier: 'tree.resolve',
    tests: [`${RES_ROOT}scorerDefaults and workerDefaults override the factory root`],
    summary: 'MCP servers may be attached at the factory level. The spec does not say who inherits them; this runtime makes the factory level the root of both chains, so lower levels replace it.',
  },
  44: planned(4),
  45: { ...limit('L-3'), summary: 'GCP workload identity federation (`cloudProviders.gcp`) is valid in a tree but not offered by this runtime.' },
  46: { ...limit('L-4'), summary: '`integrations` attach external providers by `type`. Valid in a tree, but this runtime offers only its own event providers, so any integration is refused.' },
  47: resolve([`${RES_SC}scorer inherits model, runner, secrets, mcpServers from scorerDefaults; scorer level replaces`]),
  // §5.2
  48: tree(cf('workers.at-least-one'), 'cross-file'),
  49: tree(cf('workers.one-foreman'), 'cross-file'),
  50: planned(2),
  51: planned(2),
  52: planned(2),
  53: { ...tree(cf('workers.spawnable-by-unknown'), 'cross-file'), summary: 'Every name in a non-empty `spawnableBy` list must be a worker directory name.' },
  54: tree(cf('workers.spawnable-by-with-blueprint'), 'cross-file'),
  55: tree(['schema:factory', `${PASS}no-blueprint-spawnable has no error finding`]),
  56: tree(cf('workers.runner-missing'), 'cross-file'),
  57: resolve([`${RES}automation level overrides the worker; model and harness are exclusive per level`, `${RES_NP}a worker's own policy replaces the inherited one (no merge); {} replaces too (deny all)`, `${RES}mcpServers declared lower replaces, {} clears; secrets likewise, [] clears`]),
  // §5.3
  58: tree(cf('blueprint.root-worker-foreman'), 'cross-file'),
  59: tree(cf('blueprint.leaf-needs-prompt', 'blueprint.prompt-file-missing'), 'cross-file'),
  60: tree(['schema:factory', `${PASS}blueprint-nested has no error finding`]),
  61: tree(['schema:factory', ...cf('blueprint.stage-name-unique', 'blueprint.stage-name-reserved')], 'cross-file'),
  62: planned(2),
  63: planned(2),
  64: planned(2),
  65: planned(2),
  66: planned(4),
  67: tree(cf('blueprint.containment-acyclic', 'blueprint.foreman-nested'), 'cross-file'),
  68: tree(cf('blueprint.start-target'), 'cross-file'),
  69: tree(cf('blueprint.edge-target'), 'cross-file'),
  70: planned(2),
  71: planned(2, 'prose-judged'),
  72: tree([...cf('blueprint.end-reachable'), `${FAIL}end must be reachable in a nested scope too`], 'cross-file'),
  73: tree([`${PASS}disconnected-stage has no error finding`, `${PASS}automation-stage has no error finding`], 'cross-file'),
  74: planned(2),
  75: planned(2, 'prose-judged'),
  76: planned(2, 'prose-judged'),
  77: planned(2, 'prose-judged'),
  78: planned(3),
  79: planned(3, 'format'),
  // §5.4
  80: tree(['schema:automation']),
  81: tree(['schema:automation', ...cf('automations.worker-missing')], 'cross-file'),
  82: tree(cf('automations.stage-needs-blueprint', 'automations.stage-missing', 'automations.stage-overrides'), 'cross-file'),
  83: resolve([`${RES}automation level overrides the worker; model and harness are exclusive per level`, `${RES}automation requiredRepos add to the worker's, deduped by owner/name/codeForge`]),
  84: planned(2),
  85: planned(1, 'silent'),
  86: tree(cf('automations.schedule-cron'), 'cross-file'),
  87: tree(cf('automations.schedule-unnamed', 'automations.schedule-on-non-schedule'), 'cross-file'),
  88: planned(2),
  // §5.5
  89: planned(4),
  90: planned(4),
  91: tree(cf('runners.linux-image', 'runners.platform-mix'), 'cross-file'),
  92: planned(4),
  93: planned(4),
  94: planned(4),
  95: planned(4),
  96: { ...limit('L-5'), summary: 'A runner applies to every worker run, the foreman\'s included. The foreman runs where `instanceShape` maps only onto coarser sizes, so a shape that cannot be honoured is a limit.' },
  97: { ...limit('L-6'), summary: 'macOS runners are valid in a tree but not offered: the sandbox has no macOS hosts.' },
  98: { ...limit('L-7'), summary: 'Windows runners are valid in a tree but not offered in this sandbox.' },
  99: { ...limit('L-8'), summary: '`computerUse` asks for GUI tooling in the sandbox. Valid in a tree, not offered in the first build.' },
  // §5.6
  100: planned(4),
  101: planned(4),
  102: tree(cf('webhooks.signature-scheme'), 'cross-file'),
  103: tree(['schema:webhook']),
  104: tree(cf('webhooks.delivery-header'), 'cross-file'),
  105: planned(4),
  106: planned(4),
  // §5.7
  107: planned(7, 'prose-judged'),
  108: planned(7, 'prose-judged'),
  109: tree(cf('scorers.target-one', 'scorers.workers-missing', 'scorers.stages-missing'), 'cross-file'),
  110: tree(cf('scorers.name-unique'), 'cross-file'),
  111: tree(['schema:scorer', ...cf('scorers.labels')], 'cross-file'),
  112: planned(7),
  113: planned(7),
  114: resolve(['schema:scorer', `${RES_SC}scorer inherits model, runner, secrets, mcpServers from scorerDefaults; scorer level replaces`]),
  // §5.8
  115: tree(cf('benchmarks.name-unique', 'benchmarks.target-one'), 'cross-file'),
  116: tree(cf('benchmarks.tasks-match'), 'cross-file'),
  117: tree([...cf('benchmarks.config-worker-missing', 'benchmarks.config-name-unique'), `${RES}benchmark overrides apply last with the same model-vs-harness rules (R6)`], 'cross-file'),
  118: planned(7),
  119: planned(7),
  120: tree(cf('benchmarks.repo-ref-sha'), 'cross-file'),
  121: planned(7),
  122: planned(7),
};

// ---- statements added after walking SPEC.md §1-§5.8, inserted after the given row -------------------------------
interface Added extends Decision {
  after: number;
  section: string;
  sources: string[];
  summary: string;
}
const ADDED: Added[] = [
  {
    // D-9 (controller ruling): the root level of both §4 chains. The spec starts the chains at workerDefaults and
    // scorerDefaults and is silent on factory.yaml's own top-level secrets, mcpServers and networkPolicy.
    after: 18, section: '4', sources: ['SPEC.md:70', 'SPEC.md:71'],
    summary: 'The chains start at `workerDefaults` and `scorerDefaults`; the spec does not place factory.yaml\'s top-level `secrets`, `mcpServers` and `networkPolicy`. This runtime makes them the root level of both chains, so a factory `networkPolicy: {}` also holds for scorers.',
    kind: 'silent', status: 'gap-fill', deviation: 'D-9', carrier: 'tree.resolve',
    tests: [
      `${RES_ROOT}a scorer under a factory networkPolicy: {} resolves to {} (deny all), not to null`,
      `${RES_ROOT}a worker under a factory networkPolicy: {} resolves to {} too`,
      `${RES_ROOT}factory secrets reach a worker that declares none; the worker's own list replaces them`,
      `${RES_ROOT}factory secrets reach a scorer that declares none; the scorer's own list replaces them`,
      `${RES_ROOT}scorerDefaults and workerDefaults override the factory root`,
    ],
  },
  {
    // SPEC.md:97 MUST: its only row (36) is the limit on forges other than GitHub; the MUST itself is carried.
    after: 36, section: '5.1', sources: ['SPEC.md:97'],
    summary: 'With more than one code forge, every repository must declare `codeForge`; with one, entries may omit it and inherit it.',
    ...tree(cf('factory.codeforge-required'), 'cross-file'),
  },
  {
    // SPEC.md:109: row 53 is the MUST (names exist, carried); the allowlist itself is enforced when a worker spawns.
    after: 53, section: '5.2', sources: ['SPEC.md:109'],
    summary: 'A non-empty `spawnableBy` is the exact allowlist: only the workers it names may spawn this worker.',
    ...planned(2),
  },
  {
    // SPEC.md:142 MUST NOTs: its only rows (97, 98) are the macOS and Windows limits; the check itself is carried.
    after: 96, section: '5.5', sources: ['SPEC.md:142'],
    summary: 'A macOS runner must not declare `platform.linux`; a Windows runner must declare neither `platform.linux` nor `platform.mac`.',
    ...tree(cf('runners.platform-mix'), 'cross-file'),
  },
];

const ORDER: Array<keyof Statement> = ['id', 'section', 'sources', 'quote', 'summary', 'kind', 'status', 'milestone', 'carrier', 'tests', 'deviation'];

/** The review page's rows, read from its `C` array. */
export function readRows(html: string): Row[] {
  const lines = fs.readFileSync(html, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('const A='));
  const end = lines.findIndex((l, i) => i > start && l === '];');
  if (start < 0 || end < 0) throw new Error(`${html}: no spec point table found`);
  return new Function(`${lines.slice(start, end + 1).join('\n')}\nreturn C;`)() as Row[];
}

/** "SPEC.md:145, 147" -> ["SPEC.md:145", "SPEC.md:147"]; any other line source is kept. */
function convert(n: number, raw: string): string[] {
  if (FIXES[n]) return FIXES[n]!;
  const m = /^(SPEC\.md|docs\/[\w.-]+\.md):([\d-]+(?:,\s*[\d-]+)*)$/.exec(raw);
  if (!m) throw new Error(`row ${n}: no source form for ${JSON.stringify(raw)}; add it to FIXES`);
  return m[2]!.split(/,\s*/).map((l) => `${m[1]}:${l}`);
}

export function seed(rows: Row[], vendorDir: string = VENDOR_DIR): Statement[] {
  if (rows.length !== 122) throw new Error(`expected 122 rows, found ${rows.length}`);
  const out: Array<Omit<Statement, 'id' | 'quote'>> = [];
  rows.forEach(([section, source, summary, , , status], k) => {
    const n = k + 1;
    const d = DECISIONS[n];
    if (!d) throw new Error(`row ${n}: no decision`);
    if ((status === 'limit') !== (d.status === 'limit')) throw new Error(`row ${n}: review status ${status}, decision ${d.status}`);
    out.push({ section, summary, ...d, sources: d.sources ?? convert(n, source) });
    for (const { after, ...a } of ADDED.filter((x) => x.after === n)) out.push(a);
  });
  return out.map((s, i) => {
    const full = { ...s, id: `S-${String(i + 1).padStart(3, '0')}`, quote: s.sources.map((src) => sourceText(vendorDir, src)).join('\n') } as Statement;
    return Object.fromEntries(ORDER.filter((key) => full[key] !== undefined).map((key) => [key, full[key]])) as unknown as Statement;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const html = process.argv[2];
  if (!html) throw new Error('usage: npx tsx tools/conformance/seed.ts <review.html>');
  const statements = seed(readRows(html));
  const header = [
    '# Every normative statement of the vendored Open Factory Spec (vendor/open-factory-spec), one entry each.',
    '# quote is verbatim: the source line(s) trimmed and joined with newlines, or the schema description at the pointer.',
    '# Checked by `gf statements`. Seeded on 2026-12-11 by tools/conformance/seed.ts; edited by hand since.',
    '',
  ].join('\n');
  fs.writeFileSync(STATEMENTS_FILE, header + YAML.stringify(statements, { lineWidth: 0 }));
  process.stdout.write(`wrote ${statements.length} statements to ${STATEMENTS_FILE}\n`);
}
