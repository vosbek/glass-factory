import type { RunSummary } from '@glass-factory/surface';
import { describe, expect, it } from 'vitest';
import { JOIN_SHOT, joinLeaks, joinMasks, redact, screens, SHOT_WIDTHS, shots, shotsArgs, shownRun } from './shots.ts';

const run = (over: Partial<RunSummary>): RunSummary => ({
  id: 'r-1', tree: 'case', automation: 'review', displayName: 'Review', workflow: null, mode: null, status: 'completed',
  startedAt: '2026-12-14T09:00:00Z', updatedAt: '2026-12-14T09:05:00Z', costUsd: 0, openGates: 0, scripted: true,
  requester: null, request: '', events: 1, historical: false, build: { spec: 's', runtime: 'r' }, answers: [], path: [], ...over,
});
const answered = [{ stage: 'draft', gate: 'approval', by: 'member-aaaaaa', at: '2026-12-14T09:04:00Z', decision: 'approve', reason: 'ok' }];

describe('gf surface shots', () => {
  it('shoots every tab, each Factory and Architecture view and a run, at the four widths', () => {
    expect(SHOT_WIDTHS).toEqual([1440, 1024, 720, 390]);
    expect(screens('r-1', 'case')).toEqual([
      ['room', '/room'],
      ['runs', '/runs'],
      ['run', '/runs/r-1'],
      ['factory-walkthrough', '/factory/case/walkthrough'],
      ['factory-blueprint', '/factory/case/blueprint'],
      ['factory-source', '/factory/case/source'],
      ['architecture-maps', '/architecture/maps'],
      ['architecture-outline', '/architecture/outline'],
      ['architecture-conformance', '/architecture/conformance'],
      ['architecture-versions', '/architecture/versions'],
    ]);
  });

  it('shows the newest finished run with an answered gate, else the newest run', () => {
    const older = run({ id: 'r-1', answers: answered, startedAt: '2026-12-14T08:00:00Z' });
    const newer = run({ id: 'r-2', answers: answered, startedAt: '2026-12-14T09:00:00Z' });
    const waiting = run({ id: 'r-3', status: 'waiting', answers: answered, startedAt: '2026-12-14T10:00:00Z' });
    expect(shownRun([older, waiting, newer])?.id).toBe('r-2');
    expect(shownRun([run({ id: 'r-4' }), run({ id: 'r-5', startedAt: '2026-12-14T11:00:00Z' })])?.id).toBe('r-5');
    expect(shownRun([])).toBeUndefined();
  });

  it('never prints a join link or a session cookie', () => {
    expect(redact('page.goto: net::ERR at http://127.0.0.1:5000/join/abcDEF_123-x')).toBe('page.goto: net::ERR at http://127.0.0.1:5000/join/<redacted>');
    expect(redact('cookie: gf_session_5000=abcDEF_123-x; Path=/')).toBe('cookie: gf_session_5000=<redacted>; Path=/');
  });

  it('shoots the join page too, before it signs in, with nothing on it that holds a join link', () => {
    expect(JOIN_SHOT).toBe('join');
    expect(screens('r-1', 'case').map(([n]) => n)).not.toContain(JOIN_SHOT);
    expect(joinLeaks('Join the shared room. Name shown to teammates', [''])).toBe(false);
    expect(joinLeaks('Open http://127.0.0.1:5000/join/abc to join', [])).toBe(true);
    expect(joinLeaks('', ['http://127.0.0.1:5000/join/abc'])).toBe(true);
  });

  it('masks what leaks: a link in a field masks the fields, a link in the page text masks the text that holds it', () => {
    expect(joinMasks('Join the shared room.', [''])).toEqual({ fields: false, text: false });
    expect(joinMasks('Join the shared room.', ['http://127.0.0.1:5000/join/abc'])).toEqual({ fields: true, text: false });
    expect(joinMasks('Open http://127.0.0.1:5000/join/abc to join', [''])).toEqual({ fields: false, text: true });
    expect(joinMasks('Open http://127.0.0.1:5000/join/abc', ['http://127.0.0.1:5000/join/abc'])).toEqual({ fields: true, text: true });
  });

  it('takes --demo, the only source it shoots, and --out', () => {
    expect(shotsArgs(['--demo'])).toEqual({ out: undefined });
    expect(shotsArgs(['--demo', '--out', 'x'])).toEqual({ out: 'x' });
    expect(shotsArgs([])).toEqual({ out: undefined });
    expect(() => shotsArgs(['--nope'])).toThrow();
  });

  it('refuses an unknown option before it starts anything', async () => {
    const err: string[] = [];
    expect(await shots(['--nope'], { out: () => undefined, err: (s) => void err.push(s) })).toBe(2);
    expect(err.join('')).toContain('usage: gf surface shots');
  });
});
