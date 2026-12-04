import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type {
  ActivityEvent, CompanyAddress, Message, RecipientReceipt, RecordSourceRef, RoleAddress,
} from '@rawdesk/contracts/base';
import type { WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { HostSession, LiveResource, SubagentReport, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { DeliveryLookup, DeliveryStatus, InterruptReceipt } from '@rawdesk/contracts/intervention';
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
type RoleDefinition = { displayName?: string; archived?: boolean; organization?: { archived: boolean; values: { displayName?: string } } };
type Resource = { resource: LiveResource; end?: { kind: 'terminal' | 'verifiedExit'; sourceRef: string; outcome?: SubagentReport['terminal'] } };
type ToolSource = RecordSourceRef & { round: RoundRef; sourceSequence?: number; activity: ActivityDetail };

export type ActivityScope = { company: CompanyAddress; roleId?: string; assignmentId?: string };
export type ActivityDeliveryReader = (db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress,
  lookup: DeliveryLookup) => DeliveryStatus<'wire'>;

function stored<T>(row: ReturnType<StatementSync['get']>): Stored<T> | undefined {
  if (!row) return;
  return { value: JSON.parse(String(row.value_json)), version: Number(row.version), commitSequence: Number(row.commit_sequence) };
}

export function openRoleActivityRead(db: DatabaseSync, scope: ActivityScope, viewer: ConversationViewer) {
  const { company } = scope;
  verifyCompany(db, company);
  if (!sameCompany(viewer.author, company)) throw Object.assign(new Error('activity.viewer'), { code: 'ACCESS_DENIED' });
  const byKey = db.prepare('SELECT version,value_json,commit_sequence FROM current_rows WHERE domain=? AND id=?');
  const row = <T>(domain: string, id: string) => stored<T>(byKey.get(domain, id));
  const canRead = (source: RecordSourceRef) => canReadMailSource(db, viewer, source);
  const mailSource = (mail: Message<'wire'>): RecordSourceRef => ({
    holder: { deviceId: mail.sender.deviceId, instanceId: mail.sender.instanceId },
    sourceId: mail.messageId, ...(mail.recordId && { recordId: mail.recordId }),
  });
  const mailIsVisible = (id: string) => {
    const mail = row<Message<'wire'>>('conversations.message', id)?.value;
    return mail !== undefined && canRead(mailSource(mail));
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

  function readRole(id: string) {
    const role = { ...company, roleId: id };
    const definition = row<RoleDefinition>('organization.role', id);
    const worker = row<Worker>('organization.worker', id);
    const occupant = row<Occupant>('occupancy.current', id)?.value;
    const current = occupant?.attemptId ? row<RoundAttempt<'wire'>>('occupancy.attempt', occupant.attemptId)?.value : undefined;
    const attempt = current && equal(current.binding.round.role, role) ? current : undefined;
    const vendor = attempt && row<VendorRoundRef>('execution.vendorRound', attempt.binding.round.attemptId)?.value;
    const account = occupant?.accountRef && row<{ state: string }>('occupancy.accountStatus', occupant.accountRef)?.value;
    const waits = db.prepare(`SELECT value_json FROM current_rows WHERE domain='wakeups.wait'
      AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.status'='pending' ORDER BY commit_sequence,id`)
      .all(id).map(r => JSON.parse(String(r.value_json)) as WaitRegistration).filter(wait => equal(wait.role, role));
    const occurrences = db.prepare(`SELECT value_json FROM current_rows WHERE domain='wakeups.occurrence'
      AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.status'='pending'
      ORDER BY commit_sequence,id`).all(id)
      .map(r => JSON.parse(String(r.value_json)) as WakeOccurrence).filter(occurrence => equal(occurrence.role, role));
    const resources = db.prepare(`SELECT value_json FROM current_rows WHERE domain='occupancy.liveResource'
      AND value_json ->> '$.resource.target.round.role.roleId'=? ORDER BY commit_sequence,id`).all(id)
      .map(r => JSON.parse(String(r.value_json)) as Resource)
      .filter(({ resource }) => equal(resource.target.round.role, role));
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
    return { role, definition, worker, occupant, attempt, vendor, account: account || undefined, waits, occurrences,
      resources, processed, dispatch, exit: exit || undefined, work: currentWork, deliveries };
  }

  function originalAttempt(round: RoundRef) {
    const attempt = row<RoundAttempt<'wire'>>('occupancy.attempt', round.attemptId)?.value;
    return attempt && equal(round, attempt.binding.round) && sameCompany(round.role, company) &&
      (scope.roleId === undefined || round.role.roleId === scope.roleId) &&
      (scope.assignmentId === undefined || roleIds().includes(round.role.roleId));
  }

  function controls(round: RoundRef) {
    if (!originalAttempt(round)) return;
    const receipt = row<InterruptReceipt>('occupancy.interrupt', round.attemptId)?.value;
    return receipt && equal(receipt.round, round) ? receipt : undefined;
  }

  function toolSources(round: RoundRef) {
    if (!originalAttempt(round)) return [];
    const session = row<HostSession>('execution.hostSession', round.attemptId)?.value;
    const vendor = row<VendorRoundRef>('execution.vendorRound', round.attemptId)?.value;
    const evidence = db.prepare(`SELECT value_json,commit_sequence FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.activity.kind' IN ('toolCall','command','toolResult')
      ORDER BY commit_sequence,id`);
    return [...evidence.iterate(round.attemptId)].flatMap(r => {
      const source = JSON.parse(String(r.value_json)) as ToolSource;
      if (!equal(source.round, round) || !canRead(source)) return [];
      return [{ source, sourceSequence: source.sourceSequence ?? Number(r.commit_sequence),
        // Both pieces were captured for the original attempt by the report
        // path. A later connection alone is never evidence of a match.
        ...(session && vendor && equal(vendor.round, round) && vendor.vendorRoundId && { session, vendor }),
      }];
    });
  }

  function messageLink(mail: Message<'wire'>): RecordSourceRef | undefined {
    if (!canRead(mailSource(mail))) return;
    const sourceId = mail.causeKind === 'assignment' && mail.causeId
      ? db.prepare(`SELECT id FROM current_rows WHERE
          (domain='assignments.assignment' AND id=? AND value_json ->> '$.origin.messageId'=?)
          OR (domain='assignments.delivery' AND value_json ->> '$.assignmentId'=? AND value_json ->> '$.mail.messageId'=?)`)
          .get(mail.causeId, mail.messageId, mail.causeId, mail.messageId)?.id
      : undefined;
    const source: RecordSourceRef = { holder: { deviceId: company.deviceId, instanceId: company.instanceId },
      sourceId: String(sourceId ?? mail.messageId), ...(mail.recordId && { recordId: mail.recordId }) };
    if (canRead(source)) return source;
  }

  function mailbox(role: RoleAddress, conversationId: string, lookup: DeliveryLookup, readDelivery: ActivityDeliveryReader) {
    const snapshot = readGroupMailbox(db, viewer, { role, conversationId, afterSequence: 0 });
    const messages = snapshot.messages.flatMap(mail => {
      const source = messageLink(mail);
      return source ? [{ mail, source }] : [];
    });
    const visible = new Set(messages.map(({ mail }) => mail.messageId));
    const history = readDelivery(db, viewer, role, lookup);
    return { ...snapshot, messages, deliveries: snapshot.deliveries.filter(receipt => visible.has(receipt.messageId)),
      history: { ...history, messages: history.messages.filter(receipt => visible.has(receipt.message.messageId)),
        corrections: history.corrections.filter(correction => visible.has(correction.message.messageId)) } };
  }

  function visibleEvent(event: ActivityEvent) {
    const { data } = event;
    if (event.causeId) {
      const mail = row<Message<'wire'>>('conversations.message', event.causeId)?.value;
      if (mail ? !messageLink(mail) : !canRead({ holder: company, sourceId: event.causeId })) return false;
    }
    if (event.recordId) {
      const record = row<RecordSourceRef>('memory.original', event.recordId)?.value;
      if (!record || !canRead({ ...record, recordId: event.recordId })) return false;
    }
    if (typeof data.messageId === 'string' && !mailIsVisible(data.messageId)) return false;
    if (typeof data.assignmentId === 'string' && !readWork(data.assignmentId)) return false;
    if (typeof data.deliveryId === 'string') {
      const delivery = row<Delivery>('assignments.delivery', data.deliveryId)?.value;
      if (!delivery || !workIsVisible(delivery)) return false;
    }
    const actionId = typeof data.actionId === 'string' ? data.actionId : undefined;
    const actionMail = actionId && row<{ binding: { mailbox: { messageId: string } } }>('approvals.action', actionId)?.value.binding.mailbox;
    if (actionMail && !mailIsVisible(actionMail.messageId)) return false;
    const itemId = typeof data.itemId === 'string' ? data.itemId : undefined;
    const item = itemId && row<{ visibility: string; sourceId: string }>('owner-inbox.item', itemId)?.value;
    if (item && ((item.visibility === 'owner' && !(viewer.author.kind === 'owner' && viewer.trustedOwner)) ||
        !canRead({ holder: company, sourceId: item.sourceId }))) return false;
    return true;
  }

  function* events(after: number, before: number, beforeId?: string) {
    const statement = db.prepare(`SELECT event_json FROM events WHERE commit_sequence>?
      AND (commit_sequence<? OR (commit_sequence=? AND (? IS NULL OR event_id<?)))
      AND (? IS NULL OR event_json ->> '$.target.roleId'=?
        OR EXISTS (SELECT 1 FROM json_each(event_json,'$.data.revisions') r WHERE
          r.value ->> '$.subject.kind'='role' AND r.value ->> '$.subject.id'=?)
        OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery'
          AND d.id=json_array(event_json ->> '$.data.messageId',?)))
        OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows m WHERE m.domain='conversations.message'
          AND m.id=event_json ->> '$.data.messageId' AND m.value_json ->> '$.sender.kind'='role'
          AND m.value_json ->> '$.sender.subjectId'=?)))
      AND (? IS NULL OR event_json ->> '$.data.assignmentId'=? OR EXISTS (SELECT 1 FROM current_rows m
        WHERE m.domain='conversations.message' AND m.id=coalesce(event_json ->> '$.data.messageId',event_json ->> '$.causeId')
        AND m.value_json ->> '$.causeKind'='assignment' AND m.value_json ->> '$.causeId'=?))
      ORDER BY commit_sequence DESC,event_id DESC`);
    const roleId = scope.roleId ?? null;
    for (const result of statement.iterate(after, before, before, beforeId ?? null, beforeId ?? null,
      roleId, roleId, roleId, roleId, roleId, roleId, roleId,
      scope.assignmentId ?? null, scope.assignmentId ?? null, scope.assignmentId ?? null)) {
      const event = JSON.parse(String(result.event_json)) as ActivityEvent;
      if (!visibleEvent(event)) continue;
      const id = event.data.messageId;
      if (typeof id === 'string') {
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
    roleIds, readRole, toolSources, controls, mailbox, canRead, events,
  };
}
