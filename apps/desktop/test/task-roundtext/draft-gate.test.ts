import { expect, it } from 'vitest';
import { staleDraft } from '../../src/ui/features/desk/draft-gate.js';

const first = '我先去把 FDE 报告第 2 到 7 节读完，使用指南我已经读过全文。';
const nothingSaid = () => false;
const saidFirst = (text: string) => first.startsWith(text);

it('drops an older draft of the same round, and never compares across rounds', () => {
  const seen = { roundId: 'r1', sequence: 20, text: '我先去' };
  expect(staleDraft({ roundId: 'r1', sequence: 19, text: '我先' }, seen, nothingSaid)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 21, text: '我先去把' }, seen, nothingSaid)).toBe(false);
  expect(staleDraft({ roundId: 'r2', sequence: 1, text: '好' }, seen, nothingSaid)).toBe(false);
  expect(staleDraft({ roundId: 'r1', sequence: 1, text: '好' }, undefined, nothingSaid)).toBe(false);
});

it('does not bring back a draft already put away once its words were recorded', () => {
  const closed = { roundId: 'r1', sequence: 40, text: first, closed: true as const };
  // the same snapshot again, an earlier one, or a later snapshot of the same words
  expect(staleDraft({ roundId: 'r1', sequence: 40, text: first }, closed, saidFirst)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 38, text: first.slice(0, 20) }, closed, saidFirst)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 45, text: first }, { ...closed, sequence: 41, text: first.slice(0, 30) }, saidFirst)).toBe(true);
});

it('shows the next part of the round once its words part from what was already said', () => {
  const closed = { roundId: 'r1', sequence: 40, text: first, closed: true as const };
  expect(staleDraft({ roundId: 'r1', sequence: 60, text: '我' }, closed, saidFirst)).toBe(true);
  expect(staleDraft({ roundId: 'r1', sequence: 61, text: '我已经' }, closed, saidFirst)).toBe(false);
  expect(staleDraft({ roundId: 'r1', sequence: 61, text: '下面分别讲' }, closed, saidFirst)).toBe(false);
});
