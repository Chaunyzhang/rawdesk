import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { WorldAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import { watermark } from '@rawdesk/sqlite-store/world-db';

type Item = InboxItem;
export type PreparedInboxRow = {
  item: Item;
  version: number;
  commitSequence: number;
  time?: Record<string, unknown> | undefined;
  origin?: Record<string, unknown> | undefined;
  systemDetails?: Record<string, unknown> | undefined;
  eventData?: Record<string, unknown> | undefined;
  roleRow?: { version: number; value: Record<string, unknown> } | undefined;
  originalRow?: { version: number; value: Record<string, unknown> } | undefined;
  nodeRow?: { id: string; version: number; value: Record<string, unknown> } | undefined;
  accountRow?: { id: string; version: number; value: Record<string, unknown> } | undefined;
  responseOriginalRows: { id: string; version: number; value: Record<string, unknown> }[];
};
type Views = {
  agent(item: Item): Item | undefined;
  system(item: Item, details?: Record<string, unknown>): SystemMessage | undefined;
  prepareBatch?(rows: readonly PreparedInboxRow[], system: boolean): void;
};

const AGENT_KINDS_SQL = "('question','decision','material','approval','execution.formPending','execution.permissionPending')";
const INBOX_PAGE_SIZE = 100;
const INBOX_SCAN_LIMIT = INBOX_PAGE_SIZE + 1;
const EMPTY_RESP_MEMS: PreparedInboxRow['responseOriginalRows'] = [];

function parseOptRow(versionRaw: unknown, valueRaw: unknown): { version: number; value: Record<string, unknown> } | undefined {
  if (typeof valueRaw !== 'string') return undefined;
  return { version: Number(versionRaw ?? 1), value: JSON.parse(valueRaw) as Record<string, unknown> };
}

function inboxCandidateSql(system: boolean) {
  const kindOp = system ? 'NOT IN' : 'IN';
  const systemCols = system
    ? `,
    od.value_json AS details_json,
    ev.event_json AS event_json,
    orole.version AS role_version, orole.value_json AS role_json,
    onode.id AS node_id, onode.version AS node_version, onode.value_json AS node_json,
    oacc.id AS acc_id, oacc.version AS acc_version, oacc.value_json AS acc_json`
    : '';
  const systemJoins = system
    ? `
  LEFT JOIN current_rows od ON od.domain = 'owner-inbox.systemDetails' AND od.id = ci.id
  LEFT JOIN events ev ON ev.event_id = (ci.value_json ->> '$.sourceId')
    AND (ci.value_json ->> '$.kind') IN ('budget.alert', 'organization.changed')
  LEFT JOIN current_rows orole ON orole.domain = 'organization.role'
    AND orole.id = (ci.value_json ->> '$.sourceRole.roleId')
  LEFT JOIN current_rows onode ON onode.domain = 'organization.node'
    AND (ev.event_json ->> '$.data.scope.kind') = 'node'
    AND onode.id = (ev.event_json ->> '$.data.scope.scopeId')
  LEFT JOIN current_rows oacc ON oacc.domain = 'occupancy.account'
    AND oacc.id = CASE
      WHEN (ci.value_json ->> '$.kind') = 'budget.alert'
        AND (ev.event_json ->> '$.data.scope.kind') IS NOT NULL
        AND (ev.event_json ->> '$.data.scope.kind') NOT IN ('node', 'world')
      THEN (ev.event_json ->> '$.data.scope.scopeId')
      WHEN (ci.value_json ->> '$.kind') IN ('execution.ACCOUNT_LOGIN_REQUIRED', 'execution.ACCOUNT_QUOTA_EXHAUSTED', 'execution.VENDOR_ERROR')
        AND json_valid(ci.id) AND json_type(ci.id) = 'array' AND (ci.id ->> '$[1]') = 'account'
      THEN (ci.id ->> '$[2]')
      ELSE NULL
    END`
    : '';
  return `SELECT
    ci.id, ci.version, ci.commit_sequence, ci.value_json,
    ot.value_json AS time_json,
    oo.value_json AS origin_json,
    omem.version AS mem_version, omem.value_json AS mem_json${systemCols},
    CASE WHEN json_type(ci.value_json, '$.responses') = 'array' THEN
      (SELECT json_group_array(json_object('id', rmem.id, 'v', rmem.version, 'val', rmem.value_json))
       FROM json_each(json_extract(ci.value_json, '$.responses')) jr
       CROSS JOIN current_rows rmem ON rmem.domain = 'memory.original' AND rmem.id = (jr.value ->> '$.recordId')
       WHERE (jr.value ->> '$.recordId') IS NOT NULL)
    ELSE NULL END AS resp_mems_json
  FROM current_rows ci
  LEFT JOIN current_rows ot ON ot.domain = 'owner-inbox.time' AND ot.id = ci.id
  LEFT JOIN current_rows oo ON oo.domain = 'owner-inbox.origin' AND oo.id = ci.id
  LEFT JOIN current_rows omem ON omem.domain = 'memory.original'
    AND (ci.value_json ->> '$.recordId') IS NOT NULL AND omem.id = (ci.value_json ->> '$.recordId')${systemJoins}
  WHERE ci.domain = 'owner-inbox.item'
    AND ci.commit_sequence > ? AND ci.commit_sequence <= ?
    AND (ci.commit_sequence, ci.id) > (?, ?)
    AND (? IS NULL OR (ci.value_json ->> '$.scope') = ?)
    AND (? IS NULL OR (ci.value_json ->> '$.scopeId') = ?)
    AND (ci.value_json ->> '$.kind') ${kindOp} ${AGENT_KINDS_SQL}
  ORDER BY ci.commit_sequence, ci.id
  LIMIT ?`;
}

const inboxStmtsCache = new WeakMap<DatabaseSync, { agent?: StatementSync; system?: StatementSync }>();
function inboxStmtFor(db: DatabaseSync, system: boolean): StatementSync {
  let entry = inboxStmtsCache.get(db);
  if (!entry) {
    entry = {};
    inboxStmtsCache.set(db, entry);
  }
  const key = system ? 'system' : 'agent';
  return (entry[key] ??= db.prepare(inboxCandidateSql(system)));
}

export function inboxPage(db: DatabaseSync, world: WorldAddress, request: WireCommandEnvelope, views: Views, after = 0) {
  const { cursor, ...filter } = request.params;
  const system = request.method.startsWith('system.');
  const subscription = request.method.endsWith('.subscribe');
  const current = watermark(db);
  const key = JSON.stringify([request.method, world.deviceId, world.instanceId, world.worldId, filter.scope, filter.scopeId]);
  let through = current, lastSequence = after, lastId = '';
  if (cursor !== undefined) {
    try {
      const tuple = JSON.parse(String(cursor));
      if (!Array.isArray(tuple) || tuple.length !== 4 || tuple[0] !== key || !Number.isSafeInteger(tuple[1]) ||
        tuple[1] < 0 || tuple[1] > current || !Number.isSafeInteger(tuple[2]) || tuple[2] < 0 || tuple[2] > tuple[1] || typeof tuple[3] !== 'string') throw Error();
      [, through, lastSequence, lastId] = tuple;
    } catch { throw Object.assign(new Error('Invalid cursor'), { code: 'INVALID_ARGUMENT', location: 'params.cursor' }); }
  }
  const hasNonStringFilter =
    (filter.scope !== undefined && typeof filter.scope !== 'string') ||
    (filter.scopeId !== undefined && typeof filter.scopeId !== 'string');
  const messages: SystemMessage[] = [];
  const items: Item[] = [];
  let nextCursor: string | undefined;

  if (!hasNonStringFilter) {
    const scopeParam = filter.scope === undefined ? null : String(filter.scope);
    const scopeIdParam = filter.scopeId === undefined ? null : String(filter.scopeId);
    const rowsStmt = inboxStmtFor(db, system);
    let scanSeq = lastSequence;
    let scanId = lastId;
    const limitParam = subscription ? -1 : INBOX_SCAN_LIMIT;

    while (true) {
      const rawRows = rowsStmt.all(
        after, through, scanSeq, scanId, scopeParam, scopeParam, scopeIdParam, scopeIdParam, limitParam,
      ) as Record<string, unknown>[];
      const rawCount = rawRows.length;
      const parsedBatch: PreparedInboxRow[] = new Array(rawCount);
      for (let i = 0; i < rawCount; i++) {
        const row = rawRows[i]!;
        rawRows[i] = undefined!;
        const item = JSON.parse(String(row.value_json)) as Item;
        const eventObj = system && typeof row.event_json === 'string'
          ? (JSON.parse(row.event_json) as { data?: Record<string, unknown> })
          : undefined;
        const respMemsRaw = typeof row.resp_mems_json === 'string'
          ? (JSON.parse(row.resp_mems_json) as { id: string; v: number; val: string }[])
          : undefined;
        parsedBatch[i] = {
          item,
          version: Number(row.version),
          commitSequence: Number(row.commit_sequence),
          time: typeof row.time_json === 'string' ? (JSON.parse(row.time_json) as Record<string, unknown>) : undefined,
          origin: typeof row.origin_json === 'string' ? (JSON.parse(row.origin_json) as Record<string, unknown>) : undefined,
          systemDetails: system && typeof row.details_json === 'string'
            ? (JSON.parse(row.details_json) as Record<string, unknown>)
            : undefined,
          eventData: eventObj?.data,
          roleRow: system ? parseOptRow(row.role_version, row.role_json) : undefined,
          originalRow: parseOptRow(row.mem_version, row.mem_json),
          nodeRow: system && typeof row.node_id === 'string' && typeof row.node_json === 'string'
            ? { id: row.node_id, version: Number(row.node_version ?? 1), value: JSON.parse(row.node_json) as Record<string, unknown> }
            : undefined,
          accountRow: system && typeof row.acc_id === 'string' && typeof row.acc_json === 'string'
            ? { id: row.acc_id, version: Number(row.acc_version ?? 1), value: JSON.parse(row.acc_json) as Record<string, unknown> }
            : undefined,
          responseOriginalRows: respMemsRaw?.length
            ? respMemsRaw.map(r => ({
                id: r.id,
                version: Number(r.v),
                value: JSON.parse(r.val) as Record<string, unknown>,
              }))
            : EMPTY_RESP_MEMS,
        };
      }
      rawRows.length = 0;
      views.prepareBatch?.(parsedBatch, system);

      let reachedLimit = false;
      for (let i = 0; i < rawCount; i++) {
        const entry = parsedBatch[i]!;
        parsedBatch[i] = undefined!;
        scanSeq = entry.commitSequence;
        scanId = entry.item.itemId;
        const projected = system
          ? views.system(entry.item, entry.eventData)
          : views.agent(entry.item);
        if (!projected) continue;
        if (!subscription && messages.length + items.length === INBOX_PAGE_SIZE) {
          nextCursor = JSON.stringify([key, through, lastSequence, lastId]);
          reachedLimit = true;
          break;
        }
        if ('category' in projected) messages.push(projected);
        else items.push(projected);
        lastSequence = entry.commitSequence;
        lastId = entry.item.itemId;
      }
      parsedBatch.length = 0;
      if (reachedLimit || subscription || rawCount < INBOX_SCAN_LIMIT) break;
    }
  }

  const position = { snapshotId: request.commandId, target: world, filter, watermark: through,
    connectionGeneration: 1, complete: nextCursor === undefined, ...(nextCursor && { nextCursor }) };
  return system ? { position, messages } : { position, items };
}
