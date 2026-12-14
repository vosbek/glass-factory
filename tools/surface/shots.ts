// `gf surface shots [--demo]`: screenshots of the join page, every tab and a run's page at 1440, 1024, 720 and 390 px,
// for a person to look over. It starts the demo surface (the only source it shoots, so `--demo` is optional) in this
// process on a temp state directory and a free loopback port (never 4317, which a person's own copy may hold), shoots
// the join page, signs in through the owner link the demo prints (kept in memory, never printed), and writes
// `<out>/<width>/<screen>.png`, by default under .glass/shots (git-ignored). A join shot masks a join link wherever
// it shows: the fields that hold one, and the page text that holds one. Chromium comes from @playwright/test; motion is reduced so no shot catches a
// transition half-way.
// @anchor support: the gf surface shots command: screenshots of the join page, every tab and a run at the four widths
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { RunSummary } from '@glass-factory/surface';
import type { Page } from '@playwright/test';
import { serve } from './commands.ts';
import type { ServeIo } from './commands.ts';

export const SHOT_WIDTHS = [1440, 1024, 720, 390] as const;
const RESERVED_PORT = 4317;
const VIEWER = 'Demo viewer';
const USAGE = 'usage: gf surface shots [--demo] [--out .glass/shots]\n';
/** The join page's shot, taken before signing in. */
export const JOIN_SHOT = 'join';

/** The screens, by file name, and the path of each for the run and tree shown. */
export function screens(run: string, tree: string): [string, string][] {
  const t = encodeURIComponent(tree);
  return [
    ['room', '/room'],
    ['runs', '/runs'],
    ['run', `/runs/${encodeURIComponent(run)}`],
    ['factory-walkthrough', `/factory/${t}/walkthrough`],
    ['factory-blueprint', `/factory/${t}/blueprint`],
    ['factory-source', `/factory/${t}/source`],
    ['architecture-maps', '/architecture/maps'],
    ['architecture-outline', '/architecture/outline'],
    ['architecture-conformance', '/architecture/conformance'],
    ['architecture-versions', '/architecture/versions'],
  ];
}

/** The run a run page shows: the newest finished run someone answered a gate on, else the newest run. */
export function shownRun(runs: readonly RunSummary[]): RunSummary | undefined {
  const newest = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id));
  return newest.find((r) => r.status === 'completed' && r.answers.length > 0 && !r.historical) ?? newest[0];
}

/** Whether a page's text or field values hold a join link, so its shot must mask them. */
export const joinLeaks = (text: string, values: readonly string[]): boolean => [text, ...values].some((t) => t.includes('/join/'));

/**
 * What a join shot masks: the fields when a field holds a join link, and the page text that holds one when the text
 * does (each element whose own text has it, any join anchor and any code), so a link is never shot in either place.
 */
export const joinMasks = (text: string, values: readonly string[]): { fields: boolean; text: boolean } => ({
  fields: values.some((v) => v.includes('/join/')),
  text: text.includes('/join/'),
});

/** The options: `--out <dir>`, and `--demo`, which changes nothing (the demo is the only source). Throws on any other. */
export function shotsArgs(args: string[]): { out: string | undefined } {
  const { values } = parseArgs({ args, options: { out: { type: 'string' }, demo: { type: 'boolean' } } });
  return { out: values.out };
}

/** A message with its join links taken out: what this command may print. */
export const redact = (text: string): string =>
  text.replace(/\/join\/[^\s"'<>]+/g, '/join/<redacted>').replace(/(gf_session(?:_\d+)?=)[^;\s"']+/g, '$1<redacted>');

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        const p = typeof a === 'object' && a ? a.port : 0;
        s.close(() => resolve(p));
      });
    });
    if (port > 0 && port !== RESERVED_PORT) return port;
  }
}

/** Waits until the screen is drawn: its heading shown, nothing loading, the fonts in, and two frames painted. */
async function settled(page: Page): Promise<void> {
  await page.locator('main h1').first().waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(() => document.querySelector('main .loading') === null, undefined, { timeout: 30_000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

/** Goes to an in-app path the way a link does. */
async function visit(page: Page, to: string): Promise<void> {
  await page.evaluate((p) => {
    history.pushState(null, '', p);
    dispatchEvent(new PopStateEvent('popstate'));
  }, to);
}

/** Runs `gf surface shots`. Resolves to the exit code. */
export async function shots(args: string[], io: ServeIo = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s) }): Promise<number> {
  let values;
  try {
    values = shotsArgs(args);
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const out = path.resolve(values.out ?? path.join('.glass', 'shots'));
  const { chromium } = await import('@playwright/test');
  const stateDir = mkdtempSync(path.join(tmpdir(), 'gf-shots-'));
  // The server's own lines hold the owner link: they are kept here, and only its errors are passed on.
  let said = '';
  const quiet: ServeIo = { out: (s) => void (said += s), err: (s) => io.err(s) };
  const surface = await serve(['--demo', '--state-dir', stateDir, '--port', String(await freePort())], quiet);
  if (typeof surface === 'number') {
    rmSync(stateDir, { recursive: true, force: true });
    return surface;
  }
  const browser = await chromium.launch().catch(async (e: unknown) => {
    await surface.close();
    rmSync(stateDir, { recursive: true, force: true });
    throw e;
  });
  try {
    const link = /^(http:\/\/\S+\/join\/\S+)$/m.exec(said)?.[1];
    if (!link) {
      io.err('the demo surface printed no owner link\n');
      return 1;
    }
    const context = await browser.newContext({ viewport: { width: SHOT_WIDTHS[0], height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    try {
      await page.goto(link);
    } catch (e) {
      throw new Error(redact(e instanceof Error ? e.message : String(e)));
    }
    let count = 0;
    for (const width of SHOT_WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      mkdirSync(path.join(out, String(width)), { recursive: true });
      await page.getByLabel('Name shown to teammates').waitFor({ timeout: 30_000 });
      await page.mouse.move(0, 0);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
      const shown = await page.evaluate(() => ({
        text: document.body.innerText,
        values: [...document.querySelectorAll('input, textarea')].map((f) => (f as HTMLInputElement).value),
      }));
      const leaks = joinMasks(shown.text, shown.values);
      const mask = [
        ...(leaks.fields ? [page.locator('input, textarea')] : []),
        ...(leaks.text ? [page.getByText('/join/'), page.locator('a[href*="/join/"], code')] : []),
      ];
      await page.screenshot({ path: path.join(out, String(width), `${JOIN_SHOT}.png`), fullPage: true, mask });
      count++;
    }
    await page.setViewportSize({ width: SHOT_WIDTHS[0], height: 900 });
    await page.getByLabel('Name shown to teammates').fill(VIEWER);
    await page.getByRole('button', { name: 'Join room' }).click();
    await page.getByRole('heading', { name: 'Shared room', exact: true }).waitFor({ timeout: 30_000 });
    const runs = await page.evaluate(async () => ((await (await fetch('/api/runs')).json()) as { runs: RunSummary[] }).runs);
    const run = shownRun(runs);
    if (!run) {
      io.err('the demo has no run to show\n');
      return 1;
    }
    for (const width of SHOT_WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      for (const [name, to] of screens(run.id, run.tree)) {
        await visit(page, to);
        // No hover state in a shot: the pointer rests off the page's controls.
        await page.mouse.move(0, 0);
        await settled(page);
        await page.screenshot({ path: path.join(out, String(width), `${name}.png`), fullPage: true });
        count++;
      }
    }
    io.out(`Wrote ${count} screenshots to ${path.relative(process.cwd(), out) || '.'} (${SHOT_WIDTHS.join(', ')} px).\n`);
    return 0;
  } finally {
    await browser.close();
    await surface.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
