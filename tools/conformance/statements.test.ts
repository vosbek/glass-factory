import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { main } from '../gf.ts';
import '../commands.ts';
import { deviationStatuses } from './deviations.ts';
import { collectTestIds, LINE_SOURCE, lintStatements, loadStatements, NORMATIVE, runStatements, sourceText, totals, VENDOR_DIR } from './statements.ts';
import type { Statement } from './statements.ts';

// A small invented vendor directory, so the tests do not depend on the wording of the real spec.
let vendor: string;
let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-statements-'));
  vendor = path.join(tmp, 'vendor');
  fs.mkdirSync(path.join(vendor, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(vendor, 'schemas'), { recursive: true });
  fs.writeFileSync(path.join(vendor, 'SPEC.md'), ['# Spec', '', '- A widget MUST be blue.  ', '- It MAY be large.', '  continued here.', ''].join('\n'));
  fs.writeFileSync(path.join(vendor, 'docs', 'widgets.md'), '# Widgets\r\nWidgets are useful.\r\n');
  fs.writeFileSync(
    path.join(vendor, 'schemas', 'widget.schema.json'),
    JSON.stringify({ description: 'A widget.', properties: { 'a/b': { description: 'Slash key.' }, colour: { description: 'The colour of the widget.' }, bare: { type: 'string' } } }),
  );
});

afterEach(() => vi.restoreAllMocks());

const ok = (s: Partial<Statement> = {}): Statement => ({
  id: 'S-001',
  section: '5.1',
  sources: ['SPEC.md:3'],
  quote: '- A widget MUST be blue.',
  summary: 'Widgets are blue.',
  kind: 'format',
  status: 'carried',
  carrier: 'tree',
  tests: ['crossfile:widgets.blue'],
  ...s,
});
const TEST_IDS = new Set(['crossfile:widgets.blue', 'schema:widget', 'tools/x.test.ts::x > y']);
const lint = (ss: Statement[], o: { strict?: boolean; deviationIds?: Map<string, 'approved' | 'proposed'> } = {}) =>
  lintStatements(ss, vendor, { strict: o.strict ?? false, testIds: TEST_IDS, deviationIds: o.deviationIds ?? new Map() });
const rules = (fs: { rule: string }[]) => fs.map((f) => f.rule);

describe('sourceText', () => {
  it('reads one line, trimmed', () => expect(sourceText(vendor, 'SPEC.md:3')).toBe('- A widget MUST be blue.'));
  it('joins a range of lines, each trimmed, with newlines', () => expect(sourceText(vendor, 'SPEC.md:4-5')).toBe('- It MAY be large.\ncontinued here.'));
  it('reads a docs file with CRLF line endings', () => expect(sourceText(vendor, 'docs/widgets.md:2')).toBe('Widgets are useful.'));
  it('ignores a byte order mark on the first line', () => {
    fs.writeFileSync(path.join(vendor, 'docs', 'bom.md'), `${String.fromCharCode(0xfeff)}First line.\n`);
    expect(sourceText(vendor, 'docs/bom.md:1')).toBe('First line.');
  });
  it('reads the description at a schema pointer, root and ~1-escaped keys included', () => {
    expect(sourceText(vendor, 'schemas/widget.schema.json#/properties/colour')).toBe('The colour of the widget.');
    expect(sourceText(vendor, 'schemas/widget.schema.json#')).toBe('A widget.');
    expect(sourceText(vendor, 'schemas/widget.schema.json#/properties/a~1b')).toBe('Slash key.');
  });
  it('throws, saying why, for a line past the end, a pointer with no description, or a malformed source', () => {
    expect(() => sourceText(vendor, 'SPEC.md:99')).toThrow(/line 99/);
    expect(() => sourceText(vendor, 'schemas/widget.schema.json#/properties/bare')).toThrow(/no description/);
    expect(() => sourceText(vendor, 'schemas/widget.schema.json#/properties/nope')).toThrow(/no description/);
    expect(() => sourceText(vendor, 'README.md:1')).toThrow(/not a valid source/);
    expect(() => sourceText(vendor, 'SPEC.md:5-4')).toThrow(/not a valid source/);
  });
});

describe('lintStatements', () => {
  it('a quote that matches its line passes', () => expect(lint([ok()])).toEqual([]));

  it('a quote that does not match gives statements.quote naming the id and the source', () => {
    const f = lint([ok({ quote: '- A widget MUST be red.' })]);
    expect(rules(f)).toEqual(['statements.quote']);
    expect(f[0]!.level).toBe('error');
    expect(f[0]!.path).toBe('S-001');
    expect(f[0]!.message).toContain('S-001');
    expect(f[0]!.message).toContain('SPEC.md:3');
  });

  it('a range source matches its joined lines', () => {
    expect(lint([ok({ sources: ['SPEC.md:4-5'], quote: '- It MAY be large.\ncontinued here.' })])).toEqual([]);
    expect(rules(lint([ok({ sources: ['SPEC.md:4-5'], quote: '- It MAY be large.' })]))).toEqual(['statements.quote']);
  });

  it('a schema pointer source matches the description there', () => {
    expect(lint([ok({ sources: ['schemas/widget.schema.json#/properties/colour'], quote: 'The colour of the widget.' })])).toEqual([]);
  });

  it('several sources match their texts joined with newlines; a mismatch names the source that is missing', () => {
    const two = ['SPEC.md:3', 'docs/widgets.md:2'];
    expect(lint([ok({ sources: two, quote: '- A widget MUST be blue.\nWidgets are useful.' })])).toEqual([]);
    const f = lint([ok({ sources: two, quote: '- A widget MUST be blue.\nWidgets are handy.' })]);
    expect(rules(f)).toEqual(['statements.quote']);
    expect(f[0]!.message).toContain('docs/widgets.md:2');
    expect(f[0]!.message).not.toContain('SPEC.md:3');
  });

  it('a source that cannot be read gives statements.quote saying why', () => {
    const f = lint([ok({ sources: ['SPEC.md:99'] })]);
    expect(rules(f)).toEqual(['statements.quote']);
    expect(f[0]!.message).toMatch(/S-001.*SPEC\.md:99/);
    // and the statement's other checks still run
    expect(rules(lint([ok({ sources: ['SPEC.md:99'], tests: [] })]))).toEqual(['statements.quote', 'statements.tests']);
  });

  it('carried without tests gives statements.tests', () => {
    expect(rules(lint([ok({ tests: undefined })]))).toEqual(['statements.tests']);
    expect(rules(lint([ok({ tests: [] })]))).toEqual(['statements.tests']);
  });

  it('a carried statement whose only tests are schema: ids gives statements.tests; one real test beside them passes', () => {
    const f = lint([ok({ tests: ['schema:widget'] })]);
    expect(rules(f)).toEqual(['statements.tests']);
    expect(f[0]!.message).toMatch(/schema: ids alone prove nothing/);
    expect(lint([ok({ tests: ['schema:widget', 'tools/x.test.ts::x > y'] })])).toEqual([]);
    expect(lint([ok({ status: 'planned', milestone: 2, carrier: undefined, tests: ['schema:widget'] })])).toEqual([]);
  });

  it('a test id that is not in testIds gives statements.tests, on any status', () => {
    const f = lint([ok({ tests: ['crossfile:widgets.blue', 'crossfile:widgets.red'] })]);
    expect(rules(f)).toEqual(['statements.tests']);
    expect(f[0]!.message).toContain('crossfile:widgets.red');
    expect(rules(lint([ok({ status: 'planned', milestone: 2, carrier: undefined, tests: ['schema:gadget'] })]))).toEqual(['statements.tests']);
  });

  it('limit without deviation gives statements.deviation', () => {
    const f = lint([ok({ status: 'limit', carrier: undefined, tests: undefined })]);
    expect(rules(f)).toEqual(['statements.deviation']);
    expect(f[0]!.level).toBe('error');
  });

  it('gap-fill, extension and deviation need a deviation id too; carried and planned do not', () => {
    for (const status of ['gap-fill', 'extension', 'deviation'] as const) {
      expect(rules(lint([ok({ status, carrier: undefined, tests: undefined })]))).toEqual(['statements.deviation']);
    }
    expect(lint([ok({ status: 'planned', milestone: 2, carrier: undefined, tests: undefined })])).toEqual([]);
  });

  it('a proposed deviation is an error with strict and a warning without', () => {
    const s = ok({ status: 'limit', deviation: 'L-1', carrier: undefined, tests: undefined });
    const deviationIds = new Map([['L-1', 'proposed' as const]]);
    const strict = lint([s], { strict: true, deviationIds });
    expect(rules(strict)).toEqual(['statements.deviation']);
    expect(strict[0]!.level).toBe('error');
    const loose = lint([s], { strict: false, deviationIds });
    expect(rules(loose)).toEqual(['statements.deviation']);
    expect(loose[0]!.level).toBe('warning');
    expect(loose[0]!.message).toContain('L-1');
  });

  it('an approved deviation passes; one missing from the log is a warning without strict and an error with it', () => {
    const s = ok({ status: 'gap-fill', deviation: 'D-9', carrier: undefined, tests: undefined });
    expect(lint([s], { strict: true, deviationIds: new Map([['D-9', 'approved']]) })).toEqual([]);
    const loose = lint([s]);
    expect(rules(loose)).toEqual(['statements.deviation']);
    expect(loose[0]!.level).toBe('warning');
    expect(loose[0]!.message).toMatch(/D-9.*not in DEVIATIONS\.md/);
    expect(lint([s], { strict: true })[0]!.level).toBe('error');
  });

  it('checks the fields: id form and uniqueness, section, kind, status, sources form, milestone, carrier, deviation form', () => {
    const f = (s: Partial<Statement>) => rules(lint([ok(s)]));
    expect(f({ id: 'S-1' })).toEqual(['statements.fields']);
    expect(rules(lint([ok(), ok()]))).toEqual(['statements.fields']);
    expect(f({ section: '6' })).toEqual(['statements.fields']);
    expect(f({ kind: 'vibes' as Statement['kind'] })).toEqual(['statements.fields']);
    expect(f({ status: 'met' as Statement['status'] })).toEqual(['statements.fields']);
    expect(f({ summary: '' })).toEqual(['statements.fields']);
    expect(f({ sources: [] })).toEqual(['statements.fields']);
    expect(f({ sources: ['README.md:1'] })).toEqual(['statements.fields']);
    expect(f({ status: 'planned', carrier: undefined, tests: undefined })).toEqual(['statements.fields']);
    expect(f({ status: 'planned', milestone: 10, carrier: undefined, tests: undefined })).toEqual(['statements.fields']);
    expect(f({ carrier: undefined })).toEqual(['statements.fields']);
    expect(f({ status: 'limit', deviation: 'X-1', carrier: undefined, tests: undefined })).toEqual(['statements.fields']);
  });

  it('every finding has rule, file, message, spec and level', () => {
    for (const x of lint([ok({ id: 'S-1', quote: 'no', tests: [] })])) {
      expect(x).toMatchObject({ file: 'conformance/statements.yaml', spec: expect.any(String), level: expect.stringMatching(/^(error|warning)$/) });
    }
  });
});

describe('loadStatements and deviationStatuses', () => {
  it('loads a YAML list and rejects a duplicate key or a non-list', () => {
    const f = path.join(tmp, 's.yaml');
    fs.writeFileSync(f, YAML.stringify([ok()]));
    expect(loadStatements(f)).toEqual([ok()]);
    fs.writeFileSync(f, 'id: S-001\nid: S-002\n');
    expect(() => loadStatements(f)).toThrow();
    fs.writeFileSync(f, 'id: S-001\n');
    expect(() => loadStatements(f)).toThrow(/list/);
  });

  it('reads ids and status from DEVIATIONS.md; a missing file is an empty map', () => {
    expect(deviationStatuses(path.join(tmp, 'none.md')).size).toBe(0);
    const f = path.join(tmp, 'DEVIATIONS.md');
    fs.writeFileSync(f, '# Deviations\n\n## D-1 · Caps\n- **Class:** extension\n- **Status:** approved\n\n## L-1 · macOS\n- **Class:** limit\n- **Status:** proposed\n');
    expect([...deviationStatuses(f)]).toEqual([['D-1', 'approved'], ['L-1', 'proposed']]);
  });
});

describe('conformance/statements.yaml', () => {
  it('test ids cover cross-file rules, schemas and vitest tests by file and full name', async () => {
    const ids = await collectTestIds();
    expect(ids).toContain('crossfile:blueprint.end-reachable');
    expect(ids).toContain('schema:factory');
    expect(ids).toContain('schema:benchmark-suite');
    expect(ids).toContain('tools/conformance/statements.test.ts::sourceText > reads one line, trimmed');
  });

  it('has no error finding against the vendored spec and this checkout\'s tests', async () => {
    const statements = loadStatements();
    const findings = lintStatements(statements, VENDOR_DIR, { strict: false, testIds: await collectTestIds(), deviationIds: deviationStatuses() });
    expect(findings.filter((f) => f.level === 'error')).toEqual([]);
    expect(statements.length).toBeGreaterThanOrEqual(122);
  });

  describe('coverage', () => {
    /** Normative-looking lines that are not statements, each with the reason. Keep this list short. */
    const EXEMPT = new Map([
      ['docs/scorers.md:28', 'a label description inside the example scorer.md ("skips required checks"), not a rule of the spec'],
    ]);
    const vendored = (): Array<[key: string, text: string]> => {
      const files = ['SPEC.md', ...fs.readdirSync(path.join(VENDOR_DIR, 'docs')).filter((f) => f.endsWith('.md')).sort().map((f) => `docs/${f}`)];
      return files.flatMap((file) => fs.readFileSync(path.join(VENDOR_DIR, file), 'utf8').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)
        .map((text, i): [string, string] => [`${file}:${i + 1}`, text]));
    };
    const covered = (keep: (s: Statement) => boolean = () => true) => {
      const out = new Set<string>();
      for (const s of loadStatements().filter(keep)) {
        for (const src of s.sources) {
          const m = LINE_SOURCE.exec(src);
          if (m) for (let n = Number(m[2]); n <= Number(m[3] ?? m[2]); n++) out.add(`${m[1]}:${n}`);
        }
      }
      return out;
    };

    it('every normative line of SPEC.md and docs/*.md is a source of at least one statement', () => {
      const have = covered();
      const missing = vendored().filter(([key, text]) => NORMATIVE.test(text) && !have.has(key) && !EXEMPT.has(key)).map(([key, text]) => `${key}: ${text.trim()}`);
      expect(missing).toEqual([]);
    });

    it('each exemption is still a normative-looking line that no statement covers', () => {
      const have = covered();
      const lines = new Map(vendored());
      for (const key of EXEMPT.keys()) {
        expect(NORMATIVE.test(lines.get(key) ?? ''), key).toBe(true);
        expect(have.has(key), key).toBe(false);
      }
    });

    it('fails when a statement is dropped', () => {
      // Drop S-001 (the only statement sourced from SPEC.md:11) and run the same filter as the coverage test.
      const have = covered((s) => s.id !== 'S-001');
      const missing = vendored().filter(([key, text]) => NORMATIVE.test(text) && !have.has(key) && !EXEMPT.has(key)).map(([key]) => key);
      expect(missing).toEqual(['SPEC.md:11']);
    });
  });

  it('numbers its statements S-001 upwards without gaps', () => {
    expect(loadStatements().map((s) => s.id)).toEqual(loadStatements().map((_, i) => `S-${String(i + 1).padStart(3, '0')}`));
  });
});

describe('gf statements', () => {
  /** Run gf with stdout and stderr captured. */
  async function gf(...argv: string[]): Promise<{ code: number; out: string }> {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await main(argv);
    return { code, out: out.mock.calls.map((c) => String(c[0])).join('') };
  }

  it('is registered', async () => expect((await gf('help')).out).toMatch(/^ {2}statements$/m));

  it('prints findings and totals by status; a proposed deviation fails only with --strict', async () => {
    const file = path.join(tmp, 'cli.yaml');
    const limit = ok({ id: 'S-002', status: 'limit', deviation: 'L-1', carrier: undefined, tests: undefined });
    fs.writeFileSync(file, YAML.stringify([ok(), limit]));
    const deviations = path.join(tmp, 'cli-deviations.md');
    fs.writeFileSync(deviations, '## L-1 · Widgets\n- **Status:** proposed\n');
    const io = { vendorDir: vendor, testIds: async () => TEST_IDS };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await runStatements(['--file', file, '--deviations', deviations], io)).toBe(0);
    expect(await runStatements(['--file', file, '--deviations', deviations, '--strict'], io)).toBe(1);
    const text = out.mock.calls.map((c) => String(c[0])).join('');
    expect(text).toContain('warning statements.deviation conformance/statements.yaml: S-002: L-1 is proposed, not approved\n');
    expect(text).toContain('carried 1 · limit 1\n');
  });

  it('totals count every status present, in a fixed order', () => {
    const p = { carrier: undefined, tests: undefined };
    const ss = [ok(), ok({ status: 'planned', milestone: 2, ...p }), ok({ status: 'planned', milestone: 3, ...p }), ok({ status: 'gap-fill', ...p })];
    expect(totals(ss)).toBe('carried 1 · planned 2 · gap-fill 1');
  });
});
