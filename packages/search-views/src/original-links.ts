import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, type WorldAddress, type RequestEnvelope } from '@rawdesk/contracts/base';
import type { GraphParams, GraphResult, OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import type { Assignment, Delivery, MailboxRef } from '@rawdesk/contracts/work';
import { originalId } from '@rawdesk/memory/originals';
import { derivedOriginalsWatermark, type PendingSourceRow } from '@rawdesk/sqlite-store/source-visibility';
import { watermark } from '@rawdesk/sqlite-store/world-db';

type GraphRequest = RequestEnvelope<'memory.graph', WorldAddress, GraphParams>;

// Bound by the receiver to the authenticated reader and its current grants.
// Ordinary same-world work records are readable; private sources follow their grants.
export interface GraphAccess {
  // A model preview reads one page of direct neighbors. Only the authenticated
  // reader supplies its session key, never the public command or its arguments.
  previewKey?: string;
  canRead(record: OriginalRecord): boolean;
  canFollow(edge: OriginalRelation): boolean;
  canReadPending?(pending: PendingSourceRow): boolean;
  readOriginal?(recordId: string): OriginalRecord | undefined;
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
  const recordId = originalId({ holder: mail.role, sourceId });
  const record = access.readOriginal ? access.readOriginal(recordId) : original(db, recordId);
  return record && access.canRead(record) ? record.recordId : undefined;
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

// Freeze the edge set at the first read, while checking grants again on every
// page. The published watermark may lag commits while originals are pending.
function graphPage(request: GraphRequest, key: string, committed: number, published: number) {
  const { cursor, ...filter } = request.params;
  const sign = (position: string) => createHmac('sha256', key)
    .update(canonicalJson([request.target, filter, position])).digest('base64url');
  let cut = committed, through = published, side = 0, offset = 0;
  if (cursor !== undefined) {
    const parts = cursor.split('.');
    const position = parts.slice(0, 4).join('.');
    if (parts.length !== 5 || parts[4] !== sign(position)) return;
    [cut, through, side, offset] = parts.slice(0, 4).map(Number) as [number, number, number, number];
    if (cut > committed || through > published) return;
  }
  return { cut, through, side, offset, next(side: number, offset: number) {
    const position = [cut, through, side, offset].join('.');
    return position + '.' + sign(position);
  } };
}

function neighbors(db: DatabaseSync, params: GraphParams, access: GraphAccess, result: GraphResult,
  page: NonNullable<ReturnType<typeof graphPage>>) {
  const root = result.items[0]!.recordId;
  const seen = new Set([root]);
  let remaining = 8192, scanned = 0;
  for (let side = page.side; side < 2; side++) {
    if (side === 0 ? params.direction === 'incoming' : params.direction === 'outgoing') continue;
    let offset = side === page.side ? page.offset : 0;
    // Match work_explicit_edge / work_incoming_edge order, without materializing or sorting the fan-out.
    const adjacent = side === 0
      ? `json_extract(value_json, '$.fromRecordId')=? ORDER BY json_extract(value_json, '$.kind'), json_extract(value_json, '$.toRecordId')`
      : `json_extract(value_json, '$.toRecordId')=? ORDER BY rowid`;
    const query = db.prepare(`SELECT value_json FROM current_rows WHERE domain='memory.relation'
      AND commit_sequence<=? AND ${adjacent} LIMIT 65 OFFSET ?`);
    for (const row of query.iterate(page.cut, root, offset)) {
      if (scanned++ >= 64) {
        result.position.complete = false;
        result.position.nextCursor = page.next(side, offset);
        return;
      }
      const edge = JSON.parse(String(row.value_json)) as OriginalRelation;
      offset++;
      if ((side === 1 && params.direction !== 'incoming' && edge.fromRecordId === root) ||
          (params.relations && !params.relations.includes(edge.kind)) || !access.canFollow(edge)) continue;
      const id = side === 0 ? edge.toRecordId : edge.fromRecordId;
      const next = seen.has(id) ? undefined : original(db, id);
      if (!seen.has(id) && (!next || !access.canRead(next))) continue;
      const bytes = Buffer.byteLength(JSON.stringify(edge)) + Buffer.byteLength(JSON.stringify(id));
      if (result.edges.length >= 12 || bytes > remaining) {
        result.position.complete = false;
        // A single oversized reference needs explicit full retrieval. Never issue a non-advancing cursor.
        if (result.edges.length) result.position.nextCursor = page.next(side, offset - 1);
        return;
      }
      remaining -= bytes;
      if (next) {
        seen.add(id);
        result.items.push(next);
      }
      result.edges.push(edge);
    }
  }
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
    const committed = watermark(db);
    if (!mismatch && (params.cursor === undefined || access.previewKey)) result.position.watermark = derivedOriginalsWatermark(db, committed, {
      ...(access.canReadPending && { filterPending: access.canReadPending }),
    });
    const page = access.previewKey ? graphPage(request, access.previewKey, committed, result.position.watermark) : undefined;
    if (mismatch || (params.cursor !== undefined && !page)) {
      result.position.watermark = 0;
      result.status = 'error';
      result.error = { code: mismatch ? 'INSTANCE_MISMATCH' : 'INVALID_ARGUMENT', correlationId: request.commandId,
        location: mismatch ? 'target' : 'params.cursor', retry: 'correctInput' };
      return result;
    }
    if (page) result.position.watermark = page.through;
    const recordId = params.recordId ?? originalId(params.source!);
    const start = original(db, recordId);
    if (!start || !access.canRead(start)) return result;
    result.items.push(start);
    result.status = 'ok';
    if (page) {
      neighbors(db, params, access, result, page);
      return result;
    }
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
          if (!next || !access.canRead(next)) continue;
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
