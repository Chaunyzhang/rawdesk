import type { DatabaseSync } from 'node:sqlite';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import { organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import type { OrganizationRequest } from '@rawdesk/command-runtime/organization-ports';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { PeerSendEvidence } from '@rawdesk/command-runtime/peer-outbox';
import type { CommandEnvelope, CompanyAddress, Message, RequestEnvelope, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, sameCompany, type DeviceObservation, type OperationTypes, type PeerMailRecord } from '@rawdesk/contracts/devices';
import type { PeerDeliveryEvidence, PeerWaitingReason } from '@rawdesk/contracts/intervention';
import type { InboxItem, ListInboxParams } from '@rawdesk/contracts/owner';
import { peerId } from '@rawdesk/devices/routes';
import { localFailure } from '@rawdesk/device-transport/local';
import { readCompanyTrust } from '@rawdesk/privacy/device-trust';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { canReadMailSource as canReadEvidence, readGroupDeliveryStatus, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';

export function conversationViewer(company: CompanyAddress, caller: AuthenticatedCaller, trustedOwner: boolean) {
  return { author: { ...company, kind: caller.principal, subjectId: caller.subjectId }, trustedOwner };
}

export { canReadEvidence };

export interface PublicRead {
  request: WireCommandEnvelope; caller: AuthenticatedCaller; trustedOwner: boolean; after?: number;
}

function sendWaitingReason(tx: Pick<TransactionReader, 'company' | 'readRow'>, mail: PeerMailRecord,
  status: PeerSendEvidence['status']): PeerWaitingReason | undefined {
  const trust = readCompanyTrust(tx, mail.target);
  if (!trust) return 'connectionNotObserved';
  if (!trust.paired || trust.peer.mode !== 'company' || checkPeerIdentity(trust.peer, trust.peer, mail.target)) return 'trustRevoked';
  const observed = tx.readRow({ domain: 'devices.observation', id: peerId(mail.target) })?.value as DeviceObservation | undefined;
  if (!observed || observed.trustVersion !== trust.version || observed.connectionGeneration !== trust.connectionGeneration ||
      checkPeerIdentity(trust.peer, observed.peer, mail.target))
    return 'connectionNotObserved';
  if (observed.reason === 'PROTOCOL_UNSUPPORTED') return 'protocolUnsupported';
  if (observed.state === 'offline') return 'peerOffline';
  if (observed.state === 'unknown') return 'connectionNotObserved';
  if (status !== 'queued') return 'receiptPending';
}

// Called inside one company read transaction so both views refer to the same item version.
export function readCompanyView(db: DatabaseSync, tx: Pick<TransactionReader, 'company' | 'readRow'>, query: PublicRead) {
  const { request, caller, after = 0 } = query;
  const { method, params, commandId } = request;
  const { company } = tx;
  const viewer = conversationViewer(company, caller, query.trustedOwner);
  if (method === 'revisions.read')
    return organizationRevisionReaders[method](tx, request as OrganizationRequest<typeof method>, caller);
  if (method === 'revisions.list')
    return organizationRevisionReaders[method](tx, request as OrganizationRequest<typeof method>, caller, watermark(db), 1);
  if (method === 'conversation.deliveryStatus') {
    const { target, params } = request as RequestEnvelope<typeof method,
      OperationTypes[typeof method]['target'], OperationTypes[typeof method]['params']>;
    const result = readGroupDeliveryStatus(db, viewer, target, params);
    const reader = openRoleActivityRead(db, { company, roleId: target.roleId }, viewer);
    const peerDeliveries: PeerDeliveryEvidence[] = [];
    const lookup = 'conversationId' in params ? params.conversationId : params.commandId;
    if (lookup !== undefined && sameCompany(company, target) && (!('source' in params) || sameCompany(company, params.source))) {
      const filter = params.commandId !== undefined ? 'o.command_id' : "m.value_json ->> '$.conversationId'";
      const rows = db.prepare(`SELECT p.id, p.value_json AS mail, m.value_json AS message
        FROM current_rows p JOIN outbox o ON o.action_id=p.id AND o.kind='devices.peerMail'
        JOIN current_rows m ON m.domain='conversations.message' AND m.id=o.payload_json ->> '$.content.message.messageId'
        WHERE p.domain='devices.peerOutbox' AND ${filter}=? ORDER BY o.commit_sequence,p.id`);
      for (const row of rows.iterate(lookup)) {
        const mail = JSON.parse(String(row.mail)) as PeerMailRecord;
        if ('source' in params && params.sourceGeneration !== mail.sourceGeneration) continue;
        const message = JSON.parse(String(row.message)) as Message<'wire'>;
        const authored = message.sender.kind === 'role' && message.sender.subjectId === target.roleId;
        const addressed = message.recipients.some(role => sameCompany(role, target) && role.roleId === target.roleId);
        const ownerSent = caller.principal === 'owner' && message.sender.kind === 'owner' &&
          !message.recipients.some(role => sameCompany(role, target));
        if (!(authored || addressed || ownerSent) || !reader.mailIsVisible(message.messageId)) continue;
        const state = tx.readRow({ domain: 'devices.peerSendState', id: String(row.id) })?.value as PeerSendEvidence | undefined;
        if (!state) continue;
        const { status: sendStatus, roles, attachments } = state;
        const waitingForPeer = sendStatus !== 'cancelled' && sendStatus !== 'confirmed';
        const waitingReason = waitingForPeer ? sendWaitingReason(tx, mail, sendStatus) : undefined;
        peerDeliveries.push({ mail, sendStatus, waitingForPeer, ...(waitingReason && { waitingReason }),
          ...(roles && { roles }), ...(attachments && { attachments }) });
      }
    }
    return { ...result, ...('source' in params ? { messages: [], corrections: [] } : {
      messages: result.messages.filter(entry => reader.mailIsVisible(entry.message.messageId)),
      corrections: result.corrections.filter(entry => reader.mailIsVisible(entry.message.messageId)),
    }), ...(peerDeliveries.length && { peerDeliveries }) };
  }
  const canRead: Parameters<typeof inboxViews>[3] = (reader, source) => canReadEvidence(db, reader, source);
  const itemRows = (since: number, id?: string) => db.prepare(
    "SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence>? " +
    (id === undefined ? '' : 'AND id=? ') + 'ORDER BY commit_sequence,id'
  ).all(since, ...(id === undefined ? [] : [id])).map(row => JSON.parse(String(row.value_json)) as InboxItem<'wire'>);
  if (method === 'notifications.status') return inboxViews(tx, [], viewer, canRead).notificationStatus();
  if (method === 'conversation.read' || method === 'conversation.subscribe') {
    const { target } = request as CommandEnvelope<'conversation.read'>;
    if (params.cursor !== undefined) throw localFailure('INVALID_ARGUMENT', commandId);
    const conversationId = params.conversationId as string | undefined;
    const page = readGroupMailbox(db, viewer, { role: target, ...(conversationId !== undefined && { conversationId }), afterSequence: after });
    const reader = openRoleActivityRead(db, { company, roleId: target.roleId }, viewer);
    page.messages = page.messages.flatMap(mail => {
      const source = reader.messageLink(mail);
      if (!source) return [];
      const { recordId: _stored, ...fields } = mail;
      return [{ ...fields, ...(source.recordId && { recordId: source.recordId }) }];
    });
    page.deliveries = page.deliveries.filter(delivery => reader.mailIsVisible(delivery.messageId));
    page.position.filter = params;
    if (conversationId !== undefined) {
      const items = inboxViews(tx, itemRows(after), viewer, canRead).inConversation(conversationId);
      if (items.length) page.itemIds = items.map(item => item.itemId);
    }
    return page;
  }
  if (params.companyId !== undefined && params.companyId !== company.companyId) throw localFailure('INVALID_ARGUMENT', commandId);
  const items = inboxViews(tx, itemRows(0, method === 'inbox.read' ? String(params.itemId) : undefined), viewer, canRead);
  if (method === 'inbox.list') return { items: items.list(params as ListInboxParams), position: {
    target: company, filter: params, watermark: watermark(db), connectionGeneration: 1, complete: true, snapshotId: commandId,
  } };
  if (method === 'inbox.read') {
    const item = items.read(String(params.itemId));
    if (!item) throw localFailure('ACCESS_DENIED', commandId);
    return item;
  }
  throw localFailure('INVALID_ARGUMENT', commandId);
}
