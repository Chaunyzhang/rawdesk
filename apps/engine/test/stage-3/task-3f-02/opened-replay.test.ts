import { expect, it } from 'vitest';
import { reportForPeer, type RoundOpenedV2 } from '@rawdesk/contracts/harness';
import { repo } from '../../stage-2/task-4/fixture.js';
import { running } from '../../stage-2/task-11/fixture.js';

it.each([[1, 2], [2, 1]])('replays an open across report versions %i then %i after a lost acknowledgement', (first, next) => {
  const f = running(false);
  f.accept(f.frame);
  const { binding } = f.frame.permit;
  const opened: RoundOpenedV2 = { kind: 'driver.roundOpenedV2', openRequestId: f.intent.intentId, header: f.frame.header,
    session: f.session, target: f.target, sourceRef: 'observed/open', workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath },
    runtime: { driverId: 'fixture', platform: process.platform, authMode: 'subscription', execution: binding.execution,
      accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion, configurationDigest: 'original' },
    resumeEvidence: { version: 1, sourceRef: 'observed/config', executionDigest: 'a'.repeat(64), authorizationDigest: 'b'.repeat(64) } };
  function receive(version: number) {
    const output = reportForPeer(opened, { [opened.kind]: version });
    if (output.state !== 'send' || output.report.kind !== opened.kind) throw Error('Missing negotiated open');
    return f.report(output.report).commitSequence;
  }
  const a = receive(first), b = receive(next);
  expect(b).toBeGreaterThan(a);
  expect(receive(first)).toBe(a);
  expect(receive(next)).toBe(b);
  const facts = f.db.prepare("SELECT value_json->'$.fact' AS fact FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.kind'='driver.roundOpenedV2'").all()
    .map(row => JSON.parse(String(row.fact)));
  expect(facts.map(fact => fact.openRequestId)).toEqual([f.intent.intentId, f.intent.intentId]);
  expect(facts.filter(fact => fact.resumeEvidence).map(fact => fact.resumeEvidence)).toEqual([opened.resumeEvidence]);
});
