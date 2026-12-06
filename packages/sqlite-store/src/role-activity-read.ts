import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type {
  ActivityEvent, CompanyAddress, ExecutionScope, Message, RecipientReceipt, RecordSourceRef, RoleAddress,
} from '@rawdesk/contracts/base';
import type { WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { FormPending, HostSession, LiveResource, SubagentRef, SubagentReport, VendorReply, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { AccountBinding, Reconciliation, SendEvidence } from '@rawdesk/contracts/harness';
import type { Correction, DeliveryLookup, DeliveryStatus, InterruptReceipt, InterruptStatusLookup } from '@rawdesk/contracts/intervention';
import type { CollectionPosition } from '@rawdesk/contracts/original';
import type { ActivityDetail, RoundAttempt, RoundBinding, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, AssignmentAction, AssignmentClaim, AssignmentState, Delivery, Todo, TodoGraph, Worker } from '@rawdesk/contracts/work';
import { sameCompany } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { verifyCompany, watermark } from './company-db.js';
import { canReadMailSource, readGroupMailbox, roleDelivery } from './group-read.js';

interface Stored<T> {
  value: T;
  version: number;
  commitSequence: number;
}

type Occupant = Omit<RoundBinding<'wire'>, 'round'> & {
  role: RoleAddress; occupancyGeneration: number; sessionId?: string; attemptId?: string;
};
type RoleDefinition = { displayName?: string; archived?: boolean; businessId?: string;
  organization?: { archived: boolean; values: { displayName?: string; executionScope?: ExecutionScope } } };
type Resource = { resource: LiveResource; end?: { kind: 'terminal' | 'verifiedExit'; sourceRef: string; outcome?: SubagentReport['terminal'] } };
type ToolSource = RecordSourceRef & { round: RoundRef; sourceSequence?: number; activity: ActivityDetail };
type MailIntent = { round: RoundRef; intentId: string; commandId: string; conversationId: string; causeId: string; messageIds: string[] };
type ProviderRequest = { attemptId: string; actionId?: string; toolCallId?: string; child?: SubagentRef;
  form?: Omit<FormPending, 'header'>; closed?: Pick<VendorReply, 'outcome' | 'sourceRef'>; answer?: { receipt?: SendEvidence } };
type Check = { decision: Reconciliation; externalEffect: Pick<Reconciliation, 'state' | 'sourceRef'> };
type Child = { subagentId: string; target: VendorRoundRef; child: SubagentRef; startSourceRef?: string;
  parent: { kind: 'round' | 'unknown' } | { kind: 'child'; native: Pick<SubagentRef, 'taskId' | 'taskGeneration'> } };
type ChildStop = { childId: string; requestId: string; send?: SendEvidence;
  vendorReply?: { outcome: NonNullable<SubagentReport['stopOutcome']>; sourceRef: string } };

export type ActivityScope = { company: CompanyAddress; roleId?: string; assignmentId?: string };
export type ActivityDeliveryReader = (db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress,
  lookup: DeliveryLookup) => DeliveryStatus<'wire'>;

function stored<T>(row: ReturnType<StatementSync['get']>): Stored<T> | undefined {
  if (!row) return;
  return { value: JSON.parse(String(row.value_json)), version: Number(row.version), commitSequence: Number(row.commit_sequence) };
}

function bySequence(a: { sourceSequence: number; deliveryId: string }, b: typeof a) {
  return a.sourceSequence - b.sourceSequence || (a.deliveryId < b.deliveryId ? -1 : a.deliveryId > b.deliveryId ? 1 : 0);
}

function providerRequestResolved(closed: ProviderRequest['closed'], answer: SendEvidence | undefined) {
  if (!closed) return answer?.state === 'vendorAccepted';
  return closed.outcome === 'acknowledged' || closed.outcome === 'rejected' || closed.outcome === 'cancelled';
}

export function openRoleActivityRead(db: DatabaseSync, scope: ActivityScope, viewer: ConversationViewer) {
  const { company } = scope;
  verifyCompany(db, company);
  if (!sameCompany(viewer.author, company)) throw Object.assign(new Error('activity.viewer'), { code: 'ACCESS_DENIED' });
  const byKey = db.prepare('SELECT version,value_json,commit_sequence FROM current_rows WHERE domain=? AND id=?');
  const row = <T>(domain: string, id: string) => stored<T>(byKey.get(domain, id));
  const canRead = (source: RecordSourceRef) => canReadMailSource(db, viewer, source);
  function originalLink(holder: RecordSourceRef['holder'], sourceId: string): RecordSourceRef | undefined {
    const { deviceId, instanceId } = holder;
    const key = JSON.stringify([deviceId, instanceId, sourceId]);
    const original = row<RecordSourceRef>('memory.original', key)?.value;
    const source = { holder: { deviceId, instanceId }, sourceId,
      ...(original?.recordId === key && original.sourceId === sourceId &&
        original.holder.deviceId === deviceId && original.holder.instanceId === instanceId && { recordId: key }) };
    if (canRead(source)) return source;
  }
  function canReadId(id: string) {
    const correction = row<Correction<'wire'>>('conversations.correction', id)?.value;
    if (correction && !canRead(correction.originalAction)) return false;
    const source = row<RecordSourceRef>('memory.original', id)?.value ?? row<RecordSourceRef>('memory.roundSource', id)?.value ??
      row<RecordSourceRef>('execution.finalEvidence', id)?.value ?? row<RecordSourceRef>('execution.mailSource', id)?.value;
    return source ? canRead(source) : canRead({ holder: company, sourceId: id });
  }
  const evidenceByOriginalRef = db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
    AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.originalRef'=?`);
  function canReadSourceRef(attemptId: string, sourceRef: string) {
    if (!canReadId(sourceRef)) return false;
    for (const item of evidenceByOriginalRef.iterate(attemptId, sourceRef)) {
      if (!canRead(JSON.parse(String(item.value_json)) as RecordSourceRef)) return false;
    }
    return true;
  }
  const mailSource = (mail: Message<'wire'>): RecordSourceRef => ({
    holder: { deviceId: mail.sender.deviceId, instanceId: mail.sender.instanceId },
    sourceId: mail.messageId,
  });
  const mailIsVisible = (id: string) => {
    const mail = row<Message<'wire'>>('conversations.message', id)?.value;
    return mail !== undefined && !!messageLink(mail);
  };
  const actionBinding = (id: string) => row<ManagedAction<'wire'>>('approvals.action', id)?.value.binding;
  const canReadAction = (id: string) => {
    const binding = actionBinding(id);
    return binding ? canRead(binding.originalAction) && mailIsVisible(binding.mailbox.messageId) : canReadId(id);
  };
  function canReadProviderRequest(request: ProviderRequest) {
    return (!request.actionId || canReadAction(request.actionId)) &&
      (!request.form || canReadSourceRef(request.attemptId, request.form.sourceRef));
  }
  function canReadRequest(attemptId: string, requestId: string) {
    const request = row<ProviderRequest>('execution.providerRequest', JSON.stringify([attemptId, requestId]))?.value;
    return !request || canReadProviderRequest(request);
  }
  const canReadCause = (id: string) => {
    const mail = row<Message<'wire'>>('conversations.message', id)?.value;
    return mail ? !!messageLink(mail) : canReadAction(id);
  };
  const workIsVisible = (source: Assignment<'wire'> | Delivery) => {
    const delivery = 'deliveryId' in source;
    const mail = delivery ? source.mail : source.origin;
    const key = { holder: company, sourceId: delivery ? source.deliveryId : source.assignmentId };
    return canRead(key) && mailIsVisible(mail.messageId);
  };

  function loadWork(id: string) {
    const assignment = row<Assignment<'wire'>>('assignments.assignment', id);
    if (!assignment || !workIsVisible(assignment.value)) return;
    const linked = db.prepare(`SELECT domain,version,value_json,commit_sequence FROM current_rows
      WHERE domain IN ('assignments.delivery','assignments.action','assignments.todo','assignments.graph')
      AND value_json ->> '$.assignmentId'=?
      ORDER BY commit_sequence,id`);
    const deliveries: Stored<Delivery>[] = [];
    const actions: Stored<AssignmentAction>[] = [];
    const todos: Todo[] = [];
    const hiddenTodos = new Set<string>();
    let graph: TodoGraph<'wire'> | undefined;
    for (const item of linked.iterate(id)) {
      switch (item.domain) {
        case 'assignments.delivery': {
          const result = stored<Delivery>(item)!;
          if (workIsVisible(result.value)) deliveries.push(result);
          break;
        }
        case 'assignments.action': actions.push(stored<AssignmentAction>(item)!); break;
        case 'assignments.todo': {
          const todo = stored<Todo>(item)!.value;
          const mail = todo.source && row<Message<'wire'>>('conversations.message', todo.source.messageId)?.value;
          if (!todo.source || (mail && messageLink(mail))) todos.push(todo);
          else hiddenTodos.add(todo.todoId);
          break;
        }
        case 'assignments.graph': graph = stored<TodoGraph<'wire'>>(item)!.value; break;
      }
    }
    if (graph && hiddenTodos.size) graph = { ...graph, edges: graph.edges.filter(edge =>
      !hiddenTodos.has(edge.prerequisiteId) && !hiddenTodos.has(edge.dependentId)) };
    return { assignment, claim: row<AssignmentClaim>('assignments.claim', id),
      state: row<AssignmentState>('assignments.state', id), deliveries, actions, todos, graph };
  }
  const workById = new Map<string, ReturnType<typeof loadWork>>();
  function readWork(id: string) {
    if (!workById.has(id)) workById.set(id, loadWork(id));
    return workById.get(id);
  }

  function roleIds() {
    if (scope.roleId !== undefined) return [scope.roleId];
    if (scope.assignmentId === undefined)
      return db.prepare("SELECT id FROM current_rows WHERE domain='organization.role' ORDER BY id").all().map(r => String(r.id));
    const work = readWork(scope.assignmentId);
    if (!work) return [];
    const { origin, offeredTo } = work.assignment.value;
    const roles = [origin.role, offeredTo, work.claim?.value.claimant.role, work.state?.value.assignee,
      ...work.actions.flatMap(({ value }) => [value.fromRole, value.toRole]),
      ...work.deliveries.map(({ value }) => value.sender.role)];
    return [...new Set(roles.flatMap(role => role && sameCompany(role, company) ? [role.roleId] : []))].sort();
  }

  const attemptRows = db.prepare(`SELECT id, value_json, version, commit_sequence FROM current_rows
    WHERE domain=? AND id>=? AND id<? ORDER BY commit_sequence,id`);
  function byAttempt<T>(domain: string, attemptId: string) {
    const prefix = JSON.stringify([attemptId]);
    return attemptRows.all(domain, prefix.slice(0, -1) + ',', prefix)
      .map(item => ({ id: String(item.id), value: stored<T>(item)!.value }));
  }

  function readOriginalRequests(round: RoundRef, vendor: VendorRoundRef | undefined) {
    const { attemptId } = round;
    const intent = row<MailIntent>('execution.mailIntent', attemptId)?.value;
    const openInput = row<{ vendorRequestId: string }>('execution.openInput', attemptId)?.value;
    const open = intent && equal(intent.round, round) && canReadCause(intent.causeId) ? {
      intentId: intent.intentId, commandId: intent.commandId, conversationId: intent.conversationId,
      ...(openInput && { vendorRequestId: openInput.vendorRequestId }),
      messageIds: intent.messageIds.filter(mailIsVisible),
    } : undefined;
    const requests = byAttempt<ProviderRequest>('execution.providerRequest', attemptId);
    const visibleRequests = new Map<string, boolean>();
    const provider = requests.flatMap(({ id, value }) => {
      const [, vendorRequestId] = JSON.parse(id) as [string, string];
      if (value.attemptId !== attemptId) return [];
      const { actionId, toolCallId, form, closed, child } = value;
      const visible = canReadProviderRequest(value);
      visibleRequests.set(vendorRequestId, visible);
      if (!visible) return [];
      const binding = actionId ? actionBinding(actionId) : undefined;
      const target = form?.target ?? (binding?.request.kind === 'vendor' ? binding.request.target : vendor);
      const sourceRef = binding?.originalAction.sourceId ?? form?.sourceRef ?? actionId ?? vendorRequestId;
      return [{ vendorRequestId, actionId, toolCallId, child, closed, sourceRef, answerReceipt: value.answer?.receipt,
        target: target && equal(target.round, round) ? target : undefined,
        form: form && { sourceRef: form.sourceRef, fields: form.fields.map(field => field.kind === 'secret'
          ? { kind: field.kind, fieldId: field.fieldId, label: field.fieldId } : field) } }];
    });
    const reconciliations = byAttempt<Check>('execution.reconciliation', attemptId).flatMap(({ value }) => {
      const { decision } = value;
      return equal(decision.round, round) && visibleRequests.get(decision.originalRequestId) !== false &&
        (decision.originalRequestId !== intent?.intentId || !!open) &&
        (!decision.actionId || canReadAction(decision.actionId)) && canReadId(decision.originalRequestId) ? [value] : [];
    });
    return { open, provider, reconciliations,
      pending: requests.some(({ value }) => !providerRequestResolved(value.closed, value.answer?.receipt)),
      blocking: provider.filter(({ closed, answerReceipt }) => !providerRequestResolved(closed, answerReceipt)),
      canReadRequest: (requestId: string) => visibleRequests.get(requestId) !== false };
  }

  function readRole(id: string) {
    const role = { ...company, roleId: id };
    const definition = row<RoleDefinition>('organization.role', id);
    const worker = row<Worker>('organization.worker', id);
    const occupant = row<Occupant>('occupancy.current', id)?.value;
    const current = occupant?.attemptId ? row<RoundAttempt<'wire'>>('occupancy.attempt', occupant.attemptId)?.value : undefined;
    const attempt = current && equal(current.binding.round.role, role) ? current : undefined;
    const vendor = attempt && row<VendorRoundRef>('execution.vendorRound', attempt.binding.round.attemptId)?.value;
    const executionScope = definition?.value.organization?.values.executionScope;
    const businessId = executionScope ? executionScope.businessId : definition?.value.businessId ?? worker?.value.businessId;
    const accountBinding = occupant?.accountRef === undefined && row<AccountBinding>('occupancy.accountBinding',
      JSON.stringify([id, businessId === undefined ? 'company' : 'business', businessId ?? null]))?.value;
    const accountRef = occupant?.accountRef ?? (accountBinding && equal(accountBinding.role, role) ? accountBinding.selection.accountRef : undefined);
    const account = accountRef && row<{ state: string }>('occupancy.accountStatus', accountRef)?.value;
    const waits = db.prepare(`SELECT value_json FROM current_rows WHERE domain='wakeups.wait'
      AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.status'='pending' ORDER BY commit_sequence,id`)
      .all(id).map(r => JSON.parse(String(r.value_json)) as WaitRegistration).filter(wait => equal(wait.role, role));
    const occurrences = db.prepare(`SELECT value_json FROM current_rows WHERE domain='wakeups.occurrence'
      AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.status'='pending'
      ORDER BY commit_sequence,id`).all(id)
      .map(r => JSON.parse(String(r.value_json)) as WakeOccurrence).filter(occurrence => equal(occurrence.role, role));
    const resources = db.prepare(`SELECT value_json FROM current_rows WHERE domain='occupancy.liveResource'
      AND value_json ->> '$.resource.target.round.role.roleId'=? AND value_json ->> '$.resource.target.round.occupancyGeneration'=?
      ORDER BY commit_sequence,id`).all(id, occupant?.occupancyGeneration ?? null)
      .map(r => JSON.parse(String(r.value_json)) as Resource)
      .filter(({ resource }) => equal(resource.target.round.role, role));
    const children = resources.flatMap(({ resource, end }) => {
      if (resource.kind !== 'subagent' || !resource.subagentId) return [];
      const child = row<Child>('occupancy.subagent', resource.subagentId)?.value;
      if (!child || !equal(child.target.round, resource.target.round)) return [];
      const { subagentId, target, parent, child: native, startSourceRef } = child;
      const stop = row<ChildStop>('occupancy.subagentStop', subagentId)?.value;
      const state = end?.kind === 'terminal' && end.outcome === 'stopped' ? 'stopped' :
        end || stop?.send?.state === 'notSent' || (stop?.vendorReply && stop.vendorReply.outcome !== 'acknowledged') ?
          'unconfirmed' : 'requested';
      return [{ subagentId, target, parent, child: native, startSourceRef,
        stop: stop && { requestId: stop.requestId, send: stop.send, vendorReply: stop.vendorReply, state } }];
    });
    const processed = row<{ throughSequence: number }>('conversations.consumePosition', id)?.value.throughSequence;
    const dispatch = row<{ paused: boolean }>('occupancy.dispatch', id)?.value;
    const exit = attempt?.tree && attempt.terminalSourceId && row<{ sourceRef: string }>('occupancy.resourceTreeExit',
      JSON.stringify([attempt.binding.round.sessionId, attempt.tree.treeId, attempt.tree.treeGeneration, attempt.tree.launchId]))?.value;
    const currentWork = db.prepare(`SELECT a.id FROM current_rows a
      LEFT JOIN current_rows c ON c.domain='assignments.claim' AND c.id=a.id
      LEFT JOIN current_rows s ON s.domain='assignments.state' AND s.id=a.id
      WHERE a.domain='assignments.assignment' AND (? IS NULL OR a.id=?) AND (
        a.value_json ->> '$.origin.role.roleId'=? OR a.value_json ->> '$.offeredTo.roleId'=?
        OR c.value_json ->> '$.claimant.role.roleId'=? OR s.value_json ->> '$.assignee.roleId'=?
        OR EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='assignments.delivery'
          AND d.value_json ->> '$.assignmentId'=a.id AND d.value_json ->> '$.sender.role.roleId'=?)
        OR EXISTS (SELECT 1 FROM current_rows x WHERE x.domain='assignments.action'
          AND x.value_json ->> '$.assignmentId'=a.id AND ? IN
            (x.value_json ->> '$.fromRole.roleId', x.value_json ->> '$.toRole.roleId')))
      ORDER BY a.commit_sequence,a.id`).all(scope.assignmentId ?? null, scope.assignmentId ?? null, id, id, id, id, id, id)
      .flatMap(r => { const work = readWork(String(r.id)); return work ? [work] : []; });
    const deliveries = [];
    for (const work of currentWork) for (const delivery of work.deliveries) {
      const { mail, assignmentId, deliveryId } = delivery.value;
      if (!equal(mail.role, role)) continue;
      const source = row<Message<'wire'>>('conversations.message', mail.messageId);
      if (!source || source.value.conversationId !== mail.conversationId) continue;
      const receipt: RecipientReceipt | undefined = roleDelivery(db, role, source.value);
      if (receipt && receipt.status !== 'consumed') deliveries.push({
        mail, receipt, assignmentId, deliveryId, sourceSequence: source.commitSequence, delivery: delivery.value,
      });
    }
    const originalRequests = attempt && readOriginalRequests(attempt.binding.round, vendor);
    return { role, definition, worker, occupant, attempt, vendor, account: account || undefined, waits, occurrences,
      resources, children, originalRequests, processed, dispatch, exit: exit || undefined, work: currentWork,
      deliveries: deliveries.sort(bySequence) };
  }

  function originalAttempt(round: RoundRef) {
    const attempt = row<RoundAttempt<'wire'>>('occupancy.attempt', round.attemptId)?.value;
    return attempt && equal(round, attempt.binding.round) && sameCompany(round.role, company) &&
      (scope.roleId === undefined || round.role.roleId === scope.roleId) &&
      (scope.assignmentId === undefined || roleIds().includes(round.role.roleId));
  }

  function controls(role: RoleAddress, lookup: InterruptStatusLookup) {
    const attemptId = lookup.commandId === undefined ? lookup.attemptId :
      row<{ attemptId: string }>('occupancy.interruptCommand', JSON.stringify([role.roleId, lookup.commandId]))?.value.attemptId;
    if (attemptId === undefined) return;
    const receipt = row<InterruptReceipt>('occupancy.interrupt', attemptId)?.value;
    return receipt?.round.attemptId === attemptId && equal(receipt.round.role, role) && originalAttempt(receipt.round)
      ? receipt : undefined;
  }

  function toolSources(round: RoundRef) {
    if (!originalAttempt(round)) return [];
    const session = row<HostSession>('execution.hostSession', round.attemptId)?.value;
    const vendor = row<VendorRoundRef>('execution.vendorRound', round.attemptId)?.value;
    const tree = row<RoundAttempt<'wire'>>('occupancy.attempt', round.attemptId)?.value.tree;
    // The attempt is the original round identity even before a native round ID
    // exists. Legacy reports bind it to a tree without recording a host session.
    const treeKey = tree && [tree.treeId, String(tree.treeGeneration), tree.launchId];
    const scope = vendor && !equal(vendor.round, round) ? undefined :
      session ? ['vendor', session.vendorInstanceId] : treeKey && ['tree', ...treeKey];
    const callScope = scope && [...scope, vendor?.vendorSessionId ?? round.sessionId,
      String(vendor?.vendorConnectionGeneration ?? ''), vendor?.vendorRoundId ?? '', round.attemptId];
    const evidence = db.prepare(`SELECT value_json,commit_sequence FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND (value_json ->> '$.activity.kind' IN ('toolCall','command','toolResult')
        OR (value_json ->> '$.activity.kind'='subagent' AND value_json ->> '$.activity.toolName' IS NOT NULL
          AND value_json ->> '$.activity.toolCallId' IS NOT NULL AND value_json ->> '$.activity.taskId' IS NULL))
      ORDER BY commit_sequence,id`);
    return [...evidence.iterate(round.attemptId)].flatMap(r => {
      const { holder, sourceId, round: original, activity, sourceSequence } = JSON.parse(String(r.value_json)) as ToolSource;
      const source = equal(original, round) && originalLink(holder, sourceId);
      return source ? [{ source, activity, sourceSequence: sourceSequence ?? Number(r.commit_sequence), scope: callScope }] : [];
    });
  }

  function messageLink(mail: Message<'wire'>): RecordSourceRef | undefined {
    if (!canRead(mailSource(mail))) return;
    const correction = row<Correction<'wire'>>('conversations.correction', mail.messageId)?.value;
    if (correction && !canRead(correction.originalAction)) return;
    if ((mail.causeKind === 'correction' || mail.causeKind === 'action') && mail.causeId) {
      const action = actionBinding(mail.causeId)?.originalAction;
      if (action ? !canRead(action) : !canReadId(mail.causeId)) return;
    }
    const sourceId = mail.causeKind === 'assignment' && mail.causeId
      ? db.prepare(`SELECT id FROM current_rows WHERE
          (domain='assignments.assignment' AND id=? AND value_json ->> '$.origin.messageId'=?)
          OR (domain='assignments.delivery' AND value_json ->> '$.assignmentId'=? AND value_json ->> '$.mail.messageId'=?)`)
          .get(mail.causeId, mail.messageId, mail.causeId, mail.messageId)?.id
      : undefined;
    return originalLink(company, String(sourceId ?? mail.messageId));
  }

  function mailbox(role: RoleAddress, conversationId: string, lookup: DeliveryLookup, readDelivery: ActivityDeliveryReader) {
    const snapshot = readGroupMailbox(db, viewer, { role, conversationId, afterSequence: 0 });
    const messages = snapshot.messages.flatMap(mail => {
      const source = messageLink(mail);
      if (!source) return [];
      const { recordId: _storedId, ...fields } = mail;
      const message: Message<'wire'> = { ...fields, ...(source.recordId && { recordId: source.recordId }) };
      return [{ mail: message, source }];
    });
    const visible = new Set(messages.map(({ mail }) => mail.messageId));
    const history = readDelivery(db, viewer, role, lookup);
    return { ...snapshot, messages, deliveries: snapshot.deliveries.filter(receipt => visible.has(receipt.messageId)),
      history: { ...history, messages: history.messages.filter(receipt => visible.has(receipt.message.messageId)),
        corrections: history.corrections.filter(correction => visible.has(correction.message.messageId)) } };
  }

  function eventMessageId(event: ActivityEvent): string | undefined {
    const { messageId, message } = event.data;
    if (typeof messageId === 'string') return messageId;
    if (message && typeof message === 'object' && 'messageId' in message && typeof message.messageId === 'string')
      return message.messageId;
  }

  function visibleEvent(event: ActivityEvent, messageId: string | undefined) {
    const { data } = event;
    if (event.causeId && !canReadCause(event.causeId)) return false;
    if (event.recordId) {
      const record = row<RecordSourceRef>('memory.original', event.recordId)?.value;
      if (!record || !canRead({ ...record, recordId: event.recordId })) return false;
    }
    if (messageId !== undefined && !mailIsVisible(messageId)) return false;
    if (data.originalAction && typeof data.originalAction === 'object' &&
        'holder' in data.originalAction && data.originalAction.holder &&
        typeof data.originalAction.holder === 'object' &&
        'deviceId' in data.originalAction.holder && typeof data.originalAction.holder.deviceId === 'string' &&
        'instanceId' in data.originalAction.holder && typeof data.originalAction.holder.instanceId === 'string' &&
        'sourceId' in data.originalAction && typeof data.originalAction.sourceId === 'string' &&
        !canRead({ holder: { deviceId: data.originalAction.holder.deviceId, instanceId: data.originalAction.holder.instanceId },
          sourceId: data.originalAction.sourceId })) return false;
    if (typeof data.assignmentId === 'string' && !readWork(data.assignmentId)) return false;
    if (typeof data.deliveryId === 'string') {
      const delivery = row<Delivery>('assignments.delivery', data.deliveryId)?.value;
      if (!delivery || !workIsVisible(delivery)) return false;
    }
    if (typeof data.actionId === 'string' && !canReadAction(data.actionId)) return false;
    const itemId = typeof data.itemId === 'string' ? data.itemId : undefined;
    const item = itemId && row<{ visibility: string; sourceId: string }>('owner-inbox.item', itemId)?.value;
    if (item && ((item.visibility === 'owner' && !(viewer.author.kind === 'owner' && viewer.trustedOwner)) ||
        !canReadId(item.sourceId))) return false;
    return true;
  }

  function* events(after: number, before: number, beforeId?: string) {
    const statement = db.prepare(`SELECT event_json FROM events WHERE commit_sequence>?
      AND (commit_sequence<? OR (commit_sequence=? AND (? IS NULL OR event_id<?)))
      AND (? IS NULL OR event_json ->> '$.target.roleId'=?
        OR (event_json ->> '$.kind'='organization.changed' AND json_type(event_json,'$.data.revisions')='array' AND EXISTS (
          SELECT 1 FROM json_each(event_json,'$.data.revisions') r WHERE CASE WHEN r.type='object'
          THEN r.value ->> '$.subject.kind'='role' AND r.value ->> '$.subject.id'=? ELSE 0 END))
        OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery'
          AND d.id=json_array(event_json ->> '$.data.messageId',?)))
        OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows m WHERE m.domain='conversations.message'
          AND m.id=event_json ->> '$.data.messageId' AND m.value_json ->> '$.sender.kind'='role'
          AND m.value_json ->> '$.sender.subjectId'=?))
        OR (event_json ->> '$.kind'='devices.deliveryChanged' AND EXISTS (
          SELECT 1 FROM current_rows m WHERE m.domain='conversations.message' AND m.id IN (
            SELECT l.value_json ->> '$.messageId' FROM current_rows l WHERE l.domain='devices.peerLetter'
              AND l.id=json_array(event_json ->> '$.data.mail.source.deviceId', event_json ->> '$.data.mail.source.instanceId',
                event_json ->> '$.data.mail.source.companyId', event_json ->> '$.data.mail.sourceGeneration',
                event_json ->> '$.data.mail.commandId')
            UNION ALL
            SELECT o.payload_json ->> '$.content.message.messageId' FROM outbox o WHERE o.kind='devices.peerMail'
              AND o.action_id=json_array(event_json ->> '$.data.mail.source.deviceId', event_json ->> '$.data.mail.source.instanceId',
                event_json ->> '$.data.mail.source.companyId', event_json ->> '$.data.mail.sourceGeneration',
                event_json ->> '$.data.mail.commandId', event_json ->> '$.data.mail.target.deviceId',
                event_json ->> '$.data.mail.target.instanceId', event_json ->> '$.data.mail.target.companyId')
          ) AND ((m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?
              AND m.value_json ->> '$.sender.companyId'=event_json ->> '$.target.companyId'
              AND m.value_json ->> '$.sender.deviceId'=event_json ->> '$.target.deviceId'
              AND m.value_json ->> '$.sender.instanceId'=event_json ->> '$.target.instanceId')
            OR EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery' AND d.id=json_array(m.id,?)))
        )))
      AND (? IS NULL OR event_json ->> '$.data.assignmentId'=? OR EXISTS (SELECT 1 FROM current_rows m
        WHERE m.domain='conversations.message' AND m.id=coalesce(event_json ->> '$.data.messageId',event_json ->> '$.causeId')
        AND m.value_json ->> '$.causeKind'='assignment' AND m.value_json ->> '$.causeId'=?))
      ORDER BY commit_sequence DESC,event_id DESC`);
    const roleId = scope.roleId ?? null;
    for (const result of statement.iterate(after, before, before, beforeId ?? null, beforeId ?? null,
      roleId, roleId, roleId, roleId, roleId, roleId, roleId, roleId, roleId,
      scope.assignmentId ?? null, scope.assignmentId ?? null, scope.assignmentId ?? null)) {
      const event = JSON.parse(String(result.event_json)) as ActivityEvent;
      const id = eventMessageId(event);
      if (!visibleEvent(event, id)) continue;
      if (id !== undefined) {
        const mail = row<Message<'wire'>>('conversations.message', id)?.value;
        const source = mail && messageLink(mail);
        if (!source) continue;
        event.data = { ...event.data, source };
      }
      yield event;
    }
  }

  return {
    committedThrough: watermark(db), collection: row<CollectionPosition>('memory.collection', 'final')?.value,
    organizationVersion: row('organization.company', company.companyId)?.version,
    roleIds, readRole, toolSources, controls, mailbox, messageLink, mailIsVisible, canRead, canReadId, canReadAction, canReadSourceRef, canReadRequest, events,
  };
}
