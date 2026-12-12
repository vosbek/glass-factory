import { describe, expect, it } from 'vitest';
import { DEFAULT_PRICING } from '../src/index.ts';

describe('DEFAULT_PRICING', () => {
  it('sizes a turn reservation by the logical model', () => {
    expect(DEFAULT_PRICING.reserveUsd('claude-haiku-5-5', null)).toBe(0.25);
    expect(DEFAULT_PRICING.reserveUsd('claude-sonnet-5-5', null)).toBe(1);
    expect(DEFAULT_PRICING.reserveUsd('claude-opus-5-5', 'high')).toBe(2);
    expect(DEFAULT_PRICING.reserveUsd('claude-fable-5-2', null)).toBe(4);
  });
  it('reserves $1 for an unknown or unset model', () => {
    for (const m of [null, '', 'some-other-model', 'opusish']) expect(DEFAULT_PRICING.reserveUsd(m, null), String(m)).toBe(1);
  });
  it('matches the family case-insensitively as a whole word of the name', () => {
    expect(DEFAULT_PRICING.reserveUsd('Claude-Opus-5-5', null)).toBe(2);
    expect(DEFAULT_PRICING.reserveUsd('claude-haiku-6', null)).toBe(0.25);
  });
});
