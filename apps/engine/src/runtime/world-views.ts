import type { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import { organizationRevisionReaders, readOrganizationAvatar } from '@rawdesk/command-runtime/organization-commands';
import type { OrganizationRequest } from '@rawdesk/command-runtime/organization-ports';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import { workScope } from '@rawdesk/command-runtime/assignment-commands';
import type { CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import type { OperationTypes as Devices } from '@rawdesk/contracts/devices/operations';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { Assignment } from '@rawdesk/contracts/work';
import { peerDeliveryStatus } from '../execution/peer-mail-read.js';
import { checkRoleReadiness, toReadinessIssue, type RoleReadinessIssue } from '../execution/role-readiness.js';
import { mailScope } from '../execution/wake.js';
import type {
  CommandEnvelope, ExclusivePosition, Message, SubscribeConversationParams, WorldAddress, WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { localFailure } from '@rawdesk/device-transport/local';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { canReadMailSource as canReadEvidence } from '@rawdesk/sqlite-store/source-visibility';
import { readGroupMailbox, subscribeGroupMailbox, validateChatExclusivePosition } from '@rawdesk/sqlite-store/group-read';
import { sameWorld } from '@rawdesk/conversations/members';
import { canReadBlindReply, canReadGroup, isTrustedOwner } from '@rawdesk/conversations/visibility';
import { conversationGroups } from '@rawdesk/search-views/conversation-groups';
import { inboxPage } from '@rawdesk/search-views/inbox-page';
import { iterateChangedRounds, followsRounds, readRoundStates, type RoundUpdates } from './round-updates.js';

export function conversationViewer(world: WorldAddress, caller: AuthenticatedCaller, trustedOwner: boolean) {
  return { author: { ...world, kind: caller.principal, subjectId: caller.subjectId }, trustedOwner };
}

export { canReadEvidence };

export interface PublicRead {
  request: WireCommandEnvelope; caller: AuthenticatedCaller; trustedOwner: boolean; after?: number;
}

function readConversationGroups(db: DatabaseSync, world: WorldAddress, query: PublicRead) {
  const request = query.request as CollaborationRequest<'conversation.list' | 'conversation.members'>;
  const viewer = conversationViewer(world, query.caller, query.trustedOwner);
  if (!sameWorld(world, request.target) || (viewer.author.kind === 'owner' && !isTrustedOwner(viewer))) {
    throw localFailure('ACCESS_DENIED', request.commandId);
  }
  const activity = openRoleActivityRead(db, { world }, viewer);
  const groups = conversationGroups(db, world, {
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

export { readWorldActivity } from './activity-page.js';

function enrichQueuedDeliveryReadiness(
  tx: Pick<TransactionReader, 'world' | 'readRow'>,
  world: WorldAddress,
  messages: DeliveryStatus['messages'],
  instanceRoot: string,
): DeliveryStatus['messages'] {
  if (!messages.some(entry => entry.state === 'queued')) return messages;
  const txReader: TransactionReader = { ...tx, commitSequence: 0, findReceipt: () => undefined };
  const instance = { deviceId: world.deviceId, instanceId: world.instanceId };
  const nowMs = Date.now();
  const cache = new Map<string, RoleReadinessIssue | undefined>();
  return messages.map(entry => {
    if (entry.state !== 'queued') return entry;
    const recipient = entry.message.role;
    const mail = tx.readRow({ domain: 'conversations.message', id: entry.message.messageId })?.value as Message | undefined;
    const assignment = mail?.causeKind === 'assignment' && typeof mail.causeId === 'string'
      ? tx.readRow({ domain: 'assignments.assignment', id: mail.causeId })?.value as Assignment | undefined
      : undefined;
    const scope = mail ? mailScope(txReader, recipient, mail, assignment) : workScope(txReader, {}, recipient);
    const key = JSON.stringify([recipient.roleId, recipient.worldId, recipient.deviceId, recipient.instanceId,
      scope.scope, scope.scope === 'node' ? scope.scopeId : null]);
    let issue: RoleReadinessIssue | undefined;
    if (cache.has(key)) {
      issue = cache.get(key);
    } else {
      issue = toReadinessIssue(checkRoleReadiness(tx, recipient, scope, {
        instance,
        instanceRoot,
        freshConfig: true,
        nowMs,
      }));
      cache.set(key, issue);
    }
    return issue ? { ...entry, ...issue } : entry;
  });
}

// Called inside one world read transaction so both views refer to the same item version.
export function readWorldView(db: DatabaseSync, tx: Pick<TransactionReader, 'world' | 'readRow'>, query: PublicRead, live?: RoundUpdates, instanceRoot?: string) {
  const { request, caller, after = 0 } = query;
  const { method, params, commandId } = request;
  const { world } = tx;
  const viewer = conversationViewer(world, caller, query.trustedOwner);
  if (method === 'revisions.read')
    return organizationRevisionReaders[method](tx, request as OrganizationRequest<typeof method>, caller);
  if (method === 'revisions.list')
    return organizationRevisionReaders[method](tx, request as OrganizationRequest<typeof method>, caller, watermark(db), 1);
  if (method === 'conversation.list' || method === 'conversation.members')
    return readConversationGroups(db, world, query);
  if (method === 'organization.readAvatar') {
    const ref = readOrganizationAvatar(tx, request as OrganizationRequest<typeof method>, caller);
    const path = db.location();
    if (!path) throw localFailure('HOST_OFFLINE', commandId);
    return roleAvatars(dirname(path)).read(ref);
  }
  if (method === 'conversation.deliveryStatus') {
    const { target, params } = request as unknown as Pick<Devices[typeof method], 'target' | 'params'>;
    const reader = openRoleActivityRead(db, { world, roleId: target.roleId }, viewer);
    const result = peerDeliveryStatus(db, viewer, target, params, reader.mailIsVisible);
    const visibleMessages = result.messages.filter(entry => reader.mailIsVisible(entry.message.messageId));
    return { ...result,
      messages: instanceRoot === undefined ? visibleMessages : enrichQueuedDeliveryReadiness(tx, world, visibleMessages, instanceRoot),
      processed: result.processed.filter(entry => reader.mailIsVisible(entry.messageId)),
      corrections: result.corrections.filter(entry => reader.mailIsVisible(entry.message.messageId)) };
  }
  const canRead: Parameters<typeof inboxViews>[3] = (reader, source) => canReadEvidence(db, reader, source);
  const itemRows = (since: number, id?: string) => db.prepare(
    "SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence>? " +
    (id === undefined ? '' : 'AND id=? ') + 'ORDER BY commit_sequence,id'
  ).all(since, ...(id === undefined ? [] : [id])).map(row => JSON.parse(String(row.value_json)) as InboxItem);
  if (method === 'notifications.status') return inboxViews(tx, [], viewer, canRead).notificationStatus();
  if (method === 'conversation.read') {
    const { target } = request as CommandEnvelope<'conversation.read'>;
    const conversationId = params.conversationId as string | undefined;
    const cursor = params.cursor as string | undefined;
    const includeRoundActivity = params.includeRoundActivity === true ? true : params.includeRoundActivity === false ? false : undefined;
    const snapshot = readGroupMailbox(db, viewer, {
      role: target,
      snapshotId: commandId,
      filter: params,
      ...(conversationId !== undefined && { conversationId }),
      ...(cursor !== undefined && { cursor }),
      ...(includeRoundActivity !== undefined && { includeRoundActivity }),
    });
    if (cursor === undefined && includeRoundActivity && followsRounds(db, caller, target, conversationId)) {
      const drafts = live?.read(db, target, viewer, false, false);
      const roundChanges = readRoundStates(db, target, snapshot.position.watermark, viewer);
      return {
        ...snapshot,
        ...(drafts?.speechDraft && { speechDraft: drafts.speechDraft }),
        ...(roundChanges.length > 0 && { roundChanges }),
      };
    }
    return snapshot;
  }
  if (method === 'conversation.subscribe') {
    const { target } = request as CommandEnvelope<'conversation.subscribe'>;
    const { after: rawAfter, conversationId, includeRoundActivity, includeTiming } = params as unknown as SubscribeConversationParams;
    const after = validateChatExclusivePosition(rawAfter);
    const followRounds = includeRoundActivity === true && followsRounds(db, caller, target, conversationId);
    const update = subscribeGroupMailbox(db, viewer, {
      role: target,
      after,
      ...(conversationId !== undefined && { conversationId }),
      ...(includeRoundActivity !== undefined && { includeRoundActivity }),
      ...(includeTiming !== undefined && { includeTiming }),
    }, {
      ...(followRounds && {
        roundChanges: iterateChangedRounds(db, target, after, watermark(db), viewer),
      }),
    });
    if (followRounds && update.caughtUp) {
      const drafts = live?.read(db, target, viewer, true, includeTiming === true);
      const roundChanges = update.roundChanges ?? [];
      const commit = drafts?.commit;
      const timing = includeTiming === true && {
        ...(commit && roundChanges.some(change => change.position.commitSequence === commit.commitSequence) && commit),
        ...(drafts?.firstDeltaAtMs !== undefined && { firstDeltaAtMs: drafts.firstDeltaAtMs }),
      };
      return {
        ...update,
        ...(drafts?.speechDraft && { speechDraft: drafts.speechDraft }),
        ...(timing && Object.keys(timing).length > 0 && { timing }),
      };
    }
    return update;
  }
  if (params.worldId !== undefined && params.worldId !== world.worldId) throw localFailure('INVALID_ARGUMENT', commandId);
  if (['inbox.list', 'inbox.subscribe', 'system.messages', 'system.subscribe'].includes(method))
    return inboxPage(db, world, request, inboxViews(tx, [], viewer, canRead), after);
  if (method === 'inbox.read') {
    const [row] = itemRows(0, String(params.itemId));
    const item = row && inboxViews(tx, [], viewer, canRead).card(row);
    if (!item) throw localFailure('ACCESS_DENIED', commandId);
    return item;
  }
  throw localFailure('INVALID_ARGUMENT', commandId);
}
