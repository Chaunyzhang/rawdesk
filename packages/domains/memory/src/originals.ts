import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { CollectionPosition, OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import { relationId } from './relations.js';

export type SourceKey = Pick<OriginalRecord, 'holder' | 'sourceId'>;

export function originalId({ holder, sourceId }: SourceKey): string {
  return JSON.stringify([holder.deviceId, holder.instanceId, sourceId]);
}

export function originalRecord(source: Omit<OriginalRecord<'wire'>, 'recordId'>): OriginalRecord<'wire'> {
  return { ...source, recordId: originalId(source) };
}

// The memory domain needs only the current row in the company writer transaction.
type Ref = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };
type ReadRows = { company: CompanyAddress; readRow(ref: Ref): Row | undefined };
type Change = { ref: Ref; expectedVersion: number; next: Row };

// Compare the same JSON representation that the company writer persists.
function storedValue(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value));
}

function insertOnce(tx: ReadRows, domain: string, id: string, value: OriginalRecord<'wire'> | OriginalRelation): Change[] {
  const ref = { domain, id };
  const saved = tx.readRow(ref);
  const stored = storedValue(value);
  if (!saved) return [{ ref, expectedVersion: 0, next: { version: 1, value: stored } }];
  if (!isDeepStrictEqual(saved.value, stored)) throw new Error('Conflicting immutable memory source: ' + id);
  return [];
}

export function appendOriginal(tx: ReadRows, record: OriginalRecord<'wire'>, relations: readonly OriginalRelation[]) {
  const { role } = record;
  if (record.recordId !== originalId(record) || role.companyId !== tx.company.companyId ||
      role.deviceId !== tx.company.deviceId || role.instanceId !== tx.company.instanceId) {
    throw new Error('Original does not belong to this company or source');
  }
  if (!Number.isSafeInteger(record.occurredAtMs) || record.occurredAtMs < 0 || typeof record.body !== 'string') {
    throw new Error('Missing final source text or occurrence time');
  }
  const rows = insertOnce(tx, 'memory.original', record.recordId, record);
  const seen = new Set<string>();
  for (const edge of relations) {
    if (edge.fromRecordId !== record.recordId || edge.edgeId !== relationId(edge)) {
      throw new Error('Relation does not originate at this record');
    }
    if (!seen.has(edge.edgeId)) rows.push(...insertOnce(tx, 'memory.relation', edge.edgeId, edge));
    seen.add(edge.edgeId);
  }
  return { rows };
}

export const collectionRef = { domain: 'memory.collection', id: 'final' };

export function collectionPosition(tx: ReadRows): CollectionPosition {
  return tx.readRow(collectionRef)?.value as CollectionPosition | undefined ?? { throughSequence: 0 };
}

export function advanceCollection(tx: ReadRows, position: CollectionPosition) {
  const old = tx.readRow(collectionRef);
  const through = (old?.value as CollectionPosition | undefined)?.throughSequence ?? 0;
  if (position.throughSequence < through || (position.gapSequence !== undefined &&
      position.gapSequence <= position.throughSequence)) throw new Error('Invalid final collection position');
  const version = old?.version ?? 0;
  const stored = storedValue(position);
  return { rows: isDeepStrictEqual(old?.value, stored) ? [] : [{
    ref: collectionRef, expectedVersion: version, next: { version: version + 1, value: stored },
  }] };
}
