import { expect, it } from 'vitest';
import { gateCard, stageLabel } from '../src/index.ts';

it('shows the exact gate prompt and declared alternatives', () => {
  const prompt = 'Review the diff.\nCheck the output.';
  expect(gateCard({ prompt, outputs: 'accept or revise' })).toEqual({ prompt, alternatives: ['accept', 'revise'] });
});

it('keeps the stage key independent of the display label and description', () => {
  expect(stageLabel('a', { displayName: 'Review', description: 'Check it' })).toEqual({ key: 'a', label: 'Review', description: 'Check it' });
  expect(stageLabel('b', { displayName: 'Review' }).key).toBe('b');
  expect(stageLabel('c', {})).toEqual({ key: 'c', label: 'c', description: '' });
  expect(stageLabel('d', { displayName: '   ' })).toEqual({ key: 'd', label: 'd', description: '' });
});
