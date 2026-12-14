import { describe, expect, it } from 'vitest';
import { newRunId, RUN_ID } from './run-id.ts';

describe('run ids', () => {
  it('every minted id matches the shared pattern', () => {
    expect(newRunId(new Date('2026-12-12T10:42:07Z'))).toMatch(/^r-20261212104207-[0-9a-f]{4}$/);
    for (let i = 0; i < 50; i++) expect(newRunId()).toMatch(RUN_ID);
  });

  it('the pattern refuses anything else', () => {
    for (const bad of ['r-0000aaaa', 'r-2026121210420-abcd', 'r-20261212104207-ABCD', 'r-20261212104207-abcd/..', '../r-20261212104207-abcd', 'r-20261212104207-abcde']) {
      expect(RUN_ID.test(bad), bad).toBe(false);
    }
  });
});
