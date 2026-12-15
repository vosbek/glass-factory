// Two drift guards between this repo and the trees repo's pocket-city, which this repo cannot import at build time:
// - the local stand-in, examples/trees/city-demo (ruling PF-2), keeps pocket-city's stages, edges, gate and outputs;
// - find.mjs's copy of the address detector (ruling PF-1) agrees with looksLikeAddress on one shared case list (T4-4).
// Each runs where the trees repo is checked out (./trees in CI, ../glass-factory-trees locally) and is skipped, with a
// notice, when it is not; with GF_TREES_DIR set (CI's step after the trees checkout) a missing tree fails instead.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateAlternatives } from '@glass-factory/runtime';
import { looksLikeAddress } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';
import { missing, treeIn } from '../trees-checkout.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAND_IN = path.join(ROOT, 'examples', 'trees', 'city-demo');
const LOOKUP = treeIn(ROOT, 'pocket-city');
const POCKET_CITY = LOOKUP.dir;
/** find.mjs where the tree keeps it (with its skill), or where the plan first put it. */
const FIND_AT = POCKET_CITY === undefined
  ? []
  : [path.join(POCKET_CITY, 'workers', 'cartographer', 'skills', 'find-the-place', 'scripts', 'find.mjs'), path.join(POCKET_CITY, 'scripts', 'find.mjs')];
const FIND = FIND_AT.find((p) => existsSync(p));
/** Skip only when the trees repo may be absent; with GF_TREES_DIR set, run, and fail on what is missing. */
const SKIP_TREE = POCKET_CITY === undefined && !LOOKUP.required;
const SKIP_FIND = FIND === undefined && !LOOKUP.required;

// The skip notices are given by a test, never at load: `vitest list` crashes on console output while it collects.
describe('the trees checkout', () => {
  it('says whether pocket-city and its find.mjs are there to compare', () => {
    if (SKIP_TREE) console.warn(`pocket-city drift: skipped, ${missing('pocket-city', LOOKUP)}.`);
    else if (SKIP_FIND) console.warn(`pocket-city drift: the address detector check is skipped, ${POCKET_CITY} has no find.mjs.`);
    expect(LOOKUP.looked.length).toBeGreaterThan(0);
  });
});

type Edge = string | { stage: string; when?: string };
interface RawGate { when?: string; outputs?: string }
interface RawStage { worker: string; to?: string | Edge[]; gates?: Record<string, RawGate> }

/**
 * What the stand-in must keep of a blueprint: the start, and each stage's worker; its edges in order, each with its
 * target and its `when` text; its gates in order, each with its `when`, its outputs as written (descriptions and all)
 * and the alternatives the carrier reads from them.
 */
function blueprintShape(dir: string) {
  const bp = loadTree(dir).factory.blueprint as { start: { to: string | Edge[] }; stages: Record<string, RawStage> };
  const edges = (to: string | Edge[] | undefined) =>
    (to === undefined ? [] : typeof to === 'string' ? [to] : to).map((e) => (typeof e === 'string' ? { to: e, when: null } : { to: e.stage, when: e.when ?? null }));
  return {
    start: edges(bp.start.to),
    stages: Object.fromEntries(Object.entries(bp.stages).map(([name, s]) => [name, {
      worker: s.worker,
      to: edges(s.to),
      gates: Object.entries(s.gates ?? {}).map(([g, def]) => ({
        gate: g, when: def.when ?? null, outputs: def.outputs ?? null, alternatives: gateAlternatives(def.outputs ?? ''),
      })),
    }])),
  };
}
const targets = (edges: { to: string }[]) => edges.map((e) => e.to);

describe('the pocket-city stand-in (city-demo)', () => {
  it('has pocket-city\'s stages, the approve gate at review, and one redraw loop', () => {
    const shape = blueprintShape(STAND_IN);
    expect(Object.keys(shape.stages)).toEqual(['find', 'map', 'draw', 'inspect', 'review']);
    const review = shape.stages.review!;
    expect(review.worker).toBe('foreman');
    expect(targets(review.to)).toEqual(['end', 'draw', 'end']);
    expect(review.to.map((e) => e.when)).toEqual(['the approve gate answered publish', 'the approve gate answered redraw', 'the approve gate answered reject']);
    expect(review.gates).toEqual([{ gate: 'approve', when: null, outputs: 'publish / redraw / reject', alternatives: ['publish', 'redraw', 'reject'] }]);
    expect(targets(shape.stages.inspect!.to)).toEqual(['draw', 'review']);
  });

  it('runs on the light runner only: no kit, no network', () => {
    const tree = loadTree(STAND_IN);
    expect(readdirSync(path.join(STAND_IN, 'runners'))).toEqual(['light.yaml']);
    expect((tree.factory.workerDefaults as { runner?: string }).runner).toBe('light');
    expect(tree.factory.networkPolicy).toEqual({});
    for (const [name, w] of Object.entries(tree.workers)) {
      expect([name, w.meta.runner ?? null, w.meta.networkPolicy ?? null]).toEqual([name, null, null]);
    }
    const automation = tree.automations.city!;
    expect(automation.meta.displayName).toBe('Pocket City · supervised');
  });

  it.skipIf(SKIP_TREE)('keeps the stage names, edges (with their when), gate names and outputs of the trees repo\'s pocket-city', () => {
    expect(POCKET_CITY, missing('pocket-city', LOOKUP)).toBeDefined();
    expect(blueprintShape(STAND_IN)).toEqual(blueprintShape(POCKET_CITY!));
    // and the same command starts it
    const command = (dir: string) => (loadTree(dir).automations.city?.meta.triggers as unknown[] | undefined) ?? null;
    expect(command(STAND_IN)).toEqual(command(POCKET_CITY!));
  });
});

// One case list for both detectors: every case of packages/surface/test/privacy.test.ts and of pocket-city's
// scripts/test/find.test.mjs, then some made from their parts. Only agreement is asserted here; each side's own tests
// say which answer is right.
const CASES: string[] = [
  // the plan's list (privacy.test.ts and find.test.mjs alike)
  '12 Rua das Flores, Porto', 'Rua das Flores 12', '221B Baker Street', '41.1496, -8.6110', '41.1496 -8.6110', 'apt 4, 10 Main St', '10 Downing St',
  'Gion, Kyoto', 'Porto Ribeira', 'Times Square', 'the 5th arrondissement', 'Route 66 diner', 'Area 51', 'Paris 1900',
  // street words in six languages
  'Calle Mayor 5', 'calle mayor, 5', '15 rue de Rivoli', 'Hauptstraße 12', 'Hauptstr. 12, Berlin', 'Via Roma 3', '7 PRAÇA DO COMÉRCIO',
  '12-14 Avenida da Liberdade', '12/3 Main St', 'Rua Augusta', 'Champs-Élysées avenue', 'Via Roma was quiet back in 1990', '',
  // coordinates
  '-33.8688,151.2093', 'near 41.1496; -8.6110 please', '-8.6110, 41.1496', '91.1234, 100.1234', '41.1496, -181.0000', '41, -8', '1.5 2.5',
  '41.15, -8.61', 'version 41.1496', '41.1496° N, 8.6110° W', '41.1496N 8.6110W', '41.1496 N 8.6110 W', '41.1496°, -8.6110°',
  'N 41.1496, W 8.6110', '41.15° N, 8.61° W', '41.1N 8.6W', '91.1234° N, 100.1234° W',
  // the accepted false refusals (T3-4), flats and units, folding, route
  'Times Square in 1999', 'St Ives 3 days', 'flat 2B', 'Unit 7', 'suite #12', 'apt. 4', 'a flat white', 'unit tests',
  '１２ Rua das Flores', '7 Praça do Comércio', 'Ｇｉｏｎ, Kyoto', 'Route 66', 'route 66 diner',
  // distances: words between a number and its street word, and the gap between two degrees
  '12 one two three four Street', '12 one two three four five Street', 'Street one two three four 12', 'Street one two three four five 12',
  '41.1496 ,' + ' '.repeat(14) + '-8.6110', '41.1496 ,' + ' '.repeat(15) + '-8.6110',
  // the timed hostile inputs
  '1.123' + ' '.repeat(3980) + 'x 2.456', '41.1496' + ' '.repeat(4000) + '-8.6110', '41.1496' + ' ,n;s'.repeat(800) + '8.6110',
  'a' + '.'.repeat(4000) + 'b', 'a' + '-.'.repeat(2000) + 'b', '#'.repeat(4000) + '12 Main St', '1.' + '1'.repeat(4000) + '.',
  // what find.test.mjs's stubbed lookups ask for
  'Widget Hall', 'Acmecorp Block', 'Widget Corner', 'Widget Croft', 'Acmecorp Farm', 'Widget Centre', 'Widget House', 'Widget Lane', 'Widgetville', '   ',
];

/** More cases made from the parts above, by a fixed seed: the same list on every run. */
function madeCases(count: number): string[] {
  const parts = ['12', '221b', '7', '1999', '5th', 'flat', 'unit', 'apt.', 'Rua', 'Street', 'St.', 'Hauptstraße', 'Lindenweg', 'via', 'Route', 'Gion',
    'Kyoto', '41.1496', '-8.6110', '°', 'N', ',', ';', '#', '-', ' ', '  ', 'Praça', 'Ｓｔ', '12/3', 'plaza', 'avenue', 'square'];
  let seed = 20261215;
  // A 31-bit LCG in exact integer arithmetic (Math.imul), so no product loses bits to floating point.
  const next = (n: number): number => (seed = ((Math.imul(seed, 1103515245) + 12345) >>> 0) & 0x7fffffff) % n;
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(7) }, () => parts[next(parts.length)]).join(next(3) === 0 ? '' : ' '));
}

describe('the two address detectors', () => {
  it.skipIf(SKIP_FIND)('find.mjs and looksLikeAddress agree on every case', async () => {
    expect(FIND, POCKET_CITY === undefined ? missing('pocket-city', LOOKUP) : `no find.mjs in ${FIND_AT.join(' or ')}`).toBeDefined();
    const find = (await import(pathToFileURL(FIND!).href)) as { looksLikeAddress: (text: string) => boolean };
    expect(typeof find.looksLikeAddress).toBe('function');
    const all = [...CASES, ...madeCases(2000)];
    const differ = all.filter((t) => find.looksLikeAddress(t) !== looksLikeAddress(t)).map((t) => (t.length > 80 ? `${t.slice(0, 77)}...` : t));
    expect(differ).toEqual([]);
    // both say yes to some and no to others: a detector that always answers the same would agree with nothing here
    expect(new Set(all.map((t) => looksLikeAddress(t)))).toEqual(new Set([true, false]));
  });
});
