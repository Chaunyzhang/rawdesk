import { expect, it } from 'vitest';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { consumeOpenPermit, prepareDispatch } from '../../../src/execution/dispatch.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { prepareMailWake, type WakeRequest } from '../../../src/execution/wake.js';
import { link, scope } from '../../stage-2/task-11/fixture.js';
import { account, editor, fixture, repo } from '../../stage-2/task-4/fixture.js';

it('rolls back both reservation and dispatch before a failed commit and consumes the retried permit once', () => {
  const f = fixture();
  try {
    f.post(scope, 'letter', repo, editor);
    const request: WakeRequest = f.write(tx => {
      const roleInput = settingsFor(tx, editor, { scope, workspace: repo });
      const { sessionId, occupancyGeneration } = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId, occupancyGeneration, attemptId: 'attempt', roundId: 'round' };
      return { roleInput, round, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 }, workspace: repo,
        credentialRefs: [], estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
          basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } } };
    });
    const prepare = (tx: WriteTransaction) => prepareDispatch(tx, prepareMailWake(f.db, tx, f.budget, request)!, link, 'build')!;
    expect(() => f.write(tx => { prepare(tx); throw Error('before commit'); })).toThrow('before commit');
    const records = f.db.prepare("SELECT domain FROM current_rows WHERE domain IN ('budget.reservation','execution.send')");
    expect(records.all()).toHaveLength(0);
    const { frame } = f.write(prepare);
    expect(records.all()).toHaveLength(2);
    expect(f.write(tx => consumeOpenPermit(tx, f.budget, frame.permit))).toBe('consumed');
    expect(f.write(tx => consumeOpenPermit(tx, f.budget, frame.permit))).toBe('alreadyUsed');
  } finally { f.db.close(); }
});
