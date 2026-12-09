import { expect, it, vi } from 'vitest';
import { CodexResumeRefused, openCodexThread, type CodexStdio } from '../../../src/app-server.js';
import type { Fields } from '../../../src/events.js';

const device = { deviceId: 'mac', instanceId: 'instance' };
const header = { protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine', requestId: 'cmd', sender: device, receiver: device };
const evidence = { header, sourceRef: 'raw:mismatch', sequence: 1, observedAtMs: 1 };
const settings = {
  cwd: '/work',
  baseInstructions: 'instructions',
  skillPaths: [] as readonly string[],
  roleMcp: { name: 'role', url: 'http://127.0.0.1:12345/role' },
};

it('throws CodexResumeRefused with reason sessionMismatch when thread/resume returns another thread', async () => {
  const io: CodexStdio = {
    request: vi.fn(async () => ({ result: { thread: { id: 'other-thread', turns: [] } } as Fields, evidence })),
    finishRequest: vi.fn(),
    respond: vi.fn(async () => ({ state: 'possiblySent' as const, sourceRef: 'reply' })),
    initialized: vi.fn(async () => {}),
  };

  let caught: unknown;
  try {
    await openCodexThread(io, settings, 'expected-thread');
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(CodexResumeRefused);
  const refusal = caught as CodexResumeRefused;
  expect(refusal.reason).toBe('sessionMismatch');
  expect(refusal.sourceRef).toBe('raw:mismatch');
});

it('recognizes CodexResumeRefused reason independently of its error message text', async () => {
  const custom = new CodexResumeRefused('sessionMismatch', 'raw:custom', 'arbitrary unrelated message');
  expect(custom).toBeInstanceOf(Error);
  expect(custom.reason).toBe('sessionMismatch');
  expect(custom.message).toBe('arbitrary unrelated message');

  const io: CodexStdio = {
    request: vi.fn(async () => ({ result: { thread: { id: 'expected-thread', turns: [] } } as Fields, evidence })),
    finishRequest: vi.fn(),
    respond: vi.fn(async () => ({ state: 'possiblySent' as const, sourceRef: 'reply' })),
    initialized: vi.fn(async () => {}),
  };
  await expect(openCodexThread(io, settings, 'expected-thread')).resolves.toMatchObject({ threadId: 'expected-thread' });
});
