import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type {
  ActivityEvent, ExclusivePosition, WorldAddress, ExecutionScope, Message, RecipientReceipt, RecordSourceRef, RoleAddress,
} from '@rawdesk/contracts/base';
import type { WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { FormPending, HostSession, LiveResource, SubagentRef, SubagentReport, VendorReply, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { AccountBinding, Reconciliation, SendEvidence } from '@rawdesk/contracts/harness';
import type { Correction, DeliveryLookup, DeliveryStatus, InterruptReceipt, InterruptStatusLookup } from '@rawdesk/contracts/intervention';
import type { ActivityDetail, RoundAttempt, RoundBinding, RoundRef } from '@rawdesk/contracts/round';
import type { Assignment, AssignmentAction, AssignmentClaim, AssignmentState, Delivery, Todo, TodoGraph, Worker } from '@rawdesk/contracts/work';
import { sameWorld } from '@rawdesk/conversations/members';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { verifyWorld, watermark } from './world-db.js';
import { readGroupMailbox } from './group-read.js';
import { createSourceAccess, derivedOriginalsWatermark } from './source-visibility.js';

interface Stored<T> {
  value: T;
  version: number;
  commitSequence: number;
}

type Occupant = Omit<RoundBinding, 'round'> & {
  role: RoleAddress; occupancyGeneration: number; sessionId?: string; attemptId?: string;
};
type RoleDefinition = { displayName?: string; archived?: boolean;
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

export type ActivityScope = { world: WorldAddress; roleId?: string; assignmentId?: string };
export type ActivityDeliveryReader = (db: DatabaseSync, viewer: ConversationViewer, role: RoleAddress,
  lookup: DeliveryLookup) => DeliveryStatus;

export type RoleChangeRecord = { commitSequence: number; ordinal: number; roleId: string };

function stored<T>(row: ReturnType<StatementSync['get']>): Stored<T> | undefined {
  if (!row) return;
  return { value: JSON.parse(String(row.value_json)), version: Number(row.version), commitSequence: Number(row.commit_sequence) };
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V) {
  let list = map.get(key);
  if (!list) map.set(key, (list = []));
  list.push(value);
}

function addToSet<K, V>(map: Map<K, Set<V>>, key: K, value: V) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

function bySequence(a: { sourceSequence: number; deliveryId: string }, b: typeof a) {
  return a.sourceSequence - b.sourceSequence || (a.deliveryId < b.deliveryId ? -1 : a.deliveryId > b.deliveryId ? 1 : 0);
}

function providerRequestResolved(closed: ProviderRequest['closed'], answer: SendEvidence | undefined) {
  if (!closed) return answer?.state === 'vendorAccepted';
  return closed.outcome === 'acknowledged' || closed.outcome === 'rejected' || closed.outcome === 'cancelled';
}

export function openRoleActivityRead(db: DatabaseSync, scope: ActivityScope, viewer: ConversationViewer) {
  const { world } = scope;
  verifyWorld(db, world);
  if (!sameWorld(viewer.author, world)) throw Object.assign(new Error('activity.viewer'), { code: 'ACCESS_DENIED' });
  const access = createSourceAccess(db, world, viewer);
  const {
    canRead, canReadId, canReadAction, canReadSourceRef, hasMessage, originalLink,
    messageLink, mailIsVisible, workIsVisible, actionBinding, row,
  } = access;
  function canReadProviderRequest(request: ProviderRequest) {
    return (!request.actionId || canReadAction(request.actionId)) &&
      (!request.form || canReadSourceRef(request.attemptId, request.form.sourceRef));
  }
  function canReadRequest(attemptId: string, requestId: string) {
    const request = row<ProviderRequest>('execution.providerRequest', JSON.stringify([attemptId, requestId]))?.value;
    return !request || canReadProviderRequest(request);
  }
  const canReadCause = (id: string) => hasMessage(id) ? mailIsVisible(id) : canReadAction(id);

  type LoadedWork = {
    assignment: Stored<Assignment>;
    claim: Stored<AssignmentClaim> | undefined;
    state: Stored<AssignmentState> | undefined;
    deliveries: Stored<Delivery>[];
    actions: Stored<AssignmentAction>[];
    todos: Todo[];
    graph: TodoGraph | undefined;
  };
  const workById = new Map<string, LoadedWork | undefined>();

  function loadWorks(ids: readonly string[]) {
    const missing = [...new Set(ids)].filter(id => !workById.has(id));
    if (!missing.length) return;
    const missingJson = JSON.stringify(missing);
    const headRows = db.prepare(`SELECT domain,id,version,value_json,commit_sequence FROM current_rows
      WHERE domain IN ('assignments.assignment','assignments.claim','assignments.state','assignments.graph')
      AND id IN (SELECT value FROM json_each(?))`).all(missingJson);
    const assignments = new Map<string, Stored<Assignment>>();
    const claims = new Map<string, Stored<AssignmentClaim>>();
    const states = new Map<string, Stored<AssignmentState>>();
    const graphs = new Map<string, TodoGraph>();
    for (const item of headRows) {
      const id = String(item.id);
      if (item.domain === 'assignments.assignment') {
        const assignment = stored<Assignment>(item)!;
        if (workIsVisible(assignment.value)) assignments.set(id, assignment);
      } else if (item.domain === 'assignments.claim') claims.set(id, stored<AssignmentClaim>(item)!);
      else if (item.domain === 'assignments.state') states.set(id, stored<AssignmentState>(item)!);
      else if (item.domain === 'assignments.graph') graphs.set(id, stored<TodoGraph>(item)!.value);
    }
    const visibleIds = [...assignments.keys()];
    const deliveriesByWork = new Map<string, Stored<Delivery>[]>();
    const actionsByWork = new Map<string, Stored<AssignmentAction>[]>();
    const todosByWork = new Map<string, Todo[]>();
    const hiddenByWork = new Map<string, Set<string>>();
    if (visibleIds.length) {
      const linked = db.prepare(`SELECT cr.domain,cr.version,cr.value_json,cr.commit_sequence,j.value AS aid
        FROM json_each(?) j
        CROSS JOIN current_rows cr
        WHERE cr.domain IN ('assignments.delivery','assignments.action','assignments.todo','assignments.graph')
          AND json_extract(cr.value_json,'$.assignmentId') = j.value
        ORDER BY cr.commit_sequence,cr.id`).all(JSON.stringify(visibleIds));
      for (const item of linked) {
        const aid = String(item.aid);
        switch (item.domain) {
          case 'assignments.delivery': {
            const result = stored<Delivery>(item)!;
            if (workIsVisible(result.value)) pushTo(deliveriesByWork, aid, result);
            break;
          }
          case 'assignments.action':
            pushTo(actionsByWork, aid, stored<AssignmentAction>(item)!);
            break;
          case 'assignments.todo': {
            const todo = stored<Todo>(item)!.value;
            if (!todo.source || mailIsVisible(todo.source.messageId)) pushTo(todosByWork, aid, todo);
            else addToSet(hiddenByWork, aid, todo.todoId);
            break;
          }
          case 'assignments.graph': graphs.set(aid, stored<TodoGraph>(item)!.value); break;
        }
      }
    }
    for (const id of missing) {
      const assignment = assignments.get(id);
      if (!assignment) {
        workById.set(id, undefined);
        continue;
      }
      const hidden = hiddenByWork.get(id);
      let graph = graphs.get(id);
      if (graph && hidden?.size) {
        graph = { ...graph, edges: graph.edges.filter(edge => !hidden.has(edge.prerequisiteId) && !hidden.has(edge.dependentId)) };
      }
      workById.set(id, {
        assignment, claim: claims.get(id), state: states.get(id),
        deliveries: deliveriesByWork.get(id) ?? [], actions: actionsByWork.get(id) ?? [],
        todos: todosByWork.get(id) ?? [], graph,
      });
    }
  }

  function readWork(id: string) {
    loadWorks([id]);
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
    return [...new Set(roles.flatMap(role => role && sameWorld(role, world) ? [role.roleId] : []))].sort();
  }

  function readOriginalRequestsBatch(
    attempts: readonly { attemptId: string; round: RoundRef; vendor: VendorRoundRef | undefined }[],
  ) {
    const out = new Map<string, ReturnType<typeof assembleOriginalRequests>>();
    if (!attempts.length) return out;
    const attemptIdsJson = JSON.stringify(attempts.map(a => a.attemptId));
    const intentRows = db.prepare(`SELECT domain,id,value_json FROM current_rows
      WHERE domain IN ('execution.mailIntent','execution.openInput')
      AND id IN (SELECT value FROM json_each(?))`).all(attemptIdsJson);
    const intents = new Map<string, MailIntent>();
    const openInputs = new Map<string, { vendorRequestId: string }>();
    for (const r of intentRows) {
      const id = String(r.id);
      const val = JSON.parse(String(r.value_json));
      if (r.domain === 'execution.mailIntent') intents.set(id, val as MailIntent);
      else openInputs.set(id, val as { vendorRequestId: string });
    }
    const reqRows = db.prepare(`SELECT cr.id,cr.value_json FROM json_each(?) j
      CROSS JOIN current_rows cr
      WHERE cr.domain='execution.providerRequest' AND cr.value_json ->> '$.attemptId' = j.value
      ORDER BY cr.commit_sequence,cr.id`).all(attemptIdsJson);
    const reqsByAttempt = new Map<string, { id: string; value: ProviderRequest }[]>();
    for (const r of reqRows) {
      const value = JSON.parse(String(r.value_json)) as ProviderRequest;
      pushTo(reqsByAttempt, value.attemptId, { id: String(r.id), value });
    }
    const recRows = db.prepare(`SELECT cr.value_json FROM json_each(?) j
      CROSS JOIN current_rows cr
      WHERE cr.domain='execution.reconciliation' AND cr.value_json ->> '$.decision.round.attemptId' = j.value
      ORDER BY cr.commit_sequence,cr.id`).all(attemptIdsJson);
    const recsByAttempt = new Map<string, Check[]>();
    for (const r of recRows) {
      const value = JSON.parse(String(r.value_json)) as Check;
      pushTo(recsByAttempt, value.decision.round.attemptId, value);
    }

    function assembleOriginalRequests(
      round: RoundRef,
      vendor: VendorRoundRef | undefined,
      intent: MailIntent | undefined,
      openInput: { vendorRequestId: string } | undefined,
      requests: readonly { id: string; value: ProviderRequest }[],
      reconciliationsRaw: readonly Check[],
    ) {
      const open = intent && equal(intent.round, round) && canReadCause(intent.causeId) ? {
        intentId: intent.intentId, commandId: intent.commandId, conversationId: intent.conversationId,
        ...(openInput && { vendorRequestId: openInput.vendorRequestId }),
        messageIds: intent.messageIds.filter(mailIsVisible),
      } : undefined;
      const visibleRequests = new Map<string, boolean>();
      const provider = requests.flatMap(({ id, value }) => {
        const [, vendorRequestId] = JSON.parse(id) as [string, string];
        if (value.attemptId !== round.attemptId) return [];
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
      const reconciliations = reconciliationsRaw.flatMap(value => {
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

    for (const { attemptId, round, vendor } of attempts) {
      out.set(attemptId, assembleOriginalRequests(
        round, vendor, intents.get(attemptId), openInputs.get(attemptId),
        reqsByAttempt.get(attemptId) ?? [], recsByAttempt.get(attemptId) ?? [],
      ));
    }
    return out;
  }

  function readRoles(ids: readonly string[]) {
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return [];
    const idsJson = JSON.stringify(uniqueIds);
    const definitions = new Map<string, Stored<RoleDefinition>>();
    const workers = new Map<string, Stored<Worker>>();
    const occupants = new Map<string, Occupant>();
    const dispatches = new Map<string, { paused: boolean }>();
    const processedMap = new Map<string, number>();
    const attemptIds = new Set<string>();
    for (const item of db.prepare(`SELECT domain,id,version,value_json,commit_sequence FROM current_rows
      WHERE domain IN ('organization.role','organization.worker','occupancy.current','occupancy.dispatch','conversations.consumePosition')
        AND id IN (SELECT value FROM json_each(?))`).all(idsJson)) {
      const id = String(item.id);
      if (item.domain === 'organization.role') definitions.set(id, stored<RoleDefinition>(item)!);
      else if (item.domain === 'organization.worker') workers.set(id, stored<Worker>(item)!);
      else if (item.domain === 'occupancy.dispatch') dispatches.set(id, stored<{ paused: boolean }>(item)!.value);
      else if (item.domain === 'conversations.consumePosition') processedMap.set(id, stored<{ throughSequence: number }>(item)!.value.throughSequence);
      else if (item.domain === 'occupancy.current') {
        const occ = stored<Occupant>(item)!.value;
        occupants.set(id, occ);
        if (occ.attemptId) attemptIds.add(occ.attemptId);
      }
    }

    const bindingKeyByRole = new Map<string, string>();
    for (const id of uniqueIds) {
      if (occupants.get(id)?.accountRef !== undefined) continue;
      const w = workers.get(id)?.value;
      const execScope = definitions.get(id)?.value.organization?.values.executionScope ??
        (w ? { scope: w.scope, worldId: w.worldId, scopeId: w.scopeId } : undefined);
      const scopeKind = execScope?.scope === 'node' ? 'node' : 'world';
      bindingKeyByRole.set(id, JSON.stringify([id, scopeKind, execScope?.scope === 'node' ? execScope.scopeId : null]));
    }

    const attempts = new Map<string, RoundAttempt>();
    const vendors = new Map<string, VendorRoundRef>();
    const interrupts = new Map<string, InterruptReceipt>();
    if (attemptIds.size) {
      for (const r of db.prepare(`SELECT domain,id,value_json FROM current_rows
        WHERE domain IN ('occupancy.attempt','execution.vendorRound','occupancy.interrupt')
          AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...attemptIds]))) {
        const id = String(r.id);
        const val = JSON.parse(String(r.value_json));
        if (r.domain === 'occupancy.attempt') attempts.set(id, val as RoundAttempt);
        else if (r.domain === 'execution.vendorRound') vendors.set(id, val as VendorRoundRef);
        else interrupts.set(id, val as InterruptReceipt);
      }
    }

    const accountBindings = new Map<string, AccountBinding>();
    if (bindingKeyByRole.size) {
      for (const r of db.prepare(`SELECT id,value_json FROM current_rows
        WHERE domain='occupancy.accountBinding' AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...new Set(bindingKeyByRole.values())]))) {
        accountBindings.set(String(r.id), JSON.parse(String(r.value_json)) as AccountBinding);
      }
    }

    const accountRefByRole = new Map<string, string>();
    for (const id of uniqueIds) {
      const occ = occupants.get(id);
      const bKey = bindingKeyByRole.get(id);
      const ab = occ?.accountRef === undefined && bKey ? accountBindings.get(bKey) : undefined;
      const accountRef = occ?.accountRef ?? (ab && equal(ab.role, { ...world, roleId: id }) ? ab.selection.accountRef : undefined);
      if (accountRef) accountRefByRole.set(id, accountRef);
    }

    const accounts = new Map<string, { state: string }>();
    if (accountRefByRole.size) {
      for (const r of db.prepare(`SELECT id,value_json FROM current_rows
        WHERE domain='occupancy.accountStatus' AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...new Set(accountRefByRole.values())]))) {
        accounts.set(String(r.id), JSON.parse(String(r.value_json)) as { state: string });
      }
    }

    const waitsByRole = new Map<string, WaitRegistration[]>();
    for (const r of db.prepare(`SELECT j.value AS rid, cr.value_json FROM json_each(?) j
      CROSS JOIN current_rows cr
      WHERE cr.domain='wakeups.wait' AND cr.value_json ->> '$.status'='pending'
        AND cr.value_json ->> '$.role.roleId' = j.value
      ORDER BY cr.commit_sequence,cr.id`).all(idsJson)) {
      const w = JSON.parse(String(r.value_json)) as WaitRegistration;
      const rid = String(r.rid);
      if (equal(w.role, { ...world, roleId: rid })) pushTo(waitsByRole, rid, w);
    }

    const occsByRole = new Map<string, WakeOccurrence[]>();
    for (const r of db.prepare(`SELECT j.value AS rid, cr.value_json FROM json_each(?) j
      CROSS JOIN current_rows cr
      WHERE cr.domain='wakeups.occurrence' AND cr.value_json ->> '$.status'='pending'
        AND cr.value_json ->> '$.role.roleId' = j.value
      ORDER BY cr.commit_sequence,cr.id`).all(idsJson)) {
      const occ = JSON.parse(String(r.value_json)) as WakeOccurrence;
      const rid = String(r.rid);
      if (equal(occ.role, { ...world, roleId: rid })) pushTo(occsByRole, rid, occ);
    }

    const resourcesByRole = new Map<string, Resource[]>();
    const subagentIds = new Set<string>();
    const livePairs = uniqueIds.flatMap(id => {
      const occGen = occupants.get(id)?.occupancyGeneration;
      return occGen === undefined ? [] : [[id, occGen] as const];
    });
    if (livePairs.length) {
      for (const r of db.prepare(`SELECT j.value ->> '$[0]' AS rid, cr.value_json FROM json_each(?) j
        CROSS JOIN current_rows cr
        WHERE cr.domain='occupancy.liveResource'
          AND cr.value_json ->> '$.resource.target.round.role.roleId' = j.value ->> '$[0]'
          AND cr.value_json ->> '$.resource.target.round.occupancyGeneration' = j.value ->> '$[1]'
        ORDER BY cr.commit_sequence,cr.id`).all(JSON.stringify(livePairs))) {
        const res = JSON.parse(String(r.value_json)) as Resource;
        const rid = String(r.rid);
        if (equal(res.resource.target.round.role, { ...world, roleId: rid })) {
          pushTo(resourcesByRole, rid, res);
          if (res.resource.kind === 'subagent' && res.resource.subagentId) subagentIds.add(res.resource.subagentId);
        }
      }
    }

    const subagents = new Map<string, Child>();
    const subagentStops = new Map<string, ChildStop>();
    if (subagentIds.size) {
      for (const r of db.prepare(`SELECT domain,id,value_json FROM current_rows
        WHERE domain IN ('occupancy.subagent','occupancy.subagentStop')
          AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...subagentIds]))) {
        const val = JSON.parse(String(r.value_json));
        if (r.domain === 'occupancy.subagent') subagents.set(String(r.id), val as Child);
        else subagentStops.set(String(r.id), val as ChildStop);
      }
    }

    const exitKeyByRole = new Map<string, string>();
    const activeAttempts = new Map<string, { attemptId: string; round: RoundRef; vendor: VendorRoundRef | undefined }>();
    for (const id of uniqueIds) {
      const occ = occupants.get(id);
      const current = occ?.attemptId ? attempts.get(occ.attemptId) : undefined;
      const attempt = current && equal(current.binding.round.role, { ...world, roleId: id }) ? current : undefined;
      if (!attempt) continue;
      const round = attempt.binding.round;
      if (attempt.tree && attempt.terminalSourceId) {
        exitKeyByRole.set(id, JSON.stringify([round.sessionId, attempt.tree.treeId, attempt.tree.treeGeneration, attempt.tree.launchId]));
      }
      if (!activeAttempts.has(round.attemptId)) {
        activeAttempts.set(round.attemptId, { attemptId: round.attemptId, round, vendor: vendors.get(round.attemptId) });
      }
    }

    const exits = new Map<string, { sourceRef: string }>();
    if (exitKeyByRole.size) {
      for (const r of db.prepare(`SELECT id,value_json FROM current_rows
        WHERE domain='occupancy.resourceTreeExit' AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...new Set(exitKeyByRole.values())]))) {
        exits.set(String(r.id), JSON.parse(String(r.value_json)) as { sourceRef: string });
      }
    }

    const originalRequestsByAttempt = readOriginalRequestsBatch([...activeAttempts.values()]);

    const workLinks = scope.assignmentId !== undefined
      ? db.prepare(`SELECT ara.role_id,ara.assignment_id FROM json_each(?) j
          CROSS JOIN activity_role_assignments ara ON ara.role_id = j.value
          CROSS JOIN current_rows a ON a.domain='assignments.assignment' AND a.id=ara.assignment_id
          WHERE ara.assignment_id=?
          ORDER BY a.commit_sequence,a.id`).all(idsJson, scope.assignmentId)
      : db.prepare(`SELECT ara.role_id,ara.assignment_id FROM json_each(?) j
          CROSS JOIN activity_role_assignments ara ON ara.role_id = j.value
          CROSS JOIN current_rows a ON a.domain='assignments.assignment' AND a.id=ara.assignment_id
          ORDER BY a.commit_sequence,a.id`).all(idsJson);
    const workIdsByRole = new Map<string, string[]>();
    const allWorkIds: string[] = [];
    for (const r of workLinks) {
      const aid = String(r.assignment_id);
      pushTo(workIdsByRole, String(r.role_id), aid);
      allWorkIds.push(aid);
    }
    loadWorks(allWorkIds);

    const neededMsgIds = new Set<string>();
    const neededDeliveryKeys = new Set<string>();
    for (const aid of new Set(allWorkIds)) {
      for (const delivery of workById.get(aid)?.deliveries ?? []) {
        if (sameWorld(delivery.value.mail.role, world)) {
          neededMsgIds.add(delivery.value.mail.messageId);
          neededDeliveryKeys.add(JSON.stringify([delivery.value.mail.messageId, delivery.value.mail.role.roleId]));
        }
      }
    }
    const messagesById = new Map<string, Stored<Message>>();
    if (neededMsgIds.size) {
      for (const r of db.prepare(`SELECT id,version,value_json,commit_sequence FROM current_rows
        WHERE domain='conversations.message' AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...neededMsgIds]))) {
        messagesById.set(String(r.id), stored<Message>(r)!);
      }
    }
    const deliveriesByKey = new Map<string, RecipientReceipt>();
    if (neededDeliveryKeys.size) {
      for (const r of db.prepare(`SELECT id,value_json FROM current_rows
        WHERE domain='conversations.delivery' AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...neededDeliveryKeys]))) {
        deliveriesByKey.set(String(r.id), JSON.parse(String(r.value_json)) as RecipientReceipt);
      }
    }

    const byRoleId = new Map<string, ReturnType<typeof assembleRole>>();
    function assembleRole(id: string) {
      const role = { ...world, roleId: id };
      const occupant = occupants.get(id);
      const current = occupant?.attemptId ? attempts.get(occupant.attemptId) : undefined;
      const attempt = current && equal(current.binding.round.role, role) ? current : undefined;
      const accRef = accountRefByRole.get(id);
      const children = (resourcesByRole.get(id) ?? []).flatMap(({ resource, end }) => {
        if (resource.kind !== 'subagent' || !resource.subagentId) return [];
        const child = subagents.get(resource.subagentId);
        if (!child || !equal(child.target.round, resource.target.round)) return [];
        const stop = subagentStops.get(child.subagentId);
        const state = end?.kind === 'terminal' && end.outcome === 'stopped' ? 'stopped' :
          end || stop?.send?.state === 'notSent' || (stop?.vendorReply && stop.vendorReply.outcome !== 'acknowledged') ? 'unconfirmed' : 'requested';
        return [{ subagentId: child.subagentId, target: child.target, parent: child.parent, child: child.child,
          startSourceRef: child.startSourceRef, stop: stop && { requestId: stop.requestId, send: stop.send, vendorReply: stop.vendorReply, state } }];
      });
      const currentWork = (workIdsByRole.get(id) ?? []).flatMap(aid => {
        const work = workById.get(aid);
        return work ? [work] : [];
      });
      const deliveries = [];
      for (const work of currentWork) for (const delivery of work.deliveries) {
        const { mail, assignmentId, deliveryId } = delivery.value;
        if (!equal(mail.role, role)) continue;
        const source = messagesById.get(mail.messageId);
        if (!source || source.value.conversationId !== mail.conversationId) continue;
        const storedDelivery = deliveriesByKey.get(JSON.stringify([source.value.messageId, role.roleId]));
        const receipt = storedDelivery?.messageId === source.value.messageId &&
          storedDelivery.memberVersion === source.value.memberVersion &&
          equal(storedDelivery.recipient, role) ? storedDelivery : undefined;
        if (receipt && receipt.status !== 'consumed') deliveries.push({
          mail, receipt, assignmentId, deliveryId, sourceSequence: source.commitSequence, delivery: delivery.value,
        });
      }
      const interruptRaw = attempt ? interrupts.get(attempt.binding.round.attemptId) : undefined;
      return {
        role, definition: definitions.get(id), worker: workers.get(id), occupant, attempt,
        vendor: attempt ? vendors.get(attempt.binding.round.attemptId) : undefined,
        account: accRef ? accounts.get(accRef) || undefined : undefined,
        waits: waitsByRole.get(id) ?? [], occurrences: occsByRole.get(id) ?? [], resources: resourcesByRole.get(id) ?? [],
        children, originalRequests: attempt ? originalRequestsByAttempt.get(attempt.binding.round.attemptId) : undefined,
        processed: processedMap.get(id), dispatch: dispatches.get(id),
        exit: exitKeyByRole.has(id) ? exits.get(exitKeyByRole.get(id)!) || undefined : undefined,
        work: currentWork, deliveries: deliveries.sort(bySequence),
        interrupt: attempt && interruptRaw?.round.attemptId === attempt.binding.round.attemptId &&
          equal(interruptRaw.round, attempt.binding.round) && sameWorld(interruptRaw.round.role, world) ? interruptRaw : undefined,
      };
    }

    for (const id of uniqueIds) byRoleId.set(id, assembleRole(id));
    return ids.map(id => byRoleId.get(id)!);
  }

  function readRole(id: string) {
    return readRoles([id])[0]!;
  }

  function originalAttempt(round: RoundRef) {
    const attempt = row<RoundAttempt>('occupancy.attempt', round.attemptId)?.value;
    return attempt && equal(round, attempt.binding.round) && sameWorld(round.role, world) &&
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
    const tree = row<RoundAttempt>('occupancy.attempt', round.attemptId)?.value.tree;
    // The attempt is the original round identity even before a native round ID
    // exists. Legacy reports bind it to a tree without recording a host session.
    const treeKey = tree && [tree.treeId, String(tree.treeGeneration), tree.launchId];
    const callScopeBase = vendor && !equal(vendor.round, round) ? undefined :
      session ? ['vendor', session.vendorInstanceId] : treeKey && ['tree', ...treeKey];
    const callScope = callScopeBase && [...callScopeBase, vendor?.vendorSessionId ?? round.sessionId,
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

  function mailbox(role: RoleAddress, conversationId: string, lookup: DeliveryLookup, readDelivery: ActivityDeliveryReader) {
    const snapshot = readGroupMailbox(db, viewer, { role, conversationId, afterSequence: 0 });
    const messages = snapshot.messages.flatMap(mail => {
      const source = messageLink(mail);
      if (!source) return [];
      const { recordId: _storedId, ...fields } = mail;
      const message: Message = { ...fields, ...(source.recordId && { recordId: source.recordId }) };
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

  function projectRawEvent(eventJson: string, ordinal: number): (ActivityEvent & { ordinal: number }) | undefined {
    const event = JSON.parse(eventJson) as ActivityEvent;
    const id = eventMessageId(event);
    if (!visibleEvent(event, id)) return undefined;
    if (id !== undefined) {
      const source = messageLink(id);
      if (!source) return undefined;
      event.data = { ...event.data, source };
    }
    event.ordinal = ordinal;
    return event as ActivityEvent & { ordinal: number };
  }

  const baseOrdinalStmt = db.prepare('SELECT COALESCE(MAX(ordinal) + 1, 0) AS base FROM activity_events WHERE commit_sequence = ?');
  function roleBaseOrdinal(commitSequence: number): number {
    return Number(baseOrdinalStmt.get(commitSequence)?.base ?? 0);
  }

  function* iterateEventQuery(sql: string, params: (string | number)[]) {
    for (const result of db.prepare(sql).iterate(...params)) {
      const projected = projectRawEvent(String(result.event_json), Number(result.ordinal));
      if (projected) yield projected;
    }
  }

  function eventQueryParts() {
    const { roleId, assignmentId } = scope;
    const baseSql = roleId !== undefined
      ? assignmentId !== undefined
        ? `SELECT e.event_json, are.ordinal FROM activity_role_events are
           JOIN activity_events ae USING (event_id) JOIN events e USING (event_id) WHERE are.role_id = ?`
        : `SELECT e.event_json, are.ordinal FROM activity_role_events are
           JOIN events e USING (event_id) WHERE are.role_id = ?`
      : `SELECT e.event_json, ae.ordinal FROM activity_events ae
         JOIN events e USING (event_id) WHERE 1 = 1`;
    const col = roleId !== undefined ? 'are' : 'ae';
    const baseParams: (string | number)[] = roleId !== undefined ? [roleId] : [];
    const assnFilter = assignmentId !== undefined ? ' AND (ae.data_assignment_id = ? OR ae.cause_assignment_id = ?)' : '';
    const assnParams: (string | number)[] = assignmentId !== undefined ? [assignmentId, assignmentId] : [];
    return { baseSql, col, baseParams, assnFilter, assnParams };
  }

  function* events(after: number, before: number, beforeOrdinal?: number, beforeId?: string) {
    const { baseSql, col, baseParams, assnFilter, assnParams } = eventQueryParts();
    if (beforeOrdinal === undefined || beforeId === undefined) {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence > ? AND ${col}.commit_sequence <= ?${assnFilter}
         ORDER BY ${col}.commit_sequence DESC, ${col}.ordinal DESC, ${col}.event_id DESC`,
        [...baseParams, after, before, ...assnParams],
      );
      return;
    }
    if (before > after) {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence = ? AND ${col}.ordinal = ? AND ${col}.event_id < ?${assnFilter}
         ORDER BY ${col}.event_id DESC`,
        [...baseParams, before, beforeOrdinal, beforeId, ...assnParams],
      );
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence = ? AND ${col}.ordinal < ?${assnFilter}
         ORDER BY ${col}.ordinal DESC, ${col}.event_id DESC`,
        [...baseParams, before, beforeOrdinal, ...assnParams],
      );
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence > ? AND ${col}.commit_sequence < ?${assnFilter}
         ORDER BY ${col}.commit_sequence DESC, ${col}.ordinal DESC, ${col}.event_id DESC`,
        [...baseParams, after, before, ...assnParams],
      );
    }
  }

  function* eventChangesAfter(afterPos: ExclusivePosition, before: number) {
    if (afterPos.commitSequence > before || (afterPos.atCommitEnd === true && afterPos.commitSequence === before)) return;
    const { baseSql, col, baseParams, assnFilter, assnParams } = eventQueryParts();
    const afterSeq = afterPos.commitSequence;
    if (afterPos.atCommitEnd !== true && typeof afterPos.ordinal === 'number') {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence = ? AND ${col}.ordinal > ?${assnFilter}
         ORDER BY ${col}.ordinal ASC, ${col}.event_id ASC`,
        [...baseParams, afterSeq, afterPos.ordinal, ...assnParams],
      );
    }
    if (afterSeq < before) {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence > ? AND ${col}.commit_sequence <= ?${assnFilter}
         ORDER BY ${col}.commit_sequence ASC, ${col}.ordinal ASC, ${col}.event_id ASC`,
        [...baseParams, afterSeq, before, ...assnParams],
      );
    }
  }

  function* roleChangesAfter(afterPos: ExclusivePosition, before: number): Iterable<RoleChangeRecord> {
    if (afterPos.commitSequence > before || (afterPos.atCommitEnd === true && afterPos.commitSequence === before)) return;
    const allowedRoles = scope.assignmentId !== undefined ? new Set(roleIds()) : undefined;
    let cachedSeq = -1;
    let cachedBase = 0;
    const baseFor = (seq: number) => seq === cachedSeq ? cachedBase : (cachedBase = roleBaseOrdinal((cachedSeq = seq)));
    const atEnd = afterPos.atCommitEnd === true;
    const afterSeq = afterPos.commitSequence;
    const afterOrd = afterPos.ordinal ?? 0;

    const activeRoleStmt = db.prepare(`SELECT 1 FROM current_rows
      WHERE domain IN ('organization.role','organization.worker') AND id = ? LIMIT 1`);
    const activeCache = new Map<string, boolean>();
    const isActiveRole = (rid: string) => {
      let active = activeCache.get(rid);
      if (active === undefined) activeCache.set(rid, (active = activeRoleStmt.get(rid) !== undefined));
      return active;
    };

    if (scope.roleId !== undefined) {
      if (!isActiveRole(scope.roleId) || (allowedRoles && !allowedRoles.has(scope.roleId))) return;
      const minSeq = atEnd ? afterSeq + 1 : afterSeq;
      for (const r of db.prepare(`SELECT c.commit_sequence,
          (SELECT COUNT(*) FROM activity_role_changes c2 WHERE c2.commit_sequence = c.commit_sequence AND c2.role_id < c.role_id) AS rank
        FROM activity_role_changes c
        WHERE c.role_id = ? AND c.commit_sequence >= ? AND c.commit_sequence <= ?
        ORDER BY c.commit_sequence ASC`).iterate(scope.roleId, minSeq, before)) {
        const seq = Number(r.commit_sequence);
        const ordinal = baseFor(seq) + Number(r.rank);
        if (!atEnd && seq === afterSeq && ordinal <= afterOrd) continue;
        yield { commitSequence: seq, ordinal, roleId: scope.roleId };
      }
      return;
    }

    if (!atEnd) {
      const baseSame = baseFor(afterSeq);
      const skip = Math.max(0, afterOrd - baseSame + 1);
      let rank = skip;
      for (const r of db.prepare(`SELECT role_id FROM activity_role_changes
        WHERE commit_sequence = ? ORDER BY role_id ASC LIMIT -1 OFFSET ?`).iterate(afterSeq, skip)) {
        const rid = String(r.role_id);
        const ordinal = baseSame + rank++;
        if (isActiveRole(rid) && (!allowedRoles || allowedRoles.has(rid))) yield { commitSequence: afterSeq, ordinal, roleId: rid };
      }
    }

    let currentCommit = -1;
    let rankInCommit = 0;
    for (const r of db.prepare(`SELECT commit_sequence, role_id FROM activity_role_changes
      WHERE commit_sequence > ? AND commit_sequence <= ?
      ORDER BY commit_sequence ASC, role_id ASC`).iterate(afterSeq, before)) {
      const seq = Number(r.commit_sequence);
      if (seq !== currentCommit) {
        currentCommit = seq;
        rankInCommit = 0;
      }
      const rid = String(r.role_id);
      const ordinal = baseFor(seq) + rankInCommit++;
      if (isActiveRole(rid) && (!allowedRoles || allowedRoles.has(rid))) yield { commitSequence: seq, ordinal, roleId: rid };
    }
  }

  const committedThrough = watermark(db);
  const originalsThrough = derivedOriginalsWatermark(db, committedThrough, {
    viewer,
    ...(scope.roleId && { roleId: scope.roleId }),
  });

  return {
    committedThrough, collection: { throughSequence: originalsThrough },
    organizationVersion: row('organization.world', world.worldId)?.version,
    roleIds, readRole, readRoles, roleBaseOrdinal, toolSources, controls, mailbox, messageLink, mailIsVisible, canRead, canReadId, canReadAction, canReadSourceRef, canReadRequest, events, eventChangesAfter, roleChangesAfter, workIsVisible,
  };
}
