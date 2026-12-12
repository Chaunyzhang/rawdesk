import { expect, it } from 'vitest';
import { staleDraft } from '../../src/ui/features/desk/draft-gate.js';

const first = '我先去把 FDE 报告第 2 到 7 节读完，使用指南我已经读过全文。';
it('drops an older draft of the same round, and never compares across rounds', () => {
  const seen = { roundId: 'r1', sequence: 20, text: '我先去' };
  expect(staleDraft({ roundId: 'r1', sequence: 19, text: '我先' }, seen)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 21, text: '我先去把' }, seen)).toBe(false);
  expect(staleDraft({ roundId: 'r2', sequence: 1, text: '好' }, seen)).toBe(false);
  expect(staleDraft({ roundId: 'r1', sequence: 1, text: '好' }, undefined)).toBe(false);
});

it('does not bring back a draft already put away once its words were recorded', () => {
  const closed = { roundId: 'r1', sequence: 40, text: first, closed: true as const };
  expect(staleDraft({ roundId: 'r1', sequence: 40, text: first }, closed)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 38, text: first.slice(0, 20) }, closed)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 45, text: first }, closed)).toBe(false);
});
