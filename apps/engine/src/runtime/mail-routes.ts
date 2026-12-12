import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import { registered } from '@rawdesk/artifact-store/delivery';
import { assertSelectableExecutionScope, assignmentHandlers, validateGroupForTargets, workScope, workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import { enforceConstraints, subjectOrgId, type ConstraintPort } from '@rawdesk/command-runtime/constraint-port';
import { organizationHandlers, organizationReadPort, type CreatorAgent } from '@rawdesk/command-runtime/organization-commands';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import type { PluginSource } from '@rawdesk/contracts/organization';
import { cancelPeerMailHandler } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type {
  CommandEnvelope, CommandError, ConversationUpdate, ExclusivePosition, FailedReceipt, WireCommandEnvelope, WorldAddress,
} from '@rawdesk/contracts/base';
import type { DirectMessageParams } from '@rawdesk/contracts/devices';
import { membershipRef, replyRoute, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { directConversation, rejectRoleOwnerReply, sameWorld } from '@rawdesk/conversations/members';
import { localFailure } from '@rawdesk/device-transport/local';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { deliveryTiming } from '@rawdesk/diagnostics/delivery-timing';
import { organizationObject } from '@rawdesk/organization/relations';
import { canAppointRole, hasRole, isClosedWorker } from '@rawdesk/organization/workers';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import { validateChatExclusivePosition } from '@rawdesk/sqlite-store/group-read';
import { failure } from '../execution/broker.js';
import { bindAttachments } from '../execution/message-attachments.js';
import type { ReadContext } from './world-runtime.js';

export function mailHandlers(world: WorldAddress, worldDirectory?: string,
  creatorSelection?: CreatorAgent, callerPlugin?: (caller: AuthenticatedCaller) => PluginSource | undefined,
  constraints?: ConstraintPort) {
  const organization = organizationHandlers(
    worldDirectory === undefined ? undefined : roleAvatars(worldDirectory).prepare,
    creatorSelection,
    callerPlugin,
    constraints,
  );
  type OriginalSend = CommandEnvelope<'conversation.send'>;
  type LocalSend = Omit<OriginalSend, 'params'> & { params: OriginalSend['params'] | (DirectMessageParams & { conversationId?: never }) };
  function routed(wire: WireCommandEnvelope, caller: AuthenticatedCaller, tx: Parameters<CommandHandler['decide']>[0]) {
    const { replyToMessageId, messageId, body } = wire.params;
    if (typeof replyToMessageId !== 'string') return { request: wire as LocalSend };
    const { recipient, reply } = replyRoute(tx, { ...tx.world, kind: caller.principal, subjectId: caller.subjectId }, replyToMessageId);
    return { reply, request: { ...wire, params: { messageId, body, recipients: [recipient], causeKind: 'message', causeId: replyToMessageId } } as LocalSend };
  }
  function mailConversation(wire: WireCommandEnvelope, caller: AuthenticatedCaller, tx: Parameters<CommandHandler['decide']>[0], systemNotice: boolean) {
    if (wire.params.kind !== undefined || systemNotice) return String(wire.params.conversationId);
    const { recipients, conversationId } = (wire as LocalSend).params;
    if (caller.principal === 'role') {
      if (!recipients.length) rejectRoleOwnerReply('params.recipients');
      if (conversationId === 'owner/' + caller.subjectId) rejectRoleOwnerReply('params.conversationId');
    }
    return directConversation({ ...tx.world, kind: caller.principal, subjectId: caller.subjectId }, recipients, conversationId, tx.readRow);
  }
  function invalidArgument(reason: unknown, commandId: string): FailedReceipt {
    const domain = reason as (Partial<CommandError> & { hint?: unknown }) | null;
    if (domain?.code !== 'INVALID_ARGUMENT' || typeof domain.location !== 'string') throw reason;
    const error = { ...localFailure(domain.code, commandId).error, location: domain.location };
    return { commandId, status: 'failed' as const, error, ...(typeof domain.hint === 'string' && { hint: domain.hint }) };
  }
  const send = (systemNotice: boolean): CommandHandler => ({
    versionedRow(request, caller, tx) {
      try { return membershipRef(mailConversation(routed(request, caller, tx).request, caller, tx, systemNotice)); }
      catch (reason) { return invalidArgument(reason, request.commandId); }
    },
    decide(tx, wire, caller) {
      const { request, reply } = routed(wire, caller, tx);
      const conversationId = mailConversation(request, caller, tx, systemNotice);
      const senderRole = caller.principal === 'role' ? { ...tx.world, roleId: caller.subjectId } : undefined;
      const raw = request.params as Record<string, unknown>;
      const explicit = raw.scope !== undefined || raw.scopeId !== undefined || raw.worldId !== undefined;
      const rawOwner = explicit
        ? workScope(tx, request.params)
        : senderRole
          ? seatExecutionScope(tx, senderRole)
          : { scope: 'world' as const, worldId: tx.world.worldId };
      const owner = systemNotice ? rawOwner : assertSelectableExecutionScope(tx, rawOwner);
      const extraRoots = !explicit && !senderRole && request.params.workspace
        ? request.params.recipients.flatMap(recipient => {
            if (!sameWorld(tx.world, recipient)) return [];
            const seatScope = seatExecutionScope(tx, recipient);
            if (seatScope.scope !== 'node') return [];
            const node = organizationObject(tx, { kind: 'node', id: seatScope.scopeId });
            return node && !node.archived
              ? (organizationReadPort.roots(tx, seatScope)?.value.roots.map(entry => entry.workspace) ?? [])
              : [];
          })
        : undefined;
      const directory = workDirectory(tx, owner, senderRole, request.params.workspace, extraRoots);
      const membership = tx.readRow(membershipRef(conversationId));
      const { attachments: requestedAttachments, ...plainParams } = request.params as typeof request.params & { attachments?: unknown };
      const attached = bindAttachments(tx, caller, owner, request.params.messageId,
        requestedAttachments as Parameters<typeof bindAttachments>[4]);
      const plain = { ...plainParams, ...owner, conversationId };
      if (plain.ask && (plain.recipients.some(role => !canAppointRole(tx, role)) ||
          (plain.causeKind === 'assignment' && (!plain.causeId || !tx.readRow({ domain: 'assignments.assignment', id: plain.causeId }) ||
            tx.readRow({ domain: 'assignments.state', id: plain.causeId })?.value.status === 'withdrawn')))) {
        throw Object.assign(new Error('Invalid ask'), { code: 'INVALID_ARGUMENT', location: 'params.ask' });
      }
      const decision = sendMessage({ ...request, params: plain }, {
        ...directory,
        ...(reply && { reply }),
        sender: { ...tx.world, kind: systemNotice ? 'system' : caller.principal, subjectId: caller.subjectId },
        hasRole: role => hasRole(tx, role),
        closed: role => isClosedWorker(tx, role),
        commitSequence: tx.commitSequence,
        ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
        ...(attached.attachments && { attachments: attached.attachments }),
      });
      validateGroupForTargets(tx, owner, plain, decision.wakeRecipients);
      if (!systemNotice) {
        const localTargets = [...request.params.recipients, ...(request.params.mentions ?? []), ...decision.wakeRecipients].filter(
          recipient => recipient.deviceId === tx.world.deviceId && recipient.instanceId === tx.world.instanceId && recipient.worldId === tx.world.worldId,
        );
        const blocked = enforceConstraints(constraints, tx, caller, request.commandId, {
          op: 'send',
          orgIds: [
            caller.principal === 'role' ? subjectOrgId(tx, { kind: 'role', id: caller.subjectId }) : undefined,
            ...localTargets.map(recipient => subjectOrgId(tx, { kind: 'role', id: recipient.roleId })),
          ],
          targetIds: localTargets.map(recipient => recipient.roleId),
        });
        if (blocked) return blocked;
      }
      const wakes = decision.wakeRecipients.flatMap(recipient =>
        markMailPending(decision.message, recipient, tx.readRow(mailWakeupRef(recipient))?.version ?? 0).rows);
      return { status: 'received', result: decision.result,
        changes: { ...decision.changes, rows: [...decision.changes.rows, ...wakes, ...attached.rows] } };
    },
  });
  return (method: string, systemNotice = false) => {
    const handler = method === 'conversation.send' ? send(systemNotice) : organization[method as keyof typeof organization];
    if (!handler) throw localFailure('INVALID_ARGUMENT');
    return { ...handler, decide(tx, request, caller) {
      if (!isDeepStrictEqual(world, tx.world)) return { commandId: request.commandId, status: 'failed',
        error: localFailure('ACCESS_DENIED', request.commandId).error };
      try { return handler.decide(tx, request, caller); } catch (reason) {
        return invalidArgument(reason, request.commandId);
      }
    } } satisfies CommandHandler;
  };
}

export function markMailReceived(root: string, request: WireCommandEnvelope) {
  if (request.method === 'conversation.send' && typeof request.params?.messageId === 'string' && typeof request.target?.worldId === 'string') {
    const at = controlClockMs();
    deliveryTiming(root)(request.target.worldId, [request.params.messageId], 'received', at, undefined,
      typeof request.commandId === 'string' ? request.commandId : undefined);
  }
}

function mapReadError(reason: unknown, commandId: string) {
  const err = reason as { code?: string; location?: string; retry?: string; error?: unknown };
  if (err?.error || (err?.code && err.location && err.retry)) return failure(reason, commandId);
  return reason;
}

async function* readMailbox(wire: WireCommandEnvelope, { world, caller, signal }: ReadContext) {
  const request = wire as CommandEnvelope<'conversation.read' | 'conversation.subscribe'>;
  const runtime = world(request.target.worldId);
  const role = request.target;
  const viewer = caller
    ? {
        author: { ...role, kind: caller.principal, subjectId: caller.subjectId },
        trustedOwner: caller.principal === 'owner' && caller.source.deviceId === role.deviceId && caller.source.instanceId === role.instanceId,
      }
    : undefined;
  const conversationId = request.params.conversationId;
  if (request.method === 'conversation.read') {
    const { cursor, includeRoundActivity } = request.params;
    try {
      const snapshot = await runtime.read({
        mailbox: {
          roleId: role.roleId,
          ...(viewer !== undefined && { viewer }),
          snapshotId: request.commandId,
          filter: request.params,
          ...(conversationId !== undefined && { conversationId }),
          ...(cursor !== undefined && { cursor }),
          ...(includeRoundActivity !== undefined && { includeRoundActivity }),
        },
      });
      yield snapshot.conversationSnapshot!;
    } catch (reason) {
      throw mapReadError(reason, request.commandId);
    }
    return;
  }
  let after: ExclusivePosition;
  try { after = validateChatExclusivePosition(request.params.after); }
  catch (reason) { throw failure(reason, request.commandId); }
  let initialConfirmed = false;
  while (!signal.aborted) {
    const wake = AbortSignal.any([signal, runtime.changed]);
    let update: ConversationUpdate;
    try {
      const snapshot = await runtime.read({
        mailbox: {
          roleId: role.roleId,
          ...(viewer !== undefined && { viewer }),
          after,
          ...(conversationId !== undefined && { conversationId }),
          ...(request.params.includeRoundActivity !== undefined && { includeRoundActivity: request.params.includeRoundActivity }),
          ...(request.params.includeTiming !== undefined && { includeTiming: request.params.includeTiming }),
        },
      });
      update = snapshot.conversationUpdate!;
    } catch (reason) {
      throw mapReadError(reason, request.commandId);
    }
    after = update.through;
    if (!initialConfirmed || update.entries.length > 0 || !update.caughtUp) {
      initialConfirmed = true;
      yield update;
    }
    if (!update.caughtUp) continue;
    if (!wake.aborted) await once(wake, 'abort');
  }
}

export const mailboxReaders = { 'conversation.read': readMailbox, 'conversation.subscribe': readMailbox };

export function mailCommands(services: Omit<Parameters<typeof assignmentHandlers>[0], 'artifacts'>,
  createMutations: () => Record<string, CommandHandler>) {
  const assignments = assignmentHandlers({ ...services, artifacts: { registered } });
  const handlers = { ...createMutations(), 'devices.cancelMail': cancelPeerMailHandler };
  return { assignments, handlers };
}
