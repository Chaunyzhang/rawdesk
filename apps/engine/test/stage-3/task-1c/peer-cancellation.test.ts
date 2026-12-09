import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { assignmentHandlers, peerSendHandler, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { cancelPeerMailHandler, peerChange } from '@rawdesk/command-runtime/peer-outbox';
import { sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { RemoteAssignmentRef } from '@rawdesk/contracts/work';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { WorldAddress, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, peerOutboxKey, sameWorld, type AuthenticatedMailLink, type CancelPeerMailParams, type PeerIdentity,
  type PeerMailRecord } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/intervention/validate';
import { deviceRoutes, peerId } from '@rawdesk/devices/routes';
import { readWorldTrust } from '@rawdesk/privacy/device-trust';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { createSessionTools, createSessionServer } from '../../../src/mcp/server.js';
import { createSessionIdentity } from '../../../src/mcp/identity.js';
import { mailHandlers } from '../../../src/server.js';
import { interventionMailHandler } from '../../../src/execution/intervene.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';

const source = { deviceId: 'a', instanceId: 'first', worldId: 'A' };
const target = { deviceId: 'b', instanceId: 'second', worldId: 'B' };
const author = { ...source, roleId: 'author' };
const recipient = { ...target, roleId: 'author' };
const link: AuthenticatedMailLink = { source, target, sourceGeneration: 4, connectionGeneration: 1 };
const peer: PeerIdentity = { address: { deviceId: target.deviceId, instanceId: target.instanceId }, mode: 'world',
  worldId: target.worldId, fingerprint: 'a'.repeat(64) };
const trust = { peer, paired: true, connectionGeneration: link.connectionGeneration, decisionId: 'paired' };

function result<T>(receipt: Receipt): T {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result as T;
}

function open(root: string, world: WorldAddress) {
  const instanceRoot = join(root, world.instanceId);
  mkdirSync(instanceRoot);
  const db = openWorldDatabase({ path: join(instanceRoot, 'world.sqlite'), world, testSkipFullfsync: true });
  const writer = worldTransactions(db, world);
  const caller: AuthenticatedCaller = { source: world, principal: 'role', subjectId: 'author', sourceGeneration: 1 };
  const owner: AuthenticatedCaller = { ...caller, principal: 'owner', subjectId: 'owner' };
  const commit = worldCommit(writer, world, owner);
  const mailbox = worldPeerMail(db, world, writer, commit);
  const workspace = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
  commit('fixture.organization', tx => tx.apply({ rows: [
    peerChange('organization.world', world.worldId, { office: workspace }),
    peerChange('organization.node', 'work', {
      workspace,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'work' } } },
    }),
    peerChange('organization.role', 'author', { displayName: 'Author', scope: 'node', worldId: world.worldId, scopeId: 'work' }),
    peerChange('organization.role', 'other', { displayName: 'Other', scope: 'node', worldId: world.worldId, scopeId: 'work' }),
    peerChange('occupancy.current', 'author', { occupancyGeneration: 1, sessionId: 'active' }),
    ...(sameWorld(world, source) ? [peerChange('devices.trust', peerId(target), trust)] : [
      peerChange('devices.trust', peerId(source), { ...trust, peer: { ...peer, worldId: source.worldId,
        address: { deviceId: source.deviceId, instanceId: source.instanceId }, fingerprint: 'b'.repeat(64) } }),
    ]),
  ] }));
  const peerMail: PeerMailServices = { index: mailbox.index, route(tx, destination) {
    const record = readWorldTrust(tx, destination);
    if (record?.paired && record.peer.mode === 'world' && !checkPeerIdentity(record.peer, record.peer, destination))
      return { source: world, target: destination, sourceGeneration: link.sourceGeneration };
  } };
  const send = peerSendHandler(peerMail);
  function cancel(params: CancelPeerMailParams, actor = caller, role = author) {
    const wire: WireCommandEnvelope = { protocolMajor: 1, commandId: 'cancel-new', method: 'devices.cancelMail', target: role, params };
    const group = publicGroups.find(({ operations }) => Object.hasOwn(operations, wire.method))!;
    expect(group.getValidator()(wire)).toBe(true);
    return execute(writer, wire, actor, cancelPeerMailHandler);
  }
  function deliveryStatus(params: Record<string, unknown>, role = { ...world, roleId: 'author' }, viewer = caller) {
    const request = { protocolMajor: 1, commandId: 'query', method: 'conversation.deliveryStatus', target: role, params };
    const group = publicGroups.find(({ operations }) => Object.hasOwn(operations, request.method))!;
    expect(group.getValidator()(request)).toBe(true);
    db.exec('BEGIN');
    try {
      const view = readWorldView(db, { world, readRow(ref) {
        const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
        return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
      } }, { request, caller: viewer, trustedOwner: false });
      expect(getValidator('#/definitions/DeliveryStatus')(view)).toBe(true);
      return view;
    } finally { db.exec('ROLLBACK'); }
  }
  return { db, writer, mailbox, workspace, peerMail, commit, caller, owner, cancel, deliveryStatus, [Symbol.dispose]: () => db.close(), send(actor = caller) {
    return result<PeerMailRecord>(execute(writer, { method: 'conversation.send', protocolMajor: 1, commandId: 'letter',
      target: world, params: { destination: target, message: { messageId: 'draft', conversationId: 'work', body: '修改稿',
        recipients: [recipient], mentions: [recipient], workspace } } }, actor, send));
  } };
}

it('shows observed wait reasons and cancels a queued letter before any transport can prepare it', () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-1c-'));
  try {
    using first = open(root, source);
    const mail = first.send();
    const params = { source, target, commandId: mail.commandId, sourceGeneration: mail.sourceGeneration };
    const lookup = { source, commandId: mail.commandId, sourceGeneration: mail.sourceGeneration };
    expect(first.deliveryStatus(lookup)).toMatchObject({ peerDeliveries: [{ mail, sendStatus: 'queued',
      waitingForPeer: true, waitingReason: 'connectionNotObserved' }] });
    expect(first.deliveryStatus({ ...lookup, sourceGeneration: 9 })).not.toHaveProperty('peerDeliveries');
    expect(first.deliveryStatus(lookup, { ...author, roleId: 'other' })).not.toHaveProperty('peerDeliveries');

    const id = peerId(target);
    const observed = deviceRoutes(() => 10);
    first.commit('fixture.observeOffline', tx => tx.apply({ rows: [
      peerChange('devices.observation', id, observed.observed(peer, 1, 1, 'offline')!),
    ] }));
    expect(first.deliveryStatus({ conversationId: 'work' })).toMatchObject({ peerDeliveries: [{ waitingReason: 'peerOffline' }] });
    first.commit('fixture.observeProtocol', tx => tx.apply({ rows: [
      peerChange('devices.observation', id, observed.observed(peer, 1, 1, 'unknown', { reason: 'PROTOCOL_UNSUPPORTED' })!, 1),
    ] }));
    expect(first.deliveryStatus(lookup)).toMatchObject({ peerDeliveries: [{ waitingReason: 'protocolUnsupported' }] });
    first.commit('fixture.revoke', tx => tx.apply({ rows: [peerChange('devices.trust', id, { ...trust, paired: false }, 1)] }));
    expect(first.deliveryStatus(lookup)).toMatchObject({ peerDeliveries: [{ waitingReason: 'trustRevoked' }] });

    expect(first.cancel(params, { ...first.caller, subjectId: 'other' })).toEqual({
      status: 'failed', commandId: 'cancel-new', error: { code: 'ACCESS_DENIED', location: 'target.roleId', retry: 'none', correlationId: 'cancel-new' },
    });
    expect(first.cancel(params, first.owner, { ...author, roleId: 'missing' })).toEqual({
      status: 'failed', commandId: 'cancel-new', error: { code: 'INVALID_ARGUMENT', location: 'target.roleId', retry: 'correctInput', correlationId: 'cancel-new' },
    });
    expect(first.cancel({ ...params, sourceGeneration: 5 })).toEqual({
      status: 'failed', commandId: 'cancel-new', error: { code: 'INVALID_ARGUMENT', location: 'peer.outbox', retry: 'correctInput', correlationId: 'cancel-new' },
    });
    expect(first.cancel({ ...params, source: target })).toEqual({
      status: 'failed', commandId: 'cancel-new', error: { code: 'PEER_IDENTITY_MISMATCH', location: 'params.source', retry: 'none', correlationId: 'cancel-new' },
    });
    const receipt = first.cancel(params, first.owner);
    expect(receipt).toMatchObject({ status: 'applied', result: { status: 'cancelled' } });
    expect(first.cancel(params, first.owner)).toEqual(receipt);
    expect(first.mailbox.prepare(link, peerOutboxKey(mail))).toBeUndefined();
    const view = first.deliveryStatus(lookup);
    expect(view).toMatchObject({ peerDeliveries: [{ mail, sendStatus: 'cancelled', waitingForPeer: false }] });
    expect(view).not.toHaveProperty('peerDeliveries.0.waitingReason');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('confirms a possibly sent cancellation only through the original receipt after reconnect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-1c-'));
  try {
    using first = open(root, source);
    using second = open(root, target);
    const mail = first.send();
    const id = peerOutboxKey(mail);
    const params = { source, target, commandId: mail.commandId, sourceGeneration: mail.sourceGeneration };
    first.commit('fixture.observeOnline', tx => tx.apply({ rows: [
      peerChange('devices.observation', peerId(target), deviceRoutes().observed(peer, 1, 1, 'online')!),
    ] }));
    const firstEnvelope = first.mailbox.prepare(link, id)!;
    expect(first.deliveryStatus({ commandId: mail.commandId })).toMatchObject({
      peerDeliveries: [{ sendStatus: 'possiblySent', waitingForPeer: true, waitingReason: 'receiptPending' }],
    });
    const lost = await second.mailbox.receive(link, firstEnvelope);
    const reconnected = { ...link, connectionGeneration: 2 };
    const resend = first.mailbox.prepare(reconnected, id)!;
    expect(await second.mailbox.receive(reconnected, resend)).toEqual({ ...lost, connectionGeneration: 2 });
    expect(first.cancel(params)).toMatchObject({ result: { status: 'needsReconciliation' } });
    expect(first.deliveryStatus({ commandId: mail.commandId })).toMatchObject({
      peerDeliveries: [{ sendStatus: 'needsReconciliation', waitingForPeer: true, waitingReason: 'receiptPending' }],
    });
    expect(first.mailbox.prepare(reconnected, id)).toBeUndefined();
    const original = second.mailbox.lookup(reconnected, mail)!;
    expect(original).toEqual({ ...lost, connectionGeneration: 2 });
    await first.mailbox.acknowledge(reconnected, original);
    await first.mailbox.acknowledge(reconnected, original);
    expect(second.db.prepare("SELECT count(*) AS total FROM current_rows WHERE domain='conversations.message'").get()?.total).toBe(1);
    expect(first.deliveryStatus({ commandId: mail.commandId })).toMatchObject({
      peerDeliveries: [{ mail: original.mail, sendStatus: 'confirmed', waitingForPeer: false }],
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.each([
  { ...peer, worldId: 'another-world' },
  { address: peer.address, fingerprint: peer.fingerprint, mode: 'executor' as const, allowedWorlds: [source] },
])('reports revoked trust for the original world after re-pairing as $mode', replacement => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-1c-'));
  try {
    using first = open(root, source);
    const mail = first.send();
    first.commit('fixture.replaceTrust', tx => tx.apply({ rows: [
      peerChange('devices.trust', peerId(target), { ...trust, peer: replacement, connectionGeneration: 2 }, 1),
    ] }));
    expect(first.deliveryStatus({ commandId: mail.commandId })).toMatchObject({
      peerDeliveries: [{ sendStatus: 'queued', waitingReason: 'trustRevoked' }],
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('returns the cancellation failure receipt through an authenticated MCP tools/call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-1c-'));
  try {
    using first = open(root, source);
    const host = { deviceId: source.deviceId, instanceId: source.instanceId };
    const session = { scope: 'node' as const, worldId: source.worldId, scopeId: 'work', execution: host, role: author, occupancyGeneration: 1,
      sessionId: 'active', tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 },
      tokenDigest: sessionDigest('fixture'), revoked: false };
    const identity = createSessionIdentity(digest => digest === session.tokenDigest ? session : undefined, () => []);
    const tools = createSessionTools(publicGroups, new Map([['devices.cancelMail', async (wire, caller) =>
      execute(first.writer, wire, caller, cancelPeerMailHandler)]]));
    const server = createSessionServer(tools, identity, { peer: host, local: host, engineLaunchId: 'engine', connectionGeneration: 1 });
    const args = { target: { ...author, roleId: 'other' }, params: { source, target, commandId: 'letter', sourceGeneration: 4 } };
    const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'devices_cancel_mail', arguments: args } });
    const bytes = Buffer.from('POST /fixture HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(request) + '\r\n\r\n' + request);
    const response = await server.forward({ kind: 'tree.mcpRequest', tree: session.tree, commandId: 'mcp-cancel', sequence: 1,
      header: { sender: host, receiver: host, requestId: 'rpc', protocolMajor: 1, engineLaunchId: 'engine', connectionGeneration: 1 },
      bytesBase64: bytes.toString('base64') }, session);
    const rpc = JSON.parse(Buffer.from(response.bytesBase64, 'base64').toString().split('\r\n\r\n')[1]!);
    expect(rpc).toMatchObject({ id: 1, result: { isError: true } });
    expect(JSON.parse(rpc.result.content[0].text)).toEqual({ status: 'failed', commandId: 'mcp-cancel',
      error: { code: 'ACCESS_DENIED', location: 'target.roleId', correlationId: 'mcp-cancel', retry: 'none' } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('shows an offline return in the local conversation and in the role represented by the owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-1c-'));
  try {
    using first = open(root, source);
    using second = open(root, target);
    const handlers = (peerMail: PeerMailServices) => assignmentHandlers({ peerMail, artifacts: { registered: () => undefined },
      settingsFor: () => { throw Error('unexpected placement'); }, sessions: { revoke: () => { throw Error('unexpected revoke'); } } });
    const sent = execute(first.writer, { method: 'assignments.dispatch', protocolMajor: 1, commandId: 'assign', target: author,
      params: { dispatch: { conversationId: 'project', messageId: 'brief', body: '修改', offeredTo: recipient, workspace: first.workspace } },
    }, first.caller, handlers(first.peerMail)['assignments.dispatch']);
    const { remoteOriginal: original } = result<{ remoteOriginal: RemoteAssignmentRef }>(sent);
    const key = peerOutboxKey({ ...link, commandId: 'assign' });
    const ack = await second.mailbox.receive(link, first.mailbox.prepare(link, key)!);
    await first.mailbox.acknowledge(link, ack);
    second.commit('fixture.disconnected', tx => tx.apply({ rows: [peerChange('devices.observation', peerId(source),
      deviceRoutes().observed(readWorldTrust(tx, source)!.peer, 1, 1, 'offline')!)] }));
    const filed = execute(second.writer, { method: 'assignments.deliver', protocolMajor: 1, commandId: 'return', target: recipient,
      params: { original, delivery: { assignmentId: original.assignmentId, messageId: 'done', body: '改好了', artifacts: [] } },
    }, second.owner, handlers(second.peerMail)['assignments.deliver']);
    const mail = result<PeerMailRecord>(filed);
    const sameName = { conversationId: 'project' };
    const local = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), target)('conversation.send'));
    result(execute(second.writer, { method: 'conversation.send', protocolMajor: 1, commandId: 'local', target,
      params: { ...sameName, messageId: 'local-draft', body: '本地稿', recipients: [recipient], workspace: second.workspace } }, second.owner, local));
    const localView = second.deliveryStatus(sameName, recipient, second.owner);
    expect(localView).toMatchObject({ messages: [{ message: { messageId: 'local-draft' } }] });
    expect(localView).not.toHaveProperty('peerDeliveries');
    const conversationId = JSON.stringify([source.deviceId, source.instanceId, source.worldId, 'project']);
    const conversation = second.deliveryStatus({ conversationId }, recipient, second.owner);
    expect(conversation).toMatchObject({ peerDeliveries: [
      { mail: ack.mail, confirmedThrough: 1, gaps: [], roles: [{ recipient }] },
      { mail, confirmedThrough: 0, gaps: [], sendStatus: 'queued', waitingForPeer: true, waitingReason: 'peerOffline' },
    ] });
    expect(conversation).not.toHaveProperty('peerDeliveries.0.sendStatus');
    expect(conversation).not.toHaveProperty('peerDeliveries.0.waitingReason');
    expect(conversation).not.toHaveProperty('peerDeliveries.0.waitingForPeer');
    expect(second.deliveryStatus({ commandId: 'return' }, { ...recipient, roleId: 'other' }, second.owner))
      .not.toHaveProperty('peerDeliveries');
    const direct = first.send(first.owner);
    expect(first.deliveryStatus({ commandId: direct.commandId }, { ...author, roleId: 'other' }, first.owner))
      .toMatchObject({ peerDeliveries: [{ mail: direct }] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
