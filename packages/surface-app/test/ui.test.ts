// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.ts';
import { el, empty, errorState, human, link, loading, modal, money, safeHref, showSource, SPEC_URL, vec, who } from '../src/ui.ts';
import { ana, fakeApi, sam } from './harness.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('ui', () => {
  it('SPEC_URL is the upstream spec at the commit PINNED.yaml pins', () => {
    const pin = readFileSync(path.join(ROOT, 'vendor', 'open-factory-spec', 'PINNED.yaml'), 'utf8');
    const field = (key: string) => new RegExp(`^${key}:\\s*"?([^"\\s]+)"?\\s*$`, 'm').exec(pin)?.[1];
    expect(field('commit')).toMatch(/^[0-9a-f]{40}$/);
    expect(SPEC_URL).toBe(`${field('upstream')}/blob/${field('commit')}/`);
  });

  it('el renders strings as text, never markup', () => {
    const p = el('p', {}, '<b>x</b>');
    expect(p.querySelector('b')).toBeNull();
    expect(p.childNodes).toHaveLength(1);
    expect(p.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(p.textContent).toBe('<b>x</b>');
  });

  it('el sets attributes, listeners and nested children', () => {
    const click = vi.fn();
    const b = el('button', { type: 'button', class: 'button', disabled: false, 'aria-label': 'Go', onclick: click }, ['a', null, ['b', false]], 3);
    expect(b.getAttribute('aria-label')).toBe('Go');
    expect(b.hasAttribute('disabled')).toBe(false);
    expect(b.textContent).toBe('ab3');
    b.click();
    expect(click).toHaveBeenCalledOnce();
  });

  it('el refuses a non-function on* value and a function anywhere else', () => {
    // @ts-expect-error an on* key takes only a function
    expect(() => el('div', { onclick: 'alert(1)' })).toThrow();
    // @ts-expect-error any other key takes no function
    expect(() => el('div', { title: () => undefined })).toThrow();
    expect(() => el('div', { ONCLICK: 'x' } as Record<string, string>)).toThrow();
  });

  it('vec builds svg elements', () => {
    const svg = vec('svg', { viewBox: '0 0 24 24' }, vec('path', { d: 'M0 0' }));
    expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(svg.firstElementChild?.tagName).toBe('path');
  });

  it('link refuses an href that is not in-app or the pinned spec URL', () => {
    expect(link('Runs', '/runs').getAttribute('href')).toBe('/runs');
    expect(link('Spec', `${SPEC_URL}SPEC.md#53-blueprints`).getAttribute('href')).toBe(`${SPEC_URL}SPEC.md#53-blueprints`);
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', '//evil.test/x', '/\\evil.test', 'https://evil.test/', 'data:text/html,x', 'runs',
      'https://github.com/warpdotdev/open-factory-spec/blob/main/SPEC.md', ` ${SPEC_URL}`]) {
      expect(() => link('x', bad), bad).toThrow();
    }
    expect(() => el('a', { href: 'javascript:alert(1)' })).toThrow();
  });

  it('safeHref normalises first, so dot segments, encoded dots and backslashes cannot leave the app or the pinned spec', () => {
    const good = [
      '/runs', '/room', '/factory/main/source?file=a%2F..%2Fb&line=3', '/architecture/maps?node=x#y', '/runs/r-1',
      `${SPEC_URL}SPEC.md#53-blueprints`, `${SPEC_URL}docs/blueprints.md`,
    ];
    for (const href of good) expect(safeHref(href), href).toBe(true);
    const bad = [
      `${SPEC_URL}../../../../evil/repo`, `${SPEC_URL}%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil/repo`, `${SPEC_URL}%2E%2e/x`, `${SPEC_URL}.%2E/x`,
      `${SPEC_URL}./SPEC.md`, `${SPEC_URL}docs%2f..%2f..%2fx`, `${SPEC_URL}docs\\..\\x`,
      '/runs/../api/signout', '/runs/%2e%2e/api/signout', '/runs/%2E%2e/x', '/runs\\x', '/\\evil.com',
      '//evil.com', '//evil.com/runs', 'javascript:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)',
      '/api/signout', '/evil', '/', '/runsx', '/runs/%zz', 'https://github.com/warpdotdev/open-factory-spec/blob/main/SPEC.md',
    ];
    for (const href of bad) {
      expect(safeHref(href), href).toBe(false);
      expect(() => link('x', href), href).toThrow();
      expect(() => el('a', { href }), href).toThrow();
    }
  });

  it('a run file route (D-31) is the one /api address a picture or a download may name, at one version', () => {
    for (const href of ['/api/runs/r-20261215-ab12/files/city.png?v=39', '/api/runs/0e1c6a52-5555-5aaa-8aaa-000000000001/files/city.html?v=4']) expect(safeHref(href), href).toBe(true);
    const bad = [
      '/api/runs/r-1/files/city.png', '/api/runs/r-1/files/city.png?v=1&x=2', '/api/runs/r-1/files/city.png?v=x', '/api/runs/r-1/files/city.svg?v=1',
      '/api/runs/r-1/files/City.png?v=1', '/api/runs/r-1/files/..%2Fx.png?v=1', '/api/runs/r-1/files/a/b.png?v=1', '/api/runs/../files/city.png?v=1',
      '/api/runs/r-1/events?v=1', '/api/runs/r-1/files/city.png?v=1#x', '//evil.com/api/runs/r-1/files/city.png?v=1',
    ];
    for (const href of bad) expect(safeHref(href), href).toBe(false);
    expect(el('img', { src: '/api/runs/r-1/files/city.png?v=3', alt: 'x' }).getAttribute('src')).toBe('/api/runs/r-1/files/city.png?v=3');
  });

  it('the spec URL is the pinned upstream commit', () => {
    const pinned = readFileSync(path.join(ROOT, 'vendor/open-factory-spec/PINNED.yaml'), 'utf8');
    const upstream = /^upstream: "(.+)"$/m.exec(pinned)![1];
    const commit = /^commit: "([0-9a-f]{40})"$/m.exec(pinned)![1];
    expect(SPEC_URL).toBe(`${upstream}/blob/${commit}/`);
  });

  it('loading, empty and error states', async () => {
    expect(loading().textContent).toBe('Loading…');
    // One polite live region only (#toast): the placeholder is not a second one.
    expect(loading().getAttribute('role')).toBeNull();
    expect(loading().getAttribute('aria-live')).toBeNull();
    const action = el('button', { type: 'button' }, 'Start run');
    const e = empty('No runs yet', action);
    expect(within(e).getByRole('heading', { name: 'No runs yet' })).toBeTruthy();
    expect(e.contains(action)).toBe(true);
    const retry = vi.fn();
    document.body.replaceChildren(errorState('The server could not complete the request.', retry));
    expect(screen.getByRole('alert').textContent).toContain('The server could not complete the request.');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('modal uses the native dialog and calls onClose once', async () => {
    document.body.replaceChildren();
    const onClose = vi.fn();
    const d = modal('Workspace membership', el('p', {}, 'Body'), onClose);
    expect(d.tagName).toBe('DIALOG');
    expect(d.open).toBe(true);
    expect(within(d).getByRole('heading', { name: 'Workspace membership' }).id).toBe(d.getAttribute('aria-labelledby'));
    await userEvent.setup().click(within(d).getByRole('button', { name: 'Close dialog' }));
    expect(d.open).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('names come from active people, else the handle', () => {
    expect(who([ana, sam], 'member-bbbbbb')).toBe('Sam Ortiz');
    expect(who([ana, sam], 'p-ana')).toBe('Ana Lima');
    expect(who([ana], 'member-zzzzzz')).toBe('member-zzzzzz');
    expect(human([ana, sam], 'Asked by member-aaaaaa and member-zzzzzz')).toBe('Asked by Ana Lima and member-zzzzzz');
    expect(money(1.2)).toBe('$1.20');
  });

  it('showSource numbers the lines and marks the given one', async () => {
    document.body.replaceChildren();
    const api = fakeApi({ 'GET /api/source?file=factory.yaml': 'a: 1\nb: <i>2</i>\nc: 3\n' });
    await showSource('factory.yaml', { line: 2, api });
    const d = screen.getByRole('dialog');
    const lines = [...d.querySelectorAll('pre.source-raw > span')];
    expect(lines.map((l) => l.textContent)).toEqual(['  1  a: 1\n', '  2  b: <i>2</i>\n', '  3  c: 3\n']);
    expect(d.querySelector('.source-mark')?.textContent).toContain('b: <i>2</i>');
    expect(d.querySelector('i')).toBeNull();
  });

  it('showSource shows the value at a JSON pointer', async () => {
    document.body.replaceChildren();
    const api = fakeApi({ 'GET /api/source?file=schemas%2Ffactory.schema.json': JSON.stringify({ $defs: { 'a/b': { type: 'string' } } }) });
    await showSource('schemas/factory.schema.json', { pointer: '/$defs/a~1b', api });
    expect(screen.getByRole('dialog').querySelector('pre.source-raw')?.textContent).toBe('/$defs/a~1b\n\n{\n  "type": "string"\n}');
  });

  it('showSource offers the prose reading of a .md file with the original below', async () => {
    document.body.replaceChildren();
    const api = fakeApi({
      'GET /api/source?file=workers%2Fforeman%2Fworker.md': '# Foreman\n\nRead [this](javascript:x).\n',
      'GET /api/source?read=1&file=workers%2Fforeman%2Fworker.md': { type: 'root', children: [{ type: 'heading', depth: 1, children: [{ type: 'text', value: 'Foreman' }] }, { type: 'paragraph', children: [{ type: 'text', value: 'Read ' }, { type: 'link', url: 'javascript:x', children: [{ type: 'text', value: 'this' }] }] }] },
    });
    await showSource('workers/foreman/worker.md', { api });
    const d = screen.getByRole('dialog');
    expect(d.querySelector('.read-copy h3')?.textContent).toBe('Foreman');
    expect(d.querySelector('a')).toBeNull();
    const original = d.querySelector('details.reader-details');
    expect(original?.querySelector('summary')?.textContent).toBe('Original source');
    expect(original?.querySelector('pre.source-raw')?.textContent).toContain('# Foreman');
  });

  it('showSource says so when the file is unavailable', async () => {
    document.body.replaceChildren();
    const api = fakeApi({ 'GET /api/source?file=nope.ts': new ApiError(404, 'That file is not available.') });
    await showSource('nope.ts', { api });
    expect(screen.getByRole('dialog').querySelector('pre.source-raw')?.textContent).toBe('That file is not available.');
  });
});
