import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { reportMessages } from '../../src/host-messages.js';
import type { HostMessage, HostSession } from '../../src/host-session.js';

it('suppresses premature non-openFailed unconfirmed during local resumed open and relays Resume refused openFailed', async () => {
  const sent: object[] = [];
  const order: string[] = [];
  const ended = vi.fn(() => { order.push('end'); });
  const releaseOpen = vi.fn(async () => { order.push('releaseOpen'); });
  let isOpening = true;
  const session: HostSession = {
    current: {
      versionRoot: '/v',
      child: Object.assign(new EventEmitter(), { send: vi.fn(), connected: true }) as never,
      socket: { end: ended } as never,
      header: { protocolMajor: 1, sender: { deviceId: 'd', instanceId: 'i' }, receiver: { deviceId: 'd', instanceId: 'i' },
        requestId: 'r1', engineLaunchId: 'e1', connectionGeneration: 1 },
      seat: { role: { deviceId: 'd', instanceId: 'i', worldId: 'w', roleId: 'raw' }, occupancyGeneration: 1 },
      open: { permit: { binding: { round: { role: { deviceId: 'd', instanceId: 'i', worldId: 'w', roleId: 'raw' },
        attemptId: 'a', roundId: 'r', sessionId: 's', occupancyGeneration: 1 } } } } as never,
      credentialNames: {},
      environment: {},
      tree: { launchId: 'l', treeId: 't', treeGeneration: 1 },
      registration: { deviceId: 'd', instanceId: 'i', engineLaunchId: 'e1' },
      generation: 1,
      verified: false,
    },
    previous: undefined,
    original: {
      resume: { vendorSessionId: 'vs-1', generation: 2 },
      lines: (async function* () {})(),
      workspace: {} as never,
      config: {},
      challenge: {} as never,
      wrapperPath: '/bin',
    },
    versionRoot: '/v',
    dir: '/dir',
    send: msg => { order.push('send'); sent.push(msg); },
    opened: () => { isOpening = false; },
    opening: () => isOpening,
    handedOver: () => false,
    reportLoss: async () => undefined,
    releaseOpen,
    takeReaders() {},
    finish: async () => {},
  };

  const handle = reportMessages({ closeToolReports: async () => [], writerCall: async () => undefined, onError() {} }).unconfirmed!;
  await handle(session, { method: 'unconfirmed', id: '1', params: { reason: 'Error: Original vendor output closed' } } satisfies HostMessage);
  expect(sent).toEqual([]);
  expect(releaseOpen).not.toHaveBeenCalled();

  await handle(session, { method: 'unconfirmed', id: '2', params: { reason: 'Error: Resume refused: missingSession', openFailed: true } } satisfies HostMessage);
  expect(order).toEqual(['send', 'releaseOpen', 'end']);
  expect(releaseOpen).toHaveBeenCalledTimes(1);
  expect(ended).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([{ method: 'unconfirmed', id: '2', params: { reason: 'Error: Resume refused: missingSession', openFailed: true } }]);
});
