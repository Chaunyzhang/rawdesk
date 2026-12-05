import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { hostTools } from '../../../src/host-tools.js';

it('returns a retryable approval lookup when the carrier moves during the tool probe', async () => {
  const local = { deviceId: 'd', instanceId: 'prod' }, company = { ...local, companyId: 'c' };
  const round = { role: { ...company, roleId: 'r' } }, tree = { launchId: 'launch' };
  const child = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() });
  const current = { tree, child, generation: 1, verified: true, open: { permit: { binding: { round } } },
    registration: { engineLaunchId: 'engine' }, header: {} };
  const service = hostTools({ local, hosts: new Map([[tree.launchId, current]]), writers: new Map([['c', {}]]), transfers: new Map(),
    supervisor: { endpointFor: () => current.registration }, writerCall: async () => ({ kind: 'unlisted' }) } as never);
  child.send.mockImplementation(packet => {
    if (packet.method === 'probeTool') child.emit('message', { id: packet.id, method: 'toolProbed', result: true });
  });
  await service.messages.permission!({ current } as never, { method: 'permission', id: 'p', params: { tool: 'Read', input: {}, cwd: '/',
    generation: 1, binding: { actionId: 'action', request: { target: { round } } } } });
  child.send.mockImplementation(packet => { if (packet.method === 'probeTool') child.emit('carrierChanged'); });
  const end = vi.fn();
  await service.approval({ company, actionId: 'action' }, { end } as never, 'engine');
  expect(JSON.parse(end.mock.calls[0]![0])).toMatchObject({ error: { code: 'HOST_OFFLINE', retry: 'sameCommand' } });
});
