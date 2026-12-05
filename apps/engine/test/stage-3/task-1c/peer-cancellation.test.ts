import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { cancelPeerMailHandler, peerChange } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { CompanyAddress, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, sameCompany, type AuthenticatedMailLink, type CancelPeerMailParams, type PeerIdentity,
  type PeerMailRecord } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/intervention/validate';
import { deviceRoutes, peerId } from '@rawdesk/devices/routes';
import { readCompanyTrust } from '@rawdesk/privacy/device-trust';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { readCompanyView } from '../../../src/runtime/company-views.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';

const source = { deviceId: 'a', instanceId: 'first', companyId: 'A' };
const target = { deviceId: 'b', instanceId: 'second', companyId: 'B' };
const author = { ...source, roleId: 'author' };
const recipient = { ...target, roleId: 'author' };
const link: AuthenticatedMailLink = { source, target, sourceGeneration: 4, connectionGeneration: 1 };
const peer: PeerIdentity = { address: { deviceId: target.deviceId, instanceId: target.instanceId }, mode: 'company',
  companyId: target.companyId, fingerprint: 'a'.repeat(64) };
const trust = { peer, paired: true, connectionGeneration: link.connectionGeneration, decisionId: 'paired' };

function result<T>(receipt: Receipt): T {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result as T;
}

function open(root: string, company: CompanyAddress) {
  const db = openCompanyDatabase({ path: join(root, company.instanceId + '.sqlite'), company, testSkipFullfsync: true });
  const writer = companyTransactions(db, company);
  const caller: AuthenticatedCaller = { source: company, principal: 'role', subjectId: 'author', sourceGeneration: 1 };
  const owner: AuthenticatedCaller = { ...caller, principal: 'owner', subjectId: 'owner' };
  const commit = companyCommit(writer, company, owner);
  const mailbox = companyPeerMail(db, company, writer, commit);
  const workspace = { ownerDeviceId: company.deviceId, rootId: 'office', relativePath: '.' };
  commit('fixture.organization', tx => tx.apply({ rows: [
    peerChange('organization.company', company.companyId, { office: workspace, businessId: 'work' }),
    peerChange('organization.business', 'work', { workspace }),
    peerChange('organization.role', 'author', { displayName: 'Author', businessId: 'work', scope: 'business' }),
    peerChange('organization.role', 'other', { displayName: 'Other', businessId: 'work', scope: 'business' }),
    ...(sameCompany(company, source) ? [peerChange('devices.trust', peerId(target), trust)] : []),
  ] }));
  const send = peerSendHandler({ index: mailbox.index, route(tx, destination) {
    if (sameCompany(destination, target) && readCompanyTrust(tx, destination)?.paired) return link;
  } });
  function cancel(params: CancelPeerMailParams, actor = caller, commandId = 'cancel-new') {
    const wire: WireCommandEnvelope = { protocolMajor: 1, commandId, method: 'devices.cancelMail', target: author, params };
    const group = publicGroups.find(({ operations }) => Object.hasOwn(operations, wire.method))!;
    expect(group.getValidator()(wire)).toBe(true);
    return execute(writer, wire, actor, cancelPeerMailHandler);
  }
  function deliveryStatus(params: Record<string, unknown>, role = author) {
    const request = { protocolMajor: 1, commandId: 'query', method: 'conversation.deliveryStatus', target: role, params };
    const group = publicGroups.find(({ operations }) => Object.hasOwn(operations, request.method))!;
    expect(group.getValidator()(request)).toBe(true);
    db.exec('BEGIN');
    try {
      const view = readCompanyView(db, { company, readRow(ref) {
        const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
        return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
      } }, { request, caller, trustedOwner: false });
      expect(getValidator('#/definitions/DeliveryStatus')(view)).toBe(true);
      return view;
    } finally { db.exec('ROLLBACK'); }
  }
  return { db, mailbox, commit, caller, owner, cancel, deliveryStatus, [Symbol.dispose]: () => db.close(), send() {
    return result<PeerMailRecord>(execute(writer, { method: 'conversation.send', protocolMajor: 1, commandId: 'letter',
      target: company, params: { destination: target, message: { messageId: 'draft', conversationId: 'work', body: '修改稿',
        recipients: [recipient], mentions: [recipient], workspace } } }, caller, send));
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

    expect(() => first.cancel(params, { ...first.caller, subjectId: 'other' }))
      .toThrow(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(() => first.cancel({ ...params, sourceGeneration: 5 }))
      .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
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
    const firstEnvelope = first.mailbox.prepare(link, id)!;
    expect(first.deliveryStatus({ commandId: mail.commandId })).toMatchObject({
      peerDeliveries: [{ sendStatus: 'possiblySent', waitingForPeer: true }],
    });
    const lost = await second.mailbox.receive(link, firstEnvelope);
    const reconnected = { ...link, connectionGeneration: 2 };
    const resend = first.mailbox.prepare(reconnected, id)!;
    expect(await second.mailbox.receive(reconnected, resend)).toEqual({ ...lost, connectionGeneration: 2 });
    expect(first.cancel(params)).toMatchObject({ result: { status: 'needsReconciliation' } });
    expect(first.deliveryStatus({ commandId: mail.commandId })).toMatchObject({
      peerDeliveries: [{ sendStatus: 'needsReconciliation', waitingForPeer: true }],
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

