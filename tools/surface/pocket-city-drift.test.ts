// Two drift guards between this repo and the trees repo's pocket-city, which this repo cannot import at build time:
// - the local stand-in, examples/trees/city-demo (ruling PF-2), keeps pocket-city's stages, edges, gate and outputs;
// - find.mjs's copy of the address detector (ruling PF-1) agrees with looksLikeAddress on one shared case list (T4-4).
// Each runs only where the trees repo is checked out (./trees in CI, ../glass-factory-trees locally), and says so when not.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gateAlternatives } from '@glass-factory/runtime';
import { looksLikeAddress } from '@glass-factory/surface';
import { loadTree } from '@glass-factory/tree';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAND_IN = path.join(ROOT, 'examples', 'trees', 'city-demo');
// CI checks the trees repo out at ./trees; locally it sits next to this repo.
const POCKET_CITY = [path.join(ROOT, 'trees', 'pocket-city'), path.resolve(ROOT, '..', 'glass-factory-trees', 'pocket-city')].find((p) => existsSync(p));
/** find.mjs where the tree keeps it (with its skill), or where the plan first put it. */
const FIND = POCKET_CITY === undefined
  ? undefined
  : [path.join(POCKET_CITY, 'workers', 'cartographer', 'skills', 'find-the-place', 'scripts', 'find.mjs'), path.join(POCKET_CITY, 'scripts', 'find.mjs')].find((p) => existsSync(p));
const ABSENT = 'the trees repo is not checked out at ./trees or ../glass-factory-trees, so pocket-city cannot be compared';

if (POCKET_CITY === undefined) console.warn(`pocket-city drift: skipped, ${ABSENT}.`);
else if (FIND === undefined) console.warn(`pocket-city drift: the address detector check is skipped, ${POCKET_CITY} has no find.mjs.`);

type Edge = string | { stage: string; when?: string };
interface RawStage { worker: string; to?: string | Edge[]; gates?: Record<string, { outputs?: string }> }

/** What the stand-in must keep of a blueprint: the start, and each stage's worker, edges in order, gates and their outputs. */
function blueprintShape(dir: string) {
  const bp = loadTree(dir).factory.blueprint as { start: { to: string | Edge[] }; stages: Record<string, RawStage> };
  const targets = (to: string | Edge[] | undefined): string[] => (to === undefined ? [] : typeof to === 'string' ? [to] : to.map((e) => (typeof e === 'string' ? e : e.stage)));
  return {
    start: targets(bp.start.to),
    stages: Object.fromEntries(Object.entries(bp.stages).map(([name, s]) => [name, {
      worker: s.worker,
      to: targets(s.to),
      gates: Object.fromEntries(Object.entries(s.gates ?? {}).map(([g, def]) => [g, gateAlternatives(def.outputs ?? '')])),
    }])),
  };
}

describe('the pocket-city stand-in (city-demo)', () => {
  it('has pocket-city\'s stages, the approve gate at review, and one redraw loop', () => {
    const shape = blueprintShape(STAND_IN);
    expect(Object.keys(shape.stages)).toEqual(['find', 'map', 'draw', 'inspect', 'review']);
    expect(shape.stages.review).toEqual({ worker: 'foreman', to: ['end', 'draw', 'end'], gates: { approve: ['publish', 'redraw', 'reject'] } });
    expect(shape.stages.inspect!.to).toEqual(['draw', 'review']);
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

  it.skipIf(POCKET_CITY === undefined)('keeps the stage names, edges, gate names and outputs of ../glass-factory-trees/pocket-city', () => {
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
  const next = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(7) }, () => parts[next(parts.length)]).join(next(3) === 0 ? '' : ' '));
}

describe('the two address detectors', () => {
  it.skipIf(FIND === undefined)('find.mjs and looksLikeAddress agree on every case', async () => {
    const find = (await import(pathToFileURL(FIND!).href)) as { looksLikeAddress: (text: string) => boolean };
    expect(typeof find.looksLikeAddress).toBe('function');
    const all = [...CASES, ...madeCases(2000)];
    const differ = all.filter((t) => find.looksLikeAddress(t) !== looksLikeAddress(t)).map((t) => (t.length > 80 ? `${t.slice(0, 77)}...` : t));
    expect(differ).toEqual([]);
    // both say yes to some and no to others: a detector that always answers the same would agree with nothing here
    expect(new Set(all.map((t) => looksLikeAddress(t)))).toEqual(new Set([true, false]));
  });
});
