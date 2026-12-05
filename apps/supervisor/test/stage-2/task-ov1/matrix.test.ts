import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { selectedPressureGroups, supervisePressureGroup } from '../pressure-matrix.js';

const fake = vi.hoisted(() => ({ fork: vi.fn(), readdir: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), fork: fake.fork }));
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), readdir: fake.readdir }));

it('rejects an unknown group before starting a worker', () => {
  expect(() => selectedPressureGroups('--group', { trees: 7, hotPercent: 11 })).toThrow();
  expect(selectedPressureGroups('--group', { trees: 50, hotPercent: 10 })).toEqual([{ trees: 50, hotPercent: 10 }]);
});

it.each([false, true])('waits for the identity snapshot and preserves the worker failure (snapshot fails=%s)', async fails => {
  fake.readdir.mockClear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearInterval', 'clearTimeout'] });
  const started = Promise.withResolvers<void>(), snapshot = Promise.withResolvers<string[]>();
  const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => true) });
  fake.fork.mockImplementation(() => { started.resolve(); return child; });
  fake.readdir.mockReturnValueOnce(snapshot.promise).mockResolvedValue([]);
  const running = supervisePressureGroup('', { trees: 1, hotPercent: 100 }, 50).catch(error => error);
  try {
    await started.promise;
    vi.advanceTimersByTime(50);
    expect(fake.readdir).toHaveBeenCalledOnce();
    child.emit('exit', 1);
    await new Promise(resolve => setImmediate(resolve));
    expect(fake.readdir).toHaveBeenCalledOnce();
    if (fails) snapshot.reject(Error('snapshot unavailable'));
    else snapshot.resolve([]);
    expect((await running).message).toContain('exit 1');
  } finally { snapshot.resolve([]); child.emit('exit', 1); await running; vi.useRealTimers(); }
});
