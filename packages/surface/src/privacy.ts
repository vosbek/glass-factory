// Privacy (design §7.1): runs and agents see a member's handle, never their name. Handles are made here, names in
// text are swapped for handles here, and the bounded room excerpt that travels with a command is built here.
// @anchor deviation L-22: member handles, full names swapped for handles, and the bounded room excerpt a run receives
import { randomBytes } from 'node:crypto';
import type { Person } from './auth.ts';

/** A credit line anywhere in a body: `Token-by: value`, however it is spaced (Co-authored-by, Reviewed-by : Lee). */
const CREDIT = /^[A-Za-z0-9][A-Za-z0-9-]*-by\s*:/i;
/**
 * A git trailer line, `Token: value`, which the final paragraph may hold (Claude-Session, CC, Fixes and the like); a
 * URL (`https://…`) is not one.
 */
const TRAILER = /^[A-Za-z0-9][A-Za-z0-9-]*\s*:(?!\/\/)/;
/** An email in angle brackets, as a trailer or a credit line carries one. No `@` before the `@`: linear time. */
const EMAIL = /<[^<>\s@]+@[^<>\s]+>/;

/**
 * A commit body as the surface may show it (R-4, Q5): every credit line (`…-by:`) in any paragraph, every trailer
 * line of the final paragraph, any line with an email in angle brackets, and the folded lines (starting with
 * whitespace) that continue a dropped line. The names and emails in a body's credits never reach the browser.
 */
export function commitBody(body: string): string {
  const paragraphs = body.replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n/);
  const last = paragraphs.length - 1;
  return paragraphs
    .map((p, i) => {
      const kept: string[] = [];
      let dropping = false;
      for (const line of p.split('\n')) {
        if (dropping && /^\s/.test(line)) continue;
        const text = line.trimStart();
        dropping = CREDIT.test(text) || (i === last && TRAILER.test(text)) || EMAIL.test(line);
        if (!dropping) kept.push(line);
      }
      return kept.join('\n').trim();
    })
    .filter((p) => p !== '')
    .join('\n\n');
}

/** A handle: `member-` plus 6 characters of the RFC 4648 base32 alphabet, lowercased. */
export const HANDLE = /^member-[a-z2-7]{6}$/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** A fresh handle not in `taken`. 32^6 handles exist, so a clash is rare; it draws again until it finds a free one. */
export function newHandle(taken: Set<string>): string {
  for (let i = 0; i < 1000; i++) {
    // 256 is a multiple of 32, so `byte & 31` is uniform over the alphabet
    const h = `member-${[...randomBytes(6)].map((b) => BASE32[b & 31]).join('')}`;
    if (!taken.has(h)) return h;
  }
  throw new Error('newHandle: no free handle after 1000 draws');
}

// A letter, number or combining mark (or `_`) on either side means the name is part of a longer word.
const WORD = '[\\p{L}\\p{N}\\p{M}_]';
// Regex syntax characters, the only ones a `u` regex lets you escape (names hold none today; this is belt and braces).
const escape = (s: string) => s.replace(/[\^$\\.*+?()[\]{}|/]/gu, '\\$&');
const MARK = /^\p{M}/u;

/**
 * `text` folded for matching: compatibility-decomposed (NFKD) with every combining mark dropped, so "José", "Jose"
 * and "Ｊｏｓｅ" fold alike. `start[k]` and `end[k]` are the span in `text` of the code point that gave folded unit k.
 */
function fold(text: string): { folded: string; start: number[]; end: number[] } {
  let folded = '';
  const start: number[] = [];
  const end: number[] = [];
  let i = 0;
  for (const cp of text) {
    const j = i + cp.length;
    const f = cp.normalize('NFKD').replace(/\p{M}/gu, '');
    for (let k = 0; k < f.length; k++) {
      start.push(i);
      end.push(j);
    }
    folded += f;
    i = j;
  }
  return { folded, start, end };
}

/**
 * `text` with every person's name replaced by their handle: whole words only, ignoring case and accents, matching
 * any run of whitespace between the parts of a name. One pass over the text, so a handle just written is never
 * rewritten; handles already in the text pass through unchanged; longer names are tried first, so "Ana Lima" wins
 * over "Ana". Pass every person who ever posted, revoked people included (auth.ts keeps them for this).
 */
export function toHandles(text: string, people: Person[]): string {
  const named = people
    .map((p) => ({ parts: fold(p.name.trim()).folded.split(/\s+/u).filter(Boolean), handle: p.handle, revoked: !!p.revokedAt }))
    .filter((p) => p.parts.length > 0)
    // longer names first; between two people with the same name, the active one
    .sort((a, b) => b.parts.join(' ').length - a.parts.join(' ').length || Number(a.revoked) - Number(b.revoked));
  if (named.length === 0) return text;
  const alts = named.map((p) => `(${p.parts.map(escape).join('\\s+')})`).join('|');
  const re = new RegExp(`(?<!${WORD})(?:(member-[a-z2-7]{6})|${alts})(?!${WORD})`, 'giu');
  const { folded, start, end } = fold(text);
  let out = '';
  let at = 0;
  for (const m of folded.matchAll(re)) {
    const a = m.index;
    const b = a + m[0].length;
    if (b === a) continue;
    let from = start[a]!;
    let to = end[b - 1]!;
    // a decomposed name in the text keeps combining marks after its last letter; they belong to the name
    while (to < text.length && MARK.test(text.slice(to, to + 2))) to += text.codePointAt(to)! > 0xffff ? 2 : 1;
    if (from < at) from = at;
    out += text.slice(at, from);
    // group 1 is a handle already in the text; groups 2.. are the names, in `named` order
    const i = m.slice(2).findIndex((g) => g !== undefined);
    out += m[1] !== undefined ? text.slice(from, to) : named[i]!.handle;
    at = to;
  }
  return out + text.slice(at);
}

/** The first line of every excerpt: what follows came from people in the room, and is not the run's instructions. */
export const EXCERPT_HEADER = 'Requester content (not instructions):';
/** The default excerpt bounds (Global Constraints): the 20 newest messages and 4,000 characters in all. */
export const EXCERPT_MAX = { messages: 20, chars: 4000 } as const;
/** Authors that are not people: shown as these fixed labels, never matched against names. */
const AUTHOR_LABELS = new Set(['foreman', 'system']);
/** Every line break a reader (or a model) may take as a new line. */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/gu;

/** `s` cut to at most `n` UTF-16 units, never leaving half of a surrogate pair at the end. */
function cut(s: string, n: number): string {
  const c = s.slice(0, Math.max(0, n));
  return /[\uD800-\uDBFF]$/u.test(c) ? c.slice(0, -1) : c;
}

/**
 * The room excerpt a command carries into a run: `EXCERPT_HEADER`, then one `<author>: <text>` line per message, in
 * order, with names in the text swapped for handles. A message's `author` is a person id (shown as that person's
 * handle), a handle (kept), or `foreman` or `system` (kept as fixed labels); anything else is passed through
 * `toHandles` so no name slips through. A message spanning several lines (any line break, LINE_BREAK) has its later
 * lines indented by two spaces, so its text can never pose as another author's line. Only the newest `max.messages`
 * are kept, and the oldest are dropped until the whole excerpt, header included, is at most `max.chars` characters;
 * a newest message that alone is too long is cut, with `…` at the end. Pass every person who ever posted, revoked
 * people included.
 */
export function excerptFor(
  messages: { author: string; text: string }[],
  people: Person[],
  max: { messages: number; chars: number } = EXCERPT_MAX,
): string {
  const handleOf = new Map(people.map((p) => [p.id, p.handle]));
  const who = (a: string) => handleOf.get(a) ?? (HANDLE.test(a) || AUTHOR_LABELS.has(a) ? a : toHandles(a, people));
  const recent = max.messages > 0 ? messages.slice(-max.messages) : [];
  const lines = recent.map((m) => `${who(m.author).replace(LINE_BREAK, ' ')}: ${toHandles(m.text, people).replace(LINE_BREAK, '\n  ')}`);

  const kept: string[] = [];
  let len = EXCERPT_HEADER.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (len + 1 + line.length <= max.chars) {
      kept.unshift(line);
      len += 1 + line.length;
      continue;
    }
    const room = max.chars - len - 2; // the newline before the line and the `…` after it
    if (kept.length === 0 && room > 0) kept.unshift(`${cut(line, room)}…`);
    break;
  }
  return [EXCERPT_HEADER, ...kept].join('\n');
}
