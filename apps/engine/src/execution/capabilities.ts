import type { DatabaseSync } from 'node:sqlite';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import type { HarnessCapabilities, SubagentCapabilities, RoundOpenedV2 } from '@rawdesk/contracts/driver';
import { localFailure } from '@rawdesk/device-transport/local';

// Only a committed opened report identifies the actual driver, account and versions.
export function observedCapabilities(db: DatabaseSync, request: HarnessRequest<'occupancy.capabilities'>,
  canRead: (attemptId: string, sourceRef: string) => boolean) {
  function findOpened(current: boolean) {
    const attempt = current ? "a.id=c.value_json->>'$.attemptId'" : "a.value_json->>'$.binding.round.role.roleId'=c.id";
    return db.prepare(`SELECT r.value_json->'$.fact' AS opened FROM current_rows c
      CROSS JOIN current_rows a ON a.domain='occupancy.attempt' AND ${attempt}
      CROSS JOIN current_rows r ON r.domain='execution.report'
        AND r.id>='[' || json_quote(a.id) || ',' AND r.id<json_array(a.id)
      WHERE c.domain='occupancy.current' AND c.id=?
        AND a.value_json->>'$.binding.round.sessionId'=c.value_json->>'$.sessionId'
        AND a.value_json->>'$.binding.round.occupancyGeneration'=c.value_json->>'$.occupancyGeneration'
        AND a.value_json->>'$.binding.accountRef'=c.value_json->>'$.accountRef'
        AND r.value_json->>'$.fact.kind'='driver.roundOpenedV2'
        AND r.value_json->>'$.fact.target.round.role.roleId'=c.id
        AND r.value_json->>'$.fact.target.round.sessionId'=c.value_json->>'$.sessionId'
        AND r.value_json->>'$.fact.target.round.occupancyGeneration'=c.value_json->>'$.occupancyGeneration'
        AND r.value_json->>'$.fact.runtime.accountRef'=c.value_json->>'$.accountRef'
        AND (? IS NULL OR c.value_json->>'$.accountRef'=?)
      ORDER BY r.commit_sequence DESC LIMIT 1`).get(request.target.roleId, request.params.accountRef ?? null, request.params.accountRef ?? null);
  }
  // A starting or released attempt may have no opened report of its own.
  const found = findOpened(true) ?? findOpened(false);
  if (!found) throw localFailure('NOT_FOUND', request.commandId);
  const opened = JSON.parse(String(found.opened)) as RoundOpenedV2;
  const key = JSON.stringify([opened.target.round.attemptId]);
  const from = key.slice(0, -1) + ',';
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
  return { round: opened.target.round, session: opened.session, report: { runtime: opened.runtime, runtimeSourceRef: opened.sourceRef, features, subagents } };
}
