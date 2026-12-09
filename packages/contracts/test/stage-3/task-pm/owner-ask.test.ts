import { expect, it } from 'vitest';
import type { ApprovalPending, HostSession, VendorRoundRef } from '@rawdesk/contracts/driver';
import { checkExecutionFrame, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';

const local = { deviceId: 'executor', instanceId: 'exec' };
const peer = { deviceId: 'holder', instanceId: 'main' };
const link = { local, peer, engineLaunchId: 'engine', connectionGeneration: 1 };
const header = { protocolMajor: 1, sender: peer, receiver: local, engineLaunchId: 'engine', connectionGeneration: 1, requestId: 'reply-1' };
const role = { ...peer, worldId: 'world', roleId: 'editor' };
const round = { role, sessionId: 'seat', occupancyGeneration: 1, roundId: 'round', attemptId: 'attempt' };
const target: VendorRoundRef = { round, vendorSessionId: 'vendor-s', vendorConnectionGeneration: 1 };
const session: HostSession = { tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 }, driverLaunchId: 'host', vendorInstanceId: 'vendor' };
const permit = { permitId: 'permit', intentId: 'intent', reservationId: 'res', consumptionId: 'usage',
  binding: { round, execution: local, scope: 'world' as const, worldId: role.worldId, relationVersion: 1, ruleVersion: 1, grantVersion: 1,
    accountRef: 'account', accountConfigVersion: '1', accountWindowIds: [], driverVersion: '1', model: 'model', settingsVersion: '1' } };
const digest = 'a'.repeat(64);

function replyFrame(ownerAsk?: true): { frame: ExecutionFrame; live: LiveExecution } {
  const request: ApprovalPending = { kind: 'driver.approvalPending', header, target, vendorRequestId: 'ask-1',
    toolCallId: 'tool-1', toolName: 'Write', input: { file_path: '/work/a.txt' }, parameterDigest: digest, sourceRef: 'raw/1',
    ...(ownerAsk && { ownerAsk }) };
  const intent = { kind: 'permissionReply' as const, actionId: 'action-1', toolCallId: 'tool-1', decision: 'allow' as const, basis: 'ownerAnswer' as const };
  const frame: ExecutionFrame = { kind: 'harness.execute', header, session, target, permit, originalRequestId: 'ask-1',
    parameterDigest: digest, intent };
  const live: LiveExecution = { ...frame, permission: { basis: 'ownerAnswer', request } };
  return { frame, live };
}

it('rejects ownerAnswer when the original request did not carry ownerAsk, and accepts when it did (S4)', () => {
  const withoutAsk = replyFrame();
  expect(checkExecutionFrame(link, withoutAsk.frame, withoutAsk.live)).toBe('ACCESS_DENIED');
  const withAsk = replyFrame(true);
  expect(checkExecutionFrame(link, withAsk.frame, withAsk.live)).toBeUndefined();
});
