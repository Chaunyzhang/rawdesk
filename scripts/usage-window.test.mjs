import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { modelSourceId } from '@rawdesk/contracts/round';
import { usageWindow } from './usage-window.mjs';

test('reads a bounded snapshot, reconciles sources and distinguishes repeated inputs from duplicate call records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-usage-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, 'world.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE world_state(world_id TEXT, commit_sequence INTEGER);
    INSERT INTO world_state VALUES ('w', 8);
    CREATE TABLE current_rows(domain TEXT, id TEXT, value_json TEXT, PRIMARY KEY(domain,id));
    CREATE INDEX round_activity_attempt ON current_rows(value_json ->> '$.round.attemptId')
      WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress')`);
  const insert = db.prepare('INSERT INTO current_rows VALUES (?,?,?)');
  const put = (domain, id, data) => insert.run(domain, id, JSON.stringify(data));
  function reserve(attemptId, roleId, observedAtMs, scopeId = 'n') {
    const round = { role: { roleId, worldId: 'w' }, roundId: 'r-' + attemptId, attemptId };
    const binding = { round, scope: 'node', worldId: 'w', scopeId };
    put('budget.reservation', attemptId, { permit: { consumptionId: attemptId, binding }, basis: { observedAtMs },
      state: 'settled', vendor: 'claude', terminalSourceId: 'stop', tokens: { input: 99999 } });
    put('execution.finalEvidence', JSON.stringify([attemptId, 'result', 'stop', null]),
      { round, kind: 'result', body: JSON.stringify({ kind: 'driver.terminal', state: 'completed' }) });
    return round;
  }
  function report(consumptionId, sourceId, tokens, billed = true) {
    const id = JSON.stringify([consumptionId, sourceId]);
    const basis = { kind: 'reported', observedAtMs: 25 };
    put('budget.usage', id, { reading: { consumptionId, sourceId, tokens, model: 'm', basis }, basis, amount: 1 });
    if (billed) put('budget.usageSource', id, { evidenceId: id });
  }
  const a = reserve('a', 'lead', 10);
  const b = reserve('b', 'lead', 11);
  reserve('c', 'writer', 12);
  reserve('d', 'writer', 13, 'other');
  reserve('e', 'lead', 20);
  report('a', 'request', { input: 100 });
  report('a', modelSourceId('a', 'm'), { input: 3, cacheRead: 2, cacheCreation: 0, output: 1 });
  report('a', 'included', { input: 50 }, false);
  report('b', 'request', { input: 4, output: 0, cacheRead: 0 });
  const args = { key: 'SYNTHETIC_PRIVATE_ARG', mode: 2 };
  function call(round, toolCallId, input) {
    put('execution.finalEvidence', round.attemptId + toolCallId, { round, kind: 'action',
      activity: { kind: 'toolCall', toolName: 'Read', toolCallId }, body: JSON.stringify(input) });
  }
  call(a, 'one', args);
  call(a, 'two', { mode: 2, key: args.key });
  call(b, 'one', args);
  for (const id of ['one', 'permission']) put('execution.finalEvidence', 'request' + id, { round: a, kind: 'action',
    body: JSON.stringify({ kind: 'driver.toolRequest', toolName: 'Read', toolCallId: id, input: args }) });
  put('execution.finalEvidence', 'response', { round: a, kind: 'result', activity: { kind: 'toolResult', toolCallId: 'one' } });
  db.close();
  const before = readFileSync(path);
  const view = usageWindow(path, 10, 20, 'n');
  assert.deepEqual(readFileSync(path), before);
  assert.equal(view.commitSequence, 8);
  assert.equal(view.total.completed, 3);
  assert.equal(view.total.withUsage, 2);
  assert.deepEqual(view.total.reported, { input: 7, output: 1, cacheRead: 2, cacheCreation: 0, inputWithCache: 5 });
  assert.deepEqual(view.total.coveredRounds, { input: 2, output: 2, cacheRead: 2, cacheCreation: 1, inputWithCache: 1 });
  assert.equal(view.roles[1].reported.input, null);
  assert.deepEqual(view.rounds.map(r => r.incomplete), [false, true, true]);
  assert.deepEqual(view.total.tools, { calls: 3, withResult: 1, comparable: 3, repeatedInRound: 1, repeatedByRole: 2,
    requestOnly: 1, resultOnly: 0 });
  assert.ok(!JSON.stringify(view).includes(args.key));
  assert.equal(usageWindow(path, 11, 20).total.rounds, 3);
  assert.equal(usageWindow(path, 40, 50).total.reported.input, null);
  assert.throws(() => usageWindow(path, 12, 12), /fromMs/);
});
