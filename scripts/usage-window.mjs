// Run after building the workspace. All rounds starting in [fromMs, untilMs)
// are included in full, even if their last reading arrived after untilMs.
// A window can include unrelated work. It does not prove task membership.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '@rawdesk/contracts/base';
import { readUsageHistory } from '../packages/domains/budget/target/src/history.js';

const fields = ['input', 'output', 'cacheRead', 'cacheCreation'];
function counts(models) {
  const tokens = {};
  for (const key of fields) {
    const values = models.map(m => m.tokens[key]);
    tokens[key] = values.length && values.every(Number.isSafeInteger) ? values.reduce((a, b) => a + b) : null;
  }
  const { input, cacheRead, cacheCreation } = tokens;
  tokens.inputWithCache = [input, cacheRead, cacheCreation].includes(null) ? null : input + cacheRead + cacheCreation;
  return tokens;
}

function summary(rounds) {
  const reported = {};
  const coveredRounds = {};
  for (const key of [...fields, 'inputWithCache']) {
    const values = rounds.map(r => r.tokens[key]).filter(v => v !== null);
    reported[key] = values.length ? values.reduce((a, b) => a + b) : null;
    coveredRounds[key] = values.length;
  }
  const tools = {};
  for (const key of ['calls', 'withResult', 'comparable', 'repeatedInRound', 'repeatedByRole', 'requestOnly', 'resultOnly']) {
    tools[key] = rounds.reduce((n, r) => n + r.tools[key], 0);
  }
  return { rounds: rounds.length, completed: rounds.filter(r => r.terminal === 'completed').length,
    withUsage: rounds.filter(r => fields.some(k => r.tokens[k] !== null)).length, reported, coveredRounds, tools };
}

// Match the engine's tool identities. Interception and vendor activity for
// the same id describe one call. A request alone need not have been executed.
function toolsForRound(records, roleInputs) {
  const calls = new Map();
  const results = new Set();
  for (const { kind, callId, tool, body } of records) {
    if (kind === 'toolResult') { if (callId) results.add(callId); continue; }
    let fact;
    try { fact = JSON.parse(body); } catch { /* No comparable input. */ }
    const request = kind === null && fact?.kind === 'driver.toolRequest';
    if (!kind && !request) continue;
    const id = request ? fact.toolCallId : callId;
    if (!id || (request && calls.has(id))) continue;
    let name = request ? fact.toolName : tool;
    let input = request ? fact.input : fact;
    if (fact?.type === 'commandExecution') input = fact.command === undefined ? undefined : { command: fact.command, cwd: fact.cwd };
    if (fact?.type === 'mcpToolCall' || fact?.type === 'dynamicToolCall') {
      input = fact.arguments;
      if (fact.server) name = `${fact.server}/${name}`;
    }
    const update = fact?.update ?? fact;
    if (update?.sessionUpdate === 'tool_call') {
      // ACP titles can include paths. Only expose the structured tool name.
      name = update.name;
      input = update.rawInput;
    }
    if (kind === 'subagent' && !name) {
      if (fact?.type !== 'collabAgentToolCall') continue;
      name = fact.tool;
      input = undefined;
    }
    const digest = !name || input === undefined ? undefined : createHash('sha256').update(canonicalJson([name, input])).digest('hex');
    calls.set(id, { name: name ?? '(unknown)', digest, request });
  }
  const roundInputs = new Set();
  const byName = new Map();
  let withResult = 0, comparable = 0, repeatedInRound = 0, repeatedByRole = 0, requestOnly = 0;
  for (const [id, { name, digest, request }] of calls) {
    if (results.delete(id)) withResult++;
    else if (request) { requestOnly++; continue; }
    byName.set(name, (byName.get(name) ?? 0) + 1);
    if (!digest) continue;
    comparable++;
    if (roundInputs.has(digest)) repeatedInRound++;
    if (roleInputs.has(digest)) repeatedByRole++;
    roundInputs.add(digest);
    roleInputs.add(digest);
  }
  return { calls: calls.size - requestOnly, withResult, comparable, repeatedInRound, repeatedByRole,
    requestOnly, resultOnly: results.size, byName: Object.fromEntries(byName) };
}

function readWindow(db, fromMs, untilMs, scopeId) {
  const world = db.prepare(`SELECT world_id AS worldId, commit_sequence AS watermark FROM world_state`).get();
  const reservations = db.prepare(`SELECT id, value_json FROM current_rows WHERE domain='budget.reservation'
    AND value_json ->> '$.basis.observedAtMs' >= ? AND value_json ->> '$.basis.observedAtMs' < ?
    AND (? IS NULL OR value_json ->> '$.permit.binding.scopeId' = ?)
    ORDER BY value_json ->> '$.basis.observedAtMs', id`);
  // Seek by the JSON key prefix [consumptionId, ...] on (domain,id). Only
  // current heads are facts to count. Old corrections and child mirrors are not.
  const heads = db.prepare(`SELECT h.id, h.value_json AS head, e.value_json AS evidence,
    original.value_json ->> '$.parentInclusion' AS inclusion
    FROM current_rows h LEFT JOIN current_rows e ON e.domain='budget.usage' AND e.id=h.value_json ->> '$.evidenceId'
    LEFT JOIN current_rows original ON original.domain='budget.usage' AND original.id=h.id
    WHERE h.domain='budget.usageSource' AND h.id>=? AND h.id<?`);
  const activities = db.prepare(`SELECT value_json ->> '$.activity.kind' AS kind,
    value_json ->> '$.activity.toolCallId' AS callId, value_json ->> '$.activity.toolName' AS tool,
    CASE WHEN value_json ->> '$.kind'='action' THEN value_json ->> '$.body' END AS body
    FROM current_rows INDEXED BY round_activity_attempt
    WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')
    AND domain='execution.finalEvidence' AND value_json ->> '$.round.attemptId'=?
    AND (value_json ->> '$.activity.kind' IN ('command','toolCall','toolResult') OR
      (value_json ->> '$.activity.kind'='subagent' AND value_json ->> '$.activity.taskId' IS NULL) OR
      (value_json ->> '$.activity' IS NULL AND value_json ->> '$.kind'='action'))`);
  const terminal = db.prepare(`SELECT json_extract(value_json ->> '$.body', '$.state') AS state
    FROM current_rows WHERE domain='execution.finalEvidence' AND id=?`);
  const roles = new Map();
  const rounds = [];
  const row = (domain, id, value) => ({ ref: { domain, id }, row: { value } });
  for (const record of reservations.iterate(fromMs, untilMs, scopeId, scopeId)) {
    const reservation = JSON.parse(record.value_json);
    const { consumptionId, binding } = reservation.permit;
    const { roundId, attemptId, role: { roleId } } = binding.round;
    const rows = [row('budget.reservation', record.id, reservation)];
    const prefix = '[' + JSON.stringify(consumptionId);
    let incomplete = false;
    for (const source of heads.iterate(prefix + ',', prefix + '-')) {
      const head = JSON.parse(source.head);
      const evidence = JSON.parse(source.evidence);
      if (evidence?.reading.basis.kind !== 'reported') { incomplete = true; continue; }
      if (source.inclusion) evidence.parentInclusion = source.inclusion;
      rows.push(row('budget.usageSource', source.id, head), row('budget.usage', head.evidenceId, evidence));
    }
    const [usage] = readUsageHistory(world, {}, { rows, watermark: world.watermark }).rounds;
    const models = usage.models.map(({ model, independent, tokens }) => ({ model, independent, tokens }));
    const role = roles.get(roleId) ?? { inputs: new Set(), rounds: [] };
    roles.set(roleId, role);
    const terminalKey = JSON.stringify([attemptId, 'result', reservation.terminalSourceId, null]);
    const state = terminal.get(terminalKey)?.state ?? null;
    const tokens = counts(incomplete ? [] : models);
    const round = { roleId, roundId, attemptId, scopeId: binding.scopeId ?? null, vendor: usage.vendor ?? null,
      startedAtMs: usage.startedAtMs, state: usage.state, terminal: state, tokens,
      incomplete: state !== 'completed' || fields.some(k => tokens[k] === null),
      models, tools: toolsForRound(activities.iterate(attemptId), role.inputs) };
    role.rounds.push(round);
    rounds.push(round);
  }
  return { fromMs, untilMs, scopeId, commitSequence: world.watermark, total: summary(rounds),
    roles: Array.from(roles, ([roleId, role]) => ({ roleId, ...summary(role.rounds) })), rounds };
}

export function usageWindow(path, fromMs, untilMs, scopeId = null) {
  if (!path || !Number.isSafeInteger(fromMs) || !Number.isSafeInteger(untilMs) || fromMs < 0 || fromMs >= untilMs) {
    throw Error('用法：node scripts/usage-window.mjs <world.sqlite> <fromMs> <untilMs> [scopeId]');
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    return readWindow(db, fromMs, untilMs, scopeId);
  } finally { db.close(); }
}

if (import.meta.main) {
  const [path, from, until, scope] = process.argv.slice(2);
  console.log(JSON.stringify(usageWindow(path, Number(from), Number(until), scope), null, 2));
}
