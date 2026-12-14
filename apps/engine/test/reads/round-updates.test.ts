import type { TimelineSnapshot } from '@rawdesk/contracts/original';
import { expect, it, vi } from 'vitest';
import { readRoundActivity } from '../../src/execution/round-activity.js';
import type { ConversationSnapshot, ConversationUpdate } from '@rawdesk/contracts/base';
import type { ActivityDetail } from '@rawdesk/contracts/round';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { put } from '../../src/execution/wake.js';
import { conversationViewer, readWorldView } from '../../src/runtime/world-views.js';
import { changedRounds, RoundUpdates, type DraftCursor, type DraftInput } from '../../src/runtime/round-updates.js';
import { ceo, world, editor, owner } from '../support/world.js';
import { header, link, running } from '../support/role-commands.js';

it('keeps a timeline tag across contiguous preference changes only, and always checks access', () => {
  const f = running();
  const live = new RoundUpdates(() => {});
  const timeline = (ifTag?: string, trustedOwner = true, cursor?: string) => f.write(tx => readWorldView(f.db, tx,
    { request: { method: 'conversation.timeline', target: editor, protocolMajor: 1, commandId: 'timeline',
      params: { ...(cursor && { cursor }), ...(ifTag && { ifTag }) } }, caller: owner, trustedOwner }, live)) as TimelineSnapshot;
  const start = timeline();
  const check = () => timeline(start.historyTag);
  const preference = (version: number) => f.write(tx => put(tx, { domain: 'notifications.settings', id: 'test' }, { version }));
  try {
    preference(1);
    const sequence = start.position.watermark + 1;
    live.observeCommit({ sequence, areas: ['notifications'] });
    expect(check()).toMatchObject({ unchanged: true, position: { watermark: sequence } });
    expect(() => timeline(start.historyTag, false)).toThrow();
    preference(2);
    live.observeCommit({ sequence: sequence + 1, areas: ['notifications'] });
    expect(check()).toMatchObject({ unchanged: true });
    preference(3);
    expect(check().unchanged).toBeUndefined();
    preference(4);
    live.observeCommit({ sequence: sequence + 3, areas: ['notifications'] });
    expect(check().unchanged).toBeUndefined();
    const recent = check();
    preference(5);
    live.observeCommit({ sequence: sequence + 4, areas: ['all'] });
    expect(timeline(recent.historyTag).unchanged).toBeUndefined();
    const cursor = f.round.attemptId;
    const previous = timeline(undefined, true, cursor);
    expect(previous.historyTag).toBeTruthy();
    expect(timeline(previous.historyTag, true, cursor)).toMatchObject({ unchanged: true, entries: [] });
    expect(timeline(previous.historyTag).unchanged).toBeUndefined();
    expect(() => timeline(previous.historyTag, false, cursor)).toThrow();
  } finally { live.close(); }
});

it('sends only appended UTF-16 spans and starts afresh after reconnect, clear or a segment change', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const live = new RoundUpdates(() => {});
  const { roundId, attemptId } = f.round;
  const segmentId = 'first';
  const delta = '答'.repeat(30) + '😀';
  const viewer = conversationViewer(world, owner, true);
  vi.useFakeTimers();
  try {
    f.write(tx => {
      const publish = (sequence: number, segment: string, text: string) => {
        live.receive(tx, { attemptId, tree: f.frame.tree, link, report: { kind: 'driver.speechDraft',
          target: f.target, header: header('raw'), sequence, segmentId: segment, delta: text, observedAtMs: Date.now() } });
        vi.advanceTimersByTime(35);
      };
      let base: DraftCursor | undefined;
      let bytes = 0, fullBytes = 0, text = '';
      for (let sequence = 1; sequence <= 200; sequence++) {
        publish(sequence, segmentId, delta);
        const frame = live.read(f.db, editor, viewer, true, false, base ? { base } : {});
        const legacy = live.read(f.db, editor, viewer, true, false);
        if (!base) expect(frame).toEqual({ speechDraft: { roundId, attemptId, segmentId, sequence, text: delta } });
        else expect(frame).toEqual({ speechAppend: { roundId, attemptId, segmentId, sequence, text: delta,
          baseSequence: sequence - 1, offsetUtf16: text.length } });
        text += delta;
        expect(legacy).toEqual({ speechDraft: { roundId, sequence, text } });
        bytes += Buffer.byteLength(JSON.stringify(frame));
        fullBytes += Buffer.byteLength(JSON.stringify(legacy));
        base = { roundId, attemptId, segmentId, sequence, offsetUtf16: text.length };
      }
      expect(bytes).toBeLessThan(fullBytes / 20);
      expect(live.read(f.db, editor, viewer, true, false, { base: base! })).toEqual({ draftUnchanged: true });
      expect(live.read(f.db, editor, viewer, true, false, {})).toMatchObject({ speechDraft: { text } });
      publish(201, 'second', '替换');
      expect(live.read(f.db, editor, viewer, true, false, { base: base! })).toMatchObject({
        speechDraft: { text: '替换', segmentId: 'second' },
      });
      live.committed({ changes: [{ round: f.round, clear: true }], commitSequence: tx.commitSequence + 1, committedAtMs: Date.now() });
      expect(live.read(f.db, editor, viewer, true, false, { base: base! })).toEqual({});
      publish(202, segmentId, '重新开始');
      expect(live.read(f.db, editor, viewer, true, false, { base: base! })).toMatchObject({
        speechDraft: { text: '重新开始', sequence: 202 },
      });
    });
  } finally { live.close(); vi.useRealTimers(); }
});

it('coalesces bursts, lets reads see the latest text and discards a replay after the complete speech', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const viewer = conversationViewer(world, owner, true);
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
  const viewer = conversationViewer(world, owner, true);
  const details: ActivityDetail[] = [{ kind: 'toolCall', toolCallId: 'read-file', toolName: 'Read' },
    { kind: 'vendorEvent' }, { kind: 'fileChange', files: ['notes.txt'] }];
  for (const [index, activity] of details.entries()) {
    const after = watermark(f.db);
    const afterPos = { commitSequence: after, atCommitEnd: true as const };
    f.report({ kind: 'driver.activity', header: header('activity-' + index), sourceRef: 'activity-' + index,
      target: f.target, body: ['read notes', 'reported thought', 'saved notes'][index]!, activity });
    const through = watermark(f.db);
    expect(changedRounds(f.db, editor, afterPos, through, viewer)).toEqual([{ attemptId: f.round.attemptId, roundId: f.round.roundId,
      state: 'inRound', position: { commitSequence: through, ordinal: expect.any(Number) } }]);
    expect(changedRounds(f.db, ceo, afterPos, through, viewer)).toEqual([]);
  }
});

it('reads all committed round changes on reconnect even if the new reader missed the old writer notification', () => {
  const f = running(false);
  const live = new RoundUpdates(() => {});
  const after = watermark(f.db);
  try {
    f.accept(f.frame);
    f.openV2();
    f.report({ kind: 'driver.terminal', header: header('old-writer'), sourceRef: 'terminal-old', target: f.target,
      state: 'completed', finalText: 'visible' });
    const read = (cursor: number) => f.write(tx => readWorldView(f.db, tx, { caller: owner, trustedOwner: true,
      request: { protocolMajor: 1, commandId: 'page', method: 'conversation.subscribe', target: editor,
        params: { includeRoundActivity: true, after: { commitSequence: cursor, atCommitEnd: true } } } }, live)) as ConversationUpdate;
    const page = read(after);
    const wm = page.through.commitSequence;
    // #18 delivers a completed draft as a round reply in the owner conversation.
    expect(page.entries).toContainEqual(expect.objectContaining({
      kind: 'roundReply',
      value: expect.objectContaining({ body: 'visible', commitSequence: wm }),
    }));
    const startEntry = page.entries.find(e => e.kind === 'message' && e.value.messageId === 'start');
    expect(startEntry).toMatchObject({
      mailState: 'inFlight',
      deliveries: [expect.objectContaining({ messageId: 'start', status: 'consumed' })],
    });
    expect(page.roundChanges).toEqual([{
      roundId: f.round.roundId, attemptId: f.round.attemptId, state: 'idle',
      position: { commitSequence: wm, ordinal: expect.any(Number) },
    }]);
    const resumed = read(wm);
    expect(resumed).toMatchObject({ entries: [], caughtUp: true });
    expect(resumed.roundChanges).toBeUndefined();
  } finally { live.close(); }
});

it('keeps the published segment until replacement and sends text after a pause on the next tick', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const updates = new RoundUpdates(() => {});
  const viewer = conversationViewer(world, owner, true);
  vi.useFakeTimers();
  const delta = (segmentId: string, sequence: number, text: string) => f.write(tx => updates.receive({ ...tx, commitSequence: watermark(f.db) }, {
    tree: f.frame.tree, attemptId: f.round.attemptId, link, report: { kind: 'driver.speechDraft', target: f.target,
      header: header('delta'), sequence, segmentId, delta: text, observedAtMs: Date.now() } }));
  const read = () => updates.read(f.db, editor, viewer, true, true);
  try {
    delta('first', 1, 'A');
    vi.advanceTimersByTime(0);
    const prior = read();
    vi.advanceTimersByTime(10);
    delta('second', 2, 'B');
    expect(read()).toEqual(prior);
    vi.advanceTimersByTime(25);
    expect(read().speechDraft?.text).toBe('B');
    vi.advanceTimersByTime(150);
    delta('second', 3, 'C');
    vi.advanceTimersByTime(0);
    expect(read().speechDraft?.text).toBe('BC');
    f.report({ kind: 'driver.activity', target: f.target, header: header('full'), sourceRef: 'speech',
      activity: { kind: 'speech' }, body: 'BC' });
    const closed = watermark(f.db);
    // Read SQLite before delivery of the writer notification.
    expect(read().speechDraft).toBeUndefined();
    delta('third', 4, 'D');
    updates.committed({ changes: [{ round: f.round, clear: true }], commitSequence: closed, committedAtMs: Date.now() });
    vi.advanceTimersByTime(0);
    expect(read().speechDraft?.text).toBe('D');
    f.report({ kind: 'driver.terminal', header: header('end'), target: f.target, state: 'interrupted', sourceRef: 'end' });
    expect(read().speechDraft).toBeUndefined();
  } finally { updates.close(); vi.useRealTimers(); }
});

it('filters paired blind tool progress exactly as the activity read does', () => {
  const f = running();
  f.report({ kind: 'driver.activity', header: header('private-call'), sourceRef: 'call', target: f.target,
    activity: { kind: 'toolCall', toolCallId: 'private', toolName: 'conversation_send' },
    body: JSON.stringify({ params: { kind: 'blindReply', conversationId: 'private', replyId: 'hidden' } }) });
  const after = watermark(f.db);
  f.report({ kind: 'driver.toolProgress', header: header('progress'), target: f.target,
    reading: { toolCallId: 'private', sourceSequence: 2, body: 'working' } });
  expect(changedRounds(f.db, editor, { commitSequence: after, atCommitEnd: true }, watermark(f.db), conversationViewer(world, owner, false))).toEqual([]);
  expect(changedRounds(f.db, editor, { commitSequence: after, atCommitEnd: true }, watermark(f.db), conversationViewer(world, owner, true))).toHaveLength(1);
});

it('identifies a role-authored message as a distinct speech source', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.mailSource', id: 'own-message' }, { kind: 'message', round: f.round,
    holder: world, sourceId: 'own-message', author: { ...world, kind: 'role', subjectId: editor.roleId }, body: 'my message' }));
  const page = readRoundActivity(f.db, { method: 'conversation.readRounds', commandId: 'history', protocolMajor: 1,
    target: editor, params: { attemptId: f.round.attemptId } }, owner);
  expect(page.rounds[0]!.items).toContainEqual(expect.objectContaining({ body: 'my message', activity: { kind: 'speech', speechSource: 'message' } }));
});
