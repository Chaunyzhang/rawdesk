import type { OriginalRelation } from '@rawdesk/contracts/original';

type Endpoints = Omit<OriginalRelation, 'edgeId'>;

export function relationId({ fromRecordId, kind, toRecordId }: Endpoints): string {
  return JSON.stringify([fromRecordId, kind, toRecordId]);
}

export function explicitRelation(fromRecordId: string, kind: OriginalRelation['kind'], toRecordId: string): OriginalRelation {
  const endpoints = { fromRecordId, kind, toRecordId };
  return { ...endpoints, edgeId: relationId(endpoints) };
}
