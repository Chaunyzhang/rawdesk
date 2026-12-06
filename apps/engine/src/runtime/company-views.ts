import type { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import { organizationRevisionReaders, readOrganizationAvatar } from '@rawdesk/command-runtime/organization-commands';
import type { OrganizationRequest } from '@rawdesk/command-runtime/organization-ports';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import type { OperationTypes as Devices } from '@rawdesk/contracts/devices/operations';
import { peerDeliveryStatus } from '../execution/peer-mail-read.js';
import type { CommandEnvelope, CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { InboxItem, ListInboxParams } from '@rawdesk/contracts/owner';
import { localFailure } from '@rawdesk/device-transport/local';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { canReadMailSource as canReadEvidence, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { sameCompany } from '@rawdesk/conversations/members';
import { canReadBlindReply, canReadGroup, isTrustedOwner } from '@rawdesk/conversations/visibility';
import { conversationGroups } from '@rawdesk/search-views/conversation-groups';
import { activitySnapshot, activityUpdates, readRoleActivity, type ActivityRead } from '@rawdesk/search-views/role-activity';
import { remoteActivity } from '../execution/remote-evidence.js';
import { changedRounds, followsRounds, type RoundUpdates } from './round-updates.js';

export function conversationViewer(company: CompanyAddress, caller: AuthenticatedCaller, trustedOwner: boolean) {
  return { author: { ...company, kind: caller.principal, subjectId: caller.subjectId }, trustedOwner };
}

export { canReadEvidence };

export interface PublicRead {
  request: WireCommandEnvelope; caller: AuthenticatedCaller; trustedOwner: boolean; after?: number; afterRoundSequence?: number;
}

function readConversationGroups(db: DatabaseSync, company: CompanyAddress, query: PublicRead) {
  const request = query.request as CollaborationRequest<'conversation.list' | 'conversation.members'>;
  const viewer = conversationViewer(company, query.caller, query.trustedOwner);
  if (!sameCompany(company, request.target) || (viewer.author.kind === 'owner' && !isTrustedOwner(viewer))) {
    throw localFailure('ACCESS_DENIED', request.commandId);
  }
  const activity = openRoleActivityRead(db, { company }, viewer);
  const groups = conversationGroups(db, company, {
    group: membership => canReadGroup(viewer, membership),
    mail: activity.mailIsVisible,
    blindReply: reply => canReadBlindReply(viewer, reply),
  });
  if (request.method === 'conversation.members') {
    const snapshot = groups.members(request.params.conversationId);
    if (!snapshot) throw localFailure('NOT_FOUND', request.commandId);
    return snapshot;
  }
  const list = groups.list(request.params, request.commandId);
  if (!list) throw { error: { ...localFailure('INVALID_ARGUMENT', request.commandId).error, location: 'params.cursor' } };
  return list;
}

export function readCompanyActivity(db: DatabaseSync, company: CompanyAddress, query: PublicRead,
  options: Pick<ActivityRead, 'connectionGeneration' | 'readVersion' | 'readHandoff'>) {
  const { request, caller, trustedOwner, after } = query;
  const { roleId, cursor } = request.params;
  const viewer = conversationViewer(company, caller, trustedOwner);
  const role = typeof roleId === 'string' ? roleId : undefined;
  const snapshot = readRoleActivity(db, viewer, {
    ...options, ...remoteActivity(db, company, viewer),
    scope: { company, ...(role !== undefined && { roleId: role }) }, snapshotId: request.commandId,
    ...(typeof cursor === 'string' && { cursor }), ...(after !== undefined && { afterSequence: after }),
  });
  return request.method === 'activity.query' ? activitySnapshot(snapshot) :
    { position: snapshot.position, events: activityUpdates(snapshot, after ?? 0) };
}

// Called inside one company read transaction so both views refer to the same item version.
export function readCompanyView(db: DatabaseSync, tx: Pick<TransactionReader, 'company' | 'readRow'>, query: PublicRead, live?: RoundUpdates) {
  const { request, caller, after = 0 } = query;
  const { method, params, commandId } = request;
  const { company } = tx;
  const viewer = conversationViewer(company, caller, query.trustedOwner);
  if (method === 'revisions.read')
    return organizationRevisionReaders[method](tx, request as OrganizationRequest<typeof method>, caller);
  if (method === 'revisions.list')
    return organizationRevisionReaders[method](tx, request as OrganizationRequest<typeof method>, caller, watermark(db), 1);
  if (method === 'conversation.list' || method === 'conversation.members')
    return readConversationGroups(db, company, query);
  if (method === 'organization.readAvatar') {
    const ref = readOrganizationAvatar(tx, request as OrganizationRequest<typeof method>, caller);
    const path = db.location();
    if (!path) throw localFailure('HOST_OFFLINE', commandId);
    return roleAvatars(dirname(path)).read(ref);
  }
  if (method === 'conversation.deliveryStatus') {
    const { target, params } = request as unknown as Pick<Devices[typeof method], 'target' | 'params'>;
    const reader = openRoleActivityRead(db, { company, roleId: target.roleId }, viewer);
    const result = peerDeliveryStatus(db, viewer, target, params, reader.mailIsVisible);
    return { ...result, messages: result.messages.filter(entry => reader.mailIsVisible(entry.message.messageId)),
      corrections: result.corrections.filter(entry => reader.mailIsVisible(entry.message.messageId)) };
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
    if (params.includeRoundActivity && followsRounds(db, caller, target, conversationId)) {
      const follow = method === 'conversation.subscribe';
      const drafts = live?.read(db, target, viewer, follow, params.includeTiming === true);
      if (drafts?.speechDraft) page.speechDraft = drafts.speechDraft;
      if (follow) {
        const through = live?.through(target.roleId) ?? page.position.watermark;
        const roundChanges = changedRounds(db, target, query.afterRoundSequence ?? after, through, viewer);
        const commit = drafts?.commit;
        const timing = params.includeTiming === true && {
          ...(commit && roundChanges.some(change => change.commitSequence === commit.commitSequence) && commit),
          ...(drafts?.firstDeltaAtMs !== undefined && { firstDeltaAtMs: drafts.firstDeltaAtMs }),
        };
        return { ...page, ...(roundChanges.length && { roundChanges }), ...(timing && Object.keys(timing).length && { timing }) };
      }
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
