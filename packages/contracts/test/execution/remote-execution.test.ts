import { expect, it } from 'vitest';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { getValidator as harness } from '@rawdesk/contracts/harness/validate';
import { checkRemoteOpenRound, checkRemoteRpcLookup, checkRemoteRpcReply, checkRemoteSegment, checkRemoteSessionRpc, checkTreeOwnership,
  remoteReclaimThrough, type AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import { world, execution, otherInstance, samples } from '../stage-3/task-1b/samples.js';

const { localOpen, remoteOpen, segment, archiveAck } = samples;
const link: AuthenticatedExecutionLink = { world, execution, engineLaunchId: 'engine-5', connectionGeneration: 6,
  commandVersions: { 'execution.openRound': 1, 'execution.rpc': 1, 'execution.rpcLookup': 1, 'execution.segment': 1, 'execution.archiveAck': 1 } };
const reconnected = { ...link, connectionGeneration: 7 };

it('keeps the local open readable and binds the remote open to the issued permit, input, account, tree and connection', () => {
  expect(driver()(localOpen)).toBe(true);
  expect(localOpen.permit.binding.execution).toEqual({ deviceId: 'desk', instanceId: 'studio' });
  expect(driver()(remoteOpen)).toBe(false);
  expect(checkRemoteOpenRound(link, remoteOpen.launch, remoteOpen)).toBeUndefined();
  expect(checkRemoteOpenRound({ ...link, commandVersions: {} }, remoteOpen.launch, remoteOpen)).toBe('PROTOCOL_UNSUPPORTED');
  expect(checkRemoteOpenRound({ ...link, execution: otherInstance }, remoteOpen.launch, remoteOpen)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkRemoteOpenRound({ ...link, world: { ...world, worldId: 'other' } }, remoteOpen.launch, remoteOpen)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkRemoteOpenRound(reconnected, remoteOpen.launch, remoteOpen)).toBe('WRITE_CONFLICT');
  const { launch } = remoteOpen;
  const withLaunch = (overrides: object) => ({ ...remoteOpen, launch: { ...launch, ...overrides } });
  expect(checkRemoteOpenRound(link, undefined, remoteOpen)).toBeUndefined();
  expect(checkRemoteOpenRound(link, undefined, withLaunch({ header: { ...launch.header, protocolMajor: 2 } }))).toBe('PROTOCOL_UNSUPPORTED');
  expect(checkRemoteOpenRound(reconnected, undefined, remoteOpen)).toBe('WRITE_CONFLICT');
  expect(checkRemoteOpenRound({ ...link, execution: otherInstance }, undefined, remoteOpen)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkRemoteOpenRound(link, undefined, withLaunch({ parameterDigest: 'a'.repeat(64) }))).toBe('ACCESS_DENIED');
  const otherScope = { kind: 'occurrence', occurrenceId: 'due-17', scope: { scope: 'node', worldId: 'press', scopeId: 'other' },
    prompt: 'Check the latest delivery' } as const;
  const parameterDigest = '32ab555160f525b8a5222f7221869af073455e801d69f2b8c0719624d89a1af7';
  expect(openRoundDigest({ ...launch, inputs: [otherScope] })).toBe(parameterDigest);
  expect(checkRemoteOpenRound(link, undefined, { ...remoteOpen, inputs: [otherScope],
    launch: { ...launch, parameterDigest } })).toBe('ACCESS_DENIED');
  expect(checkRemoteOpenRound(reconnected, launch, withLaunch({ header: { ...launch.header, connectionGeneration: 7 } }))).toBe('WRITE_CONFLICT');
  expect(checkRemoteOpenRound(link, launch, withLaunch({ tree: { ...launch.tree, launchId: 'another' } }))).toBe('WRITE_CONFLICT');
  expect(checkRemoteOpenRound(link, launch, withLaunch({ permit: { ...launch.permit,
    binding: { ...launch.permit.binding, accountRef: 'other' } } }))).toBe('ACCESS_DENIED');
  expect(checkRemoteOpenRound(link, launch, { ...remoteOpen, inputs: [{ ...remoteOpen.inputs[0], body: 'changed' }] })).toBe('ACCESS_DENIED');
});

it('qualifies local and remote trees and keeps unsent and possibly sent session calls distinct', () => {
  const { origin, header } = segment;
  const ownership = { world, execution, tree: origin.tree, route: 'remote' };
  expect(checkTreeOwnership(world, execution, origin.tree, ownership)).toBeUndefined();
  expect(checkTreeOwnership(world, execution, origin.tree, { ...ownership, route: 'local' })).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkTreeOwnership(world, localOpen.header.sender, localOpen.tree,
    { ...ownership, execution: localOpen.header.sender, route: 'local' })).toBeUndefined();
  const http = 'POST /test-session HTTP/1.1\r\nHost: 127.0.0.1:41000\r\nContent-Type: application/json\r\nContent-Length: 46\r\n\r\n' +
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
  const mcp = { kind: 'execution.rpc', via: 'mcp', header, origin, sequence: 1, originalRequestId: 'launch-3:1',
    bytesBase64: Buffer.from(http).toString('base64'), parameterDigest: '6515ba352ab6723603d9593fb4a6157bb0c95e543d38e15fcba659d42c86e309' } as const;
  expect(checkRemoteSessionRpc(reconnected, origin, mcp)).toBeUndefined();
  expect(checkRemoteSessionRpc(reconnected, origin, { ...mcp, tokenDigest: samples.cliRpc.tokenDigest })).toBe('INVALID_ARGUMENT');
  expect(checkRemoteSessionRpc(reconnected, origin, { ...mcp, sequence: 2 })).toBe('INVALID_ARGUMENT');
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

it('authenticates the presented CLI digest against the current host session for this tree and generation', () => {
  const { cliRpc } = samples;
  const { origin, tokenDigest, ...withoutIdentity } = cliRpc;
  const { round, tree } = origin;
  const session = { tokenDigest: tokenDigest!, role: round.role, execution, occupancyGeneration: round.occupancyGeneration,
    sessionId: round.sessionId, tree, revoked: false, scope: 'node' as const, worldId: 'press', scopeId: 'books' };
  // The issuer may have multiple credentials for the same session.
  const revoked = { ...session, tokenDigest: 'd'.repeat(64), revoked: true };
  const rows = new Map([session, revoked].map(row => [row.tokenDigest, row]));
  const authenticate = (digest: string, peer: typeof execution) => {
    expect(peer).toEqual(execution);
    const row = rows.get(digest);
    if (row && !row.revoked && row.execution.deviceId === peer.deviceId && row.execution.instanceId === peer.instanceId) return row;
  };
  expect(checkRemoteSessionRpc(link, origin, cliRpc, authenticate)).toBeUndefined();
  expect(checkRemoteSessionRpc(link, origin, cliRpc)).toBe('ACCESS_DENIED');
  expect(checkRemoteSessionRpc(link, origin, { ...withoutIdentity, origin }, authenticate)).toBe('INVALID_ARGUMENT');
  expect(checkRemoteSessionRpc(link, origin, { ...cliRpc, tokenDigest: 'malformed' }, authenticate)).toBe('INVALID_ARGUMENT');
  expect(checkRemoteSessionRpc(link, origin, { ...cliRpc, tokenDigest: 'f'.repeat(64) }, authenticate)).toBe('ACCESS_DENIED');
  expect(checkRemoteSessionRpc(link, origin, { ...cliRpc, tokenDigest: revoked.tokenDigest }, authenticate)).toBe('ACCESS_DENIED');
  expect(checkRemoteSessionRpc(link, origin, { ...cliRpc, originalRequestId: 'new' }, authenticate)).toBe('INVALID_ARGUMENT');
  for (const binding of [{ execution: otherInstance }, { sessionId: 'another' }, { role: { ...round.role, roleId: 'other' } },
    { occupancyGeneration: round.occupancyGeneration + 1 }, { tree: { ...tree, launchId: 'another' } }]) {
    expect(checkRemoteSessionRpc(link, origin, cliRpc, () => ({ ...session, ...binding }))).toBe('ACCESS_DENIED');
  }
});

it('looks up a lost reply on the new connection without carrying or replaying the original command', () => {
  const { cliRpc, rpcLookup, missingReply } = samples;
  const { origin } = cliRpc;
  expect(checkRemoteRpcLookup(reconnected, origin, rpcLookup, cliRpc)).toBeUndefined();
  expect(checkRemoteRpcLookup(reconnected, origin, rpcLookup)).toBeUndefined();
  expect(checkRemoteRpcLookup(link, origin, rpcLookup)).toBe('WRITE_CONFLICT');
  expect(checkRemoteRpcLookup({ ...reconnected, commandVersions: { 'execution.rpc': 1 } }, origin, rpcLookup)).toBe('PROTOCOL_UNSUPPORTED');
  expect(checkRemoteRpcLookup(reconnected, origin, { ...rpcLookup, parameterDigest: 'f'.repeat(64) }, cliRpc)).toBe('WRITE_CONFLICT');
  expect(checkRemoteRpcLookup(reconnected, origin, { ...rpcLookup, origin: { ...origin, execution: otherInstance } })).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkRemoteSessionRpc(reconnected, origin, rpcLookup)).toBe('INVALID_ARGUMENT');
  for (const payload of [{ command: cliRpc.command }, { bytesBase64: 'e30=' }]) {
    expect(checkRemoteRpcLookup(reconnected, origin, { ...rpcLookup, ...payload })).toBe('INVALID_ARGUMENT');
  }
  const { code, ...receipt } = missingReply.outcome;
  expect(code).toBe('NOT_FOUND');
  const found = { ...missingReply, outcome: { ...receipt, state: 'replied', replyBase64: 'e30=' } };
  expect(checkRemoteRpcReply(reconnected, rpcLookup, found)).toBeUndefined();
  expect(checkRemoteRpcReply(reconnected, rpcLookup, missingReply)).toBeUndefined();
  expect(checkRemoteRpcReply(reconnected, rpcLookup, { ...found, header: { ...found.header, requestId: cliRpc.header.requestId } })).toBe('WRITE_CONFLICT');
  expect(checkRemoteRpcReply(reconnected, rpcLookup, { ...found, outcome: { ...found.outcome, parameterDigest: 'f'.repeat(64) } })).toBe('WRITE_CONFLICT');
  expect(checkRemoteRpcReply(reconnected, rpcLookup, { ...missingReply, outcome: { ...receipt, code: 'EFFECT_UNKNOWN' } })).toBe('INVALID_ARGUMENT');
  expect(checkRemoteRpcReply(link, cliRpc, { ...missingReply, header: { ...missingReply.header,
    requestId: cliRpc.header.requestId, connectionGeneration: link.connectionGeneration } })).toBe('INVALID_ARGUMENT');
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
  const five = { ...state, producedThrough: 5 };
  const gap2 = { first: 2, last: 2 }, gap3 = { first: 3, last: 3 }, gap5 = { first: 5, last: 5 };
  expect(remoteReclaimThrough(reconnected, five, { ...archiveAck, gaps: [gap2, gap5] })).toEqual({ through: 1 });
  for (const gaps of [[gap2, gap3], [{ first: 2, last: 3 }, gap3], [gap2, gap5, gap3]]) {
    expect(remoteReclaimThrough(reconnected, five, { ...archiveAck, gaps })).toEqual({ error: 'INVALID_ARGUMENT' });
  }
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
