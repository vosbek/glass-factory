// The entry the app may import at run time (`@glass-factory/surface/browser`): the correspondence over the committed
// graphs, the runs filter and totals, the dark notice, the timeline page size and the curated tables. Nothing here
// imports a `node:` module, and every import from the runtime is `import type`; test/correspondence.test.ts walks
// this file's imports to keep it so.
// @anchor support: the browser-safe entry of the surface core: correspondence, run filter and totals, curated tables
export { correspondence } from './correspondence.ts';
export type { Trace } from './correspondence.ts';
export { answerStep, DARK_NOTICE, runMatches, runTotals, TIMELINE_PAGE } from './views/totals.ts';
export type { RunFilter, RunSummary, RunTotals } from './views/totals.ts';
export { EXAMPLE_ORDER, LINK_NOTES, PACKAGE_TITLES, RELATED, RULE_TITLES, WALKTHROUGH_RULES } from './guide.ts';
export type { GuideStep } from './guide.ts';
export type { GraphEdge, GraphLike, GraphNode } from './teaching.ts';
