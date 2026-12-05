import { expect, it } from 'vitest';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { getValidator as harness } from '@rawdesk/contracts/harness/validate';
import { checkRemoteOpenRound, checkRemoteRpcReply, checkRemoteSegment, checkRemoteSessionRpc, checkTreeOwnership,
  remoteReclaimThrough, type AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import { company, execution, otherInstance, samples } from './samples.js';

const { localOpen, remoteOpen, segment, archiveAck } = samples;
const link: AuthenticatedExecutionLink = { company, execution, engineLaunchId: 'engine-5', connectionGeneration: 6,
  commandVersions: { 'execution.openRound': 1, 'execution.rpc': 1, 'execution.segment': 1, 'execution.archiveAck': 1 } };
const reconnected = { ...link, connectionGeneration: 7 };

it('keeps the local open readable and binds the remote open to the issued permit, input, account, tree and connection', () => {
  expect(driver()(localOpen)).toBe(true);
  expect(localOpen.permit.binding.execution).toEqual({ deviceId: 'desk', instanceId: 'studio' });
  expect(driver()(remoteOpen)).toBe(false);
  expect(checkRemoteOpenRound(link, remoteOpen.launch, remoteOpen)).toBeUndefined();
  expect(checkRemoteOpenRound({ ...link, commandVersions: {} }, remoteOpen.launch, remoteOpen)).toBe('PROTOCOL_UNSUPPORTED');
  expect(checkRemoteOpenRound({ ...link, execution: otherInstance }, remoteOpen.launch, remoteOpen)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkRemoteOpenRound({ ...link, company: { ...company, companyId: 'other' } }, remoteOpen.launch, remoteOpen)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkRemoteOpenRound(reconnected, remoteOpen.launch, remoteOpen)).toBe('WRITE_CONFLICT');
  const { launch } = remoteOpen;
  const withLaunch = (overrides: object) => ({ ...remoteOpen, launch: { ...launch, ...overrides } });
  expect(checkRemoteOpenRound(reconnected, launch, withLaunch({ header: { ...launch.header, connectionGeneration: 7 } }))).toBe('WRITE_CONFLICT');
  expect(checkRemoteOpenRound(link, launch, withLaunch({ tree: { ...launch.tree, launchId: 'another' } }))).toBe('WRITE_CONFLICT');
  expect(checkRemoteOpenRound(link, launch, withLaunch({ permit: { ...launch.permit,
    binding: { ...launch.permit.binding, accountRef: 'other' } } }))).toBe('ACCESS_DENIED');
  expect(checkRemoteOpenRound(link, launch, { ...remoteOpen, inputs: [{ ...remoteOpen.inputs[0], body: 'changed' }] })).toBe('ACCESS_DENIED');
});

it('qualifies local and remote trees and keeps unsent and possibly sent session calls distinct', () => {
  const { origin, header } = segment;
  const ownership = { company, execution, tree: origin.tree, route: 'remote' };
  expect(checkTreeOwnership(company, execution, origin.tree, ownership)).toBeUndefined();
  expect(checkTreeOwnership(company, execution, origin.tree, { ...ownership, route: 'local' })).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkTreeOwnership(company, localOpen.header.sender, localOpen.tree,
    { ...ownership, execution: localOpen.header.sender, route: 'local' })).toBeUndefined();
  const http = 'POST /test-session HTTP/1.1\r\nHost: 127.0.0.1:41000\r\nContent-Type: application/json\r\nContent-Length: 46\r\n\r\n' +
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const mcp = { kind: 'execution.rpc', via: 'mcp', header, origin, sequence: 1, originalRequestId: 'launch-3:1',
    bytesBase64: Buffer.from(http).toString('base64'), parameterDigest: '6515ba352ab6723603d9593fb4a6157bb0c95e543d38e15fcba659d42c86e309' } as const;
  const cli = { kind: 'execution.rpc', via: 'cli', header, origin, originalRequestId: 'cli-2',
    command: { protocolMajor: 1, commandId: 'cli-2', target: company, method: 'runtime.status', params: {} },
    parameterDigest: '08bf0ad1fb7076121463e8c5733161a0a7318132e91bceebcef2239321aa6afe' };
  expect(checkRemoteSessionRpc(reconnected, origin, mcp)).toBeUndefined();
  expect(checkRemoteSessionRpc(reconnected, origin, cli)).toBeUndefined();
  expect(checkRemoteSessionRpc(reconnected, origin, { ...mcp, sequence: 2 })).toBe('INVALID_ARGUMENT');
  expect(checkRemoteSessionRpc(reconnected, origin, { ...cli, originalRequestId: 'new' })).toBe('INVALID_ARGUMENT');
  expect(checkRemoteSessionRpc(reconnected, origin, { ...mcp, origin: { ...origin, execution: otherInstance } })).toBe('PEER_IDENTITY_MISMATCH');
  const outcome = harness('#/definitions/RemoteRpcOutcome');
  const call = { origin, originalRequestId: 'launch-3:1', parameterDigest: mcp.parameterDigest };
  const reply = { kind: 'execution.rpcReply', header: { ...header, sender: header.receiver, receiver: header.sender },
    outcome: { ...call, state: 'replied', replyBase64: 'e30=' } };
  expect(checkRemoteRpcReply(reconnected, mcp, reply)).toBeUndefined();
  expect(checkRemoteRpcReply(reconnected, mcp, { ...reply, outcome: { ...reply.outcome, originalRequestId: 'launch-3:2' } })).toBe('WRITE_CONFLICT');
  expect(checkRemoteRpcReply(reconnected, mcp, { ...reply, outcome: { ...call, state: 'notSent', code: 'HOST_OFFLINE' } })).toBe('INVALID_ARGUMENT');
  expect(outcome({ ...call, state: 'notSent', code: 'HOST_OFFLINE' })).toBe(true);
  expect(outcome({ ...call, state: 'needsReconciliation', code: 'EFFECT_UNKNOWN' })).toBe(true);
  expect(outcome({ ...call, state: 'needsReconciliation', code: 'HOST_OFFLINE' })).toBe(false);
  expect(outcome({ ...call, state: 'notSent', code: 'HOST_OFFLINE', replyBase64: '' })).toBe(false);
});

it('checks the bytes and caps reclamation at the slowest continuous position on the original round', () => {
  const stream = { origin: segment.origin, stream: segment.stream };
  const bytes = Buffer.from('new');
  expect(checkRemoteSegment(reconnected, stream, segment, bytes)).toBeUndefined();
  expect(checkRemoteSegment(reconnected, stream, segment, Buffer.from('bad'))).toBe('INVALID_ARGUMENT');
  expect(checkRemoteSegment(reconnected, stream, { ...segment, first: 4 }, bytes)).toBe('INVALID_ARGUMENT');
  const state = { ...stream, producedThrough: 3, localThrough: 3, previousHostThrough: 0 };
  expect(remoteReclaimThrough(reconnected, state, archiveAck)).toEqual({ through: 1 });
  expect(remoteReclaimThrough(reconnected, state, { ...archiveAck, contiguousThrough: 3 })).toEqual({ error: 'INVALID_ARGUMENT' });
  expect(remoteReclaimThrough(reconnected, state, { ...archiveAck, gaps: [{ first: 2, last: 4 }] })).toEqual({ error: 'INVALID_ARGUMENT' });
  const complete = { ...archiveAck, contiguousThrough: 3, gaps: [] };
  expect(remoteReclaimThrough(reconnected, { ...state, localThrough: 2 }, complete)).toEqual({ through: 2 });
  expect(remoteReclaimThrough(reconnected, state, complete)).toEqual({ through: 3 });
  expect(remoteReclaimThrough(reconnected, { ...state, previousHostThrough: 3 }, archiveAck)).toEqual({ error: 'WRITE_CONFLICT' });
  expect(remoteReclaimThrough(link, state, complete)).toEqual({ error: 'WRITE_CONFLICT' });
  expect(remoteReclaimThrough(reconnected, state, { ...complete, origin: { ...segment.origin, execution: otherInstance } }))
    .toEqual({ error: 'PEER_IDENTITY_MISMATCH' });
  expect(remoteReclaimThrough(reconnected, state, { ...complete, origin: { ...segment.origin,
    round: { ...segment.origin.round, attemptId: 'next-attempt' } } })).toEqual({ error: 'WRITE_CONFLICT' });
});
