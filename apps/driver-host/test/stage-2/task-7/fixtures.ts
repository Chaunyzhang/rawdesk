import type { FrameHeader, InstanceAddress, RoundInput, TreeRef } from '@rawdesk/contracts/driver';
import { openRoundDigest, type OpenRound } from '@rawdesk/contracts/harness';
import type { SeatBinding } from '../../../src/checkpoint.js';

export const device = { deviceId: 'mac', instanceId: 'sandbox' };
export function header(requestId: string, generation = 1): FrameHeader {
  return { protocolMajor: 1, sender: device, receiver: device, engineLaunchId: 'engine',
    connectionGeneration: generation, requestId };
}

export function setup(name: string, version: string, execution: InstanceAddress = device) {
  const tree: TreeRef = { launchId: 'launch-' + name, treeId: name, treeGeneration: 1 };
  const role = { ...device, worldId: 'studio', roleId: name };
  const seat: SeatBinding = { role, execution, sessionId: 'seat-' + name, occupancyGeneration: 1,
    vendorInstanceId: 'cli-' + name, driverId: 'driver', driverVersion: version };
  const round = { role, sessionId: seat.sessionId, occupancyGeneration: 1, roundId: 'round-' + name, attemptId: 'attempt-' + name };
  const workspace = { ownerDeviceId: execution.deviceId, rootId: name, relativePath: '.' };
  const binding = { round, execution, scope: 'node' as const, worldId: role.worldId, scopeId: name, driverVersion: version, ruleVersion: 1, grantVersion: 1,
    accountRef: 'account-' + name, accountConfigVersion: '1', model: 'model', settingsVersion: 'config', relationVersion: 1, accountWindowIds: [] };
  const permit = { permitId: 'permit-' + name, intentId: 'intent-' + name, reservationId: 'held-' + name,
    consumptionId: 'usage-' + name, binding };
  const mail: RoundInput = { messageId: 'mail-' + name, conversationId: name, recipients: [role], workspace, body: 'first-' + name,
    sender: { ...device, worldId: role.worldId, subjectId: 'owner', kind: 'owner' } };
  const body = { tree, header: header('open-' + name), permit, workspace, inputs: [mail] as OpenRound['inputs'] };
  const open: OpenRound = { kind: 'driver.openRoundV2', ...body, parameterDigest: openRoundDigest(body) };
  return { tree, seat, round, workspace, permit, mail, open };
}
