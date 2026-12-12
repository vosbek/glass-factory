import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAnchors } from './commands.ts';
import { CLIENT_CORE, CLIENT_PAGE, PAGE_CSS, PAGE_SCRIPT } from './html-client.ts';
import type { Graph } from './graph.ts';
import { anchorsView, hashKey, renderAnchorsHtml } from './html.ts';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const readGraph = (name: 'spec' | 'runtime'): Graph => JSON.parse(fs.readFileSync(path.join(REPO, 'architecture', `${name}.graph.json`), 'utf8')) as Graph;

// An invented spec and runtime: a widget factory with two sections, three statements and one deviation.
const HOSTILE = '<script>alert(1)</script> & `x`';
const spec: Graph = {
  schemaVersion: 1,
  name: 'spec',
  pin: '0123456789abcdef0123456789abcdef01234567',
  nodes: [
    { id: 'spec:root', kind: 'spec', label: 'Widget Spec', source: { file: 'SPEC.md' } },
    { id: 'spec:section:SPEC.md#widget-spec', kind: 'section', label: 'Widget Spec', source: { file: 'SPEC.md', line: 1 }, data: { depth: 1 } },
    { id: 'spec:section:SPEC.md#1-gears', kind: 'section', label: '1. Gears', source: { file: 'SPEC.md', line: 5 }, data: { depth: 2 } },
    { id: 'spec:section:SPEC.md#2-sprockets', kind: 'section', label: '2. Sprockets', source: { file: 'SPEC.md', line: 9 }, data: { depth: 2 } },
    { id: 'spec:resource:widget', kind: 'resource', label: 'widget.yaml', source: { file: 'schemas/widget.schema.json' } },
    { id: 'spec:field:widget#/properties/teeth', kind: 'field', label: 'teeth', source: { file: 'schemas/widget.schema.json', pointer: '/properties/teeth' } },
    { id: 'spec:statement:S-001', kind: 'statement', label: HOSTILE, data: { status: 'carried', kind: 'format', carrier: 'acme', tests: ['packages/acme/test/gear.test.ts::gears > turn'] } },
    { id: 'spec:statement:S-002', kind: 'statement', label: 'A sprocket turns `left`.', data: { status: 'deviation', kind: 'execution', carrier: 'acme.sprocket' } },
    { id: 'spec:statement:S-003', kind: 'statement', label: 'Teeth are counted.', data: { status: 'planned', kind: 'format', milestone: 4 } },
    { id: 'spec:deviation:D-1', kind: 'deviation', label: 'Sprockets turn right', source: { file: 'DEVIATIONS.md', line: 3 }, data: { class: ['deviation'], status: 'approved' } },
  ],
  edges: [
    { from: 'spec:root', to: 'spec:section:SPEC.md#widget-spec', kind: 'contains' },
    { from: 'spec:root', to: 'spec:resource:widget', kind: 'contains' },
    { from: 'spec:resource:widget', to: 'spec:field:widget#/properties/teeth', kind: 'contains' },
    { from: 'spec:section:SPEC.md#widget-spec', to: 'spec:section:SPEC.md#2-sprockets', kind: 'contains' },
    { from: 'spec:section:SPEC.md#widget-spec', to: 'spec:section:SPEC.md#1-gears', kind: 'contains' },
    { from: 'spec:statement:S-001', to: 'spec:section:SPEC.md#1-gears', kind: 'in' },
    { from: 'spec:statement:S-002', to: 'spec:section:SPEC.md#2-sprockets', kind: 'in' },
    { from: 'spec:statement:S-003', to: 'spec:field:widget#/properties/teeth', kind: 'constrains' },
    { from: 'spec:deviation:D-1', to: 'spec:statement:S-002', kind: 'deviates' },
  ],
};
const M = 'packages/acme/src';
const runtime: Graph = {
  schemaVersion: 1,
  name: 'runtime',
  nodes: [
    { id: 'rt:package:acme', kind: 'package', label: 'acme', source: { file: M } },
    { id: `rt:module:${M}/axle.ts`, kind: 'module', label: `${M}/axle.ts`, source: { file: `${M}/axle.ts` } },
    { id: `rt:module:${M}/gear.ts`, kind: 'module', label: `${M}/gear.ts`, source: { file: `${M}/gear.ts` } },
    { id: `rt:module:${M}/sprocket.ts`, kind: 'module', label: `${M}/sprocket.ts`, source: { file: `${M}/sprocket.ts` } },
    { id: `rt:symbol:${M}/gear.ts#Turner`, kind: 'port', label: 'Turner', source: { file: `${M}/gear.ts`, line: 3 } },
    { id: `rt:symbol:${M}/sprocket.ts#Sprocket`, kind: 'adapter', label: 'Sprocket', source: { file: `${M}/sprocket.ts`, line: 4 } },
    { id: 'rt:test:packages/acme/test/gear.test.ts', kind: 'test', label: 'packages/acme/test/gear.test.ts', source: { file: 'packages/acme/test/gear.test.ts' } },
  ],
  edges: [
    { from: 'rt:package:acme', to: `rt:module:${M}/axle.ts`, kind: 'contains' },
    { from: 'rt:package:acme', to: `rt:module:${M}/gear.ts`, kind: 'contains' },
    // axle carries nothing: it only realizes the deviation, so S-002 reaches it through D-1 alone
    { from: `rt:module:${M}/axle.ts`, to: 'spec:deviation:D-1', kind: 'realizes' },
    { from: 'rt:package:acme', to: `rt:module:${M}/sprocket.ts`, kind: 'contains' },
    { from: 'rt:package:acme', to: 'spec:statement:S-001', kind: 'carries' },
    { from: `rt:module:${M}/gear.ts`, to: `rt:symbol:${M}/gear.ts#Turner`, kind: 'contains' },
    { from: `rt:module:${M}/sprocket.ts`, to: `rt:symbol:${M}/sprocket.ts#Sprocket`, kind: 'contains' },
    { from: `rt:module:${M}/sprocket.ts`, to: 'spec:statement:S-002', kind: 'carries' },
    { from: `rt:module:${M}/sprocket.ts`, to: 'spec:deviation:D-1', kind: 'realizes' },
    { from: `rt:symbol:${M}/sprocket.ts#Sprocket`, to: `rt:symbol:${M}/gear.ts#Turner`, kind: 'implements' },
    { from: 'rt:test:packages/acme/test/gear.test.ts', to: 'spec:statement:S-001', kind: 'proves' },
  ],
};

/** The parsed `<script type="application/json">` block of a page. */
function dataBlock(html: string): { spec: Graph; runtime: Graph; tags: Record<string, unknown> } {
  const m = /<script type="application\/json" id="anchors-data">([\s\S]*?)<\/script\b[^>]*>/i.exec(html);
  expect(m).not.toBeNull();
  return JSON.parse(m![1]!) as { spec: Graph; runtime: Graph; tags: Record<string, unknown> };
}

// A small stand-in for the browser DOM: just what the page script touches, so the whole script runs in node:vm.
// Elements keep their children and text only through appendChild, after and textContent; they have no innerHTML.
class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  text = '';
  get textContent(): string {
    return this.text + this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.text = String(v);
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
  }
  appendChild(c: FakeNode): FakeNode {
    const kids = c instanceof FakeFragment ? [...c.childNodes] : [c];
    if (c instanceof FakeFragment) c.childNodes = [];
    for (const k of kids) {
      k.parentNode?.childNodes.splice(k.parentNode.childNodes.indexOf(k), 1);
      k.parentNode = this;
      this.childNodes.push(k);
    }
    return c;
  }
}
class FakeFragment extends FakeNode {}
class FakeText extends FakeNode {}
class FakeElement extends FakeNode {
  readonly classes = new Set<string>();
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: () => {} };
  readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
  id = '';
  hidden = false;
  disabled = false;
  title = '';
  href = '';
  value = '';
  focused = 0;
  scrolled = 0;
  constructor(readonly tagName: string) {
    super();
  }
  get className(): string {
    return [...this.classes].join(' ');
  }
  set className(v: string) {
    this.classes.clear();
    for (const c of String(v).split(/\s+/).filter(Boolean)) this.classes.add(c);
  }
  get classList() {
    const c = this.classes;
    return {
      add: (...n: string[]) => n.forEach((x) => c.add(x)),
      remove: (...n: string[]) => n.forEach((x) => c.delete(x)),
      contains: (n: string) => c.has(n),
      toggle: (n: string, on?: boolean) => ((on ?? !c.has(n)) ? c.add(n) : c.delete(n), c.has(n)),
    };
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  after(n: FakeNode) {
    const p = this.parentNode!;
    n.parentNode?.childNodes.splice(n.parentNode.childNodes.indexOf(n), 1);
    n.parentNode = p;
    p.childNodes.splice(p.childNodes.indexOf(this) + 1, 0, n);
  }
  matches(sel: string): boolean {
    const m = /^([a-z]*)((?:\.[\w-]+)*)$/.exec(sel)!;
    return (!m[1] || this.tagName === m[1].toUpperCase()) && m[2]!.split('.').filter(Boolean).every((c) => this.classes.has(c));
  }
  closest(sel: string): FakeElement | null {
    for (let e: FakeNode | null = this; e; e = e.parentNode) if (e instanceof FakeElement && e.matches(sel)) return e;
    return null;
  }
  contains(n: unknown): boolean {
    for (let e = n as FakeNode | null; e; e = e.parentNode) if (e === this) return true;
    return false;
  }
  querySelector(sel: string): FakeElement | null {
    for (const c of this.childNodes) {
      if (!(c instanceof FakeElement)) continue;
      if (c.matches(sel)) return c;
      const d = c.querySelector(sel);
      if (d) return d;
    }
    return null;
  }
  focus() {
    this.focused++;
  }
  select() {}
  scrollIntoView() {
    this.scrolled++;
  }
}
// Any HTML parser sink throws, so a script that reached for one fails its test rather than silently doing nothing.
const noHtml = (name: string) => () => {
  throw new Error(`page script used ${name}`);
};
for (const name of ['innerHTML', 'outerHTML']) Object.defineProperty(FakeElement.prototype, name, { get: noHtml(name), set: noHtml(name) });
for (const name of ['insertAdjacentHTML', 'setHTMLUnsafe', 'createContextualFragment']) Object.defineProperty(FakeElement.prototype, name, { value: noHtml(name) });
class FakeAnchor extends FakeElement {}
class FakeInput extends FakeElement {}

/** Run the page's script against a fake document holding the page's ids; return the handles a test needs. */
function runPage(html: string, hash: string, opts: { tabbed?: boolean } = {}) {
  const json = /<script type="application\/json" id="anchors-data">([\s\S]*?)<\/script\b[^>]*>/i.exec(html)![1]!;
  const script = /<script>([\s\S]*?)<\/script\b[^>]*>/i.exec(html)![1]!;
  const made: string[] = [];
  const byId = new Map<string, FakeElement>();
  const el = (id: string, tag = 'div') => {
    const e = tag === 'input' ? new FakeInput('INPUT') : new FakeElement(tag.toUpperCase());
    e.id = id;
    byId.set(id, e);
    return e;
  };
  const ids = ['left-list', 'right-list', 'left-empty', 'right-empty', 'left-meta', 'right-meta', 'main', 'tab-left', 'tab-right', 'tab-left-n',
    'tab-right-n', 'selbar', 'sel-kind', 'sel-id', 'sel-label', 'sel-rel', 'sel-prev', 'sel-next', 'sel-clear', 'filter', 'filter-btn', 'filter-label', 'filter-n', 'sel-live'];
  for (const id of ids) el(id);
  byId.get('filter')!.appendChild(byId.get('filter-btn')!);
  byId.get('main')!.dataset.tab = /<main id="main" data-tab="(\w+)">/.exec(html)![1]!;
  for (const side of ['left', 'right']) byId.get(`tab-${side}`)!.setAttribute('aria-selected', String(side === 'left'));
  el('q', 'input');
  el('anchors-data', 'script').textContent = json;
  for (const side of ['left', 'right']) {
    const col = el(side, 'section');
    col.className = 'col';
    col.appendChild(byId.get(`${side}-list`)!);
  }
  const stats = [...html.matchAll(/<button type="button" class="stat" data-status="([^"]*)"[^>]*>.*?class="stat-label">([^<]*)<\/span><span class="stat-n">(\d+)</g)].map((m) => {
    const b = new FakeElement('BUTTON');
    b.className = 'stat';
    b.dataset.status = m[1]!;
    const l = new FakeElement('SPAN');
    l.className = 'stat-label';
    l.textContent = m[2]!;
    const n = new FakeElement('SPAN');
    n.className = 'stat-n';
    n.textContent = m[3]!;
    b.appendChild(l);
    b.appendChild(n);
    byId.get('filter')!.appendChild(b);
    return b;
  });
  const docListeners = new Map<string, ((ev: unknown) => void)[]>();
  const winListeners = new Map<string, ((ev: unknown) => void)[]>();
  const location = { hash, pathname: '/anchors.html', search: '' };
  const frames: (() => void)[] = [];
  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => (made.push(tag), tag === 'a' ? new FakeAnchor('A') : new FakeElement(tag.toUpperCase())),
    createDocumentFragment: () => new FakeFragment(),
    createTextNode: (t: string) => Object.assign(new FakeText(), { text: String(t) }),
    querySelectorAll: (sel: string) => (sel === '.stat' ? stats : []),
    addEventListener: (type: string, fn: (ev: unknown) => void) => docListeners.set(type, [...(docListeners.get(type) ?? []), fn]),
  };
  const window = {
    // the 768px query is the tabbed layout: settable per test
    matchMedia: (q: string) => ({ matches: q.includes('max-width: 768px') ? !!opts.tabbed : false, addEventListener: () => {} }),
    addEventListener: (type: string, fn: (ev: unknown) => void) => winListeners.set(type, [...(winListeners.get(type) ?? []), fn]),
  };
  const history = { pushState: (_s: unknown, _t: string, url: string) => void (location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : '') };
  const context = vm.createContext({
    document, window, location, history, Node: FakeNode, HTMLInputElement: FakeInput, HTMLAnchorElement: FakeAnchor,
    // as in a browser, a frame callback runs later (on flush), not inside the call
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
  });
  vm.runInContext(script, context);
  const rows = (side: string) => byId.get(`${side}-list`)!.childNodes as FakeElement[];
  const row = (key: string) => [...rows('left'), ...rows('right')].find((e) => e.dataset.key === key)!;
  const fire = (map: Map<string, ((ev: unknown) => void)[]>, type: string, ev: unknown = {}) => (map.get(type) ?? []).forEach((f) => f(ev));
  return {
    byId, made, rows, row, location,
    /** Run the queued animation frames, as the browser's next frame would. */
    flush: () => { for (const f of frames.splice(0)) f(); },
    tab: () => byId.get('main')!.dataset.tab,
    /** Type into the search box: an input event, then the next frame. */
    search: (text: string) => {
      byId.get('q')!.value = text;
      fire(byId.get('q')!.listeners, 'input', {});
      for (const f of frames.splice(0)) f();
    },
    keyOn: (e: FakeElement, key: string) => fire(e.listeners, 'keydown', { key, target: e, preventDefault: () => {} }),
    selectedKeys: () => [...rows('left'), ...rows('right')].filter((e) => e.classes.has('is-sel')).map((e) => e.dataset.key),
    linkedKeys: () => [...rows('left'), ...rows('right')].filter((e) => e.classes.has('is-rel')).map((e) => e.dataset.key).sort(),
    navigate: (h: string) => { location.hash = h; fire(winListeners, 'hashchange'); },
    key: (key: string, target: unknown) => fire(docListeners, 'keydown', { key, target, preventDefault: () => {} }),
    /** A click on e, bubbling up through its ancestors as a browser's does. */
    click: (e: FakeElement) => {
      const ev = { target: e, button: 0, preventDefault: () => {} };
      for (let n: FakeNode | null = e; n; n = n.parentNode) if (n instanceof FakeElement) fire(n.listeners, 'click', ev);
      fire(docListeners, 'click', ev);
    },
  };
}

describe('renderAnchorsHtml', () => {
  it('escapes graph text', () => {
    const tags = { [`${M}/gear.ts`]: [{ kind: 'support' as const, ids: [], reason: '</script><b>x</b>\u2028\u2029<!--' }] };
    const html = renderAnchorsHtml(spec, runtime, { tags });
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('</script><b>');
    expect(html).not.toContain('<!--');
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('\u2029');
    // the only `</script` in the page close its own script elements
    expect(html.match(/<\/script/gi)?.length).toBe(html.match(/<script/gi)?.length);
    const data = dataBlock(html);
    expect(data.spec.nodes.find((n) => n.id === 'spec:statement:S-001')?.label).toBe(HOSTILE);
    expect(data.tags).toEqual(tags);
  });

  it('escapes the pin where the page shows it', () => {
    const html = renderAnchorsHtml({ ...spec, pin: '<img src=x onerror=alert(1)>' }, runtime);
    expect(html).not.toContain('<img src=x');
  });

  it('embeds both graphs', () => {
    const s = readGraph('spec');
    const r = readGraph('runtime');
    const data = dataBlock(renderAnchorsHtml(s, r));
    expect(data.spec.name).toBe('spec');
    expect(data.runtime.name).toBe('runtime');
    expect(data.spec.nodes.length).toBe(s.nodes.length);
    expect(data.runtime.nodes.length).toBe(r.nodes.length);
    expect(data.spec.edges.length).toBe(s.edges.length);
  });

  it('is self-contained', () => {
    const html = renderAnchorsHtml(readGraph('spec'), readGraph('runtime'));
    const urls = html.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(new URL(u).host).toBe('fonts.googleapis.com');
    expect(html).not.toMatch(/<(?:img|iframe|object|embed)\b|<script[^>]*\bsrc=/);
    expect(html).toMatch(/^<!DOCTYPE html>/);
  });

  it('shows the spec pin and the exact counts by status in the header', () => {
    /** Each status button's own count, read inside that button only. */
    const counts = (html: string) =>
      Object.fromEntries([...html.matchAll(/<button type="button" class="stat" data-status="([^"]*)"[^>]*>(.*?)<\/button>/g)].map((m) => [m[1], Number(/class="stat-n">(\d+)</.exec(m[2]!)![1])]));
    const html = renderAnchorsHtml(spec, runtime);
    expect(html).toContain('0123456789ab');
    expect(counts(html)).toEqual({ '': 3, carried: 1, planned: 1, limit: 0, 'gap-fill': 0, extension: 0, deviation: 1 });
    const more: Graph = { ...spec, nodes: [...spec.nodes, { id: 'spec:statement:S-004', kind: 'statement', label: 'x', data: { status: 'carried' } }] };
    expect(counts(renderAnchorsHtml(more, runtime))).toMatchObject({ '': 4, carried: 2, planned: 1 });
    const real = readGraph('spec');
    const byStatus = (st: string) => real.nodes.filter((n) => n.kind === 'statement' && n.data?.status === st).length;
    expect(counts(renderAnchorsHtml(real, readGraph('runtime')))).toMatchObject({ carried: byStatus('carried'), planned: byStatus('planned'), limit: byStatus('limit') });
  });

  it('page script never parses HTML: no innerHTML, outerHTML, insertAdjacentHTML, document.write or eval', () => {
    const html = renderAnchorsHtml(spec, runtime);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].filter((m) => !/^<script\b[^>]*type="application\/json"/i.test(m[0])).map((m) => m[1]!);
    expect(scripts).toEqual([PAGE_SCRIPT]);
    for (const src of [PAGE_SCRIPT, CLIENT_CORE, CLIENT_PAGE]) expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|\bFunction\s*\(|DOMParser|createContextualFragment|setHTMLUnsafe|srcdoc/);
    expect(() => new vm.Script(PAGE_SCRIPT)).not.toThrow();
  });
});

describe('anchorsView', () => {
  const v = anchorsView(spec, runtime);
  const rel = (id: string) => [...(v.related[id] ?? [])].sort();

  it('places statements under their section, and field statements under their schema', () => {
    const left = v.left.map((r) => `${'  '.repeat(r.depth)}${r.id}`);
    expect(left).toEqual([
      'spec:section:SPEC.md#widget-spec',
      '  spec:section:SPEC.md#1-gears',
      '    spec:statement:S-001',
      '  spec:section:SPEC.md#2-sprockets',
      '    spec:statement:S-002',
      'group:schemas',
      '  group:schema:schemas/widget.schema.json',
      '    spec:statement:S-003',
      'group:deviations',
      '  spec:deviation:D-1',
    ]);
    for (const [i, r] of v.left.entries()) if (r.parent >= 0) expect(v.left[r.parent]!.depth).toBe(r.depth - 1), expect(r.parent).toBeLessThan(i);
  });

  it('lists packages, then modules, then their ports and adapters, then the proofs', () => {
    expect(v.right.map((r) => `${'  '.repeat(r.depth)}${r.id}`)).toEqual([
      'rt:package:acme',
      `  rt:module:${M}/axle.ts`,
      `  rt:module:${M}/gear.ts`,
      `    rt:symbol:${M}/gear.ts#Turner`,
      `  rt:module:${M}/sprocket.ts`,
      `    rt:symbol:${M}/sprocket.ts#Sprocket`,
      'group:proofs',
      '  group:tests',
      '    rt:test:packages/acme/test/gear.test.ts',
    ]);
  });

  it('relates a statement to its carrier, its tests, its deviation and the modules that realize it', () => {
    expect(rel('spec:statement:S-001')).toEqual(['rt:package:acme', 'rt:test:packages/acme/test/gear.test.ts']);
    // sprocket carries S-002; axle only realizes D-1, which deviates S-002
    expect(rel('spec:statement:S-002')).toEqual([`rt:module:${M}/axle.ts`, `rt:module:${M}/sprocket.ts`, 'spec:deviation:D-1']);
    expect(rel('spec:statement:S-003')).toEqual([]);
  });

  it('relates a module to the statements it carries and the deviations it realizes', () => {
    expect(rel(`rt:module:${M}/sprocket.ts`)).toEqual(['spec:deviation:D-1', 'spec:statement:S-002']);
    expect(rel(`rt:module:${M}/axle.ts`)).toEqual(['spec:deviation:D-1']);
    expect(rel('spec:deviation:D-1')).toEqual([`rt:module:${M}/axle.ts`, `rt:module:${M}/sprocket.ts`, 'spec:statement:S-002']);
    expect(rel(`rt:symbol:${M}/sprocket.ts#Sprocket`)).toEqual([`rt:symbol:${M}/gear.ts#Turner`]);
    expect(rel('rt:test:packages/acme/test/gear.test.ts')).toEqual(['spec:statement:S-001']);
  });

  it('gives every selectable row a stable hash key that maps back to it', () => {
    expect(v.keys['spec:statement:S-001']).toBe('S-001');
    expect(v.keys['spec:deviation:D-1']).toBe('D-1');
    expect(v.keys[`rt:module:${M}/gear.ts`]).toBe('m-acme-src-gear-ts');
    const keys = Object.values(v.keys);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9-]+$/);
  });

  it('keeps module keys stable when a module is added', () => {
    const more: Graph = { ...runtime, nodes: [...runtime.nodes, { id: `rt:module:${M}/pulley.ts`, kind: 'module', label: `${M}/pulley.ts` }] };
    expect(anchorsView(spec, more).keys[`rt:module:${M}/gear.ts`]).toBe('m-acme-src-gear-ts');
  });

  it('gives paths that slug alike keys that do not depend on their order', () => {
    const mods = (paths: string[]): Graph => ({
      ...runtime,
      nodes: [...runtime.nodes, ...paths.map((p) => ({ id: `rt:module:${M}/${p}`, kind: 'module' as const, label: `${M}/${p}` }))],
    });
    const one = anchorsView(spec, mods(['a-b.ts', 'a/b.ts'])).keys;
    const two = anchorsView(spec, mods(['a/b.ts', 'a-b.ts', 'a_b.ts'])).keys;
    const k = (keys: Record<string, string>, p: string) => keys[`rt:module:${M}/${p}`]!;
    expect(k(one, 'a-b.ts')).toMatch(/^m-acme-src-a-b-ts-[0-9a-f]{8}$/);
    expect(k(one, 'a-b.ts')).not.toBe(k(one, 'a/b.ts'));
    expect(k(two, 'a-b.ts')).toBe(k(one, 'a-b.ts'));
    expect(k(two, 'a/b.ts')).toBe(k(one, 'a/b.ts'));
    expect(k(one, 'gear.ts')).toBe('m-acme-src-gear-ts');
  });

  it('lists AWS resources by stack before the proofs, each related to what it carries and realizes', () => {
    const withAws: Graph = {
      ...runtime,
      nodes: [
        ...runtime.nodes,
        { id: 'rt:package:infra', kind: 'package', label: 'infra', source: { file: 'infra/lib' } },
        { id: 'rt:aws:gf-net/Vpc8378EB38', kind: 'aws', label: 'gf-net/Vpc8378EB38', source: { file: '.glass/anchors-cdk.out/gf-net.template.json' }, data: { type: 'AWS::EC2::VPC', anchor: 'S-002 D-1' } },
        { id: 'rt:aws:gf-net/Bucket83908E77', kind: 'aws', label: 'gf-net/Bucket83908E77', source: { file: '.glass/anchors-cdk.out/gf-net.template.json' }, data: { type: 'AWS::S3::Bucket', anchor: 'support' } },
        { id: 'rt:aws:gf-api/Fn9270CBC0', kind: 'aws', label: 'gf-api/Fn9270CBC0', source: { file: '.glass/anchors-cdk.out/gf-api.template.json' }, data: { type: 'AWS::Lambda::Function', anchor: 'support' } },
      ],
      edges: [
        ...runtime.edges,
        { from: 'rt:package:infra', to: 'rt:aws:gf-net/Vpc8378EB38', kind: 'contains' },
        { from: 'rt:package:infra', to: 'rt:aws:gf-net/Bucket83908E77', kind: 'contains' },
        { from: 'rt:package:infra', to: 'rt:aws:gf-api/Fn9270CBC0', kind: 'contains' },
        { from: 'rt:aws:gf-net/Vpc8378EB38', to: 'spec:statement:S-002', kind: 'carries' },
        { from: 'rt:aws:gf-net/Vpc8378EB38', to: 'spec:deviation:D-1', kind: 'realizes' },
      ],
    };
    const w = anchorsView(spec, withAws);
    const rows = w.right.map((r) => `${'  '.repeat(r.depth)}${r.id}`);
    expect(rows.slice(rows.indexOf('rt:package:infra'))).toEqual([
      'rt:package:infra',
      'group:aws',
      '  group:aws:gf-api',
      '    rt:aws:gf-api/Fn9270CBC0',
      '  group:aws:gf-net',
      '    rt:aws:gf-net/Bucket83908E77',
      '    rt:aws:gf-net/Vpc8378EB38',
      'group:proofs',
      '  group:tests',
      '    rt:test:packages/acme/test/gear.test.ts',
    ]);
    expect(w.right.find((r) => r.id === 'group:aws:gf-net')?.label).toBe('gf-net');
    expect([...w.related['rt:aws:gf-net/Vpc8378EB38']!].sort()).toEqual(['spec:deviation:D-1', 'spec:statement:S-002']);
    expect(w.related['spec:statement:S-002']).toContain('rt:aws:gf-net/Vpc8378EB38');
    expect(w.related['spec:deviation:D-1']).toContain('rt:aws:gf-net/Vpc8378EB38');
    expect(w.keys['rt:aws:gf-net/Vpc8378EB38']).toBe('aws-gf-net-Vpc8378EB38');
    // the page builds the row, with its type, and selects it by its key
    const p = runPage(renderAnchorsHtml(spec, withAws), '#aws-gf-net-Vpc8378EB38');
    expect(p.selectedKeys()).toEqual(['aws-gf-net-Vpc8378EB38']);
    expect(p.row('aws-gf-net-Vpc8378EB38').textContent).toContain('Vpc8378EB38');
    expect(p.row('aws-gf-net-Vpc8378EB38').textContent).toContain('AWS::EC2::VPC');
    expect(p.linkedKeys()).toEqual(['D-1', 'S-002']);
  });

  it('gives the real graphs unique keys', () => {
    const real = anchorsView(readGraph('spec'), readGraph('runtime'));
    const keys = Object.values(real.keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect(real.keys['spec:statement:S-013']).toBe('S-013');
    expect(hashKey('rt:module:packages/runtime/src/engine.ts')).toBe('m-runtime-src-engine-ts');
  });
});

describe('page script core (run in node:vm, as the page runs it)', () => {
  interface Core {
    keyFromHash(h: unknown): string | null;
    idFromHash(h: string, m: Map<string, string>): string | null;
    stepCursor(c: number, d: number, n: number): number;
    naturalCompare(a: string, b: string): number;
    visibleRows(rows: { type: string; parent: number }[], texts: string[], statuses: string[], q: string, st: string): { vis: boolean[]; counts: number[] };
    linkSides(ids: string[], sideOf: Map<string, string>): { left: number; right: number };
  }
  const core = vm.runInNewContext(`${CLIENT_CORE}\n;({ keyFromHash, idFromHash, stepCursor, naturalCompare, visibleRows, linkSides })`) as Core;
  const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const view = anchorsView(spec, runtime);
  const idOfKey = new Map(Object.entries(view.keys).map(([id, k]) => [k, id]));

  it('routes a hash to its row and back', () => {
    for (const [id, key] of Object.entries(view.keys)) expect(core.idFromHash(`#${encodeURIComponent(key)}`, idOfKey)).toBe(id);
    expect(core.idFromHash('#S-002', idOfKey)).toBe('spec:statement:S-002');
    expect(core.idFromHash('#m-acme-src-axle-ts', idOfKey)).toBe(`rt:module:${M}/axle.ts`);
  });

  it('selects nothing, and never throws, for an empty, unknown or malformed hash', () => {
    for (const h of ['', '#', '#S-999', '#%', '#%E0%A4%A', '#%zz', '#<img src=x onerror=alert(1)>', '#__proto__', '#constructor', '#toString']) {
      expect(() => core.idFromHash(h, idOfKey)).not.toThrow();
      expect(core.idFromHash(h, idOfKey)).toBeNull();
    }
    expect(core.keyFromHash('#%')).toBeNull();
    expect(core.keyFromHash('#a%20b')).toBe('a b');
    expect(core.keyFromHash(undefined)).toBeNull();
  });

  it('steps through linked rows: first press of next is the first, of previous the last', () => {
    expect(core.stepCursor(-1, 1, 6)).toBe(0);
    expect(core.stepCursor(-1, -1, 6)).toBe(5);
    expect(core.stepCursor(5, 1, 6)).toBe(0);
    expect(core.stepCursor(0, -1, 6)).toBe(5);
    expect(core.stepCursor(2, 1, 6)).toBe(3);
    expect(core.stepCursor(-1, 1, 0)).toBe(-1);
    expect(core.stepCursor(7, 1, 3)).toBe(0);
  });

  it('orders ids naturally', () => {
    expect(['D-10', 'L-1', 'D-9', 'D-1'].sort((a, b) => core.naturalCompare(a, b))).toEqual(['D-1', 'D-9', 'D-10', 'L-1']);
  });

  it('filters a column: a hit keeps its headings, a heading hit keeps what is under it, a status hides other rows', () => {
    const rows = view.left;
    const texts = rows.map((r) => `${r.id} ${spec.nodes.find((n) => n.id === r.id)?.label ?? r.label ?? ''}`.toLowerCase());
    const statuses = rows.map((r) => String(spec.nodes.find((n) => n.id === r.id)?.data?.status ?? ''));
    const shown = (q: string, st: string) => {
      const res = plain(core.visibleRows(rows, texts, statuses, q, st));
      return rows.filter((_, i) => res.vis[i]).map((r) => r.id);
    };
    expect(shown('', '')).toEqual(rows.map((r) => r.id));
    expect(shown('sprocket', '')).toEqual(['spec:section:SPEC.md#widget-spec', 'spec:section:SPEC.md#2-sprockets', 'spec:statement:S-002', 'group:deviations', 'spec:deviation:D-1']);
    expect(shown('1. gears', '')).toEqual(['spec:section:SPEC.md#widget-spec', 'spec:section:SPEC.md#1-gears', 'spec:statement:S-001']);
    expect(shown('', 'planned')).toEqual(['group:schemas', 'group:schema:schemas/widget.schema.json', 'spec:statement:S-003']);
    expect(shown('sprocket', 'planned')).toEqual([]);
    expect(plain(core.visibleRows(rows, texts, statuses, 'sprocket', '')).counts[0]).toBe(1);
  });

  it("counts a selection's linked rows per column, for the tab labels", () => {
    const sideOf = new Map<string, string>([...view.left.map((r) => [r.id, 'left'] as const), ...view.right.map((r) => [r.id, 'right'] as const)]);
    expect(plain(core.linkSides(view.related['spec:statement:S-002']!, sideOf))).toEqual({ left: 1, right: 2 });
    expect(plain(core.linkSides([], sideOf))).toEqual({ left: 0, right: 0 });
  });
});

describe('page script (run whole in node:vm against a small fake DOM)', () => {
  const html = renderAnchorsHtml(spec, runtime);
  const view = anchorsView(spec, runtime);

  it('builds every row once and selects the row the hash names, with its links', () => {
    const p = runPage(html, '#S-002');
    expect(p.rows('left').filter((e) => !e.classes.has('more'))).toHaveLength(view.left.length);
    expect(p.rows('right').filter((e) => !e.classes.has('more'))).toHaveLength(view.right.length);
    expect(p.selectedKeys()).toEqual(['S-002']);
    expect(p.linkedKeys()).toEqual(['D-1', 'm-acme-src-axle-ts', 'm-acme-src-sprocket-ts']);
    expect(p.byId.get('selbar')!.hidden).toBe(false);
    expect(p.byId.get('sel-rel')!.textContent).toBe('3 linked rows');
    // the hostile summary is text, not markup: no element but the page's own tags was made
    expect(p.made.every((t) => ['a', 'div', 'span', 'code', 'dl', 'dt', 'dd', 'ul', 'li', 'b', 'details', 'summary'].includes(t))).toBe(true);
    expect(p.row('S-001').textContent).toContain('<script>alert(1)</script>');
  });

  it('a new selection moves classes only: the same row elements stay, plus one detail after the selected row', () => {
    const p = runPage(html, '#S-002');
    const before = [...p.rows('left'), ...p.rows('right')];
    p.navigate('#m-acme-src-sprocket-ts');
    expect(p.selectedKeys()).toEqual(['m-acme-src-sprocket-ts']);
    expect(p.linkedKeys()).toEqual(['D-1', 'S-002']);
    const after = [...p.rows('left'), ...p.rows('right')];
    expect(after.filter((e) => !e.classes.has('more'))).toEqual(before.filter((e) => !e.classes.has('more')));
    expect(after.filter((e) => e.classes.has('more')).length).toBe(before.filter((e) => e.classes.has('more')).length + 1);
  });

  it('a malformed or unknown hash clears the selection and the page keeps working', () => {
    const p = runPage(html, '#%');
    expect(p.selectedKeys()).toEqual([]);
    expect(p.byId.get('selbar')!.hidden).toBe(true);
    p.navigate('#S-001');
    expect(p.selectedKeys()).toEqual(['S-001']);
    for (const h of ['#%', '#%E0%A4%A', '#<img src=x onerror=alert(1)>', '#S-999', '#__proto__']) {
      p.navigate('#S-001');
      expect(() => p.navigate(h)).not.toThrow();
      expect(p.selectedKeys()).toEqual([]);
      expect(p.byId.get('selbar')!.hidden).toBe(true);
    }
    expect(p.made).not.toContain('img');
  });

  it('clicking the selected row or pressing Esc clears it; Clear gives focus back to the row', () => {
    const p = runPage(html, '#S-002');
    p.key('Escape', {});
    expect(p.selectedKeys()).toEqual([]);
    expect(p.location.hash).toBe('');
    p.navigate('#S-002');
    p.click(p.row('S-002'));
    expect(p.selectedKeys()).toEqual([]);
    p.navigate('#S-002');
    const focused = p.row('S-002').focused;
    p.click(p.byId.get('sel-clear')!);
    expect(p.selectedKeys()).toEqual([]);
    expect(p.row('S-002').focused).toBe(focused + 1);
  });

  it('the search box and the status filters hide rows by class', () => {
    const p = runPage(html, '');
    const hidden = (key: string) => p.row(key).classes.has('is-hidden');
    p.search('sprocket');
    expect(hidden('S-002')).toBe(false);
    expect(hidden('S-001')).toBe(true);
    expect(p.byId.get('left-meta')!.textContent).toBe('1 of 3 statements');
    p.search('gear');
    expect(hidden('S-002')).toBe(true);
    expect(hidden('S-001')).toBe(false);
    p.search('');
    expect(hidden('S-001')).toBe(false);
    expect(hidden('S-002')).toBe(false);
    expect(p.byId.get('left-meta')!.textContent).toBe('3 statements · 3 sections · 1 logged difference');
    const planned = [...p.byId.get('filter')!.childNodes].find((b) => (b as FakeElement).dataset?.status === 'planned') as FakeElement;
    p.click(planned);
    expect(hidden('S-003')).toBe(false);
    expect(hidden('S-001')).toBe(true);
    // a link to a row the filter hides clears the filter
    p.navigate('#S-001');
    expect(hidden('S-001')).toBe(false);
    expect(p.selectedKeys()).toEqual(['S-001']);
  });

  it('previous from a fresh selection goes to the last linked row', () => {
    const p = runPage(html, '#S-002');
    p.click(p.byId.get('sel-prev')!);
    const last = p.row('m-acme-src-sprocket-ts');
    expect(last.focused).toBe(1);
  });
});

describe('page script at 768px and below (tabbed)', () => {
  const html = renderAnchorsHtml(spec, runtime);
  const tabN = (p: ReturnType<typeof runPage>, side: string) => p.byId.get(`tab-${side}-n`)!.textContent;
  const selectedTab = (p: ReturnType<typeof runPage>) => ['left', 'right'].filter((s) => p.byId.get(`tab-${s}`)!.attrs.get('aria-selected') === 'true');

  it('makes the columns tab panels with a roving tabindex, and switches with the arrow keys', () => {
    const p = runPage(html, '', { tabbed: true });
    expect(p.byId.get('left')!.attrs.get('role')).toBe('tabpanel');
    expect(p.byId.get('left')!.attrs.get('aria-labelledby')).toBe('tab-left');
    expect(p.tab()).toBe('left');
    p.keyOn(p.byId.get('tab-left')!, 'ArrowRight');
    expect(p.tab()).toBe('right');
    expect(selectedTab(p)).toEqual(['right']);
    expect(p.byId.get('tab-right')!.attrs.get('tabindex')).toBe('0');
    expect(p.byId.get('tab-left')!.attrs.get('tabindex')).toBe('-1');
    expect(p.byId.get('tab-right')!.focused).toBe(1);
    p.keyOn(p.byId.get('tab-right')!, 'Home');
    expect(p.tab()).toBe('left');
    const wide = runPage(html, '');
    expect(wide.byId.get('left')!.attrs.get('role')).toBeUndefined();
    expect(wide.byId.get('left')!.attrs.get('aria-labelledby')).toBe('left-title');
  });

  it('a hash on load opens the tab that holds the row, and the other tab names its linked rows', () => {
    const p = runPage(html, '#m-acme-src-sprocket-ts', { tabbed: true });
    expect(p.tab()).toBe('right');
    expect(selectedTab(p)).toEqual(['right']);
    expect(p.row('m-acme-src-sprocket-ts').scrolled).toBe(1);
    expect(tabN(p, 'left')).toBe('2 linked');
    expect(tabN(p, 'right')).toBe('');
    expect(p.byId.get('sel-live')!.textContent).toBe('packages/acme/src/sprocket.ts selected, 2 linked rows');
  });

  it('a selection reveals its first linked row on the first switch to the other tab only', () => {
    const p = runPage(html, '', { tabbed: true });
    p.navigate('#S-002');
    expect(p.tab()).toBe('left');
    expect(tabN(p, 'right')).toBe('2 linked');
    const axle = p.row('m-acme-src-axle-ts');
    expect(axle.scrolled).toBe(0);
    p.click(p.byId.get('tab-right')!);
    expect(p.tab()).toBe('right');
    expect(axle.scrolled).toBe(1);
    expect(tabN(p, 'left')).toBe('1 linked');
    expect(tabN(p, 'right')).toBe('');
    p.click(p.byId.get('tab-left')!);
    p.click(p.byId.get('tab-right')!);
    expect(axle.scrolled).toBe(1);
    // a link to a row on the other tab opens that tab
    p.navigate('#S-001');
    expect(p.tab()).toBe('left');
  });

  it('stepping to a linked row on the other tab opens that tab', () => {
    const p = runPage(html, '#S-002', { tabbed: true });
    p.click(p.byId.get('sel-next')!);
    expect(p.tab()).toBe('left');
    expect(p.row('D-1').focused).toBe(1);
    p.click(p.byId.get('sel-next')!);
    expect(p.tab()).toBe('right');
    expect(p.row('m-acme-src-axle-ts').focused).toBe(1);
    p.click(p.byId.get('sel-prev')!);
    expect(p.tab()).toBe('left');
    expect(p.row('D-1').focused).toBe(2);
  });

  it('the filter menu opens, closes on a choice, an outside click or Esc, and names the status', () => {
    const p = runPage(html, '', { tabbed: true });
    const box = p.byId.get('filter')!;
    const btn = p.byId.get('filter-btn')!;
    const open = () => box.classes.has('open');
    p.click(btn);
    expect(open()).toBe(true);
    expect(btn.attrs.get('aria-expanded')).toBe('true');
    const planned = box.childNodes.find((b) => (b as FakeElement).dataset?.status === 'planned') as FakeElement;
    p.click(planned);
    expect(open()).toBe(false);
    expect(p.byId.get('filter-label')!.textContent).toBe('planned');
    expect(p.byId.get('filter-n')!.textContent).toBe('1');
    expect(p.row('S-001').classes.has('is-hidden')).toBe(true);
    p.click(btn);
    expect(open()).toBe(true);
    p.click(p.row('S-003'));
    expect(open()).toBe(false);
    p.click(btn);
    p.key('Escape', btn);
    expect(open()).toBe(false);
    expect(btn.attrs.get('aria-expanded')).toBe('false');
  });
});

describe('page stylesheet at 768px and below', () => {
  /** The declarations of each rule inside the first `@media (max-width: 768px)` block. */
  const block = (() => {
    const start = PAGE_CSS.indexOf('@media (max-width: 768px)');
    let depth = 0;
    let i = PAGE_CSS.indexOf('{', start);
    const from = i + 1;
    for (; i < PAGE_CSS.length; i++) {
      if (PAGE_CSS[i] === '{') depth++;
      if (PAGE_CSS[i] === '}' && --depth === 0) break;
    }
    const rules = new Map<string, string>();
    for (const m of PAGE_CSS.slice(from, i).matchAll(/([^{}]+)\{([^}]*)\}/g)) rules.set(m[1]!.trim(), m[2]!);
    return rules;
  })();

  it('gives every control a 44px target', () => {
    for (const sel of ['.filter-btn', '.stat', '.icon, .btn', '.tab', 'a.row', '.tests summary']) {
      expect(block.get(sel), sel).toMatch(/min-height:\s*44px/);
    }
    expect(block.get('.search input')).toMatch(/height:\s*44px/);
    expect(block.get('.icon, .btn')).toMatch(/min-width:\s*44px/);
  });

  it('shows the tabs, one panel at a time, and keeps the live count readable to screen readers', () => {
    expect(block.get('.tabs')).toMatch(/display:\s*flex/);
    expect(block.get('main[data-tab="left"] > #right, main[data-tab="right"] > #left')).toMatch(/display:\s*none/);
    expect(block.get('main > .col')).toMatch(/overflow-y:\s*auto/);
    expect(block.get('.hint')).toMatch(/display:\s*none/);
    expect(block.get('.sel-rel')).not.toMatch(/display:\s*none/);
  });
});

describe('gf anchors html', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-anchors-html-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  async function gf(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const code = await runAnchors(args, { repo: REPO, out: (s) => void (out += s), err: (s) => void (err += s) });
    return { code, out, err };
  }

  it('--out writes the page', async () => {
    const file = path.join(tmp, 'nested', 'anchors.html');
    const { code, out } = await gf('html', '--out', file);
    expect(code).toBe(0);
    expect(out).toMatch(/^wrote .*anchors\.html \(\d+ statements, \d+ modules\)$/m);
    const html = fs.readFileSync(file, 'utf8');
    expect(dataBlock(html).runtime.nodes.length).toBe(readGraph('runtime').nodes.length);
    // the support tags are read from each module's leading comment
    expect(JSON.stringify(dataBlock(html).tags['tools/anchors/html.ts'])).toContain('support');
  });

  it('exits 2 without --out', async () => {
    const { code, err } = await gf('html');
    expect(code).toBe(2);
    expect(err).toContain('usage: gf anchors');
    expect((await gf('html', 'x.html')).code).toBe(2);
  });

  it('exits 1 when a committed graph is missing', async () => {
    const empty = fs.mkdtempSync(path.join(tmp, 'repo-'));
    let err = '';
    const code = await runAnchors(['html', '--out', path.join(tmp, 'x.html')], { repo: empty, out: () => {}, err: (s) => void (err += s) });
    expect(code).toBe(1);
    expect(err).toContain('architecture/spec.graph.json');
    expect(fs.existsSync(path.join(tmp, 'x.html'))).toBe(false);
  });
});
