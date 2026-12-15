// House style (R-8, R-14): Codex's four sheets are re-expressed on DevPin's tokens and the --gf-* tokens of brand.css.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const SHEETS = ['style.css', 'trace.css', 'compare.css', 'guide.css', 'guide-tab.css'];
const GF = ['--gf-accent-2', '--gf-accent-2-ink', '--gf-accent-2-pale', '--gf-accent-2-bright', '--gf-title-1', '--gf-title-2', '--gf-title-3'];

const read = (file: string) => readFileSync(path.join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** Every `property: value` declaration, from rule bodies (a selector such as `#main` is never a value). */
function declarations(css: string): { prop: string; value: string }[] {
  const out: { prop: string; value: string }[] = [];
  for (const body of css.match(/\{[^{}]*\}/g) ?? []) {
    for (const part of body.slice(1, -1).split(';')) {
      const at = part.indexOf(':');
      if (at > 0) out.push({ prop: part.slice(0, at).trim().toLowerCase(), value: part.slice(at + 1).trim() });
    }
  }
  return out;
}
const defined = (css: string) => new Set(declarations(css).filter((d) => d.prop.startsWith('--')).map((d) => d.prop));
const HEX = /#[0-9a-f]{3,8}\b/i;
const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

describe('tokens', () => {
  it('the four sheets hold no hex colour, rgb( or hsl(, and no font family outside var(--…)', () => {
    for (const sheet of SHEETS) {
      const css = read(sheet);
      for (const { prop, value } of declarations(css)) {
        expect(HEX.test(value), `${sheet} ${prop}: ${value}`).toBe(false);
        expect(/\b(rgba?|hsla?)\(/i.test(value), `${sheet} ${prop}: ${value}`).toBe(false);
        if (prop === 'font-family') expect(value, `${sheet} ${prop}`).toMatch(/^var\(--[\w-]+\)$/);
        if (prop === 'font') expect(value.replace(/var\(--[\w-]+\)|^(inherit|initial|unset|revert)$/g, ''), `${sheet} font: ${value}`).not.toMatch(/[a-z]{3,}/i);
      }
    }
  });

  it('hex values appear only in brand.css, which defines exactly the --gf-* properties of R-8', () => {
    const brand = read('brand.css');
    const decls = declarations(brand);
    expect(decls.map((d) => d.prop).sort()).toEqual([...GF].sort());
    for (const d of decls) if (HEX.test(d.value)) expect(d.prop).toMatch(/^--gf-accent-2/);
    for (const sheet of SHEETS) expect(HEX.test(declarations(read(sheet)).map((d) => d.value).join(' ')), sheet).toBe(false);
  });

  it('the four sheets define no custom property, and every var they use is a DevPin or brand token', () => {
    const known = new Set([...defined(read('vendor/devpin/tokens.css')), ...defined(read('brand.css'))]);
    for (const sheet of SHEETS) {
      const css = read(sheet);
      expect([...defined(css)], sheet).toEqual([]);
      const used = new Set([...css.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]!));
      const unknown = [...used].filter((v) => !known.has(v));
      expect(unknown, sheet).toEqual([]);
    }
    for (const gone of ['--blue', '--ground', '--ink-2', '--line', '--navy', '--pale', '--paper', '--slate', '--hover', '--mono', '--sans']) {
      expect(known.has(gone), gone).toBe(false);
    }
  });

  it('no font-size under 12 px, no uppercase and no gradient', () => {
    for (const sheet of [...SHEETS, 'brand.css']) {
      const css = read(sheet);
      for (const { prop, value } of declarations(css)) {
        if (prop === 'font-size' || prop === 'font') {
          for (const m of value.matchAll(/(\d+(?:\.\d+)?)px/g)) expect(Number(m[1]), `${sheet} ${prop}: ${value}`).toBeGreaterThanOrEqual(12);
          // A relative size depends on its parent, so it must carry its own floor: max(12px, 0.9em).
          if (/\d(r?em|%)\b/.test(value)) expect(value, `${sheet} ${prop}`).toMatch(/^max\(12px,\s*[\d.]+r?em\)/);
        }
        if (prop === 'text-transform') expect(value).not.toMatch(/uppercase/i);
      }
      expect(css).not.toMatch(/gradient\(/i);
    }
  });

  it('the second accent clears WCAG 2.1 AA on white and on its pale fill', () => {
    const v = Object.fromEntries(declarations(read('brand.css')).map((d) => [d.prop, d.value]));
    expect(contrast(v['--gf-accent-2']!, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['--gf-accent-2-ink']!, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(v['--gf-accent-2-ink']!, v['--gf-accent-2-pale']!)).toBeGreaterThanOrEqual(4.5);
    // On its pale fill the accent itself is for rings and marks (WCAG 1.4.11, 3:1); text there uses the ink.
    expect(contrast(v['--gf-accent-2']!, v['--gf-accent-2-pale']!)).toBeGreaterThanOrEqual(3);
  });

  it('text on the pale fill uses the accent ink, never the accent itself', () => {
    for (const sheet of SHEETS) {
      for (const body of read(sheet).match(/\{[^{}]*\}/g) ?? []) {
        if (body.includes('var(--gf-accent-2-pale)') && /(^|[;{\s])color:\s*var\(--gf-accent-2\)/.test(body)) expect.fail(`${sheet}: ${body}`);
      }
    }
  });

  it('on the navy ground the second accent is drawn in its bright teal, which clears 4.5:1 there in both themes', () => {
    const v = Object.fromEntries(declarations(read('brand.css')).map((d) => [d.prop, d.value]));
    const deeps = [...read('vendor/devpin/tokens.css').matchAll(/--deep:\s*(#[0-9a-f]{6})/gi)].map((m) => m[1]!);
    expect(deeps.length).toBeGreaterThanOrEqual(2);
    for (const deep of deeps) expect(contrast(v['--gf-accent-2-bright']!, deep), deep).toBeGreaterThanOrEqual(4.5);
    // It is still teal, not a near-white tint: its green channel leads its red by a wide margin.
    const [r, g] = [1, 3].map((i) => parseInt(v['--gf-accent-2-bright']!.slice(i, i + 2), 16));
    expect(g! - r!).toBeGreaterThanOrEqual(80);
    // Every container the sheets paint with var(--deep), and what sits inside it.
    const NAVY = /\.map-paper|\.map-point|\.navy-plate|\.plate-legend|\.drawing\b|\.trace-path|\.call-chain|\.routecard \.panelhead|\.pair-end|\.pair-role/;
    let seen = 0;
    for (const sheet of SHEETS) {
      for (const [, selector, body] of read(sheet).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!NAVY.test(selector!)) continue;
        for (const { prop, value } of declarations(`{${body}}`)) {
          if (!/var\(--gf-accent-2(-ink)?\)/.test(value) || prop.startsWith('background')) continue;
          expect.fail(`${sheet} ${selector!.trim()} { ${prop}: ${value} } puts the dark accent on navy`);
        }
        if (/var\(--gf-accent-2-pale\)/.test(body!)) expect.fail(`${sheet} ${selector!.trim()} puts the near-white tint on navy where the teal belongs`);
        if (/var\(--gf-accent-2-bright\)/.test(body!)) seen++;
      }
    }
    expect(seen, 'the recorded path and its legend key').toBeGreaterThanOrEqual(2);
  });

  it('every map wire, dimmed or not, clears 3:1 against the pane in both themes (WCAG 1.4.11)', () => {
    // Each theme block of the vendored tokens: the light :root and the dark overrides.
    const themes = [...read('vendor/devpin/tokens.css').matchAll(/\{([^{}]*--canvas:[^{}]*)\}/g)].map((m) => Object.fromEntries([...m[1]!.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map((d) => [d[1]!, d[2]!])));
    expect(themes.length).toBeGreaterThanOrEqual(2);
    const strokes = [...read('compare.css').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((m) => /\.system-wire/.test(m[1]!))
      .flatMap((m) => [...m[2]!.matchAll(/(?:^|;)\s*stroke:\s*var\((--[\w-]+)\)/g)].map((s) => ({ selector: m[1]!.trim(), token: s[1]! })));
    expect(strokes.some((s) => /:not\(\.adjacent\)/.test(s.selector))).toBe(true);
    for (const t of themes) for (const s of strokes) expect(contrast(t[s.token]!, t['--canvas']!), `${s.selector} ${s.token}`).toBeGreaterThanOrEqual(3);
  });

  it('the current step of the run path is the accent ink plate, and white text clears AA on it', () => {
    const v = Object.fromEntries(declarations(read('brand.css')).map((d) => [d.prop, d.value]));
    const white = /--on-deep:\s*(#[0-9a-f]{6})/i.exec(read('vendor/devpin/tokens.css'))![1]!;
    expect(contrast(v['--gf-accent-2-ink']!, white)).toBeGreaterThanOrEqual(4.5);
    const trace = read('trace.css');
    expect(trace).toMatch(/\.trace-path a\[aria-current\] \{[^}]*background: var\(--gf-accent-2-ink\)/);
    // The label and the arrow glyph before it are both white on the plate.
    expect(trace).toMatch(/\.trace-path a\[aria-current\] \.mono,\s*\.trace-path a\[aria-current\]::before \{[^}]*color: var\(--on-deep\)/);
  });
});

describe('vendored DevPin', () => {
  it('is a copy of docs/design/surface/devpin, unedited, with no font file committed beside it', () => {
    const from = path.resolve(SRC, '../../../docs/design/surface/devpin');
    const to = path.join(SRC, 'vendor/devpin');
    for (const file of ['README.md', 'VENDOR.md', 'tokens.css', 'components/bundle.css', 'fonts/OFL-Geist.txt', 'fonts/.gitignore']) {
      expect(readFileSync(path.join(to, file), 'utf8'), file).toBe(readFileSync(path.join(from, file), 'utf8'));
    }
    expect(readFileSync(path.join(to, 'fonts/.gitignore'), 'utf8')).toMatch(/^\*\.woff2$/m);
  });
});
