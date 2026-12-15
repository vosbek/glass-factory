// @vitest-environment jsdom
import { fromMarkdown } from 'mdast-util-from-markdown';
import { describe, expect, it } from 'vitest';
import { prose } from '../src/ui.ts';
import type { MdNode } from '../src/ui.ts';

const render = (markdown: string) => {
  const root = document.createElement('div');
  root.append(...prose((fromMarkdown(markdown) as unknown as MdNode).children ?? []));
  return root;
};

describe('prose', () => {
  it('renders the fixed tag table', () => {
    const root = render('# Title\n\nSome **bold** and *em* and `code`.\n\n- one\n- two\n\n1. first\n\n> quoted\n\n---\n\n```\nblock\n```\n');
    expect([...root.children].map((c) => c.tagName.toLowerCase())).toEqual(['h3', 'p', 'ul', 'ol', 'blockquote', 'hr', 'pre']);
    expect(root.querySelector('strong')?.textContent).toBe('bold');
    expect(root.querySelector('em')?.textContent).toBe('em');
    expect(root.querySelector('p code')?.textContent).toBe('code');
    expect(root.querySelector('pre')?.textContent).toBe('block');
    expect(root.querySelectorAll('ul > li')).toHaveLength(2);
  });

  it('markdown links and images render as text', () => {
    const root = render('[click me](javascript:alert(1)) and ![a cat](https://example.invalid/cat.png) and <https://example.invalid>');
    expect(root.querySelector('a')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('click me');
    expect(root.textContent).toContain('a cat');
    expect(root.textContent).not.toContain('javascript:');
  });

  it('raw html renders as text', () => {
    const root = render('<script>alert(1)</script>\n\nInline <b onclick="x()">bold</b> here.\n\n<img src=x onerror=alert(1)>');
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.textContent).toContain('<script>alert(1)</script>');
    expect(root.textContent).toContain('<b onclick="x()">');
    const all = [...root.querySelectorAll('*')];
    expect(all.every((n) => [...n.attributes].length === 0)).toBe(true);
  });

  it('an unknown node type or a hostile tree renders as its text', () => {
    const root = document.createElement('div');
    root.append(...prose([{ type: 'paragraph', children: [{ type: 'mystery', value: '<i>x</i>' }, { type: 'text', value: 'ok' }] }, { type: 'heading', depth: 1, children: [{ type: 'text', value: 'H' }] }]));
    expect(root.querySelector('i')).toBeNull();
    expect(root.textContent).toBe('<i>x</i>okH');
  });
});
