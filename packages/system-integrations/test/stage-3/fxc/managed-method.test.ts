import { expect, it } from 'vitest';
import { validPeerToolPacket } from '../../../src/git/managed-tools.js';

it('requires a string method before accepting a remote managed-tool request', () => {
  const source = {
    tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
    round: { roundId: 'round', attemptId: 'attempt', occupancyGeneration: 1, sessionId: 'session',
      role: { deviceId: 'device', instanceId: 'desk', companyId: 'company', roleId: 'editor' } },
    binding: { actionId: 'action', request: {}, expiresAtMs: 1 }, coverage: [],
    observed: { operation: 'git.push', target: { kind: 'object', objectId: 'branch', version: '1' }, parameters: {} },
  };
  expect(validPeerToolPacket({ source, method: 'status' })).toBe(true);
  expect(validPeerToolPacket({ source, method: ['status'] })).toBe(false);
  expect(validPeerToolPacket({ source, method: ['record'] })).toBe(false);
});
