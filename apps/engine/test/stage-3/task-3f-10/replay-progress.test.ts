import { afterEach, expect, it, vi } from 'vitest';
import { replayProgress } from './replay-progress.js';

afterEach(() => vi.useRealTimers());

it('lets the original consumption finish past five seconds when its own link advances', async () => {
  vi.useFakeTimers();
  const progress = replayProgress('opening', 2, 'writer');
  const consumed = Promise.withResolvers<string>();
  const result = progress.until(consumed.promise, 'consumption');
  const outcome = result.then(value => ({ value }), (error: Error) => ({ error: error.message }));
  await vi.advanceTimersByTimeAsync(4000);
  progress.observe('opening', 2, 'writer', 'driver.accepted');
  await vi.advanceTimersByTimeAsync(4000);
  consumed.resolve('consumed');
  expect(await outcome).toEqual({ value: 'consumed' });
});

it('expires a stalled opening despite repeated progress and traffic from other openings or links', async () => {
  vi.useFakeTimers();
  const progress = replayProgress('opening', 2, 'writer');
  progress.observe('opening', 2, 'writer', 'driver.accepted');
  const check = expect(progress.until(new Promise<void>(() => {}), 'consumption')).rejects.toThrow('Missing consumption for opening on writer/2');
  await vi.advanceTimersByTimeAsync(4000);
  progress.observe('opening', 2, 'writer', 'driver.accepted');
  expect(progress.observe('opening', 3, 'writer', 'driver.consumed')).toBe(false);
  expect(progress.observe('another', 2, 'writer', 'driver.consumed')).toBe(false);
  expect(progress.observe('opening', 2, 'retired', 'driver.consumed')).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await check;
});
