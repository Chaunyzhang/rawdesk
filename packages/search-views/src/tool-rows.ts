import type { RecordSourceRef } from '@rawdesk/contracts/base';

export interface ToolObservation {
  // The immutable source identifies the particular observation, even when
  // several observations come from one frame or reuse a vendor call number.
  source: RecordSourceRef;
  sourceSequence: number;
  kind: 'call' | 'result';
  callId?: string;
  // Supply only the scope established by the original report. A current
  // connection or a matching call number alone cannot establish this scope.
  scope?: readonly string[];
}

export interface ToolRow {
  rowId: string;
  observation: ToolObservation;
  pairedRowId?: string;
}

export function toolRows(observations: Iterable<ToolObservation>): ToolRow[] {
  const rows = new Map<string, ToolRow>();
  const keys = new Map<string, { call?: ToolRow; result?: ToolRow; ambiguous?: true }>();
  for (const observation of observations) {
    const { source, kind, callId, scope } = observation;
    const rowId = JSON.stringify([source.holder.deviceId, source.holder.instanceId, source.sourceId]);
    if (rows.has(rowId)) continue;
    const row = { rowId, observation };
    rows.set(rowId, row);
    if (!callId || !scope?.length) continue;
    const key = JSON.stringify([scope, callId]);
    const entry = keys.get(key) ?? {};
    if (entry[kind]) entry.ambiguous = true;
    else entry[kind] = row;
    keys.set(key, entry);
  }
  for (const { call, result, ambiguous } of keys.values()) {
    if (ambiguous || !call || !result) continue;
    call.pairedRowId = result.rowId;
    result.pairedRowId = call.rowId;
  }
  return [...rows.values()];
}
