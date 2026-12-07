import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import { registered } from '@rawdesk/artifact-store/delivery';
import { assignmentHandlers, workScope, workDirectory, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import { organizationHandlers, type CreatorAgent } from '@rawdesk/command-runtime/organization-commands';
import { cancelPeerMailHandler } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { CommandEnvelope, CommandError, Message, RecipientReceipt, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { DirectMessageParams } from '@rawdesk/contracts/devices';
import type { SessionToken } from '@rawdesk/contracts/work';
import { membershipRef, sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { directConversation } from '@rawdesk/conversations/members';
import { localFailure } from '@rawdesk/device-transport/local';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { deliveryTiming } from '@rawdesk/diagnostics/delivery-timing';
import type { PresetRole } from '@rawdesk/organization/preset';
import { validateGroupSelection } from '@rawdesk/organization/relations';
import { hasRole } from '@rawdesk/organization/workers';
import { mailWakeupRef, markMailPending } from '@rawdesk/wakeups/mail';
import type { executionDeliveries } from '../execution/peer-delivery.js';
import { assignmentSettings } from '../execution/round-config.js';
import { worldMutations } from '../execution/world-commands.js';
import type { worldSessions } from './readers.js';
import type { ReadContext } from './world-runtime.js';
import { presetManifest, type Start } from './writer-config.js';

export function mailHandlers(directory: string, world: WorldAddress, worldDirectory?: string,
  creatorSelection?: CreatorAgent) {
  const preset = presetManifest(directory);
  const roles: PresetRole[] = preset.roles.map(key =>
    JSON.parse(readFileSync(join(directory, 'default', 'roles', key + '.json'), 'utf8')));
  const organization = organizationHandlers(preset, roles, worldDirectory === undefined ? undefined : roleAvatars(worldDirectory).prepare, creatorSelection);
  type OriginalSend = CommandEnvelope<'conversation.send', 'wire'>;
  type LocalSend = Omit<OriginalSend, 'params'> & { params: OriginalSend['params'] | (DirectMessageParams<'wire'> & { conversationId?: never }) };
  function mailConversation(wire: WireCommandEnvelope, caller: AuthenticatedCaller, tx: Parameters<CommandHandler['decide']>[0], systemNotice: boolean) {
    if (wire.params.kind !== undefined || systemNotice) return String(wire.params.conversationId);
    const { recipients, conversationId } = (wire as LocalSend).params;
    return directConversation({ ...tx.world, kind: caller.principal, subjectId: caller.subjectId }, recipients, conversationId, tx.readRow);
  }
  function invalidArgument(reason: unknown, commandId: string) {
    const domain = reason as Partial<CommandError> | null;
    if (domain?.code !== 'INVALID_ARGUMENT' || typeof domain.location !== 'string') throw reason;
    const error = { ...localFailure(domain.code, commandId).error, location: domain.location };
    return { commandId, status: 'failed' as const, error };
  }
  const send = (systemNotice: boolean): CommandHandler => ({
    versionedRow(request, caller, tx) {
      try { return membershipRef(mailConversation(request, caller, tx, systemNotice)); }
      catch (reason) { return invalidArgument(reason, request.commandId); }
    },
    decide(tx, wire, caller) {
      const request = wire as LocalSend;
      const session = (caller as AuthenticatedCaller & { session?: SessionToken<'wire'> }).session;
      const conversationId = mailConversation(request, caller, tx, systemNotice);
      const role = request.params.recipients[0];
      const explicit = request.params.scope || request.params.businessId || request.params.worldId;
      const owner = workScope(tx, explicit ? request.params : session ?? {}, role);
      const directory = workDirectory(tx, owner, role, request.params.workspace);
      const membership = tx.readRow(membershipRef(conversationId));
      const params = { ...request.params, ...(explicit || session?.scope ? owner : {}), conversationId };
      const decision = sendMessage({ ...request, params }, {
        ...directory,
        sender: { ...tx.world, kind: systemNotice ? 'system' : caller.principal, subjectId: caller.subjectId },
        hasRole: role => hasRole(tx, role),
        commitSequence: tx.commitSequence,
        ...(membership && { membership: { version: membership.version, value: membership.value as ConversationMembership } }),
      });
      validateGroupSelection(tx, owner, params, !membership?.value.kind && decision.message.recipients.length === 1
        ? decision.message.recipients : decision.message.mentions ?? []);
      const wakes = decision.wakeRecipients.flatMap(recipient =>
        markMailPending(decision.message, recipient, tx.readRow(mailWakeupRef(recipient))?.version ?? 0).rows);
      return { status: 'received', result: decision.result,
        changes: { ...decision.changes, rows: [...decision.changes.rows, ...wakes] } };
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
    deliveryTiming(root)?.(request.target.worldId, [request.params.messageId], 'received', at);
  }
}

async function* readMailbox(wire: WireCommandEnvelope, { world, signal }: ReadContext) {
  const request = wire as CommandEnvelope<'conversation.read' | 'conversation.subscribe'>;
  const runtime = world(request.target.worldId);
  if ('cursor' in request.params) throw localFailure('INVALID_ARGUMENT', request.commandId);
  let after = request.method === 'conversation.subscribe' ? request.params.afterSequence : 0;
  while (!signal.aborted) {
    const wake = AbortSignal.any([signal, runtime.changed]);
    const { conversationId } = request.params;
    const snapshot = await runtime.read({ mailbox: { roleId: request.target.roleId, after,
      ...(conversationId !== undefined && { conversationId }) } });
    const messages: Message[] = [];
    const deliveries: RecipientReceipt[] = [];
    for (const { ref, row } of snapshot.rows) {
      if (ref.domain === 'conversations.message') messages.push(row.value as Message);
      else deliveries.push(row.value as RecipientReceipt);
    }
    const body = { messages, deliveries };
    if (request.method === 'conversation.read') {
      yield { ...body, position: { snapshotId: randomUUID(), target: request.target, filter: request.params,
        watermark: snapshot.watermark, connectionGeneration: 1, complete: true } };
      return;
    }
    after = Math.max(after, snapshot.watermark);
    if (body.messages.length || body.deliveries.length) yield { ...body, commitSequence: snapshot.watermark };
    if (!wake.aborted) await once(wake, 'abort');
  }
}

export const mailboxReaders = { 'conversation.read': readMailbox, 'conversation.subscribe': readMailbox };

export function mailCommands(options: Start, world: WorldAddress, db: DatabaseSync, mail: ReturnType<typeof mailHandlers>,
  trustedOwner: (caller: AuthenticatedCaller) => boolean, sessions: ReturnType<typeof worldSessions>,
  delivery: ReturnType<typeof executionDeliveries>, peerMail: PeerMailServices) {
  const assignments = assignmentHandlers({
    executionDelivery: delivery.record, artifacts: { registered }, sessions, peerMail, settingsFor: assignmentSettings(options, world, db),
  });
  const handlers = { ...worldMutations(db, mail, trustedOwner, peerMail), 'devices.cancelMail': cancelPeerMailHandler };
  return { assignments, handlers };
}
