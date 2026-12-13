import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import { canonicalJson, type WorldAddress } from '@rawdesk/contracts/base';
import type { ArtifactVersionRef, Assignment, Delivery, ScopedArtifactRef } from '@rawdesk/contracts/work';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import { openRoleActivityRead } from './role-activity-read.js';

export type ArtifactRead = {
  world: WorldAddress;
  ref: ArtifactVersionRef;
  viewer: ConversationViewer;
  tokenDigest: string | undefined;
};

type SnapshotRow = { ref: RowRef; row: VersionedRow; commitSequence: number };

// Resolve only the identity. Reading the bytes still requires the regular scoped
// authorization, including the session and the visibility of every source letter.
export function deliveredAsset(db: DatabaseSync, ref: ArtifactVersionRef): ScopedArtifactRef | undefined {
  const id = JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]);
  if (db.prepare("SELECT 1 FROM current_rows WHERE domain='artifacts.version' AND id=?").get(id)) return;
  const files = db.prepare(`SELECT id,value_json FROM current_rows WHERE domain='artifacts.executionFile'
    AND value_json->>'$.asset.version.artifactId'=? AND value_json->>'$.asset.version.version'=? LIMIT 2`)
    .all(ref.artifactId, ref.version);
  if (files.length !== 1) return;
  const { asset, assignmentId } = JSON.parse(String(files[0]!.value_json)) as { asset: ScopedArtifactRef; assignmentId: string };
  if (!isDeepStrictEqual(asset.version, ref) || files[0]!.id !== canonicalJson(asset)) return;
  for (const row of db.prepare(`SELECT value_json FROM current_rows WHERE domain='artifacts.deliveryReceipt'
    AND value_json->>'$.assignmentId'=?`).iterate(assignmentId)) {
    const receipt = JSON.parse(String(row.value_json));
    if (receipt.attachments?.some((item: ScopedArtifactRef) => isDeepStrictEqual(item, asset))) return asset;
  }
}

/**
 * Reads an artifact version, its parent assignment, and the caller's session token when source visibility permits.
 */
export function readArtifactSnapshot(
  db: DatabaseSync,
  query: ArtifactRead,
  mapRow: (row: Record<string, SQLOutputValue>) => SnapshotRow,
): SnapshotRow[] {
  const { ref, world, viewer, tokenDigest } = query;
  const get = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
  const id = JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]);
  const version = get.get('artifacts.version', id);
  if (!version) return [];
  const rows: SnapshotRow[] = [];
  const entry = mapRow(version);
  rows.push(entry);
  const assignmentId = String(entry.row.value.assignmentId);
  const job = get.get('assignments.assignment', assignmentId);
  if (!job) return rows;
  const item = mapRow(job);
  rows.push(item);
  if (!tokenDigest) return rows;
  const reader = openRoleActivityRead(db, { world, assignmentId }, viewer);
  const assignment = item.row.value as Assignment;
  const deliveries = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
    AND value_json->>'$.assignmentId'=? AND EXISTS (SELECT 1 FROM json_each(value_json,'$.artifacts')
    WHERE value->>'$.artifactId'=? AND value->>'$.version'=?)`).all(assignmentId, ref.artifactId, ref.version);
  const visible = reader.canReadId(id) && reader.canReadId(ref.artifactId) && reader.canReadId(assignmentId) &&
    reader.mailIsVisible(assignment.origin.messageId) && deliveries.every(row => {
      const delivery = JSON.parse(String(row.value_json)) as Delivery;
      return !delivery.artifacts.some(artifact => isDeepStrictEqual(artifact, ref)) ||
        reader.canReadId(delivery.deliveryId) && reader.mailIsVisible(delivery.mail.messageId);
    });
  const token = visible && get.get('session.token', tokenDigest);
  if (token) rows.push(mapRow(token));
  return rows;
}
