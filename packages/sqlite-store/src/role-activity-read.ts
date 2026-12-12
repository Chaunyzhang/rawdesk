import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type {
  ActivityEvent, ExclusivePosition, WorldAddress, ExecutionScope, Message, RecipientReceipt, RecordSourceRef, RoleAddress,
} from '@rawdesk/contracts/base';
import type { WaitRegistration, WakeOccurrence } from '@rawdesk/contracts/collaboration';
import type { FormPending, HostSession, LiveResource, SubagentRef, SubagentReport, VendorReply, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { AccountBinding, Reconciliation, SendEvidence } from '@rawdesk/contracts/harness';
import type { InterruptReceipt, InterruptStatusLookup } from '@rawdesk/contracts/intervention';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { InboxItem } from '@rawdesk/contracts/owner';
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
type MailIntent = {
  rSameAttempt: boolean; rRoundId: unknown; rSessionId: unknown; rOccGen: unknown;
  rSameWorld: boolean; rRoleId: unknown;
  intentId: string; commandId: string; conversationId: string; causeId: string; messageIds: string[];
};
type ProviderRequest = { attemptId: string; actionId?: string; toolCallId?: string; child?: SubagentRef;
  form?: Omit<FormPending, 'header'>; closed?: Pick<VendorReply, 'outcome' | 'sourceRef'>; answer?: { receipt?: SendEvidence } };
type Check = { decision: Reconciliation; externalEffect: Pick<Reconciliation, 'state' | 'sourceRef'> };
type Child = { subagentId: string; target: VendorRoundRef; child: SubagentRef; startSourceRef?: string;
  parent: { kind: 'round' | 'unknown' } | { kind: 'child'; native: Pick<SubagentRef, 'taskId' | 'taskGeneration'> } };
type ChildStop = { childId: string; requestId: string; send?: SendEvidence;
  vendorReply?: { outcome: NonNullable<SubagentReport['stopOutcome']>; sourceRef: string } };

export type ActivityScope = { world: WorldAddress; roleId?: string; assignmentId?: string };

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

function sameRoleAddress(a: RoleAddress | undefined, world: WorldAddress, roleId: string): boolean {
  return !!a && a.roleId === roleId && a.worldId === world.worldId && a.instanceId === world.instanceId && a.deviceId === world.deviceId;
}

function sameRoleAddr(a: RoleAddress | undefined, b: RoleAddress | undefined): boolean {
  return a === b || (!!a && !!b && a.roleId === b.roleId && a.worldId === b.worldId &&
    a.instanceId === b.instanceId && a.deviceId === b.deviceId);
}

function sameRoundRef(a: RoundRef | undefined, b: RoundRef | undefined): boolean {
  return a === b || (!!a && !!b && a.attemptId === b.attemptId && a.roundId === b.roundId &&
    a.sessionId === b.sessionId && a.occupancyGeneration === b.occupancyGeneration &&
    sameRoleAddr(a.role, b.role));
}

function sameIntentRound(intent: MailIntent, round: RoundRef): boolean {
  return intent.rSameAttempt &&
    intent.rSameWorld &&
    intent.rRoundId === round.roundId &&
    intent.rSessionId === round.sessionId &&
    intent.rOccGen === round.occupancyGeneration &&
    intent.rRoleId === round.role.roleId;
}

const alwaysCanReadRequest = (_requestId: string) => true;

function makeCanReadRequest(visibleRequests: Map<string, boolean>) {
  return (requestId: string) => visibleRequests.get(requestId) !== false;
}

function providerRequestResolved(closed: ProviderRequest['closed'], answer: SendEvidence | undefined) {
  if (!closed) return answer?.state === 'vendorAccepted';
  return closed.outcome === 'acknowledged' || closed.outcome === 'rejected' || closed.outcome === 'cancelled';
}

const lazy = (db: DatabaseSync, sql: string): (() => StatementSync) => {
  let compiled: StatementSync | undefined;
  return () => (compiled ??= db.prepare(sql));
};

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw === 'string') return JSON.parse(raw) as T[];
  if (Array.isArray(raw)) return raw as T[];
  return [];
}

function buildRoleActivityStatements(db: DatabaseSync) {
  return {
    allRoleIds: lazy(db, "SELECT COALESCE(json_group_array(id), '[]') AS ids_json FROM current_rows WHERE domain='organization.role'"),
    worksBatch: lazy(db, `SELECT
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each(?) j
       CROSS JOIN current_rows cr ON cr.domain IN ('assignments.assignment','assignments.claim','assignments.state','assignments.graph') AND cr.id = j.value) AS head_json,
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'seq', cr.commit_sequence, 'aid', j.value, 'val', cr.value_json))
       FROM json_each(?) j
       CROSS JOIN current_rows cr ON cr.domain IN ('assignments.delivery','assignments.action','assignments.todo','assignments.graph')
         AND json_extract(cr.value_json,'$.assignmentId') = j.value) AS linked_json`),
    rolesHeadBatch: lazy(db, `SELECT
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($ids) j
       CROSS JOIN current_rows cr ON cr.domain IN ('organization.role','organization.worker','occupancy.current','occupancy.dispatch') AND cr.id = j.value) AS heads_json,
      (SELECT json_group_array(json_object('rid', j.value, 'seq', cr.commit_sequence, 'id', cr.id, 'val', cr.value_json))
       FROM json_each($ids) j
       CROSS JOIN current_rows cr ON cr.domain='wakeups.wait' AND cr.value_json ->> '$.status'='pending' AND cr.value_json ->> '$.role.roleId' = j.value) AS waits_json,
      (SELECT json_group_array(json_object('rid', j.value, 'seq', cr.commit_sequence, 'id', cr.id, 'val', cr.value_json))
       FROM json_each($ids) j
       CROSS JOIN current_rows cr ON cr.domain='wakeups.occurrence' AND cr.value_json ->> '$.status'='pending' AND cr.value_json ->> '$.role.roleId' = j.value) AS occs_json,
      (SELECT json_group_array(json_object('rid', ara.role_id, 'aid', ara.assignment_id, 'seq', a.commit_sequence, 'id', a.id))
       FROM json_each($ids) j
       CROSS JOIN activity_role_assignments ara ON ara.role_id = j.value
       CROSS JOIN current_rows a ON a.domain='assignments.assignment' AND a.id = ara.assignment_id
       WHERE ($assnId IS NULL OR ara.assignment_id = $assnId)) AS work_links_json`),
    rolesOccBatch: lazy(db, `SELECT
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'val', cr.value_json))
       FROM json_each($attIds) j
       CROSS JOIN current_rows cr ON cr.domain IN ('occupancy.attempt','execution.vendorRound','occupancy.interrupt') AND cr.id = j.value) AS att_heads_json,
      (SELECT json_group_array(json_object('id', cr.id, 'val', cr.value_json))
       FROM json_each($bindKeys) j
       CROSS JOIN current_rows cr ON cr.domain='occupancy.accountBinding' AND cr.id = j.value) AS bindings_json,
      (SELECT json_group_array(json_object('rid', (j.value ->> '$[0]'), 'seq', cr.commit_sequence, 'id', cr.id, 'val', cr.value_json))
       FROM json_each($livePairs) j
       CROSS JOIN current_rows cr
       WHERE cr.domain='occupancy.liveResource'
         AND cr.value_json ->> '$.resource.target.round.role.roleId' = (j.value ->> '$[0]')
         AND cr.value_json ->> '$.resource.target.round.occupancyGeneration' = (j.value ->> '$[1]')) AS resources_json,
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($workIds) j
       CROSS JOIN current_rows cr ON cr.domain IN ('assignments.assignment','assignments.claim','assignments.state','assignments.graph') AND cr.id = j.value) AS work_heads_json,
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'seq', cr.commit_sequence, 'aid', j.value, 'val', cr.value_json))
       FROM json_each($workIds) j
       CROSS JOIN current_rows cr
       WHERE cr.domain IN ('assignments.delivery','assignments.action','assignments.todo','assignments.graph')
         AND json_extract(cr.value_json,'$.assignmentId') = j.value) AS work_links_json`),
    rolesDetailBatch: lazy(db, `SELECT
      (SELECT json_group_array(json_object('id', cr.id, 'val', cr.value_json))
       FROM json_each($accRefs) j
       CROSS JOIN current_rows cr ON cr.domain='occupancy.accountStatus' AND cr.id = j.value) AS acc_json,
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'val', cr.value_json))
       FROM json_each($subIds) j
       CROSS JOIN current_rows cr ON cr.domain IN ('occupancy.subagent','occupancy.subagentStop') AND cr.id = j.value) AS sub_json,
      (SELECT json_group_array(json_object('id', cr.id, 'val', cr.value_json))
       FROM json_each($exitKeys) j
       CROSS JOIN current_rows cr ON cr.domain='occupancy.resourceTreeExit' AND cr.id = j.value) AS exit_json,
      (SELECT json_group_array(json_object(
         'id', cr.id,
         'sa', CASE WHEN (cr.value_json ->> '$.round.attemptId') = cr.id THEN 1 ELSE 0 END,
         'ri', cr.value_json ->> '$.round.roundId',
         'si', cr.value_json ->> '$.round.sessionId',
         'og', cr.value_json ->> '$.round.occupancyGeneration',
         'sw', CASE WHEN (cr.value_json ->> '$.round.role.worldId') = $wid
                     AND (cr.value_json ->> '$.round.role.deviceId') = $dev
                     AND (cr.value_json ->> '$.round.role.instanceId') = $inst THEN 1 ELSE 0 END,
         'rr', cr.value_json ->> '$.round.role.roleId',
         'ii', cr.value_json ->> '$.intentId',
         'ci', cr.value_json ->> '$.commandId',
         'cv', cr.value_json ->> '$.conversationId',
         'ca', cr.value_json ->> '$.causeId',
         'mids', cr.value_json -> '$.messageIds'
       ))
       FROM json_each($activeAttIds) j
       CROSS JOIN current_rows cr ON cr.domain='execution.mailIntent' AND cr.id = j.value) AS intent_json,
      (SELECT json_group_array(json_object('id', cr.id, 'vrid', cr.value_json ->> '$.vendorRequestId'))
       FROM json_each($activeAttIds) j
       CROSS JOIN current_rows cr ON cr.domain='execution.openInput' AND cr.id = j.value) AS open_json,
      (SELECT json_group_array(json_object('id', cr.id, 'seq', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($activeAttIds) j
       CROSS JOIN current_rows cr ON cr.domain='execution.providerRequest' AND cr.value_json ->> '$.attemptId' = j.value) AS req_json,
      (SELECT json_group_array(json_object('id', cr.id, 'seq', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($activeAttIds) j
       CROSS JOIN current_rows cr ON cr.domain='execution.reconciliation' AND cr.value_json ->> '$.decision.round.attemptId' = j.value) AS rec_json,
      (SELECT json_group_array(json_object('id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($msgIds) j
       CROSS JOIN current_rows cr ON cr.domain='conversations.message' AND cr.id = j.value) AS msgs_json,
      (SELECT json_group_array(json_object('id', cr.id, 'val', cr.value_json))
       FROM json_each($delivKeys) j
       CROSS JOIN current_rows cr ON cr.domain='conversations.delivery' AND cr.id = j.value) AS delivs_json,
      (SELECT json_group_array(json_object('id', cr.id, 'val', cr.value_json))
       FROM json_each($origIds) j
       CROSS JOIN current_rows cr ON cr.domain='memory.original' AND cr.id = j.value) AS orig_json`),
    eventsPreloadBatch: lazy(db, `SELECT
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($workIds) j
       CROSS JOIN current_rows cr ON cr.domain IN ('assignments.assignment','assignments.claim','assignments.state','assignments.graph') AND cr.id = j.value) AS work_heads_json,
      (SELECT json_group_array(json_object('d', cr.domain, 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'seq', cr.commit_sequence, 'aid', j.value, 'val', cr.value_json))
       FROM json_each($workIds) j
       CROSS JOIN current_rows cr ON cr.domain IN ('assignments.delivery','assignments.action','assignments.todo','assignments.graph')
         AND json_extract(cr.value_json,'$.assignmentId') = j.value) AS work_links_json,
      (SELECT json_group_array(json_object('d', 'assignments.delivery', 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($delivIds) j
       CROSS JOIN current_rows cr ON cr.domain='assignments.delivery' AND cr.id = j.value) AS delivs_json,
      (SELECT json_group_array(json_object('d', 'approvals.action', 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($actionIds) j
       CROSS JOIN current_rows cr ON cr.domain='approvals.action' AND cr.id = j.value) AS actions_json,
      (SELECT json_group_array(json_object('d', 'owner-inbox.item', 'id', cr.id, 'v', cr.version, 'c', cr.commit_sequence, 'val', cr.value_json))
       FROM json_each($itemIds) j
       CROSS JOIN current_rows cr ON cr.domain='owner-inbox.item' AND cr.id = j.value) AS items_json`),
    roleActiveBatch: lazy(db, `SELECT COALESCE(json_group_array(DISTINCT cr.id), '[]') AS ids_json
      FROM json_each(?) j
      CROSS JOIN current_rows cr ON cr.domain IN ('organization.role','organization.worker') AND cr.id = j.value`),
    roleChangesScoped: lazy(db, `SELECT COALESCE(json_group_array(json_object(
         'seq', rc.commit_sequence,
         'rnk', (SELECT COUNT(*) FROM activity_role_changes rc2 WHERE rc2.commit_sequence = rc.commit_sequence AND rc2.role_id < rc.role_id),
         'base', (SELECT COALESCE(MAX(ae.ordinal) + 1, 0) FROM activity_events ae WHERE ae.commit_sequence = rc.commit_sequence)
       )), '[]') AS rows_json
       FROM (
         SELECT commit_sequence, role_id
         FROM activity_role_changes
         WHERE role_id = ? AND commit_sequence >= ? AND commit_sequence <= ?
         ORDER BY commit_sequence ASC
       ) rc`),
    roleChangesAtCommit: lazy(db, `SELECT COALESCE(json_group_array(rc.role_id), '[]') AS rids_json
      FROM (
        SELECT role_id FROM activity_role_changes WHERE commit_sequence = ? ORDER BY role_id ASC LIMIT -1 OFFSET ?
      ) rc`),
    roleChangesFirst: lazy(db, `WITH chunk AS (
        SELECT c.commit_sequence AS seq, c.role_id AS rid,
               (SELECT COALESCE(MAX(ae.ordinal) + 1, 0) FROM activity_events ae WHERE ae.commit_sequence = c.commit_sequence) AS base
        FROM activity_role_changes c
        WHERE c.commit_sequence > ? AND c.commit_sequence <= ?
        ORDER BY c.commit_sequence ASC, c.role_id ASC
        LIMIT 105
      )
      SELECT COALESCE(json_group_array(json_object('seq', seq, 'rid', rid, 'base', base)), '[]') AS rows_json
      FROM chunk`),
    roleChangesNext: lazy(db, `WITH chunk AS (
        SELECT c.commit_sequence AS seq, c.role_id AS rid,
               (SELECT COALESCE(MAX(ae.ordinal) + 1, 0) FROM activity_events ae WHERE ae.commit_sequence = c.commit_sequence) AS base
        FROM activity_role_changes c
        WHERE (c.commit_sequence, c.role_id) > (?, ?) AND c.commit_sequence <= ?
        ORDER BY c.commit_sequence ASC, c.role_id ASC
        LIMIT 105
      )
      SELECT COALESCE(json_group_array(json_object('seq', seq, 'rid', rid, 'base', base)), '[]') AS rows_json
      FROM chunk`),
  };
}

const roleActivityStmtsCache = new WeakMap<DatabaseSync, ReturnType<typeof buildRoleActivityStatements>>();
function roleActivityStmts(db: DatabaseSync) {
  let cached = roleActivityStmtsCache.get(db);
  if (!cached) {
    cached = buildRoleActivityStatements(db);
    roleActivityStmtsCache.set(db, cached);
  }
  return cached;
}

export function openRoleActivityRead(
  db: DatabaseSync,
  scope: ActivityScope,
  viewer: ConversationViewer,
  options?: { staticSnapshot?: boolean },
) {
  const { world } = scope;
  verifyWorld(db, world);
  if (!sameWorld(viewer.author, world)) throw Object.assign(new Error('activity.viewer'), { code: 'ACCESS_DENIED' });
  const rs = roleActivityStmts(db);
  const access = createSourceAccess(db, world, viewer, options?.staticSnapshot === true ? { staticSnapshot: true } : undefined);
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
  const origRecordCache = new Map<string, OriginalRecord | null>();

  function readOriginal(recordId: string): OriginalRecord | undefined {
    if (origRecordCache.has(recordId)) return origRecordCache.get(recordId) ?? undefined;
    const rec = row<OriginalRecord>('memory.original', recordId)?.value;
    origRecordCache.set(recordId, rec ?? null);
    return rec;
  }

  type BatchRowItem = { d: string; id: string; v: number; c: number; val: string; seq?: number; aid?: string };

  function collectWorkPrefetch(
    headRows: readonly BatchRowItem[],
    linkRows: readonly BatchRowItem[],
    messageIds: Set<string>,
    sourceRefs: RecordSourceRef[],
    blindRecordIds: Set<string>,
  ) {
    for (const r of headRows) {
      if (r.d !== 'assignments.assignment') continue;
      const a = JSON.parse(r.val) as Assignment;
      messageIds.add(a.origin.messageId);
      sourceRefs.push({ holder: a.origin.role, sourceId: a.assignmentId });
      blindRecordIds.add(a.assignmentId);
    }
    for (const r of linkRows) {
      if (r.d === 'assignments.delivery') {
        const d = JSON.parse(r.val) as Delivery;
        messageIds.add(d.mail.messageId);
        sourceRefs.push({ holder: d.mail.role, sourceId: d.deliveryId });
        blindRecordIds.add(d.deliveryId);
      } else if (r.d === 'assignments.todo') {
        const t = JSON.parse(r.val) as Todo;
        if (t.source) messageIds.add(t.source.messageId);
      }
    }
  }

  function applyLoadedWorks(
    missing: readonly string[],
    headRows: readonly BatchRowItem[],
    linkRows: readonly BatchRowItem[],
  ) {
    const assignments = new Map<string, Stored<Assignment>>();
    const claims = new Map<string, Stored<AssignmentClaim>>();
    const states = new Map<string, Stored<AssignmentState>>();
    const graphs = new Map<string, TodoGraph>();
    for (const item of headRows) {
      const id = item.id;
      const entry = { value: JSON.parse(item.val), version: Number(item.v), commitSequence: Number(item.c) };
      if (item.d === 'assignments.assignment') {
        const assignment = entry as Stored<Assignment>;
        if (workIsVisible(assignment.value)) assignments.set(id, assignment);
      } else if (item.d === 'assignments.claim') claims.set(id, entry as Stored<AssignmentClaim>);
      else if (item.d === 'assignments.state') states.set(id, entry as Stored<AssignmentState>);
      else if (item.d === 'assignments.graph') graphs.set(id, (entry as Stored<TodoGraph>).value);
    }
    const deliveriesByWork = new Map<string, Stored<Delivery>[]>();
    const actionsByWork = new Map<string, Stored<AssignmentAction>[]>();
    const todosByWork = new Map<string, Todo[]>();
    const hiddenByWork = new Map<string, Set<string>>();
    const sortedLinks = [...linkRows].sort((a, b) =>
      Number(a.seq ?? a.c) - Number(b.seq ?? b.c) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const item of sortedLinks) {
      const aid = item.aid!;
      if (!assignments.has(aid)) continue;
      const entry = { value: JSON.parse(item.val), version: Number(item.v), commitSequence: Number(item.c) };
      switch (item.d) {
        case 'assignments.delivery': {
          const result = entry as Stored<Delivery>;
          if (workIsVisible(result.value)) pushTo(deliveriesByWork, aid, result);
          break;
        }
        case 'assignments.action':
          pushTo(actionsByWork, aid, entry as Stored<AssignmentAction>);
          break;
        case 'assignments.todo': {
          const todo = (entry as Stored<Todo>).value;
          if (!todo.source || mailIsVisible(todo.source.messageId)) pushTo(todosByWork, aid, todo);
          else addToSet(hiddenByWork, aid, todo.todoId);
          break;
        }
        case 'assignments.graph':
          graphs.set(aid, (entry as Stored<TodoGraph>).value);
          break;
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

  function loadWorks(ids: readonly string[]) {
    const missing = [...new Set(ids)].filter(id => !workById.has(id));
    if (!missing.length) return;
    const missingJson = JSON.stringify(missing);
    const wRow = rs.worksBatch().get(missingJson, missingJson) as { head_json?: unknown; linked_json?: unknown } | undefined;
    const headRows = parseJsonArray<BatchRowItem>(wRow?.head_json);
    const linkRows = parseJsonArray<BatchRowItem>(wRow?.linked_json);
    const messageIds = new Set<string>();
    const sourceRefs: RecordSourceRef[] = [];
    const blindRecordIds = new Set<string>();
    collectWorkPrefetch(headRows, linkRows, messageIds, sourceRefs, blindRecordIds);
    access.prefetchSourceBatch({
      messageIds: [...messageIds],
      sourceRefs,
      blindRecordIds: [...blindRecordIds],
      includeMappedRows: false,
    });
    applyLoadedWorks(missing, headRows, linkRows);
  }

  function readWork(id: string) {
    loadWorks([id]);
    return workById.get(id);
  }

  function roleIds() {
    if (scope.roleId !== undefined) return [scope.roleId];
    if (scope.assignmentId === undefined) {
      const rowIds = rs.allRoleIds().get() as { ids_json?: unknown } | undefined;
      return parseJsonArray<string>(rowIds?.ids_json).sort();
    }
    const work = readWork(scope.assignmentId);
    if (!work) return [];
    const { origin, offeredTo } = work.assignment.value;
    const roles = [origin.role, offeredTo, work.claim?.value.claimant.role, work.state?.value.assignee,
      ...work.actions.flatMap(({ value }) => [value.fromRole, value.toRole]),
      ...work.deliveries.map(({ value }) => value.sender.role)];
    return [...new Set(roles.flatMap(role => role && sameWorld(role, world) ? [role.roleId] : []))].sort();
  }

  function addCanReadIdKeys(id: string, rowKeys: { domain: string; id: string }[], blindRecordIds: Set<string>) {
    blindRecordIds.add(id);
    for (const domain of [
      'conversations.correction', 'memory.original', 'memory.roundSource', 'execution.finalEvidence', 'execution.mailSource',
    ]) {
      rowKeys.push({ domain, id });
    }
  }

  function assembleOriginalRequests(
    round: RoundRef,
    vendor: VendorRoundRef | undefined,
    intent: MailIntent | undefined,
    openInput: { vendorRequestId: string } | undefined,
    requests: readonly { id: string; value: ProviderRequest }[],
    reconciliationsRaw: readonly Check[],
  ) {
    const open = intent && sameIntentRound(intent, round) && canReadCause(intent.causeId) ? {
      intentId: intent.intentId, commandId: intent.commandId, conversationId: intent.conversationId,
      ...(openInput && { vendorRequestId: openInput.vendorRequestId }),
      messageIds: intent.messageIds.filter(mailIsVisible),
    } : undefined;
    const visibleRequests = requests.length ? new Map<string, boolean>() : undefined;
    const provider = requests.flatMap(({ id, value }) => {
      const [, vendorRequestId] = JSON.parse(id) as [string, string];
      if (value.attemptId !== round.attemptId) return [];
      const { actionId, toolCallId, form, closed, child } = value;
      const visible = canReadProviderRequest(value);
      visibleRequests!.set(vendorRequestId, visible);
      if (!visible) return [];
      const binding = actionId ? actionBinding(actionId) : undefined;
      const target = form?.target ?? (binding?.request.kind === 'vendor' ? binding.request.target : vendor);
      const sourceRef = binding?.originalAction.sourceId ?? form?.sourceRef ?? actionId ?? vendorRequestId;
      return [{ vendorRequestId, actionId, toolCallId, child, closed, sourceRef, answerReceipt: value.answer?.receipt,
        target: target && sameRoundRef(target.round, round) ? target : undefined,
        form: form && { sourceRef: form.sourceRef, fields: form.fields.map(field => field.kind === 'secret'
          ? { kind: field.kind, fieldId: field.fieldId, label: field.fieldId } : field) } }];
    });
    const reconciliations = reconciliationsRaw.flatMap(value => {
      const { decision } = value;
      return sameRoundRef(decision.round, round) && visibleRequests?.get(decision.originalRequestId) !== false &&
        (decision.originalRequestId !== intent?.intentId || !!open) &&
        (!decision.actionId || canReadAction(decision.actionId)) && canReadId(decision.originalRequestId) ? [value] : [];
    });
    return { open, provider, reconciliations,
      pending: requests.some(({ value }) => !providerRequestResolved(value.closed, value.answer?.receipt)),
      blocking: provider.filter(({ closed, answerReceipt }) => !providerRequestResolved(closed, answerReceipt)),
      canReadRequest: visibleRequests ? makeCanReadRequest(visibleRequests) : alwaysCanReadRequest };
  }

  function readRoles(ids: readonly string[]) {
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return [];
    return access.withReadBatch(() => {
    const idsJson = JSON.stringify(uniqueIds);
    const r1 = rs.rolesHeadBatch().get({
      $ids: idsJson,
      $assnId: scope.assignmentId ?? null,
    }) as { heads_json?: unknown; waits_json?: unknown; occs_json?: unknown; work_links_json?: unknown } | undefined;

    const definitions = new Map<string, Stored<RoleDefinition>>();
    const workers = new Map<string, Stored<Worker>>();
    const occupants = new Map<string, Occupant>();
    const dispatches = new Map<string, { paused: boolean }>();
    const attemptIds = new Set<string>();
    for (const item of parseJsonArray<BatchRowItem>(r1?.heads_json)) {
      const id = item.id;
      const entry = { value: JSON.parse(item.val), version: Number(item.v), commitSequence: Number(item.c) };
      if (item.d === 'organization.role') definitions.set(id, entry as Stored<RoleDefinition>);
      else if (item.d === 'organization.worker') workers.set(id, entry as Stored<Worker>);
      else if (item.d === 'occupancy.dispatch') dispatches.set(id, (entry as Stored<{ paused: boolean }>).value);
      else if (item.d === 'occupancy.current') {
        const occ = (entry as Stored<Occupant>).value;
        occupants.set(id, occ);
        if (occ.attemptId) attemptIds.add(occ.attemptId);
      }
    }

    const waitsByRole = new Map<string, WaitRegistration[]>();
    const waitRows = parseJsonArray<{ rid: string; seq: number; id: string; val: string }>(r1?.waits_json)
      .sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of waitRows) {
      const w = JSON.parse(r.val) as WaitRegistration;
      if (sameRoleAddress(w.role, world, r.rid)) pushTo(waitsByRole, r.rid, w);
    }

    const occsByRole = new Map<string, WakeOccurrence[]>();
    const occRows = parseJsonArray<{ rid: string; seq: number; id: string; val: string }>(r1?.occs_json)
      .sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of occRows) {
      const occ = JSON.parse(r.val) as WakeOccurrence;
      if (sameRoleAddress(occ.role, world, r.rid)) pushTo(occsByRole, r.rid, occ);
    }

    const workLinksRows = parseJsonArray<{ rid: string; aid: string; seq: number; id: string }>(r1?.work_links_json)
      .sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const workIdsByRole = new Map<string, string[]>();
    const allWorkIds: string[] = [];
    for (const r of workLinksRows) {
      pushTo(workIdsByRole, r.rid, r.aid);
      allWorkIds.push(r.aid);
    }
    const missingWorkIds = [...new Set(allWorkIds)].filter(id => !workById.has(id));

    const bindingKeyByRole = new Map<string, string>();
    for (const id of uniqueIds) {
      if (occupants.get(id)?.accountRef !== undefined) continue;
      const w = workers.get(id)?.value;
      const execScope = definitions.get(id)?.value.organization?.values.executionScope ??
        (w ? { scope: w.scope, worldId: w.worldId, scopeId: w.scopeId } : undefined);
      const scopeKind = execScope?.scope === 'node' ? 'node' : 'world';
      bindingKeyByRole.set(id, JSON.stringify([id, scopeKind, execScope?.scope === 'node' ? execScope.scopeId : null]));
    }

    const livePairs = uniqueIds.flatMap(id => {
      const occGen = occupants.get(id)?.occupancyGeneration;
      return occGen === undefined ? [] : [[id, occGen] as const];
    });

    const r2 = rs.rolesOccBatch().get({
      $attIds: JSON.stringify([...attemptIds]),
      $bindKeys: JSON.stringify([...new Set(bindingKeyByRole.values())]),
      $livePairs: JSON.stringify(livePairs),
      $workIds: JSON.stringify(missingWorkIds),
    }) as {
      att_heads_json?: unknown; bindings_json?: unknown; resources_json?: unknown;
      work_heads_json?: unknown; work_links_json?: unknown;
    } | undefined;

    const attempts = new Map<string, RoundAttempt>();
    const vendors = new Map<string, VendorRoundRef>();
    const interrupts = new Map<string, InterruptReceipt>();
    for (const r of parseJsonArray<{ d: string; id: string; val: string }>(r2?.att_heads_json)) {
      const val = JSON.parse(r.val);
      if (r.d === 'occupancy.attempt') attempts.set(r.id, val as RoundAttempt);
      else if (r.d === 'execution.vendorRound') vendors.set(r.id, val as VendorRoundRef);
      else interrupts.set(r.id, val as InterruptReceipt);
    }

    const accountBindings = new Map<string, AccountBinding>();
    for (const r of parseJsonArray<{ id: string; val: string }>(r2?.bindings_json)) {
      accountBindings.set(r.id, JSON.parse(r.val) as AccountBinding);
    }
    const accountRefByRole = new Map<string, string>();
    for (const id of uniqueIds) {
      const occ = occupants.get(id);
      const bKey = bindingKeyByRole.get(id);
      const ab = occ?.accountRef === undefined && bKey ? accountBindings.get(bKey) : undefined;
      const accountRef = occ?.accountRef ?? (ab && sameRoleAddress(ab.role, world, id) ? ab.selection.accountRef : undefined);
      if (accountRef) accountRefByRole.set(id, accountRef);
    }
    accountBindings.clear();
    bindingKeyByRole.clear();

    const resourcesByRole = new Map<string, Resource[]>();
    const subagentIds = new Set<string>();
    const resRows = parseJsonArray<{ rid: string; seq: number; id: string; val: string }>(r2?.resources_json)
      .sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of resRows) {
      const res = JSON.parse(r.val) as Resource;
      if (sameRoleAddress(res.resource.target.round.role, world, r.rid)) {
        pushTo(resourcesByRole, r.rid, res);
        if (res.resource.kind === 'subagent' && res.resource.subagentId) subagentIds.add(res.resource.subagentId);
      }
    }

    const exitKeyByRole = new Map<string, string>();
    const activeAttempts = new Map<string, { attemptId: string; round: RoundRef; vendor: VendorRoundRef | undefined }>();
    for (const id of uniqueIds) {
      const occ = occupants.get(id);
      const current = occ?.attemptId ? attempts.get(occ.attemptId) : undefined;
      const attempt = current && sameRoleAddress(current.binding.round.role, world, id) ? current : undefined;
      if (!attempt) continue;
      const round = attempt.binding.round;
      if (attempt.tree && attempt.terminalSourceId) {
        exitKeyByRole.set(id, JSON.stringify([round.sessionId, attempt.tree.treeId, attempt.tree.treeGeneration, attempt.tree.launchId]));
      }
      if (!activeAttempts.has(round.attemptId)) {
        activeAttempts.set(round.attemptId, { attemptId: round.attemptId, round, vendor: vendors.get(round.attemptId) });
      }
    }

    const workHeads = parseJsonArray<BatchRowItem>(r2?.work_heads_json);
    const workLinks = parseJsonArray<BatchRowItem>(r2?.work_links_json);

    const neededMsgIds = new Set<string>();
    const neededDeliveryKeys = new Set<string>();
    const workOrigIds = new Set<string>();
    const collectDelivAndOrig = (deliveries: readonly Delivery[]) => {
      for (const delivery of deliveries) {
        if (sameWorld(delivery.mail.role, world)) {
          neededMsgIds.add(delivery.mail.messageId);
          neededDeliveryKeys.add(JSON.stringify([delivery.mail.messageId, delivery.mail.role.roleId]));
        }
        const origKey = originalId({ holder: delivery.mail.role, sourceId: delivery.deliveryId });
        if (!origRecordCache.has(origKey)) workOrigIds.add(origKey);
      }
    };
    for (const item of workHeads) {
      if (item.d !== 'assignments.assignment') continue;
      const a = JSON.parse(item.val) as Assignment;
      const origKey = originalId({ holder: a.origin.role, sourceId: a.assignmentId });
      if (!origRecordCache.has(origKey)) workOrigIds.add(origKey);
    }
    const newDelivs: Delivery[] = [];
    for (const item of workLinks) {
      if (item.d === 'assignments.delivery') newDelivs.push(JSON.parse(item.val) as Delivery);
    }
    collectDelivAndOrig(newDelivs);
    for (const aid of new Set(allWorkIds)) {
      const existing = workById.get(aid);
      if (existing) {
        const aOrig = originalId({ holder: existing.assignment.value.origin.role, sourceId: existing.assignment.value.assignmentId });
        if (!origRecordCache.has(aOrig)) workOrigIds.add(aOrig);
        collectDelivAndOrig(existing.deliveries.map(d => d.value));
      }
    }

    const r3 = rs.rolesDetailBatch().get({
      $accRefs: JSON.stringify([...new Set(accountRefByRole.values())]),
      $subIds: JSON.stringify([...subagentIds]),
      $exitKeys: JSON.stringify([...new Set(exitKeyByRole.values())]),
      $activeAttIds: JSON.stringify([...activeAttempts.keys()]),
      $wid: world.worldId,
      $dev: world.deviceId,
      $inst: world.instanceId,
      $msgIds: JSON.stringify([...neededMsgIds]),
      $delivKeys: JSON.stringify([...neededDeliveryKeys]),
      $origIds: JSON.stringify([...workOrigIds]),
    }) as {
      acc_json?: unknown; sub_json?: unknown; exit_json?: unknown;
      intent_json?: unknown; open_json?: unknown; req_json?: unknown; rec_json?: unknown;
      msgs_json?: unknown; delivs_json?: unknown; orig_json?: unknown;
    } | undefined;

    const accounts = new Map<string, { state: string }>();
    for (const r of parseJsonArray<{ id: string; val: string }>(r3?.acc_json)) {
      accounts.set(r.id, JSON.parse(r.val) as { state: string });
    }
    const subagents = new Map<string, Child>();
    const subagentStops = new Map<string, ChildStop>();
    for (const r of parseJsonArray<{ d: string; id: string; val: string }>(r3?.sub_json)) {
      const val = JSON.parse(r.val);
      if (r.d === 'occupancy.subagent') subagents.set(r.id, val as Child);
      else subagentStops.set(r.id, val as ChildStop);
    }
    const exits = new Map<string, { sourceRef: string }>();
    for (const r of parseJsonArray<{ id: string; val: string }>(r3?.exit_json)) {
      exits.set(r.id, JSON.parse(r.val) as { sourceRef: string });
    }

    const prefetchIds = new Set<string>();
    const sourceRefs: RecordSourceRef[] = [];
    const blindRecordIds = new Set<string>();
    const rowKeys: { domain: string; id: string }[] = [];

    collectWorkPrefetch(workHeads, workLinks, prefetchIds, sourceRefs, blindRecordIds);

    for (const oid of workOrigIds) origRecordCache.set(oid, null);
    for (const r of parseJsonArray<{ id: string; val: string }>(r3?.orig_json)) {
      const parsed = JSON.parse(r.val) as OriginalRecord;
      origRecordCache.set(r.id, parsed);
      sourceRefs.push({ holder: parsed.holder, sourceId: parsed.sourceId, recordId: parsed.recordId });
      blindRecordIds.add(parsed.recordId);
    }

    const intents = new Map<string, MailIntent>();
    for (const r of parseJsonArray<{
      id: string; sa: number; ri: unknown; si: unknown; og: unknown; sw: number; rr: unknown;
      ii: string | null; ci: string | null; cv: string | null; ca: string | null; mids: unknown;
    }>(r3?.intent_json)) {
      const messageIds = parseJsonArray<string>(r.mids);
      const causeId = r.ca === null ? '' : String(r.ca);
      intents.set(r.id, {
        rSameAttempt: r.sa === 1, rRoundId: r.ri, rSessionId: r.si, rOccGen: r.og,
        rSameWorld: r.sw === 1, rRoleId: r.rr,
        intentId: r.ii === null ? '' : String(r.ii),
        commandId: r.ci === null ? '' : String(r.ci),
        conversationId: r.cv === null ? '' : String(r.cv),
        causeId,
        messageIds,
      });
      if (causeId) {
        prefetchIds.add(causeId);
        rowKeys.push({ domain: 'approvals.action', id: causeId });
        addCanReadIdKeys(causeId, rowKeys, blindRecordIds);
      }
      for (const mid of messageIds) prefetchIds.add(mid);
    }

    const openInputs = new Map<string, { vendorRequestId: string }>();
    for (const r of parseJsonArray<{ id: string; vrid: string }>(r3?.open_json)) {
      openInputs.set(r.id, { vendorRequestId: String(r.vrid) });
    }

    const reqsByAttempt = new Map<string, { id: string; value: ProviderRequest }[]>();
    const reqRows = parseJsonArray<{ id: string; seq: number; val: string }>(r3?.req_json)
      .sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of reqRows) {
      const value = JSON.parse(r.val) as ProviderRequest;
      pushTo(reqsByAttempt, value.attemptId, { id: r.id, value });
      if (value.actionId) {
        rowKeys.push({ domain: 'approvals.action', id: value.actionId });
        addCanReadIdKeys(value.actionId, rowKeys, blindRecordIds);
      }
      if (value.form) addCanReadIdKeys(value.form.sourceRef, rowKeys, blindRecordIds);
    }

    const recsByAttempt = new Map<string, Check[]>();
    const recRows = parseJsonArray<{ id: string; seq: number; val: string }>(r3?.rec_json)
      .sort((a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const r of recRows) {
      const value = JSON.parse(r.val) as Check;
      pushTo(recsByAttempt, value.decision.round.attemptId, value);
      if (value.decision.actionId) {
        rowKeys.push({ domain: 'approvals.action', id: value.decision.actionId });
        addCanReadIdKeys(value.decision.actionId, rowKeys, blindRecordIds);
      }
      addCanReadIdKeys(value.decision.originalRequestId, rowKeys, blindRecordIds);
    }

    for (const [rid, resList] of resourcesByRole) {
      const liveAtt = occupants.get(rid)?.attemptId;
      for (const { resource } of resList) {
        if (resource.sourceRef) addCanReadIdKeys(resource.sourceRef, rowKeys, blindRecordIds);
        if (resource.kind === 'queuedInput' && resource.requestId) prefetchIds.add(resource.requestId);
        if (resource.kind === 'approval' && resource.requestId) {
          rowKeys.push({ domain: 'approvals.action', id: resource.requestId });
          addCanReadIdKeys(resource.requestId, rowKeys, blindRecordIds);
          if (liveAtt) {
            rowKeys.push({ domain: 'execution.providerRequest', id: JSON.stringify([liveAtt, resource.requestId]) });
          }
        }
      }
    }
    for (const c of subagents.values()) {
      if (c.startSourceRef) addCanReadIdKeys(c.startSourceRef, rowKeys, blindRecordIds);
    }

    access.prefetchSourceBatch({
      messageIds: [...prefetchIds],
      sourceRefs,
      blindRecordIds: [...blindRecordIds],
      rows: rowKeys,
      includeMappedRows: false,
    });

    if (missingWorkIds.length) applyLoadedWorks(missingWorkIds, workHeads, workLinks);

    const originalRequestsByAttempt = new Map<string, ReturnType<typeof assembleOriginalRequests>>();
    for (const { attemptId, round, vendor } of activeAttempts.values()) {
      originalRequestsByAttempt.set(attemptId, assembleOriginalRequests(
        round, vendor, intents.get(attemptId), openInputs.get(attemptId),
        reqsByAttempt.get(attemptId) ?? [], recsByAttempt.get(attemptId) ?? [],
      ));
    }

    const messagesById = new Map<string, Stored<Message>>();
    for (const r of parseJsonArray<{ id: string; v: number; c: number; val: string }>(r3?.msgs_json)) {
      messagesById.set(r.id, { value: JSON.parse(r.val) as Message, version: Number(r.v), commitSequence: Number(r.c) });
    }
    const deliveriesByKey = new Map<string, RecipientReceipt>();
    for (const r of parseJsonArray<{ id: string; val: string }>(r3?.delivs_json)) {
      deliveriesByKey.set(r.id, JSON.parse(r.val) as RecipientReceipt);
    }

    const byRoleId = new Map<string, ReturnType<typeof assembleRole>>();
    function assembleRole(id: string) {
      const role = { ...world, roleId: id };
      const occupant = occupants.get(id);
      const current = occupant?.attemptId ? attempts.get(occupant.attemptId) : undefined;
      const attempt = current && sameRoleAddress(current.binding.round.role, world, id) ? current : undefined;
      const accRef = accountRefByRole.get(id);
      const children = (resourcesByRole.get(id) ?? []).flatMap(({ resource, end }) => {
        if (resource.kind !== 'subagent' || !resource.subagentId) return [];
        const child = subagents.get(resource.subagentId);
        if (!child || !sameRoundRef(child.target.round, resource.target.round)) return [];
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
        if (!sameRoleAddress(mail.role, world, id)) continue;
        const source = messagesById.get(mail.messageId);
        if (!source || source.value.conversationId !== mail.conversationId) continue;
        const storedDelivery = deliveriesByKey.get(JSON.stringify([source.value.messageId, id]));
        const receipt = storedDelivery?.messageId === source.value.messageId &&
          storedDelivery.memberVersion === source.value.memberVersion &&
          sameRoleAddress(storedDelivery.recipient, world, id) ? storedDelivery : undefined;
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
        dispatch: dispatches.get(id),
        exit: exitKeyByRole.has(id) ? exits.get(exitKeyByRole.get(id)!) || undefined : undefined,
        work: currentWork, deliveries: deliveries.sort(bySequence),
        interrupt: attempt && interruptRaw?.round.attemptId === attempt.binding.round.attemptId &&
          sameRoundRef(interruptRaw.round, attempt.binding.round) && sameWorld(interruptRaw.round.role, world) ? interruptRaw : undefined,
      };
    }

    for (const id of uniqueIds) byRoleId.set(id, assembleRole(id));
    return ids.map(id => byRoleId.get(id)!);
    });
  }

  function readRole(id: string) {
    return readRoles([id])[0]!;
  }

  function originalAttempt(round: RoundRef) {
    const attempt = row<RoundAttempt>('occupancy.attempt', round.attemptId)?.value;
    return attempt && sameRoundRef(round, attempt.binding.round) && sameWorld(round.role, world) &&
      (scope.roleId === undefined || round.role.roleId === scope.roleId) &&
      (scope.assignmentId === undefined || roleIds().includes(round.role.roleId));
  }

  function controls(role: RoleAddress, lookup: InterruptStatusLookup) {
    const attemptId = lookup.commandId === undefined ? lookup.attemptId :
      row<{ attemptId: string }>('occupancy.interruptCommand', JSON.stringify([role.roleId, lookup.commandId]))?.value.attemptId;
    if (attemptId === undefined) return;
    const receipt = row<InterruptReceipt>('occupancy.interrupt', attemptId)?.value;
    return receipt?.round.attemptId === attemptId && sameRoleAddr(receipt.round.role, role) && originalAttempt(receipt.round)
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
    const callScopeBase = vendor && !sameRoundRef(vendor.round, round) ? undefined :
      session ? ['vendor', session.vendorInstanceId] : treeKey && ['tree', ...treeKey];
    const callScope = callScopeBase && [...callScopeBase, vendor?.vendorSessionId ?? round.sessionId,
      String(vendor?.vendorConnectionGeneration ?? ''), vendor?.vendorRoundId ?? '', round.attemptId];
    const evidence = db.prepare(`SELECT value_json,commit_sequence FROM current_rows WHERE domain='execution.finalEvidence'
      AND value_json ->> '$.round.attemptId'=? AND (value_json ->> '$.activity.kind' IN ('toolCall','command','toolResult')
        OR (value_json ->> '$.activity.kind'='subagent' AND value_json ->> '$.activity.toolName' IS NOT NULL
          AND value_json ->> '$.activity.toolCallId' IS NOT NULL AND value_json ->> '$.activity.taskId' IS NULL))
      ORDER BY commit_sequence,id`);
    return evidence.all(round.attemptId).flatMap(r => {
      const { holder, sourceId, round: original, activity, sourceSequence } = JSON.parse(String(r.value_json)) as ToolSource;
      const source = sameRoundRef(original, round) && originalLink(holder, sourceId);
      return source ? [{ source, activity, sourceSequence: sourceSequence ?? Number(r.commit_sequence), scope: callScope }] : [];
    });
  }

  function mailbox(role: RoleAddress, conversationId: string, cursor?: string) {
    return readGroupMailbox(db, viewer, {
      role,
      conversationId,
      ...(cursor !== undefined && { cursor }),
    });
  }

  function eventMessageId(event: ActivityEvent): string | undefined {
    const { messageId, message } = event.data;
    if (typeof messageId === 'string') return messageId;
    if (message && typeof message === 'object' && 'messageId' in message && typeof message.messageId === 'string')
      return message.messageId;
  }

  function visibleEvent(event: ActivityEvent, item: InboxItem | undefined) {
    const { data } = event;
    if (event.kind === 'inbox.held' || item?.questionState === 'held') return false;
    if (event.causeId && !canReadCause(event.causeId)) return false;
    if (event.recordId) {
      const record = row<RecordSourceRef>('memory.original', event.recordId)?.value;
      if (!record || !canRead({ ...record, recordId: event.recordId })) return false;
    }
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
    if (item && ((item.visibility === 'owner' && !(viewer.author.kind === 'owner' && viewer.trustedOwner)) ||
        !canReadId(item.sourceId))) return false;
    return true;
  }

  const baseOrdinalStmt = db.prepare('SELECT COALESCE(MAX(ordinal) + 1, 0) AS base FROM activity_events WHERE commit_sequence = ?');
  function roleBaseOrdinal(commitSequence: number): number {
    return Number(baseOrdinalStmt.get(commitSequence)?.base ?? 0);
  }

  function* iterateEventQuery(sql: string, params: (string | number)[]) {
    // Compile per cursor query so interleaved iterations on the same connection never reset an active cursor.
    const stmt = db.prepare(sql);
    const iter = stmt.iterate(...params);
    const BATCH = 115;
    try {
      for (;;) {
        const batch: { event: ActivityEvent; ordinal: number; msgId: string | undefined }[] = [];
        const messageIds = new Set<string>();
        const sourceRefs: RecordSourceRef[] = [];
        const blindRecordIds = new Set<string>();
        const rowKeys: { domain: string; id: string }[] = [];
        const missingWorkIds = new Set<string>();
        const delivIds = new Set<string>();
        const actionIds = new Set<string>();
        const itemIds = new Set<string>();
        for (let i = 0; i < BATCH; i++) {
          const step = iter.next();
          if (step.done) break;
          const result = step.value as { event_json: unknown; ordinal: unknown };
          const event = JSON.parse(String(result.event_json)) as ActivityEvent;
          const msgId = eventMessageId(event);
          if (msgId !== undefined) messageIds.add(msgId);
          if (event.causeId) {
            messageIds.add(event.causeId);
            actionIds.add(event.causeId);
            addCanReadIdKeys(event.causeId, rowKeys, blindRecordIds);
          }
          if (event.recordId) {
            blindRecordIds.add(event.recordId);
            rowKeys.push({ domain: 'memory.original', id: event.recordId });
          }
          const data = event.data;
          if (data.originalAction && typeof data.originalAction === 'object' &&
              'holder' in data.originalAction && data.originalAction.holder &&
              typeof data.originalAction.holder === 'object' &&
              'deviceId' in data.originalAction.holder && typeof data.originalAction.holder.deviceId === 'string' &&
              'instanceId' in data.originalAction.holder && typeof data.originalAction.holder.instanceId === 'string' &&
              'sourceId' in data.originalAction && typeof data.originalAction.sourceId === 'string') {
            sourceRefs.push({
              holder: { deviceId: data.originalAction.holder.deviceId, instanceId: data.originalAction.holder.instanceId },
              sourceId: data.originalAction.sourceId,
            });
          }
          if (typeof data.assignmentId === 'string' && !workById.has(data.assignmentId)) {
            missingWorkIds.add(data.assignmentId);
          }
          if (typeof data.deliveryId === 'string') delivIds.add(data.deliveryId);
          if (typeof data.actionId === 'string') {
            actionIds.add(data.actionId);
            addCanReadIdKeys(data.actionId, rowKeys, blindRecordIds);
          }
          if (typeof data.itemId === 'string') itemIds.add(data.itemId);
          batch.push({ event, ordinal: Number(result.ordinal), msgId });
        }
        if (!batch.length) break;
        const ready = access.withReadBatch(() => {
          const missingArr = [...missingWorkIds];
          const pRow = rs.eventsPreloadBatch().get({
            $workIds: JSON.stringify(missingArr),
            $delivIds: JSON.stringify([...delivIds]),
            $actionIds: JSON.stringify([...actionIds]),
            $itemIds: JSON.stringify([...itemIds]),
          }) as {
            work_heads_json?: unknown; work_links_json?: unknown;
            delivs_json?: unknown; actions_json?: unknown; items_json?: unknown;
          } | undefined;
          const workHeads = parseJsonArray<BatchRowItem>(pRow?.work_heads_json);
          const workLinks = parseJsonArray<BatchRowItem>(pRow?.work_links_json);
          collectWorkPrefetch(workHeads, workLinks, messageIds, sourceRefs, blindRecordIds);

          const preloadedRows: { domain: string; id: string; row: { value: unknown; version: number; commitSequence: number } | null }[] = [];
          const preloadMap = new Set<string>();
          const pushFetchedRows = (items: BatchRowItem[], onVal?: (parsed: Record<string, unknown>) => void) => {
            for (const item of items) {
              const parsed = JSON.parse(item.val) as Record<string, unknown>;
              preloadMap.add(`${item.d}\0${item.id}`);
              preloadedRows.push({
                domain: item.d,
                id: item.id,
                row: { value: parsed, version: Number(item.v), commitSequence: Number(item.c) },
              });
              onVal?.(parsed);
            }
          };
          pushFetchedRows(parseJsonArray<BatchRowItem>(pRow?.delivs_json), parsed => {
            const d = parsed as Delivery;
            messageIds.add(d.mail.messageId);
            sourceRefs.push({ holder: d.mail.role, sourceId: d.deliveryId });
            blindRecordIds.add(d.deliveryId);
          });
          pushFetchedRows(parseJsonArray<BatchRowItem>(pRow?.actions_json), parsed => {
            const act = parsed as ManagedAction;
            if (act.binding?.originalAction) sourceRefs.push(act.binding.originalAction);
            if (act.binding?.mailbox?.messageId) messageIds.add(act.binding.mailbox.messageId);
          });
          pushFetchedRows(parseJsonArray<BatchRowItem>(pRow?.items_json), parsed => {
            const item = parsed as { sourceId?: unknown };
            if (typeof item.sourceId === 'string') {
              messageIds.add(item.sourceId);
              rowKeys.push({ domain: 'approvals.action', id: item.sourceId });
              addCanReadIdKeys(item.sourceId, rowKeys, blindRecordIds);
            }
          });
          for (const did of delivIds) if (!preloadMap.has(`assignments.delivery\0${did}`)) preloadedRows.push({ domain: 'assignments.delivery', id: did, row: null });
          for (const aid of actionIds) if (!preloadMap.has(`approvals.action\0${aid}`)) preloadedRows.push({ domain: 'approvals.action', id: aid, row: null });
          for (const iid of itemIds) if (!preloadMap.has(`owner-inbox.item\0${iid}`)) preloadedRows.push({ domain: 'owner-inbox.item', id: iid, row: null });

          access.prefetchSourceBatch({
            messageIds: [...messageIds],
            sourceRefs,
            blindRecordIds: [...blindRecordIds],
            rows: rowKeys,
            preloadedRows,
            includeMappedRows: false,
          });
          if (missingArr.length) applyLoadedWorks(missingArr, workHeads, workLinks);

          const out: (ActivityEvent & { ordinal: number })[] = [];
          for (const item of batch) {
            const { event, ordinal, msgId } = item;
            const { itemId } = event.data;
            const card = typeof itemId === 'string' ? row<InboxItem>('owner-inbox.item', itemId)?.value : undefined;
            if (!visibleEvent(event, card)) continue;
            if (msgId !== undefined) {
              const source = card?.questionState && card.sourceId === msgId && event.kind.startsWith('inbox.')
                ? originalLink(world, msgId) : messageLink(msgId);
              if (!source) continue;
              event.data = { ...event.data, source };
            }
            event.ordinal = ordinal;
            out.push(event as ActivityEvent & { ordinal: number });
          }
          return out;
        });
        yield* ready;
        if (batch.length < BATCH) break;
      }
    } finally {
      iter.return?.();
    }
  }

  function eventQueryParts(filter?: { kinds?: readonly string[]; excludeKinds?: readonly string[] }) {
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
    const kindParts: string[] = [];
    const kindParams: string[] = [];
    if (filter?.kinds?.length) {
      kindParts.push(`e.event_json ->> '$.kind' IN (${filter.kinds.map(() => '?').join(', ')})`);
      kindParams.push(...filter.kinds);
    }
    if (filter?.excludeKinds?.length) {
      kindParts.push(`e.event_json ->> '$.kind' NOT IN (${filter.excludeKinds.map(() => '?').join(', ')})`);
      kindParams.push(...filter.excludeKinds);
    }
    const kindFilter = kindParts.length ? ` AND ${kindParts.join(' AND ')}` : '';
    return { baseSql, col, baseParams, tailSql: `${assnFilter}${kindFilter}`, tailParams: [...assnParams, ...kindParams] };
  }

  function* events(
    after: number,
    before: number,
    beforeOrdinal?: number,
    beforeId?: string,
    filter?: { kinds?: readonly string[]; excludeKinds?: readonly string[] },
  ) {
    if (filter?.kinds && filter.kinds.length === 0) return;
    const { baseSql, col, baseParams, tailSql, tailParams } = eventQueryParts(filter);
    if (beforeOrdinal === undefined || beforeId === undefined) {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence > ? AND ${col}.commit_sequence <= ?${tailSql}
         ORDER BY ${col}.commit_sequence DESC, ${col}.ordinal DESC, ${col}.event_id DESC`,
        [...baseParams, after, before, ...tailParams],
      );
      return;
    }
    if (before > after) {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence = ? AND ${col}.ordinal = ? AND ${col}.event_id < ?${tailSql}
         ORDER BY ${col}.event_id DESC`,
        [...baseParams, before, beforeOrdinal, beforeId, ...tailParams],
      );
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence = ? AND ${col}.ordinal < ?${tailSql}
         ORDER BY ${col}.ordinal DESC, ${col}.event_id DESC`,
        [...baseParams, before, beforeOrdinal, ...tailParams],
      );
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence > ? AND ${col}.commit_sequence < ?${tailSql}
         ORDER BY ${col}.commit_sequence DESC, ${col}.ordinal DESC, ${col}.event_id DESC`,
        [...baseParams, after, before, ...tailParams],
      );
    }
  }

  function* eventChangesAfter(afterPos: ExclusivePosition, before: number) {
    if (afterPos.commitSequence > before || (afterPos.atCommitEnd === true && afterPos.commitSequence === before)) return;
    const { baseSql, col, baseParams, tailSql, tailParams } = eventQueryParts();
    const afterSeq = afterPos.commitSequence;
    if (afterPos.atCommitEnd !== true && typeof afterPos.ordinal === 'number') {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence = ? AND ${col}.ordinal > ?${tailSql}
         ORDER BY ${col}.ordinal ASC, ${col}.event_id ASC`,
        [...baseParams, afterSeq, afterPos.ordinal, ...tailParams],
      );
    }
    if (afterSeq < before) {
      yield* iterateEventQuery(
        `${baseSql} AND ${col}.commit_sequence > ? AND ${col}.commit_sequence <= ?${tailSql}
         ORDER BY ${col}.commit_sequence ASC, ${col}.ordinal ASC, ${col}.event_id ASC`,
        [...baseParams, afterSeq, before, ...tailParams],
      );
    }
  }

  function* roleChangesAfter(afterPos: ExclusivePosition, before: number): Iterable<RoleChangeRecord> {
    if (afterPos.commitSequence > before || (afterPos.atCommitEnd === true && afterPos.commitSequence === before)) return;
    const allowedRoles = scope.assignmentId !== undefined ? new Set(roleIds()) : undefined;
    const atEnd = afterPos.atCommitEnd === true;
    const afterSeq = afterPos.commitSequence;
    const afterOrd = afterPos.ordinal ?? 0;

    const activeCache = new Map<string, boolean>();
    const ensureActive = (rids: readonly string[]) => {
      const missing = [...new Set(rids)].filter(id => !activeCache.has(id));
      if (!missing.length) return;
      for (const id of missing) activeCache.set(id, false);
      const r = rs.roleActiveBatch().get(JSON.stringify(missing)) as { ids_json?: unknown } | undefined;
      for (const id of parseJsonArray<string>(r?.ids_json)) activeCache.set(id, true);
    };

    if (scope.roleId !== undefined) {
      if (allowedRoles && !allowedRoles.has(scope.roleId)) return;
      const minSeq = atEnd ? afterSeq + 1 : afterSeq;
      const row = rs.roleChangesScoped().get(scope.roleId, minSeq, before) as { rows_json?: unknown } | undefined;
      const rows = parseJsonArray<{ seq: number; rnk: number; base: number }>(row?.rows_json);
      if (!rows.length) return;
      ensureActive([scope.roleId]);
      if (!activeCache.get(scope.roleId)) return;
      for (const r of rows) {
        const ordinal = r.base + r.rnk;
        if (!atEnd && r.seq === afterSeq && ordinal <= afterOrd) continue;
        yield { commitSequence: r.seq, ordinal, roleId: scope.roleId };
      }
      return;
    }

    if (!atEnd) {
      const baseSame = roleBaseOrdinal(afterSeq);
      const skip = Math.max(0, afterOrd - baseSame + 1);
      let rank = skip;
      const r = rs.roleChangesAtCommit().get(afterSeq, skip) as { rids_json?: unknown } | undefined;
      const rids = parseJsonArray<string>(r?.rids_json);
      if (rids.length) {
        ensureActive(rids);
        for (const rid of rids) {
          const ordinal = baseSame + rank++;
          if (activeCache.get(rid) && (!allowedRoles || allowedRoles.has(rid))) {
            yield { commitSequence: afterSeq, ordinal, roleId: rid };
          }
        }
      }
    }

    const ROLE_CHANGE_BATCH = 105;
    let currentCommit = -1;
    let rankInCommit = 0;
    let lastSeq = afterSeq;
    let lastRid = '';
    let first = true;
    for (;;) {
      const r = (first
        ? rs.roleChangesFirst().get(afterSeq, before)
        : rs.roleChangesNext().get(lastSeq, lastRid, before)) as { rows_json?: unknown } | undefined;
      first = false;
      const batch = parseJsonArray<{ seq: number; rid: string; base: number }>(r?.rows_json);
      if (!batch.length) break;
      ensureActive(batch.map(item => item.rid));
      for (const item of batch) {
        if (item.seq !== currentCommit) {
          currentCommit = item.seq;
          rankInCommit = 0;
        }
        const ordinal = item.base + rankInCommit++;
        lastSeq = item.seq;
        lastRid = item.rid;
        if (activeCache.get(item.rid) && (!allowedRoles || allowedRoles.has(item.rid))) {
          yield { commitSequence: item.seq, ordinal, roleId: item.rid };
        }
      }
      if (batch.length < ROLE_CHANGE_BATCH) break;
    }
  }

  const committedThrough = watermark(db);
  const originalsThrough = access.hasPendingSources()
    ? derivedOriginalsWatermark(db, committedThrough, {
        viewer,
        ...(scope.roleId && { roleId: scope.roleId }),
      })
    : committedThrough;

  return {
    committedThrough, collection: { throughSequence: originalsThrough },
    organizationVersion: row('organization.world', world.worldId)?.version,
    roleIds, readRole, readRoles, readOriginal, roleBaseOrdinal, toolSources, controls, mailbox, messageLink, mailIsVisible, canRead, canReadId, canReadAction, canReadSourceRef, canReadRequest, events, eventChangesAfter, roleChangesAfter, workIsVisible,
  };
}
