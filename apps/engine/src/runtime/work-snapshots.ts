import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { projectAssignmentRevision, workViews } from '@rawdesk/command-runtime/assignment-commands';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { AssignmentRevision, AssignmentState, LastDelivery } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { snapshotRow, type WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { occupancyStatus } from '../execution/wake.js';

type Rows = WorldSnapshot['rows'];
const columns = 'r.domain,r.id,r.version,r.value_json,r.commit_sequence';

// Called within the final reader's existing transaction. Each role gets at most
// four base rows and its own referenced attempt, never the whole batch.
export function seatSnapshots(db: DatabaseSync, world: WorldAddress) {
  const byRole = (domains: string) => db.prepare(`SELECT ${columns} FROM json_each(?) ids CROSS JOIN current_rows r
    ON r.id=ids.value AND r.domain IN (${domains})`);
  const statuses = byRole("'occupancy.current','occupancy.dispatch','occupancy.summary','occupancy.mcpServers'");
  const placements = byRole("'organization.role','occupancy.current','occupancy.dispatch'");
  const attempts = byRole("'occupancy.attempt'");
  const temporary = db.prepare(`SELECT ${columns} FROM current_rows r WHERE domain='organization.worker'
    AND (?=0 OR value_json->>'$.archived' IS NOT 1 OR id IN (SELECT value FROM json_each(?))) ORDER BY commit_sequence,id`);
  function seats(ids: string[], rows: StatementSync) {
    const groups = new Map<string, Rows>();
    const references = new Map<string, Rows[]>();
    if (!ids.length) return groups;
    for (const raw of rows.iterate(JSON.stringify(ids))) {
      const item = snapshotRow(raw);
      const group = groups.get(item.ref.id) ?? [];
      group.push(item);
      groups.set(item.ref.id, group);
      const attempt = item.row.value.attemptId;
      if (item.ref.domain === 'occupancy.current' && typeof attempt === 'string') {
        const recipients = references.get(attempt) ?? [];
        recipients.push(group);
        references.set(attempt, recipients);
      }
    }
    if (references.size) for (const raw of attempts.iterate(JSON.stringify([...references.keys()]))) {
      const item = snapshotRow(raw);
      for (const group of references.get(item.ref.id)!) group.push(item);
    }
    return groups;
  }
  return {
    statuses(request: WorkRequest<'occupancy.statuses'>) {
      if (!isDeepStrictEqual(request.target, world)) throw localFailure('INSTANCE_MISMATCH', request.commandId);
      const sequence = watermark(db);
      const byId = seats(request.params.roleIds, statuses);
      return { statuses: request.params.roleIds.map(roleId =>
        occupancyStatus({ watermark: sequence, rows: byId.get(roleId) ?? [], events: [] }, { ...world, roleId })) };
    },
    workers(request: WorkRequest<'organization.listWorkers'>) {
      if (!isDeepStrictEqual(request.target, world)) throw localFailure('INSTANCE_MISMATCH', request.commandId);
      const sequence = watermark(db);
      const rows = temporary.all(request.params.activeOnly ? 1 : 0, JSON.stringify(request.params.includeRoleIds ?? [])).map(snapshotRow);
      const byId = seats(rows.map(item => item.ref.id), placements);
      for (const group of byId.values()) rows.push(...group);
      return workViews({ watermark: sequence, rows }, () => undefined)['organization.listWorkers'](request, 1);
    },
  };
}

// The activity index also contains historical owners and delivery recipients.
// Only the seven relations from assignments.list make an assignment eligible.
const relatedToRole = `(a.value_json->>'$.origin.role.roleId'=$role OR a.value_json->>'$.offeredTo.roleId'=$role
  OR EXISTS (SELECT 1 FROM current_rows c WHERE c.domain='assignments.claim' AND c.id=a.id AND c.value_json->>'$.claimant.role.roleId'=$role)
  OR EXISTS (SELECT 1 FROM current_rows s WHERE s.domain='assignments.state' AND s.id=a.id AND s.value_json->>'$.assignee.roleId'=$role)
  OR EXISTS (SELECT 1 FROM current_rows f WHERE f.domain='assignments.action' AND f.value_json->>'$.assignmentId'=+a.id
    AND (f.value_json->>'$.fromRole.roleId'=$role OR f.value_json->>'$.toRole.roleId'=$role))
  OR EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='assignments.delivery' AND json_extract(d.value_json,'$.assignmentId')=+a.id
    AND d.value_json->>'$.sender.role.roleId'=$role))`;

// Older worlds may have only part of the derived index. Verify existing
// coverage once per reader before relying on its insert/update triggers.
function completeRoleIndex(db: DatabaseSync) {
  const schema = db.prepare(`SELECT name,sql FROM sqlite_schema WHERE name IN
    ('activity_role_assignments','activity_assignments_insert','activity_assignments_update')`).all();
  if (schema.length !== 3 || schema.some(row => row.name !== 'activity_role_assignments' &&
      !String(row.sql).includes('$.toRole.roleId'))) return false;
  return !db.prepare(`SELECT 1 FROM current_rows r CROSS JOIN json_each(CASE r.domain
    WHEN 'assignments.assignment' THEN json_array(r.value_json->>'$.origin.role.roleId',r.value_json->>'$.offeredTo.roleId')
    WHEN 'assignments.claim' THEN json_array(r.value_json->>'$.claimant.role.roleId')
    WHEN 'assignments.state' THEN json_array(r.value_json->>'$.assignee.roleId')
    WHEN 'assignments.action' THEN json_array(r.value_json->>'$.fromRole.roleId',r.value_json->>'$.toRole.roleId')
    WHEN 'assignments.delivery' THEN json_array(r.value_json->>'$.sender.role.roleId') END) role
    WHERE r.domain IN ('assignments.assignment','assignments.claim','assignments.state','assignments.action','assignments.delivery')
      AND role.value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM activity_role_assignments a
        WHERE a.role_id=role.value AND a.assignment_id=coalesce(r.value_json->>'$.assignmentId',r.id)) LIMIT 1`).get();
}

export function latestAssignmentReader(db: DatabaseSync) {
  let latest: StatementSync | undefined;
  return (roleId: string) => {
    if (!latest) {
      const source = completeRoleIndex(db)
        ? `activity_role_assignments link CROSS JOIN current_rows a ON a.id=link.assignment_id WHERE link.role_id=$role AND`
        : 'current_rows a WHERE';
      latest = db.prepare(`SELECT a.id FROM ${source} a.domain='assignments.assignment' AND ${relatedToRole}
        ORDER BY a.commit_sequence DESC,a.id DESC LIMIT 1`);
    }
    return latest.get({ $role: roleId })?.id as string | undefined;
  };
}

// Compare the actual delivery row and the latest task progress independently.
// Required child reviews also affect the parent card. UNION bounds cycles.
const revisionsSql = `WITH RECURSIVE related(root,id) AS (
    SELECT value,value FROM json_each($ids)
    UNION SELECT r.root,child.value FROM related r CROSS JOIN current_rows req
      ON req.domain='assignments.requirements' AND req.id=r.id CROSS JOIN json_each(req.value_json,'$.ids') child
  ), changes(root,seq) AS (
    SELECT r.root,c.commit_sequence FROM related r CROSS JOIN current_rows c ON c.id=r.id AND c.domain IN
      ('assignments.assignment','assignments.claim','assignments.state','assignments.requirements','assignments.lastDelivery','assignments.lastRework','assignments.graph')
    UNION ALL
    SELECT r.root,t.commit_sequence FROM related r CROSS JOIN current_rows t ON t.domain='assignments.todo'
      AND t.id>='['||json_quote(r.id)||',' AND t.id<'['||json_quote(r.id)||'-'
  )
  SELECT a.id,a.version,s.value_json AS state,l.value_json AS last,accepted.value_json->>'$.status' AS acceptance,
    ifnull(q.commit_sequence,0) AS queued,p.seq
  FROM json_each($ids) ids CROSS JOIN current_rows a ON a.domain='assignments.assignment' AND a.id=ids.value
  JOIN (SELECT root,max(seq) AS seq FROM changes GROUP BY root) p ON p.root=a.id
  LEFT JOIN current_rows s ON s.domain='assignments.state' AND s.id=a.id
  LEFT JOIN current_rows l ON l.domain='assignments.lastDelivery' AND l.id=a.id
  LEFT JOIN current_rows accepted ON accepted.domain='assignments.todo'
    AND accepted.id=json_array(a.id,'accept:'||(l.value_json->>'$.deliveryId'))
  LEFT JOIN current_rows q ON q.domain='conversations.roundDelivery' AND q.id=json_array(
    a.value_json->>'$.origin.messageId',a.value_json->>'$.offeredTo.roleId')
  ORDER BY ids.key`;

export function assignmentRevisionReader(db: DatabaseSync) {
  let read: StatementSync | undefined;
  return (assignmentIds: string[]): AssignmentRevision[] => {
    read ??= db.prepare(revisionsSql);
    return read.all({ $ids: JSON.stringify(assignmentIds) }).map(row => ({
      ...projectAssignmentRevision(String(row.id), Number(row.version),
        row.state ? JSON.parse(String(row.state)) as AssignmentState : undefined,
        row.last ? JSON.parse(String(row.last)) as LastDelivery : undefined, () => row.acceptance === 'accepted'),
      queueVersion: Number(row.queued), progressVersion: Number(row.seq),
    }));
  };
}
