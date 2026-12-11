import type { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import { inboxViews } from '@rawdesk/command-runtime/inbox-commands';
import { organizationRevisionReaders, readOrganizationAvatar } from '@rawdesk/command-runtime/organization-commands';
import type { OrganizationRequest } from '@rawdesk/command-runtime/organization-ports';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { CollaborationRequest } from '@rawdesk/command-runtime/collaboration-ports';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import type { OperationTypes as Devices } from '@rawdesk/contracts/devices/operations';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { Assignment } from '@rawdesk/contracts/work';
import { peerDeliveryStatus } from '../execution/peer-mail-read.js';
import { checkRoleReadiness, toReadinessIssue, type RoleReadinessIssue } from '../execution/role-readiness.js';
import { keepAwakeStatus, keepAwakeSupported } from '../execution/keep-awake.js';
import { registry as mcpRegistry } from '@rawdesk/extensions/mcp-servers';
import { roleToolServerStatus } from '../execution/mcp-launch.js';
import { canAppointRole } from '@rawdesk/organization/workers';
import { organizationObject } from '@rawdesk/organization/relations';
import type {
  CommandEnvelope, ExclusivePosition, Message, RecordSourceRef, RoleAddress, SubscribeConversationParams, WorldAddress, WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { InboxItem } from '@rawdesk/contracts/owner';
import { localFailure } from '@rawdesk/device-transport/local';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { canReadMailSource as canReadEvidence, createSourceAccess } from '@rawdesk/sqlite-store/source-visibility';
import { readGroupMailbox, subscribeGroupMailbox, validateChatExclusivePosition } from '@rawdesk/sqlite-store/group-read';
import { sameWorld } from '@rawdesk/conversations/members';
import { canReadBlindReply, canReadGroup, isTrustedOwner } from '@rawdesk/conversations/visibility';
import { conversationGroups } from '@rawdesk/search-views/conversation-groups';
import { inboxPage, type PreparedInboxRow } from '@rawdesk/search-views/inbox-page';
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
    const scope = seatExecutionScope(txReader, recipient);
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
  if (method === 'power.status') return keepAwakeStatus(db, tx, Date.now(), keepAwakeSupported);
  if (method === 'mcp.roleStatus') {
    const { roleId } = request.target as RoleAddress;
    // An archived role launches no more, so it has no status to show.
    if (!canAppointRole(tx, { ...world, roleId })) throw localFailure('NOT_FOUND', commandId);
    const settings = organizationObject(tx, { kind: 'role', id: roleId })?.settings as { mcpServers?: string[] } | undefined;
    return roleToolServerStatus(tx, roleId, settings?.mcpServers ?? []);
  }
  if (method === 'mcp.list') return mcpRegistry(tx, db.prepare("SELECT id FROM current_rows WHERE domain='extensions.mcpServer' ORDER BY id")
    .all().map(row => String(row.id)));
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
  if (['inbox.list', 'inbox.subscribe', 'system.messages', 'system.subscribe'].includes(method)) {
    const access = createSourceAccess(db, world, viewer, { staticSnapshot: true });
    const preloaded = new Map<string, { version: number; value: Record<string, unknown> } | null>();
    const batchTx: Pick<TransactionReader, 'world' | 'readRow'> = {
      world: tx.world,
      readRow(ref) {
        const key = `${ref.domain}\0${ref.id}`;
        if (preloaded.has(key)) return preloaded.get(key) ?? undefined;
        return tx.readRow(ref);
      },
    };
    const views = inboxViews(batchTx, [], viewer, (reader, source) =>
      reader === viewer ? access.canRead(source) : canReadEvidence(db, reader, source));
    const holder = { deviceId: world.deviceId, instanceId: world.instanceId };
    return inboxPage(db, world, request, {
      ...views,
      prepareBatch(batch: readonly PreparedInboxRow[], isSystem: boolean) {
        preloaded.clear();
        if (!batch.length) return;
        const sourceRefs: RecordSourceRef[] = [];
        for (const entry of batch) {
          const { item } = entry;
          const id = item.itemId;
          preloaded.set(`owner-inbox.time\0${id}`, entry.time ? { version: 1, value: entry.time } : null);
          preloaded.set(`owner-inbox.origin\0${id}`, entry.origin ? { version: 1, value: entry.origin } : null);
          if (isSystem) {
            preloaded.set(`owner-inbox.systemDetails\0${id}`, entry.systemDetails ? { version: 1, value: entry.systemDetails } : null);
            preloaded.set(`organization.role\0${item.sourceRole.roleId}`, entry.roleRow ?? null);
          }
          if (item.recordId !== undefined) preloaded.set(`memory.original\0${item.recordId}`, entry.originalRow ?? null);
          for (const resp of entry.responseOriginalRows) {
            preloaded.set(`memory.original\0${resp.id}`, { version: resp.version, value: resp.value });
          }
          for (const resp of item.responses ?? []) {
            if (resp.recordId !== undefined && !preloaded.has(`memory.original\0${resp.recordId}`)) {
              preloaded.set(`memory.original\0${resp.recordId}`, null);
            }
          }
          if (isSystem && !entry.systemDetails) {
            const evScope = entry.eventData?.scope as { kind?: unknown; scopeId?: unknown } | undefined;
            if (item.kind === 'budget.alert' && typeof evScope?.scopeId === 'string') {
              if (evScope.kind === 'node') {
                preloaded.set(`organization.node\0${evScope.scopeId}`, entry.nodeRow ?? null);
              } else if (evScope.kind !== 'world') {
                preloaded.set(`occupancy.account\0${evScope.scopeId}`, entry.accountRow ?? null);
              }
            } else if (item.kind === 'execution.ACCOUNT_LOGIN_REQUIRED'
              || item.kind === 'execution.ACCOUNT_QUOTA_EXHAUSTED'
              || item.kind === 'execution.VENDOR_ERROR') {
              try {
                const parsedId = JSON.parse(id) as unknown;
                if (Array.isArray(parsedId) && parsedId[0] === item.kind && parsedId[1] === 'account' && typeof parsedId[2] === 'string') {
                  preloaded.set(`occupancy.account\0${parsedId[2]}`, entry.accountRow ?? null);
                }
              } catch { /* Non-legacy itemId format needs no account lookup. */ }
            }
          }
          const originHolder = (entry.origin as { holder?: RecordSourceRef['holder'] } | undefined)?.holder ?? holder;
          sourceRefs.push({ holder: originHolder, sourceId: item.sourceId });
          if (entry.originalRow) {
            const orig = entry.originalRow.value as { holder?: RecordSourceRef['holder']; sourceId?: string };
            if (orig.holder && typeof orig.sourceId === 'string') {
              sourceRefs.push({
                holder: orig.holder,
                sourceId: orig.sourceId,
                ...(item.recordId !== undefined && { recordId: item.recordId }),
              });
            }
          }
          for (const resp of item.responses ?? []) {
            sourceRefs.push({ holder, sourceId: resp.mail.messageId });
            sourceRefs.push({ holder, sourceId: resp.causeId });
            if (resp.recordId !== undefined) {
              const rOrig = preloaded.get(`memory.original\0${resp.recordId}`)?.value as
                { holder?: RecordSourceRef['holder']; sourceId?: string } | undefined;
              if (rOrig?.holder && typeof rOrig.sourceId === 'string') {
                sourceRefs.push({ holder: rOrig.holder, sourceId: rOrig.sourceId, recordId: resp.recordId });
              }
            }
          }
        }
        access.prefetchSourceBatch({ sourceRefs, includeMappedRows: false });
      },
    }, after);
  }
  if (method === 'inbox.read') {
    const [row] = itemRows(0, String(params.itemId));
    const item = row && inboxViews(tx, [], viewer, canRead).card(row);
    if (!item) throw localFailure('ACCESS_DENIED', commandId);
    return item;
  }
  throw localFailure('INVALID_ARGUMENT', commandId);
}
