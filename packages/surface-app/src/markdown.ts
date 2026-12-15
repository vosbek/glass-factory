// A small, safe Markdown renderer for the repository's own documents on the Guide tab: headings (with ids for
// anchors), paragraphs, bold and italic, inline code, fenced code blocks, ordered and unordered lists (nested), tables,
// links and blockquotes. Every node is built with el(): text is always text, raw HTML in the source stays text, and a
// link becomes an anchor only when the caller's `link` resolves it to an address safeHref accepts.
// @anchor support: the surface app's Markdown renderer for the repository documents shown on the Guide tab
import { el, safeHref } from './ui.ts';
import type { Child } from './ui.ts';

export interface Heading {
  depth: number;
  text: string;
  id: string;
}

export interface MarkdownOptions {
  /** Resolves a link's written target to an address; null renders the link as its text. */
  link?: (target: string) => string | null;
}

export interface Rendered {
  nodes: HTMLElement[];
  headings: Heading[];
}

const MAX_DEPTH = 24;
const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
const QUOTE = /^\s{0,3}>\s?/;
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** A heading's anchor id, as GitHub writes it: lower case, punctuation dropped, spaces as hyphens. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s_-]/g, '')
    .replace(/\s/g, '-');
}

/** The cells of a table row, with escaped pipes kept as text. */
function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '`') {
      inCode = !inCode;
      cur += c;
    } else if (c === '|' && !inCode) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const indentOf = (line: string): number => {
  let n = 0;
  for (const c of line) {
    if (c === ' ') n++;
    else if (c === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
};
/** The line with up to `n` columns of leading space removed. */
const dedent = (line: string, n: number): string => {
  let cols = 0;
  let i = 0;
  while (i < line.length && cols < n && (line[i] === ' ' || line[i] === '\t')) {
    cols += line[i] === '\t' ? 4 - (cols % 4) : 1;
    i++;
  }
  return line.slice(i);
};
const blank = (line: string): boolean => line.trim() === '';

class Renderer {
  readonly headings: Heading[] = [];
  private readonly ids = new Map<string, number>();
  constructor(private readonly opts: MarkdownOptions) {}

  private uniqueId(text: string): string {
    const base = slugify(text) || 'section';
    const n = this.ids.get(base) ?? 0;
    this.ids.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  }

  /** Starts a new block: a paragraph ends here. */
  private starts(line: string): boolean {
    return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);
  }

  blocks(lines: string[], depth: number): HTMLElement[] {
    const out: HTMLElement[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      if (blank(line)) {
        i++;
        continue;
      }
      const fence = FENCE.exec(line);
      if (fence) {
        const [, pad, mark, lang] = fence;
        const body: string[] = [];
        i++;
        while (i < lines.length) {
          const t = lines[i]!.trim();
          if (t.startsWith(mark![0]!.repeat(mark!.length)) && /^(`+|~+)$/.test(t)) {
            i++;
            break;
          }
          body.push(dedent(lines[i]!, pad!.length));
          i++;
        }
        const codeEl = el('code', { 'data-lang': lang || null }, body.join('\n'));
        out.push(el('pre', { class: 'doc-code', tabindex: 0 }, codeEl));
        continue;
      }
      const heading = HEADING.exec(line);
      if (heading) {
        const level = heading[1]!.length;
        const text = heading[2]!;
        const id = this.uniqueId(plain(text));
        this.headings.push({ depth: level, text: plain(text), id });
        const tag = (['h2', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[level - 1]!;
        // The document's own title is the page's h1, drawn by the screen; its headings start at h2.
        out.push(el(level === 1 ? 'h2' : tag, { id, class: level === 1 ? 'doc-title' : null }, this.inline(text, depth)));
        i++;
        continue;
      }
      if (RULE.test(line)) {
        out.push(el('hr', {}));
        i++;
        continue;
      }
      if (QUOTE.test(line)) {
        const body: string[] = [];
        while (i < lines.length && !blank(lines[i]!) && (QUOTE.test(lines[i]!) || body.length > 0)) {
          body.push(lines[i]!.replace(QUOTE, ''));
          i++;
        }
        out.push(el('blockquote', {}, depth < MAX_DEPTH ? this.blocks(body, depth + 1) : body.join(' ')));
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && DELIMITER.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
        const head = cells(line);
        const aligns = cells(lines[i + 1]!).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : null));
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && !blank(lines[i]!) && lines[i]!.includes('|')) {
          rows.push(cells(lines[i]!));
          i++;
        }
        const cell = (tag: 'th' | 'td', text: string, col: number) => el(tag, { class: aligns[col] ? `align-${aligns[col]}` : null }, this.inline(text, depth));
        out.push(
          el(
            'div',
            { class: 'doc-table', tabindex: 0, role: 'region', 'aria-label': `Table: ${head.map(plain).join(', ')}` },
            el(
              'table',
              {},
              el('thead', {}, el('tr', {}, head.map((h, c) => cell('th', h, c)))),
              el('tbody', {}, rows.map((r) => el('tr', {}, head.map((_, c) => cell('td', r[c] ?? '', c))))),
            ),
          ),
        );
        continue;
      }
      if (ITEM.test(line)) {
        const [node, next] = this.list(lines, i, depth);
        out.push(node);
        i = next;
        continue;
      }
      const para: string[] = [];
      while (i < lines.length && !blank(lines[i]!) && (para.length === 0 || !this.starts(lines[i]!))) {
        para.push(lines[i]!);
        i++;
      }
      out.push(el('p', {}, this.inline(para.map((l) => l.trim()).join('\n'), depth)));
    }
    return out;
  }

  /** A list starting at line `start`; returns it with the index of the first line after it. */
  private list(lines: string[], start: number, depth: number): [HTMLElement, number] {
    const first = ITEM.exec(lines[start]!)!;
    const base = indentOf(first[1]!);
    const ordered = /\d/.test(first[2]!);
    const items: HTMLElement[] = [];
    let i = start;
    while (i < lines.length) {
      const m = ITEM.exec(lines[i]!);
      if (!m || indentOf(m[1]!) !== base || /\d/.test(m[2]!) !== ordered) break;
      const content = base + m[2]!.length + Math.min(m[3]!.length, 4);
      const body = [m[4]!];
      i++;
      while (i < lines.length) {
        const l = lines[i]!;
        if (blank(l)) {
          // A blank line continues the item only when an indented line follows it.
          let j = i;
          while (j < lines.length && blank(lines[j]!)) j++;
          if (j < lines.length && indentOf(lines[j]!) >= content) {
            for (; i < j; i++) body.push('');
            continue;
          }
          break;
        }
        if (indentOf(l) >= content) body.push(dedent(l, content));
        else if (ITEM.test(l) || HEADING.test(l) || FENCE.test(l) || RULE.test(l) || QUOTE.test(l)) {
          // A deeper list than the item's content column still belongs to it.
          const sub = ITEM.exec(l);
          if (sub && indentOf(sub[1]!) > base) body.push(dedent(l, Math.min(indentOf(l), content)));
          else break;
        } else body.push(l.trim()); // a lazy continuation of the item's paragraph
        i++;
      }
      const ofs = /^\[([ xX])\]\s+/.exec(body[0]!);
      if (ofs) body[0] = body[0]!.slice(ofs[0].length);
      const kids = depth < MAX_DEPTH ? this.blocks(body, depth + 1) : [el('p', {}, body.join(' '))];
      items.push(el('li', {}, ofs ? el('span', { class: 'doc-check' }, ofs[1] === ' ' ? '☐ ' : '☑ ') : null, kids));
    }
    const startAt = ordered ? Number.parseInt(first[2]!, 10) : 1;
    const node = ordered ? el('ol', { start: startAt !== 1 ? startAt : null }, items) : el('ul', {}, items);
    return [node, i];
  }

  /** Inline Markdown as nodes: code spans, escapes, links, strong, emphasis and hard breaks. */
  inline(src: string, depth: number): Child[] {
    const out: Child[] = [];
    let text = '';
    const flush = () => {
      if (text) out.push(text);
      text = '';
    };
    let i = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\' && i + 1 < src.length) {
        if (src[i + 1] === '\n') {
          flush();
          out.push(el('br', {}));
          i += 2;
          continue;
        }
        if (/[!-/:-@[-`{-~]/.test(src[i + 1]!)) {
          text += src[i + 1];
          i += 2;
          continue;
        }
      }
      if (c === '`') {
        let n = 0;
        while (src[i + n] === '`') n++;
        const ticks = '`'.repeat(n);
        let end = src.indexOf(ticks, i + n);
        while (end !== -1 && src[end + n] === '`') end = src.indexOf(ticks, end + n + 1);
        if (end !== -1) {
          flush();
          let body = src.slice(i + n, end).replace(/\n/g, ' ');
          if (/^ .*[^ ].* $/.test(body)) body = body.slice(1, -1);
          out.push(el('code', {}, body));
          i = end + n;
          continue;
        }
        text += ticks;
        i += n;
        continue;
      }
      if ((c === '[' || (c === '!' && src[i + 1] === '[')) && depth < MAX_DEPTH) {
        const image = c === '!';
        const open = image ? i + 1 : i;
        const close = matching(src, open);
        if (close !== -1 && src[close + 1] === '(') {
          const end = src.indexOf(')', close + 2);
          if (end !== -1) {
            const label = src.slice(open + 1, close);
            const target = src.slice(close + 2, end).trim().split(/\s+/)[0]!.replace(/^<|>$/g, '');
            flush();
            if (image) out.push(label);
            else out.push(this.link(label, target, depth));
            i = end + 1;
            continue;
          }
        }
      }
      if (c === '<') {
        const auto = /^<(https:\/\/[^\s<>]+)>/.exec(src.slice(i));
        if (auto) {
          flush();
          out.push(this.link(auto[1]!, auto[1]!, depth));
          i += auto[0].length;
          continue;
        }
      }
      if ((c === '*' || c === '_') && depth < MAX_DEPTH) {
        const double = src[i + 1] === c;
        const mark = double ? c + c : c;
        const prev = src[i - 1] ?? ' ';
        const after = src[i + mark.length] ?? ' ';
        const leftOk = !/\s/.test(after) && (c === '*' || !/[\p{L}\p{N}]/u.test(prev));
        if (leftOk) {
          let end = i + mark.length;
          let found = -1;
          while ((end = src.indexOf(mark, end)) !== -1) {
            const before = src[end - 1] ?? ' ';
            const next = src[end + mark.length] ?? ' ';
            const sameRun = !double && src[end + 1] === c;
            if (!/\s/.test(before) && end > i + mark.length && (c === '*' || !/[\p{L}\p{N}]/u.test(next)) && !sameRun) {
              found = end;
              break;
            }
            end += mark.length;
          }
          if (found !== -1) {
            flush();
            out.push(el(double ? 'strong' : 'em', {}, this.inline(src.slice(i + mark.length, found), depth + 1)));
            i = found + mark.length;
            continue;
          }
        }
      }
      if (c === '\n') {
        if (text.endsWith('  ')) {
          text = text.trimEnd();
          flush();
          out.push(el('br', {}));
        } else text += '\n';
        i++;
        continue;
      }
      text += c;
      i++;
    }
    flush();
    return out;
  }

  private link(label: string, target: string, depth: number): Child {
    const href = this.opts.link?.(target) ?? null;
    const kids = this.inline(label, depth + 1);
    if (href === null || !(/^#[\w-]*$/.test(href) || safeHref(href))) return kids;
    const external = /^https:/.test(href);
    return el('a', { href, class: 'text-link', rel: external ? 'noopener noreferrer' : null, target: external ? '_blank' : null }, kids);
  }
}

/** The index of the `]` that closes the `[` at `open`, or -1. */
function matching(src: string, open: number): number {
  let level = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === '[') level++;
    else if (c === ']' && --level === 0) return i;
    else if (c === '`') {
      const end = src.indexOf('`', i + 1);
      if (end === -1) return -1;
      i = end;
    }
  }
  return -1;
}

/** Inline Markdown as plain text, for heading ids and the table of contents. */
export function plain(src: string): string {
  return src
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/\\(.)/g, '$1')
    .trim();
}

/** Renders a Markdown document to elements, with its headings for a table of contents. */
export function renderMarkdown(src: string, opts: MarkdownOptions = {}): Rendered {
  const r = new Renderer(opts);
  const nodes = r.blocks(src.replace(/\r\n?/g, '\n').split('\n'), 0);
  return { nodes, headings: r.headings };
}
