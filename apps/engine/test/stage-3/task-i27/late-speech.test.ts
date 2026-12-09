import { expect, it } from 'vitest';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { conversationViewer } from '../../../src/runtime/world-views.js';
import { changedRounds } from '../../../src/runtime/round-updates.js';
import { editor, owner, world } from '../../stage-2/task-4/fixture.js';
import { header, running } from '../../stage-2/task-11/fixture.js';

// A turn the CLI starts on its own after A ended is recorded on A. The existing change read
// (sourceDomains and commit sequence in round-activity.ts) already pushes it, so 2a leaves that file unchanged.
it('pushes speech recorded on an ended round to readers after their cursor', () => {
  const f = running();
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A', finalText: 'A done' });
  const after = { commitSequence: watermark(f.db), atCommitEnd: true as const };
  f.report({ kind: 'driver.activity', header: header('self-turn'), sourceRef: 'claude/self-turn', target: f.target,
    body: 'Background work finished.', activity: { kind: 'speech' } });
  const through = watermark(f.db);
  expect(through).toBeGreaterThan(after.commitSequence);
  expect(changedRounds(f.db, editor, after, through, conversationViewer(world, owner, true))).toEqual([
    expect.objectContaining({ attemptId: f.round.attemptId, position: expect.objectContaining({ commitSequence: through }) })]);
});
