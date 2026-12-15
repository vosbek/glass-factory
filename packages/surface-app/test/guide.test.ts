// @vitest-environment jsdom
// The Guide tab: the Markdown renderer's behaviour, the documents it shows, and the overview's conformance figures.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { DOCS, docBySlug, resolveLink } from '../src/guide-docs.ts';
import { CONFORMANCE, docPage, overview } from '../src/guide-tab.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { parse } from '../src/router.ts';
import { REPO_URL } from '../src/ui.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const render = (markdown: string, link?: (t: string) => string | null) => {
  const root = document.createElement('div');
  root.append(...renderMarkdown(markdown, { link }).nodes);
  return root;
};

describe('markdown renderer', () => {
  it('raw HTML, a script tag included, renders as text', () => {
    const root = render('<script>alert(1)</script>\n\nInline <b onclick="x()">bold</b> here.\n\n<img src=x onerror=alert(1)>');
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('<script>alert(1)</script>');
    expect(root.textContent).toContain('<b onclick="x()">');
    expect([...root.querySelectorAll('*')].every((n) => ![...n.attributes].some((a) => a.name.startsWith('on')))).toBe(true);
  });

  it('a link with an unsafe scheme is not a link, whatever the resolver says', () => {
    const scheme = ['java', 'script:alert(1)'].join('');
    const root = render(`[click me](${scheme}) and [data](data:text/html,x) and [ok](/runs)`, (t) => t);
    const links = [...root.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/runs']);
    expect(root.textContent).toContain('click me');
    expect(root.textContent).not.toContain(scheme);
  });

  it('renders tables, nested lists and code fences', () => {
    const root = render(
      [
        '| Name | Count |',
        '| --- | ---: |',
        '| Ana Lima | 3 |',
        '| `a \\| b` | 4 |',
        '',
        '- one',
        '  - one point one',
        '    1. deep',
        '- two',
        '',
        '```ts',
        'const x = "<b>";',
        '  indented',
        '```',
      ].join('\n'),
    );
    const table = root.querySelector('table')!;
    expect([...table.querySelectorAll('th')].map((t) => t.textContent)).toEqual(['Name', 'Count']);
    expect([...table.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ['Ana Lima', '3'],
      ['a | b', '4'],
    ]);
    expect(table.querySelector('td.align-right')).not.toBeNull();
    expect(root.querySelectorAll(':scope > ul > li')).toHaveLength(2);
    expect(root.querySelector('ul > li > ul > li')?.firstElementChild?.textContent).toBe('one point one');
    expect(root.querySelector('ul > li > ul > li > ol > li')?.textContent).toBe('deep');
    const pre = root.querySelector('pre')!;
    expect(pre.textContent).toBe('const x = "<b>";\n  indented');
    expect(pre.querySelector('b')).toBeNull();
  });

  it('headings get ids, emphasis and inline code render, and the headings are returned for a contents list', () => {
    const { nodes, headings } = renderMarkdown('## Part one: **set up**\n\nSome *em* and `code`.\n\n## Part one: set up\n');
    expect(headings.map((h) => h.id)).toEqual(['part-one-set-up', 'part-one-set-up-1']);
    const root = document.createElement('div');
    root.append(...nodes);
    expect(root.querySelector('h2')?.id).toBe('part-one-set-up');
    expect(root.querySelector('h2 strong')?.textContent).toBe('set up');
    expect(root.querySelector('p em')?.textContent).toBe('em');
    expect(root.querySelector('p code')?.textContent).toBe('code');
  });

  it('blockquotes hold their own blocks', () => {
    const root = render('> quoted **text**\n> more');
    expect(root.querySelector('blockquote p strong')?.textContent).toBe('text');
  });
});

describe('guide documents', () => {
  it('links between the listed documents become in-app routes, other files go to GitHub, and the rest is text', () => {
    const startHere = docBySlug('start-here')!;
    expect(resolveLink(startHere, 'migration-prompt.md')).toBe('/guide/migration-prompt');
    expect(resolveLink(startHere, 'aws.md#what-it-costs')).toBe('/guide/aws#what-it-costs');
    expect(resolveLink(startHere, '../README.md')).toBe('/guide/readme');
    expect(resolveLink(startHere, '../DEVIATIONS.md')).toBe('/guide/deviations');
    expect(resolveLink(startHere, '../infra/deploy.config.json')).toBe(`${REPO_URL}infra/deploy.config.json`);
    expect(resolveLink(startHere, '#part-2')).toBe('#part-2');
    expect(resolveLink(startHere, 'https://example.invalid/x')).toBeNull();
    expect(resolveLink(startHere, ['java', 'script:alert(1)'].join(''))).toBeNull();
    const readme = docBySlug('readme')!;
    expect(resolveLink(readme, 'docs/surface.md')).toBe('/guide/surface');

    const root = render('See [the AWS guide](aws.md) and [the deploy config](../infra/deploy.config.json).', (t) => resolveLink(startHere, t));
    expect([...root.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/guide/aws', `${REPO_URL}infra/deploy.config.json`]);
  });

  it('every listed document exists, has a route, and renders without throwing', () => {
    expect(DOCS.map((d) => d.path).sort()).toEqual(
      [
        'DEVIATIONS.md', 'README.md', 'docs/aws-worker-roles.md', 'docs/aws.md', 'docs/conformance.md', 'docs/migration-prompt.md', 'docs/pocket-city.md',
        'docs/sandbox-verification.md', 'docs/start-here.md', 'docs/surface.md',
      ].sort(),
    );
    for (const doc of DOCS) {
      expect(doc.text, doc.path).toBe(readFileSync(path.join(ROOT, doc.path), 'utf8'));
      expect(parse(`/guide/${doc.slug}`).path, doc.slug).toBe('/guide/:doc');
      const page = docPage(doc);
      expect(page.querySelector('h1')?.textContent, doc.path).toBeTruthy();
      expect(page.querySelector('.doc-body')!.children.length, doc.path).toBeGreaterThan(0);
    }
  });

  it('a long document gets a contents list of its h2s', () => {
    const page = docPage(docBySlug('migration-prompt')!);
    const toc = page.querySelector('nav[aria-label="Contents"]')!;
    const ids = [...toc.querySelectorAll('a')].map((a) => a.getAttribute('href')!.slice(1));
    expect(ids.length).toBeGreaterThanOrEqual(3);
    for (const id of ids) expect(page.querySelector(`#${CSS.escape(id)}`), id).not.toBeNull();
  });
});

describe('guide overview', () => {
  it('the conformance figures match conformance/statements.yaml', () => {
    const statements = parseYaml(readFileSync(path.join(ROOT, 'conformance/statements.yaml'), 'utf8')) as { status: string }[];
    const counts: Record<string, number> = {};
    for (const s of statements) counts[s.status] = (counts[s.status] ?? 0) + 1;
    expect(Object.fromEntries(CONFORMANCE.map(([status, , n]) => [status, n]))).toEqual(counts);
  });

  it('lists every document under its audience and links the live screens', () => {
    const page = overview();
    const groups = [...page.querySelectorAll('.guide-group')];
    expect(groups.map((g) => g.querySelector('h3')?.textContent)).toEqual(['Use and understand', 'Install and operate']);
    const docLinks = [...page.querySelectorAll('.guide-doc-link')].map((a) => a.getAttribute('href'));
    expect(docLinks.sort()).toEqual(DOCS.map((d) => `/guide/${d.slug}`).sort());
    const live = [...page.querySelectorAll('a.guide-live-link')];
    expect(live.find((a) => a.textContent === 'See the real recipe')?.getAttribute('href')).toBe('/factory/pocket-city');
    expect(live.find((a) => a.textContent === 'Watch a real job')?.getAttribute('href')).toBe('/runs');
    expect(page.querySelectorAll('svg[role="img"]').length).toBeGreaterThanOrEqual(5);
  });
});
