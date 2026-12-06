import { expect, it, vi } from 'vitest';
import type { ActivityDetail } from '@rawdesk/contracts/round';
import { watermark } from '@rawdesk/sqlite-store/company-db';
import { put } from '../../../src/execution/wake.js';
import { conversationViewer } from '../../../src/runtime/company-views.js';
import { changedRounds, RoundUpdates, type DraftInput } from '../../../src/runtime/round-updates.js';
import { ceo, company, editor, owner } from '../../stage-2/task-4/fixture.js';
import { header, link, running } from '../../stage-2/task-11/fixture.js';

it('coalesces bursts, lets reads see the latest text and discards a replay after the complete speech', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const viewer = conversationViewer(company, owner, true);
  const notify = vi.fn();
  const updates = new RoundUpdates(notify);
  vi.useFakeTimers();
  try {
    const input: DraftInput = { attemptId: f.round.attemptId, tree: f.frame.tree, link, report: { kind: 'driver.speechDraft',
      target: f.target, header: header('raw'), sequence: 1, segmentId: 's', delta: '甲', observedAtMs: Date.now() } };
    f.write(tx => updates.receive(tx, input));
    const next = { ...input, report: { ...input.report, sequence: 2, delta: '乙' } };
    f.write(tx => { updates.receive(tx, next); updates.receive(tx, next); });
    expect(updates.read(f.db, editor, viewer, false, false).speechDraft).toEqual({ roundId: f.round.roundId, text: '甲乙', sequence: 2 });
    expect(updates.read(f.db, editor, viewer, true, true).speechDraft).toBeUndefined();
    vi.advanceTimersByTime(0);
    expect(notify.mock.calls).toEqual([[{ kind: 'speechDraft', roleId: editor.roleId }]]);
    const tail = { ...input, report: { ...input.report, sequence: 3, delta: '丙' } };
    f.write(tx => updates.receive(tx, tail));
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft?.text).toBe('甲乙');
    vi.advanceTimersByTime(34);
    expect(notify).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft?.text).toBe('甲乙丙');
    expect(updates.read(f.db, editor, viewer, true, true).firstDeltaAtMs).toBe(input.report.observedAtMs);
    expect(updates.read(f.db, editor, viewer, true, false)).not.toHaveProperty('firstDeltaAtMs');
    updates.committed({ changes: [{ round: f.round, clear: true }], commitSequence: 25, committedAtMs: Date.now() });
    f.write(tx => updates.receive(tx, tail));
    expect(updates.read(f.db, editor, viewer, false, false).speechDraft).toBeUndefined();
    f.write(tx => {
      const wrong = { ...link, connectionGeneration: 2 };
      expect(() => updates.receive(tx, { ...input, link: wrong })).toThrow('header');
      expect(() => updates.receive(tx, { ...input, reconnect: true })).toThrow('reconnect');
    });
  } finally { updates.close(); vi.useRealTimers(); }
});

it('finds round-only tool, thought and file changes after the role cursor without a new letter', () => {
  const f = running();
  const viewer = conversationViewer(company, owner, true);
  const details: ActivityDetail[] = [{ kind: 'toolCall', toolCallId: 'read-file', toolName: 'Read' },
    { kind: 'vendorEvent' }, { kind: 'fileChange', files: ['notes.txt'] }];
  for (const [index, activity] of details.entries()) {
    const after = watermark(f.db);
    f.report({ kind: 'driver.activity', header: header('activity-' + index), sourceRef: 'activity-' + index,
      target: f.target, body: ['read notes', 'reported thought', 'saved notes'][index]!, activity });
    const through = watermark(f.db);
    expect(changedRounds(f.db, editor, after, through, viewer)).toEqual([{ attemptId: f.round.attemptId, roundId: f.round.roundId,
      state: 'inRound', commitSequence: through }]);
    expect(changedRounds(f.db, ceo, after, through, viewer)).toEqual([]);
  }
});
