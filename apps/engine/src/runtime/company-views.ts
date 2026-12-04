import type { DatabaseSync } from 'node:sqlite';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import { organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import type { OrganizationRequest } from '@rawdesk/command-runtime/organization-ports';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { CommandEnvelope, CompanyAddress, RecordSourceRef, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ActivityDetail } from '@rawdesk/contracts/original';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { InboxItem, ListInboxParams } from '@rawdesk/contracts/owner';
import { asMember, memberKey, sameCompany } from '@rawdesk/conversations/members';
import { isTrustedOwner } from '@rawdesk/conversations/visibility';
import { localFailure } from '@rawdesk/device-transport/local';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { canReadMailSource, readBlindReply, readGroupDeliveryStatus, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';

export function conversationViewer(company: CompanyAddress, caller: AuthenticatedCaller, trustedOwner: boolean) {
  return { author: { ...company, kind: caller.principal, subjectId: caller.subjectId }, trustedOwner };
}

type Evidence = RecordSourceRef & { body?: string; activity?: ActivityDetail; round?: RoundRef };

// A vendor records the actual tool input separately from the reply's caller-supplied source links.
// Apply the same reply visibility to that input and to the paired tool output.
export function canReadEvidence(db: DatabaseSync, viewer: Parameters<typeof canReadMailSource>[1], source: Evidence) {
  const canSeeReply = (reply: { conversationId?: unknown; replyId?: unknown }) =>
    typeof reply?.conversationId === 'string' && typeof reply.replyId === 'string' &&
    !!readBlindReply(db, viewer, reply.conversationId, reply.replyId);
  function visibleInput(evidence: Evidence) {
    if (!evidence.body) return true;
    let tool = evidence.activity?.toolName;
    const send = (name: unknown) => typeof name === 'string' &&
      (name === 'conversation_send' || name === 'mcp__rawdesk__conversation_send');
    const mailboxResult = evidence.activity?.kind === 'toolResult' &&
      (tool === 'conversation_read' || tool === 'mcp__rawdesk__conversation_read');
    if (!send(tool) && !mailboxResult && !evidence.body.includes('driver.toolRequest')) return true;
    let input;
    try { input = JSON.parse(evidence.body); } catch { return true; }
    if (mailboxResult) {
      for (const block of Array.isArray(input) ? input : [input]) {
        let page = block;
        if (block?.type === 'text') {
          try { page = JSON.parse(block.text); } catch { continue; }
        }
        if (Array.isArray(page?.blindReplies) && !page.blindReplies.every(canSeeReply)) return false;
      }
    }
    if (input?.kind === 'driver.toolRequest') { tool = input.toolName; input = input.input; }
    const params = input?.params;
    if (!send(tool) || params?.kind !== 'blindReply') return true;
    const role = evidence.round?.role;
    if (role && sameCompany(viewer.author, role) &&
        (isTrustedOwner(viewer) || memberKey(viewer.author) === memberKey(asMember(role)))) return true;
    if (typeof params.conversationId !== 'string' || typeof params.replyId !== 'string') return false;
    const reply = readBlindReply(db, viewer, params.conversationId, params.replyId);
    return !!reply && (!role || memberKey(reply.author) === memberKey(asMember(role)));
  }
  if (!canReadMailSource(db, viewer, source)) return false;
  if (source.holder.deviceId === viewer.author.deviceId && source.holder.instanceId === viewer.author.instanceId) {
    const published = db.prepare(`SELECT value_json ->> '$.conversationId' AS conversationId, value_json ->> '$.replyId' AS replyId,
      value_json ->> '$.mail.role.roleId' AS recipient FROM current_rows
      WHERE domain='conversations.revealDelivery' AND value_json ->> '$.mail.messageId'=?`).all(source.sourceId);
    if (published.length && !(viewer.author.kind === 'role' && published.some(row => row.recipient === viewer.author.subjectId)) &&
        !canSeeReply(published[0]!)) return false;
  }
  const stored = db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id=?
    AND value_json ->> '$.holder.deviceId'=? AND value_json ->> '$.holder.instanceId'=?`)
    .get(source.sourceId, source.holder.deviceId, source.holder.instanceId);
  const evidence: Evidence = stored ? JSON.parse(String(stored.value_json)) : source;
  if (!visibleInput(evidence)) return false;
  const id = evidence.activity?.toolCallId, attempt = evidence.round?.attemptId;
  if (!id || !attempt || evidence.activity?.kind === 'toolCall') return true;
  const calls = db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
    AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.activity.toolCallId'=?
    AND value_json ->> '$.activity.kind'='toolCall'`);
  for (const row of calls.iterate(attempt, id)) {
    const call: Evidence = JSON.parse(String(row.value_json));
    if (!canReadMailSource(db, viewer, call) || !visibleInput(call)) return false;
  }
  return true;
}

export interface PublicRead {
  request: WireCommandEnvelope; caller: AuthenticatedCaller; trustedOwner: boolean; after?: number;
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
    const { target, params } = request as WorkRequest<typeof method>;
    return readGroupDeliveryStatus(db, viewer, target, params);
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
