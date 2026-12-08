import type { DatabaseSync } from 'node:sqlite';
import type { WorldAddress, RequestEnvelope, RoleAddress } from '@rawdesk/contracts/base';
import type { GraphParams, GraphResult, OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import type { Assignment, Delivery, MailboxRef } from '@rawdesk/contracts/work';
import { originalId } from '@rawdesk/memory/originals';
import { derivedOriginalsWatermark, type PendingSourceRow } from '@rawdesk/sqlite-store/source-visibility';
import { watermark } from '@rawdesk/sqlite-store/world-db';

type GraphRequest = RequestEnvelope<'memory.graph', WorldAddress, GraphParams>;

// Bound by the receiver to the authenticated reader and its current grants.
// For the direct-supervisor entry, resolve the organization's tags and relation at
// the source, including archived workers, after enforcing the source's visibility.
export interface GraphAccess {
  // true/false for an ordinary source grant; for the supervisor entry, the
  // authority supplies the authenticated role and the historical organization facts.
  canRead(record: OriginalRecord): boolean | {
    reader: RoleAddress; permissionTags: readonly string[]; supervisorAtSource: RoleAddress | undefined;
  };
  canFollow(edge: OriginalRelation): boolean;
  canReadPending?(pending: PendingSourceRow): boolean;
}

function readable(record: OriginalRecord, access: GraphAccess): boolean {
  const grant = access.canRead(record);
  if (typeof grant === 'boolean') return grant;
  if (!record.role) return false;
  const { reader, permissionTags, supervisorAtSource } = grant;
  return permissionTags.includes('read-direct-report-chat') && supervisorAtSource !== undefined &&
    supervisorAtSource.worldId === record.role.worldId && supervisorAtSource.worldId === reader.worldId &&
    supervisorAtSource.deviceId === record.role.deviceId && supervisorAtSource.instanceId === record.role.instanceId &&
    supervisorAtSource.deviceId === reader.deviceId && supervisorAtSource.instanceId === reader.instanceId &&
    supervisorAtSource.roleId === reader.roleId;
}

function original(db: DatabaseSync, recordId: string): OriginalRecord | undefined {
  const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original' AND id=?").get(recordId);
  return row && JSON.parse(String(row.value_json));
}

// Both the dispatch view and its role-mailbox delivery line use the same
// source lookup. A pending collection or unreadable original has no link yet.
export function workRecordId(db: DatabaseSync, source: Assignment | Delivery, access: GraphAccess): string | undefined {
  const mail = 'deliveryId' in source ? source.mail : source.origin;
  const sourceId = 'deliveryId' in source ? source.deliveryId : source.assignmentId;
  const record = original(db, originalId({ holder: mail.role, sourceId }));
  return record && readable(record, access) ? record.recordId : undefined;
}

export function mailboxDeliveryRecordId(db: DatabaseSync, message: MailboxRef, access: GraphAccess): string | undefined {
  const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
    AND json_extract(value_json, '$.mail.messageId')=?`).get(message.messageId);
  if (!row) return;
  const delivery: Delivery = JSON.parse(String(row.value_json));
  const role = delivery.mail.role;
  if (delivery.mail.conversationId === message.conversationId && role.roleId === message.role.roleId &&
      role.worldId === message.role.worldId && role.deviceId === message.role.deviceId &&
      role.instanceId === message.role.instanceId) return workRecordId(db, delivery, access);
}

// Run on the world's read worker. Read the watermark, edges and original bodies in
// one SQLite snapshot. The adjacency indexes contain IDs, never a second copy of text.
export function readOriginalGraph(db: DatabaseSync, request: GraphRequest, access: GraphAccess,
  connectionGeneration: number): GraphResult {
  const { target, params } = request;
  const result: GraphResult = { retrievalType: 'graph', status: 'empty', items: [], edges: [],
    position: { snapshotId: request.commandId, target, filter: params, connectionGeneration, watermark: 0, complete: true } };
  db.exec('BEGIN');
  try {
    const world = db.prepare('SELECT device_id, instance_id, world_id FROM world_state').get();
    const mismatch = world?.world_id !== target.worldId || world.device_id !== target.deviceId ||
      world.instance_id !== target.instanceId;
    if (mismatch || params.cursor !== undefined) {
      result.status = 'error';
      result.error = { code: mismatch ? 'INSTANCE_MISMATCH' : 'INVALID_ARGUMENT', correlationId: request.commandId,
        location: mismatch ? 'target' : 'params.cursor', retry: 'correctInput' };
      return result;
    }
    result.position.watermark = derivedOriginalsWatermark(db, watermark(db), {
      ...(access.canReadPending && { filterPending: access.canReadPending }),
    });
    const recordId = params.recordId ?? originalId(params.source!);
    const start = original(db, recordId);
    if (!start || !readable(start, access)) return result;
    result.items.push(start);
    result.status = 'ok';
    const visited = new Set([start.recordId]);
    const edges = new Set<string>();
    const select = "SELECT value_json FROM current_rows WHERE domain='memory.relation' AND ";
    const queries = [];
    if (params.direction !== 'incoming') queries.push(db.prepare(select + "json_extract(value_json, '$.fromRecordId')=?"));
    if (params.direction !== 'outgoing') queries.push(db.prepare(select + "json_extract(value_json, '$.toRecordId')=?"));
    for (const item of result.items) {
      const adjacent: OriginalRelation[] = queries.flatMap(query => query.all(item.recordId)
        .map(row => JSON.parse(String(row.value_json))));
      adjacent.sort((a, b) => a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0);
      for (const edge of adjacent) {
        if (edges.has(edge.edgeId) || (params.relations && !params.relations.includes(edge.kind)) || !access.canFollow(edge)) continue;
        const id = edge.fromRecordId === item.recordId ? edge.toRecordId : edge.fromRecordId;
        if (!visited.has(id)) {
          const next = original(db, id);
          if (!next || !readable(next, access)) continue;
          visited.add(id);
          result.items.push(next);
        }
        edges.add(edge.edgeId);
        result.edges.push(edge);
      }
    }
    return result;
  } finally {
    db.exec('ROLLBACK');
  }
}
