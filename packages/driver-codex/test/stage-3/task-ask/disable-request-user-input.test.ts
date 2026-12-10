import { expect, it, vi } from 'vitest';
import type { FrameHeader } from '@rawdesk/contracts/harness';
import { openCodexThread, type CodexStdio } from '../../../src/app-server.js';
import type { Fields } from '../../../src/events.js';

const site = { deviceId: 'mac', instanceId: 'instance' };
const evidence = {
  header: { protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine', requestId: 'req', sender: site, receiver: site } satisfies FrameHeader,
  sourceRef: 'raw:1', sequence: 1, observedAtMs: 1,
};

it('disables default_mode_request_user_input and experimental_request_user_input on both thread/start and thread/resume', async () => {
  const io: CodexStdio = {
    request: vi.fn(async () => ({ result: { thread: { id: 'thread-1', turns: [] }, approvalPolicy: 'untrusted' } as Fields, evidence })),
    finishRequest: vi.fn(),
    respond: vi.fn(async () => ({ state: 'possiblySent' as const, sourceRef: 'reply' })),
    initialized: vi.fn(async () => {}),
  };
  const settings = {
    cwd: '/work',
    model: 'gpt-x',
    baseInstructions: 'Use inbox_ask.',
    skillPaths: [],
    roleMcp: { name: 'rawdesk', url: 'http://127.0.0.1:9000/mcp' },
  };

  await openCodexThread(io, settings);
  expect(io.request).toHaveBeenNthCalledWith(1, 'thread/start', expect.objectContaining({
    approvalPolicy: 'untrusted',
    config: {
      'mcp_servers.rawdesk': { url: 'http://127.0.0.1:9000/mcp', enabled: true },
      'features.default_mode_request_user_input': false,
      'tools.experimental_request_user_input': { enabled: false },
    },
  }));
  const startParams = vi.mocked(io.request).mock.calls[0]![1] as Record<string, unknown>;
  expect(startParams).not.toHaveProperty('collaborationMode');

  await openCodexThread(io, settings, 'thread-1');
  expect(io.request).toHaveBeenNthCalledWith(2, 'thread/resume', expect.objectContaining({
    threadId: 'thread-1',
    config: {
      'mcp_servers.rawdesk': { url: 'http://127.0.0.1:9000/mcp', enabled: true },
      'features.default_mode_request_user_input': false,
      'tools.experimental_request_user_input': { enabled: false },
    },
  }));
});
