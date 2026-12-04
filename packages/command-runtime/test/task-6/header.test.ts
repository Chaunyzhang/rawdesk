import { expect, it } from 'vitest';
import { checkInboundHeader } from '@rawdesk/command-runtime/round-ports';

it('checks both reply endpoints and the current engine link before dispatch', () => {
  const local = { deviceId: 'engine-17', instanceId: 'prod-ink' };
  const peer = { deviceId: 'executor-39', instanceId: 'dev-copper' };
  const link = { local, peer, engineLaunchId: 'writer-303', connectionGeneration: 11 };
  const header = {
    protocolMajor: 1, requestId: 'callback-wire-101', sender: peer, receiver: local,
    engineLaunchId: 'writer-303', connectionGeneration: 11,
  };
  expect(checkInboundHeader(link, header)).toBeUndefined();
  for (const endpoint of ['sender', 'receiver'] as const) {
    for (const field of ['deviceId', 'instanceId'] as const) {
      const incomplete = structuredClone(header);
      Reflect.deleteProperty(incomplete[endpoint], field);
      expect(checkInboundHeader(link, incomplete)).toBe('INSTANCE_MISMATCH');
    }
  }
  expect(checkInboundHeader(link, { ...header, receiver: peer })).toBe('INSTANCE_MISMATCH');
  expect(checkInboundHeader(link, { ...header, connectionGeneration: 10 })).toBe('WRITE_CONFLICT');
});
