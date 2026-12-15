// DOM helpers, the dialog, the live region and the source viewer, ported from Codex's ui.js, with `prose` and
// `readable` from its guide.js. Every node is built with createElement, createElementNS and text nodes: a string child
// is always text, an `on*` attribute takes only a function, and every href is an in-app path or the pinned spec URL.
// Markdown is rendered from its syntax tree through a fixed tag table; links, images and raw HTML become text.
// @anchor support: the surface app's DOM helpers, dialog, live region, source viewer and safe Markdown rendering
import { ApiError } from './api.ts';
import type { Api } from './api.ts';
import { api as defaultApi } from './api.ts';
import type { AppContext } from './app.ts';
import { go, nodePath, runPath, sourcePath } from './router.ts';
import type { PublicPerson } from './state.ts';

// ---------------------------------------------------------------------------------------------------------------
// Elements

export type AttrValue = string | number | boolean | null | undefined;
/** Any listener: the parameter is checked where the handler is written. */
export type Handler = (event: never) => void;
/** An attribute map as written: an `on*` key takes only a function, any other key only a plain value. */
export type Attrs<A> = { [K in keyof A]: K extends `on${string}` ? Handler : AttrValue };
export type Child = Node | string | number | false | null | undefined | readonly Child[];

/** The upstream spec at the pinned commit (vendor/open-factory-spec/PINNED.yaml): the outside address the app links. */
export const SPEC_URL = 'https://github.com/warpdotdev/open-factory-spec/blob/a2e08ab586c0c962b19a74cec89781c8bd6f88fa/';

/** A revision's page in the upstream spec repository: this prefix and a 40-hex commit, nothing more (versions.ts). */
export const SPEC_TREE = SPEC_URL.replace(/blob\/[0-9a-f]{40}\/$/, 'tree/');

const URL_KEYS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'srcdoc']);

/** The app's own routes: the only same-origin paths a link may name. */
export const APP_ROUTES = ['/room', '/runs', '/factory', '/architecture', '/guide', '/join'] as const;

/** This repository's files on GitHub at main: where the Guide sends a document's link to a file it does not show. */
export const REPO_URL = 'https://github.com/vosbek/glass-factory/blob/main/';

/**
 * A run file (D-31) at one version, the only `/api` address an element may name: `/api/runs/<run>/files/<name>?v=<seq>`,
 * the run id one path segment, the name a run file's name, and nothing else. The server sends a PNG unsniffed and HTML
 * only as a sandboxed attachment, so a picture may be shown and a page only downloaded.
 */
const RUN_FILE_HREF = /^\/api\/runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/files\/[a-z0-9][a-z0-9-]{0,40}\.(png|html)\?v=[1-9]\d{0,9}$/;

/** A run file's name: a lower-case word, then `.png` or `.html` (the runtime's RUN_FILE_NAME). */
const RUN_FILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}\.(png|html)$/;
/** True for the name of a run file that is a picture. */
export const isRunPicture = (name: unknown): name is string => typeof name === 'string' && RUN_FILE_NAME.test(name) && name.endsWith('.png');
/** True for the name of a run file that is a page (only ever downloaded). */
export const isRunPage = (name: unknown): name is string => typeof name === 'string' && RUN_FILE_NAME.test(name) && name.endsWith('.html');

/**
 * The surface's route for a run file at the version the event `seq` published: a redraw publishes the same name again,
 * so the seq keeps a browser from showing the picture it held before.
 */
export const runFileHref = (run: string, name: string, seq: number): string =>
  `/api/runs/${encodeURIComponent(run)}/files/${encodeURIComponent(name)}?v=${seq}`;

/**
 * The box a run's picture is laid out in before it arrives, so nothing moves when it does: the kit's render and the
 * local stand-in are both 1200 × 750. The style sheet keeps the ratio and fits the box to its column.
 */
export const PICTURE_BOX = { width: 1200, height: 750 } as const;

/**
 * A run's picture: the file route at its version, with the place the run was asked for (`subject`, with handles shown
 * as names) as its alt text. Every value is set as an attribute, never as markup. Null when the route would not pass
 * `safeHref` (a run id outside the file route's pattern, such as one with a dot): the caller shows no picture, and
 * never throws (T7-P).
 */
export function runPicture(people: readonly PublicPerson[], run: string, name: string, seq: number, subject: string, cls = 'run-picture-img'): HTMLImageElement | null {
  const src = runFileHref(run, name, seq);
  if (!safeHref(src)) return null;
  return el('img', { class: cls, src, alt: pictureAlt(people, run, subject), width: PICTURE_BOX.width, height: PICTURE_BOX.height, decoding: 'async' });
}

/** A run picture's alt text: "Pocket City drawing of" the place, or of the run when it names none. */
export const pictureAlt = (people: readonly PublicPerson[], run: string, subject: string): string =>
  `Pocket City drawing of ${human(people, subject).trim() || `run ${run}`}`;

/**
 * An in-app route path, a page of the pinned spec, or an upstream revision's page (SPEC_TREE and a 40-hex commit),
 * judged after the browser's own normalisation. Backslashes, whitespace and control characters are refused outright,
 * and so is any `.` or `..` path segment, written plainly or percent-encoded in any case (`%2e`, `%2E`, `%2f`),
 * because the URL parser would resolve it out of the prefix.
 */
export function safeHref(href: string): boolean {
  if (/[\\\s\u0000-\u001f\u007f]/.test(href)) return false;
  const rawPath = href.split(/[?#]/, 1)[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (/[\\]/.test(decoded) || decoded.split('/').some((segment) => segment === '.' || segment === '..')) return false;
  const origin = globalThis.location?.origin ?? 'http://localhost';
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return false;
  }
  if (href.startsWith('/')) {
    if (href.startsWith('//') || url.origin !== origin) return false;
    if (href.startsWith('/api/')) return RUN_FILE_HREF.test(href) && url.pathname + url.search === href;
    return APP_ROUTES.some((route) => url.pathname === route || url.pathname.startsWith(`${route}/`));
  }
  if (href.startsWith(SPEC_TREE)) return /^[0-9a-f]{40}$/.test(href.slice(SPEC_TREE.length)) && url.href === href;
  if (href.startsWith(REPO_URL)) return url.href.startsWith(REPO_URL);
  return href.startsWith(SPEC_URL) && url.href.startsWith(SPEC_URL);
}

function setAttrs(node: Element, attrs: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(attrs)) {
    const lower = key.toLowerCase();
    const on = lower.startsWith('on');
    if (typeof value === 'function') {
      if (!on || lower.length < 3) throw new Error(`only an on* attribute takes a function: ${key}`);
      node.addEventListener(lower.slice(2), value as EventListener);
      continue;
    }
    if (value === null || value === undefined || value === false) continue;
    if (on) throw new Error(`an on* attribute takes only a function: ${key}`);
    if (lower === 'style') throw new Error('style attributes are refused by the content security policy; use a class');
    const text = value === true ? '' : String(value);
    // A fragment (`#main`, the skip link) stays on this page.
    if (URL_KEYS.has(lower) && !(lower === 'href' && /^#[\w-]*$/.test(text)) && !safeHref(text)) throw new Error(`not an in-app or pinned spec address: ${text}`);
    node.setAttribute(key, text);
  }
}

function append(node: Element, children: readonly Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(node, c);
    else node.append(typeof c === 'number' ? String(c) : (c as Node | string));
  }
}

/** An HTML element. Strings become text nodes, never markup. */
export function el<K extends keyof HTMLElementTagNameMap, A extends object = Record<never, never>>(tag: K, attrs: A & Attrs<A>, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  setAttrs(node, attrs as Record<string, unknown>);
  append(node, children);
  return node;
}

/** An SVG element. */
export function vec<K extends keyof SVGElementTagNameMap, A extends object = Record<never, never>>(tag: K, attrs: A & Attrs<A>, ...children: Child[]): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  setAttrs(node, attrs as Record<string, unknown>);
  append(node, children);
  return node;
}

const paths = {
  room: 'M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-6 4v-4H4a2 2 0 0 1-2-2V7a3 3 0 0 1 3-3Z M7 9h9m-9 4h6',
  runs: 'M4 6h3m4 0h9M4 12h3m4 0h9M4 18h3m4 0h9',
  factory: 'M3 6h7l2 3h9v10H3ZM3 6V4h7l2 2h7',
  architecture: 'M9 2h6v5H9ZM2 17h6v5H2Zm14 0h6v5h-6ZM12 7v5m-7 5v-5h14v5',
  gate: 'M12 2 22 12 12 22 2 12Z M12 7v6m0 3v.1',
  user: 'M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0Zm-4 14v-2a8 6 0 0 1 16 0v2',
  people: 'M4 21v-2a6 5 0 0 1 12 0v2M6.5 7a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0ZM16 4a3.5 3.5 0 0 1 0 7m3 4a5 4 0 0 1 3 4v2',
  branch: 'M5 4v12q0 3 3 3h10M5 8h6q5 0 5-5m0 0-3 3m3-3 3 3',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 18',
  file: 'M5 2h9l5 5v15H5ZM14 2v6h5M8 13h8m-8 4h6',
  book: 'M3 4h5q3 0 4 2 1-2 4-2h5v15h-5q-3 0-4 2-1-2-4-2H3Zm9 2v15',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  chevron: 'm9 5 7 7-7 7',
  down: 'm5 9 7 7 7-7',
  link: 'm10 13 4-4m-6 6-1 1a3 3 0 0 1-4-4l4-4a3 3 0 0 1 4 0m2 6a3 3 0 0 0 4 0l4-4a3 3 0 0 0-4-4l-1 1',
  check: 'm4 12 5 5L20 6',
  clock: 'M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0ZM12 6v6l4 2',
  pause: 'M8 5v14m8-14v14',
  terminal: 'm4 6 5 5-5 5m8 1h8',
  close: 'm5 5 14 14M19 5 5 19',
  send: 'm3 3 19 9-19 9 4-9Zm4 9h15',
  ledger: 'M3 6h18v14H3ZM3 6V4h15m-3 8h6v4h-6Z',
  stack: 'm2 7 10-5 10 5-10 5Zm0 5 10 5 10-5M2 17l10 5 10-5',
  grid: 'M3 3h7v7H3Zm11 0h7v7h-7ZM3 14h7v7H3Zm11 0h7v7h-7Z',
  flow: 'M3 9h5v6H3Zm13-6h5v5h-5Zm0 13h5v5h-5ZM8 12h4m0 0V5h4m-4 7v7h4',
  play: 'm7 4 12 8-12 8Z',
  scale: 'M3 19h18M5 15v-4m5 4V7m5 8V4m5 11v-6',
  search: 'M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0Zm12 5 6 6',
} as const;
export type IconName = keyof typeof paths;

/** A 24-unit outline icon, stroked in currentColor and hidden from assistive technology. */
export function icon(name: IconName, size = 18): SVGSVGElement {
  return vec(
    'svg',
    { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' },
    vec('path', { d: paths[name] }),
  );
}

/** The product mark: three stacked plates, coloured from tokens in style.css. */
export function mark(): SVGSVGElement {
  return vec(
    'svg',
    { class: 'mark', viewBox: '0 0 36 36', width: 34, height: 34, 'aria-hidden': 'true', focusable: 'false' },
    vec('path', { class: 'mark-top', d: 'M2 12 17 4l16 8-16 8Z' }),
    vec('path', { class: 'mark-mid', d: 'm2 16 15 8 16-8v5l-16 8-15-8Z' }),
    vec('path', { class: 'mark-base', d: 'm2 25 15 8 16-8v3l-16 8-15-8Z' }),
  );
}

export const it = (cls: string, ...kids: Child[]): HTMLDivElement => el('div', { class: cls }, ...kids);
export const txt = (cls: string, ...kids: Child[]): HTMLSpanElement => el('span', { class: cls }, ...kids);
export const code = (t: string): HTMLElement => el('code', {}, t);
export const btn = (label: Child, fn: (event: MouseEvent) => void, cls = 'button', glyph?: IconName): HTMLButtonElement =>
  el('button', { type: 'button', class: cls, onclick: fn }, glyph && icon(glyph, 16), label);

/** A link to an in-app path or to the pinned spec URL; anything else throws. */
export function link(label: Child, href: string, cls = 'text-link', glyph?: IconName): HTMLAnchorElement {
  if (!safeHref(href)) throw new Error(`not an in-app or pinned spec address: ${href}`);
  const external = href.startsWith(SPEC_URL) || href.startsWith(REPO_URL);
  return el('a', { class: cls, href, rel: external ? 'noopener noreferrer' : null }, glyph && icon(glyph, 16), label);
}

export const pill = (text: string, cls = ''): HTMLSpanElement => txt(`pill ${cls}`.trim(), text);
/** F6: what a scripted run, event or message is labelled with, said once where it covers a whole list (R-15). */
export const NOT_SPEC = 'not spec semantics';
export const scriptLabel = (): HTMLSpanElement => txt('script-label', NOT_SPEC);
/** An automation's mode (R-5) as a badge: its name, or "no mode" when the displayName names none. A run records it as a string. */
export const modeBadge = (mode: string | null): HTMLSpanElement => pill(mode ?? 'no mode', `mode mode-${mode ?? 'none'}`);
export const title = (name: string, subtitle: Child, action?: Child): HTMLDivElement =>
  it('pagehead', it('', el('h1', {}, name), el('p', {}, subtitle)), action);
export const initials = (name: string): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0])
    .join('')
    .toUpperCase();
/** Initials on one of three token fills; the name beside it carries the meaning, so it is hidden from assistive technology. */
export const avatar = (name: string): HTMLSpanElement => el('span', { class: `avatar a${(name.charCodeAt(0) || 0) % 3}`, 'aria-hidden': 'true' }, initials(name));
export const time = (iso: string): string => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
export const money = (value: number): string => `$${Number(value).toFixed(2)}`;
/** A person's name from the active people, by id or handle; else the handle itself (F21). */
export const who = (people: readonly PublicPerson[], id: string): string => people.find((p) => p.id === id || p.handle === id)?.name ?? id;
/** Text with every handle the active people know replaced by their name. */
export const human = (people: readonly PublicPerson[], text: unknown): string =>
  String(text ?? '').replace(/member-[a-z2-7]{6}/g, (h) => people.find((p) => p.handle === h)?.name ?? h);

// ---------------------------------------------------------------------------------------------------------------
// States every screen uses

/**
 * The listeners of one screen: each runs only while the screen is in the page. The first one to find it gone drops
 * them all, so moving to another tab never leaves a screen listening.
 */
export function scopeOf(root: HTMLElement) {
  const offs: (() => void)[] = [];
  let gone = false;
  const alive = (): boolean => {
    if (gone) return false;
    if (root.isConnected) return true;
    gone = true;
    for (const off of offs.splice(0)) off();
    return false;
  };
  return {
    alive,
    hold(off: () => void): void {
      offs.push(off);
    },
  };
}
export type Scope = ReturnType<typeof scopeOf>;

/** Placeholder text while a read is in flight. Not a live region: the one polite region is #toast. */
export const loading = (text = 'Loading…'): HTMLParagraphElement => el('p', { class: 'loading' }, text);
export const empty = (heading: string, action?: Child): HTMLDivElement => it('empty', el('h2', {}, heading), action);
export const errorState = (message: string, retry: () => void): HTMLDivElement =>
  it('empty error-state', el('h2', {}, 'This view is unavailable'), el('p', { role: 'alert' }, message), btn('Try again', () => retry()));
/** A part of a view that failed while the view stands: the message and Try again, inline, with no heading of its own. */
export const errorNote = (message: string, retry: () => void): HTMLSpanElement =>
  el('span', { class: 'error-note' }, el('span', { role: 'alert' }, message), btn('Try again', () => retry(), 'text-link'));

// ---------------------------------------------------------------------------------------------------------------
// The live region and the dialog

let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** The one polite live region; created on first use when the shell has not made it. */
export function liveRegion(): HTMLElement {
  const found = document.getElementById('toast');
  if (found) return found;
  const made = el('div', { id: 'toast', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  document.body.append(made);
  return made;
}

/** Says `text` once through the live region; it clears after 5 s. */
export function announce(text: string): void {
  const region = liveRegion();
  region.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (region.textContent = ''), 5000);
}

let onDialogClose: (() => void) | null = null;
let leaving: { node: Node; fn: () => void }[] = [];

/**
 * Runs `fn` once `node` has left the dialog: when the dialog closes, or when modal() swaps in other content. A panel
 * that listens to state while shown registers its unsubscribe here, so moving between dialogs never stacks listeners.
 */
export function onDialogLeave(node: Node, fn: () => void): void {
  leaving.push({ node, fn });
}

function sweepDialog(d: HTMLDialogElement): void {
  const gone = leaving.filter((l) => !d.contains(l.node));
  leaving = leaving.filter((l) => d.contains(l.node));
  for (const l of gone) l.fn();
}

/** The one native dialog; created on first use. Closing it empties it, so nothing shown once lingers in the page. */
export function dialog(): HTMLDialogElement {
  const found = document.getElementById('dialog');
  if (found instanceof HTMLDialogElement) return found;
  const d = el('dialog', { id: 'dialog', 'aria-labelledby': 'dialog-title' });
  d.addEventListener('close', () => {
    d.replaceChildren();
    sweepDialog(d);
    const fn = onDialogClose;
    onDialogClose = null;
    fn?.();
  });
  document.body.append(d);
  return d;
}

/** Opens the dialog with a title and content, replacing what it held. Confirmations use it, never the browser's confirm box. */
export function modal(heading: string, content: Child, onClose?: () => void): HTMLDialogElement {
  const d = dialog();
  onDialogClose = onClose ?? null;
  d.replaceChildren(it('dialoghead', el('h2', { id: 'dialog-title' }, heading), el('button', { class: 'icon-button', type: 'button', 'aria-label': 'Close dialog', onclick: () => d.close() }, icon('close'))));
  append(d, [content]);
  sweepDialog(d);
  if (!d.open) d.showModal();
  return d;
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown and readable files (from guide.js)

/** A node of a Markdown syntax tree (mdast), as untrusted JSON: only these fields are read. */
export interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  alt?: string;
  ordered?: boolean;
  depth?: number;
  [key: string]: unknown;
}

const PROSE_TAGS: Record<string, keyof HTMLElementTagNameMap> = {
  heading: 'h3',
  paragraph: 'p',
  strong: 'strong',
  emphasis: 'em',
  inlineCode: 'code',
  code: 'pre',
  list: 'ul',
  listItem: 'li',
  blockquote: 'blockquote',
  break: 'br',
  thematicBreak: 'hr',
};
const PROSE_DEPTH = 64;

/** Renders a Markdown syntax tree through the fixed tag table. Any other node (links, images, raw HTML) is its text. */
export function prose(nodes: readonly MdNode[], depth = 0): (Node | string)[] {
  const out: (Node | string)[] = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node === null || typeof node !== 'object') continue;
    const type = typeof node.type === 'string' ? node.type : '';
    const tag = type === 'list' && node.ordered === true ? 'ol' : Object.hasOwn(PROSE_TAGS, type) ? PROSE_TAGS[type]! : null;
    const content: (Node | string)[] =
      Array.isArray(node.children) && depth < PROSE_DEPTH ? prose(node.children, depth + 1) : [typeof node.value === 'string' ? node.value : typeof node.alt === 'string' ? node.alt : ''];
    if (tag) out.push(el(tag, {}, content));
    else out.push(...content);
  }
  return out;
}

/** A key as words: `workerRole` and `worker_role` become `Worker role` (Codex's titleCase). */
export const titleCase = (name: string): string =>
  name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]/g, ' ')
    .replace(/^./, (c) => c.toUpperCase());

/** A JSON value as nested definition lists (Codex's facts). */
export function facts(value: unknown): Child {
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value))
    return value.every((v) => v === null || typeof v !== 'object') ? value.join(', ') : el('ol', { class: 'read-list' }, value.map((item) => el('li', {}, facts(item))));
  return el('dl', { class: 'facts' }, Object.entries(value).map(([key, item]) => it('', el('dt', {}, titleCase(key)), el('dd', {}, facts(item)))));
}

/** The value at a JSON pointer, own properties only; undefined when it names nothing. */
export function atPointer(doc: unknown, pointer: string): unknown {
  if (pointer === '') return doc;
  let at: unknown = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** A reading view of a file: JSON as facts (at the pointer, if given), Markdown through `prose`; else null. */
export async function readable(file: string, text: string, pointer: string | undefined, client: Api = defaultApi): Promise<HTMLElement | null> {
  if (file.endsWith('.json')) {
    const doc: unknown = JSON.parse(text);
    return it('read-copy', pointer && code(pointer), facts(pointer ? atPointer(doc, pointer) : doc));
  }
  if (file.endsWith('.md')) {
    const tree = await client.get<MdNode>(sourcePath(file, true));
    return it('read-copy', prose(tree.children ?? []));
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The source viewer

export interface SourceOptions {
  line?: number;
  pointer?: string;
  note?: string;
  api?: Api;
}

/**
 * Opens a file of the source snapshot in the dialog: numbered lines with the given one marked; for a JSON pointer, the
 * value there; for Markdown, the prose reading with the original below.
 */
export async function showSource(file: string, options: SourceOptions = {}): Promise<void> {
  const client = options.api ?? defaultApi;
  const node = el('pre', { class: 'source-raw' }, 'Loading source…');
  modal(file, it('dialogbody', options.note && el('p', {}, options.note), node));
  try {
    const text = await client.get<string>(sourcePath(file));
    if (typeof text !== 'string') throw new Error('not text');
    const reading = await readable(file, text, options.pointer, client).catch(() => null);
    if (reading) {
      const original = el('details', { class: 'reader-details' }, el('summary', {}, 'Original source'));
      node.replaceWith(reading, original);
      original.append(node);
      if (options.line) original.open = true;
    }
    if (options.pointer !== undefined) {
      const value = atPointer(JSON.parse(text), options.pointer);
      node.textContent = value === undefined ? `${options.pointer}\n\nThis file has nothing at that pointer.` : `${options.pointer}\n\n${JSON.stringify(value, null, 2)}`;
      return;
    }
    const lines = text.trimEnd().split(/\r?\n/);
    node.replaceChildren(...lines.map((line, i) => el('span', { class: i + 1 === options.line ? 'source-mark' : null }, `${String(i + 1).padStart(3, ' ')}  ${line}\n`)));
    node.querySelector('.source-mark')?.scrollIntoView?.({ block: 'center' });
  } catch (e) {
    node.textContent = e instanceof ApiError ? e.message : 'This source file is unavailable in this checkout.';
  }
}

export function sourceButton(file: string, label?: string, options: SourceOptions = {}): HTMLButtonElement {
  return btn(label ?? file, () => void showSource(file, options), 'source-link', 'file');
}

export function factoryQuote(prompt: string, source: Child = null): HTMLElement {
  return el('figure', { class: 'factory-quote' }, el('figcaption', {}, txt('inline-icon', icon('book', 15), 'Factory prompt'), source), el('blockquote', {}, el('q', {}, prompt)));
}

// ---------------------------------------------------------------------------------------------------------------
// Invite

/** The owner's invite dialog: a one-use member link, shown once, with Copy link. Closing the dialog drops it. */
export function invite(ctx: Pick<AppContext, 'api' | 'announce'>): HTMLDialogElement {
  const body = it('dialogbody', el('p', {}, 'Create a one-use link for someone to join this room. It works for 7 days, in the browser profile that opens it first.'));
  const action = btn(
    'Create invite',
    async () => {
      action.disabled = true;
      try {
        const { link: href } = await ctx.api.post<{ link: string; expiresAt: string }>('/api/invites', { role: 'member' });
        const input = el('input', { value: href, readonly: true, 'aria-label': 'Invitation link', class: 'invite-link' });
        body.replaceChildren(
          el('p', {}, 'Send this link to the new member. It can be used once, and it is not shown again.'),
          input,
          btn(
            'Copy link',
            async () => {
              input.select();
              try {
                await navigator.clipboard.writeText(href);
                ctx.announce('Invitation link copied.');
              } catch {
                ctx.announce('Invitation link selected. Copy it to share.');
              }
            },
            'button primary',
            'link',
          ),
        );
        input.focus();
        input.select();
      } catch (e) {
        action.disabled = false;
        ctx.announce(e instanceof Error ? e.message : String(e));
      }
    },
    'button primary',
    'link',
  );
  body.append(action);
  return modal('Invite a member', body);
}

// ---------------------------------------------------------------------------------------------------------------
// Discussing a reference in the room

/**
 * What a room message may point at, as the app sends it: a rule (a statement id), an event of a run, or a node of the
 * architecture graph with an optional definition and member. The server resolves it and writes the label itself.
 */
export type ReferenceInput =
  | { kind: 'rule'; key: string }
  | { kind: 'event'; run: string; seq: number }
  | { kind: 'architecture'; key: string; definition?: string; member?: string };

/** A reference attached to the composer: the label is only for the chip shown before sending, and is never sent. */
export type ReferenceDraft = ReferenceInput & { label: string };

/**
 * The room's draft, kept across screens as Codex kept it: the composer's text, the attached reference, and whether
 * the composer should take focus when the room is next built.
 */
export const discussion: { reference: ReferenceDraft | null; text: string; focus: boolean } = { reference: null, text: '', focus: false };

/** Opens the room with `reference` attached to the composer, and the composer focused. The Runs, Factory and Architecture tabs call it. */
export function discuss(reference: ReferenceDraft): void {
  discussion.reference = reference;
  discussion.focus = true;
  go('/room');
}

/** The fields of a reference the server reads; the label and anything else stay behind. */
export function referenceInput(ref: ReferenceInput): ReferenceInput {
  switch (ref.kind) {
    case 'rule':
      return { kind: 'rule', key: ref.key };
    case 'event':
      return { kind: 'event', run: ref.run, seq: ref.seq };
    case 'architecture':
      return {
        kind: 'architecture',
        key: ref.key,
        ...(ref.definition !== undefined ? { definition: ref.definition } : {}),
        ...(ref.member !== undefined ? { member: ref.member } : {}),
      };
  }
}

/** Where a reference opens: a rule on the paired maps, an event in its run, a node (with its class member) on the maps. */
export function referenceUrl(ref: ReferenceInput): string {
  switch (ref.kind) {
    case 'rule':
      return nodePath(`spec:statement:${ref.key}`);
    case 'event':
      return runPath(ref.run, ref.seq);
    case 'architecture':
      return nodePath(ref.key, ref.definition, ref.member);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The architecture picker (Codex's architecturePicker)

export interface PickerChoice {
  /** What choosing it selects: a graph node id, or '' for none. */
  value: string;
  label: string;
  /** What kind of item it is (`Rule`, `Module`); matched too. */
  kind?: string;
}

/**
 * An ARIA combobox over a listbox: typing filters the choices by name, kind and value (a node id holds the rule id
 * and the source path), Up and Down move through them, Enter chooses, and Escape closes the list and keeps the choice
 * made before. Choosing calls `onSelect` with the choice's value.
 */
export type Picker = HTMLDivElement & {
  /** Shows `value` as the choice made, as when the selection changes elsewhere; the list closes unless it has focus. */
  choose(value: string | undefined): void;
};
export function architecturePicker(opts: { id: string; label: string; placeholder: string; choices: readonly PickerChoice[]; value?: string; onSelect: (value: string) => void }): Picker {
  const { id, label, placeholder, choices, onSelect } = opts;
  let selected = choices.find((c) => c.value === (opts.value ?? '') && c.value !== '') ?? null;
  const list = el('div', { id: `${id}-list`, class: 'architecture-options', role: 'listbox', tabindex: -1, 'aria-label': label, hidden: true });
  const none = el('p', { class: 'architecture-empty', hidden: true }, 'No matching items');
  const input = el('input', {
    id,
    type: 'text',
    role: 'combobox',
    'aria-label': label,
    'aria-controls': list.id,
    'aria-expanded': 'false',
    'aria-autocomplete': 'list',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder,
  });
  const toggle = el('button', { type: 'button', tabindex: -1, 'aria-label': `Toggle ${label.toLowerCase()}`, 'aria-controls': list.id }, icon('down', 16));
  const widget = it('architecture-picker', it('architecture-field', input, toggle), list, none) as Picker;
  /** At most this many options are drawn at once; typing narrows the rest. */
  const SHOWN = 200;
  let matches: PickerChoice[] = [];
  let active = -1;

  const highlight = (index: number): void => {
    list.children[active]?.classList.remove('active');
    active = index;
    const row = list.children[active] as HTMLElement | undefined;
    if (!row) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    row.classList.add('active');
    input.setAttribute('aria-activedescendant', row.id);
    row.scrollIntoView?.({ block: 'nearest' });
  };
  const show = (query = ''): void => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    matches = choices.filter((c) => {
      const text = `${c.label} ${c.kind ?? ''} ${c.value}`.toLowerCase();
      return terms.every((t) => text.includes(t));
    });
    list.replaceChildren(
      ...matches.slice(0, SHOWN).map((c, i) =>
        el('div', { id: `${id}-option-${i}`, role: 'option', 'aria-selected': String(c === selected), 'data-index': i }, txt('option-label', c.label), c.kind ? txt('option-kind', c.kind) : null),
      ),
    );
    list.hidden = false;
    none.hidden = matches.length !== 0;
    input.setAttribute('aria-expanded', 'true');
    active = -1;
    const at = selected ? matches.indexOf(selected) : -1;
    highlight(matches.length ? (at >= 0 && at < SHOWN ? at : 0) : -1);
  };
  const close = (): void => {
    list.hidden = true;
    none.hidden = true;
    input.value = selected?.label ?? '';
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };
  const commit = (index: number): void => {
    const choice = matches[index];
    if (!choice) return;
    selected = choice.value ? choice : null;
    close();
    onSelect(choice.value);
  };
  close();
  input.addEventListener('focus', () => input.select());
  input.addEventListener('click', () => {
    if (list.hidden) show();
  });
  input.addEventListener('input', () => show(input.value));
  input.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) show();
      else if (matches.length) highlight(Math.max(0, Math.min(Math.min(matches.length, SHOWN) - 1, active + (e.key === 'ArrowDown' ? 1 : -1))));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (list.hidden) show(input.value === (selected?.label ?? '') ? '' : input.value);
      else commit(active);
    } else if (e.key === 'Escape' && !list.hidden) {
      e.preventDefault();
      e.stopPropagation();
      close();
      input.select();
    }
  });
  const keep = (e: MouseEvent) => e.preventDefault();
  list.addEventListener('mousedown', keep);
  toggle.addEventListener('mousedown', keep);
  list.addEventListener('click', (e: MouseEvent) => {
    const row = (e.target as Element | null)?.closest?.('[role="option"]');
    if (row instanceof HTMLElement) commit(Number(row.dataset.index));
  });
  toggle.addEventListener('click', () => {
    input.focus();
    if (list.hidden) show();
    else close();
  });
  widget.addEventListener('focusout', (e: FocusEvent) => {
    if (!widget.contains(e.relatedTarget as Node | null)) close();
  });
  widget.choose = (value) => {
    selected = choices.find((c) => c.value === (value ?? '') && c.value !== '') ?? null;
    if (list.hidden) close();
  };
  return widget;
}
