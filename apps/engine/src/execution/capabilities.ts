import type { DatabaseSync } from 'node:sqlite';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { HarnessCapabilities, SubagentCapabilities, RoundOpenedV2 } from '@rawdesk/contracts/driver';
import { localFailure } from '@rawdesk/device-transport/local';

// Only a committed opened report identifies the actual driver, account and versions.
export function observedCapabilities(db: DatabaseSync, request: HarnessRequest<'occupancy.capabilities'>,
  canRead: (attemptId: string, sourceRef: string) => boolean) {
  const openedQuery = db.prepare(`SELECT r.value_json->'$.fact' AS opened FROM current_rows c
    JOIN current_rows r ON r.domain='execution.report' AND r.id>=? AND r.id<?
    WHERE c.domain='occupancy.current' AND c.id=? AND r.value_json->>'$.fact.kind'='driver.roundOpenedV2'
    AND r.value_json->>'$.fact.target.round.occupancyGeneration'=c.value_json->>'$.occupancyGeneration'
    AND r.value_json->>'$.fact.target.round.sessionId'=c.value_json->>'$.sessionId'
    AND r.value_json->>'$.fact.target.round.role.roleId'=c.id
    AND r.value_json->>'$.fact.runtime.accountRef'=c.value_json->>'$.accountRef'
    AND (? IS NULL OR r.value_json->>'$.fact.runtime.accountRef'=?)
    ORDER BY r.commit_sequence DESC LIMIT 1`);
  const seat = db.prepare("SELECT value_json->>'$.attemptId' AS id FROM current_rows WHERE domain='occupancy.current' AND id=?").get(request.target.roleId);
  if (typeof seat?.id !== 'string') throw localFailure('NOT_FOUND', request.commandId);
  const key = JSON.stringify([seat.id]);
  const account = request.params.accountRef ?? null;
  const from = key.slice(0, -1) + ',';
  const found = openedQuery.get(from, key, request.target.roleId, account, account);
  if (!found) throw localFailure('NOT_FOUND', request.commandId);
  const opened = JSON.parse(String(found.opened)) as RoundOpenedV2;
  const visible = (sourceRef: string) => canRead(opened.target.round.attemptId, sourceRef);
  if (!visible(opened.sourceRef)) throw localFailure('NOT_FOUND', request.commandId);
  const unknown = { state: 'unknown' } as const;
  const features: HarnessCapabilities['features'] = { open: { state: 'observedOnly', sourceRef: opened.sourceRef } };
  if (opened.settings?.state === 'effective' && visible(opened.settings.sourceRef)) features.settings = { state: 'observedOnly', sourceRef: opened.settings.sourceRef };
  const subagents: SubagentCapabilities = { start: unknown, output: unknown, terminal: unknown, preExecutionApproval: unknown, independentStop: unknown };
  // These are observations on the same attempt, not portable vendor guarantees.
  const evidence = db.prepare(`SELECT value_json->>'$.fact.kind' AS kind, value_json->>'$.fact.event' AS event,
      value_json->>'$.fact.sourceRef' AS sourceRef FROM current_rows
    WHERE domain='execution.report' AND id>=? AND id<? AND value_json->>'$.fact.kind' IN
      ('driver.subagent','driver.toolRequest') ORDER BY commit_sequence`);
  for (const row of evidence.iterate(from, key)) {
    if (typeof row.sourceRef !== 'string' || !visible(row.sourceRef)) continue;
    const observed = { state: 'observedOnly' as const, sourceRef: row.sourceRef };
    if (row.kind === 'driver.subagent') {
      if (row.event === 'start' || row.event === 'output' || row.event === 'terminal') subagents[row.event] = observed;
      if (row.event === 'approvalPending') subagents.preExecutionApproval = observed;
    } else if (row.kind === 'driver.toolRequest') features.preExecutionApproval = observed;
  }
  return { session: opened.session, report: { runtime: opened.runtime, runtimeSourceRef: opened.sourceRef, features, subagents } };
}
