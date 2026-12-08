import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { checkSessionWrite, issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { worldAddressFor } from '@rawdesk/organization/preset';
import type { ConversationSnapshot, ConversationUpdate } from '@rawdesk/contracts/base';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readRoundActivity } from '../../../src/execution/round-activity.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { put } from '../../../src/execution/wake.js';
import { createSessionTools, sessionHttpReply } from '../../../src/mcp/server.js';
import { collectRoundNotice, RoundUpdates, type DraftInput, type RoundNotice } from '../../../src/runtime/round-updates.js';
import { groups, worldReaders, worldSessions } from '../../../src/runtime/readers.js';
import { conversationViewer, readWorldView } from '../../../src/runtime/world-views.js';
import { mailHandlers } from '../../../src/server.js';
import { business, ceo, editor, host, owner, repo, world } from '../../stage-2/task-4/fixture.js';
import { header, link, running } from '../../stage-2/task-11/fixture.js';

it('U16 streams same-round incremental drafts before terminal, survives fast multi-segment commits of identical text and retains spoken content after interrupt', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const viewer = conversationViewer(world, owner, true);
  const signals: string[] = [];
  const updates = new RoundUpdates(s => signals.push(s.kind));
  vi.useFakeTimers();
  const readSub = (after: number) => f.write(tx => readWorldView(f.db, tx, {
    caller: owner, trustedOwner: true,
    request: { protocolMajor: 1, commandId: 'sub', method: 'conversation.subscribe', target: editor,
      params: { includeRoundActivity: true, includeTiming: true, after: { commitSequence: after, atCommitEnd: true } } },
  }, updates)) as ConversationUpdate;
  const draft = (segmentId: string, sequence: number, text: string) => {
    const input: DraftInput = {
      attemptId: f.round.attemptId, tree: f.frame.tree, link,
      report: { kind: 'driver.speechDraft', target: f.target, header: header('d-' + sequence), segmentId, sequence, delta: text, observedAtMs: 100 + sequence },
    };
    f.write(tx => updates.receive({ ...tx, commitSequence: watermark(f.db) }, input));
  };
  try {
    // Segment 1 streams two bursts before terminal.
    const startWatermark = watermark(f.db);
    draft('seg-1', 1, '同文');
    vi.advanceTimersByTime(0);
    expect(readSub(startWatermark).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 1, text: '同文' });
    draft('seg-1', 2, '段落');
    vi.advanceTimersByTime(35);
    expect(readSub(startWatermark).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 2, text: '同文段落' });

    // Segment 2 starts streaming identical text BEFORE Segment 1's formal speech commits to SQLite!
    draft('seg-2', 3, '同文');
    const seg1Row = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f.round.attemptId, 'action', 'seg-1/speech', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f.round, activity: { kind: 'speech' }, body: '同文段落' } } };
    const notices = new Map<string, RoundNotice>();
    collectRoundNotice(notices, seg1Row);
    f.report({ kind: 'driver.activity', target: f.target, header: header('seg-1'), sourceRef: 'seg-1/speech',
      activity: { kind: 'speech' }, body: '同文段落' });
    const seq1 = watermark(f.db);
    signals.length = 0;
    updates.committed({ changes: [...notices.values()], commitSequence: seq1, committedAtMs: 200 });
    // Before the 35ms timer fires, subscription reads must switch straight to Segment 2 without emitting undefined/draftCleared flicker.
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 3, text: '同文' });
    expect(signals).toEqual(['roundChanged']);
    vi.advanceTimersByTime(35);
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 3, text: '同文' });

    // Segment 2 finishes with the same text '同文段落' and settles cleanly.
    draft('seg-2', 4, '段落');
    vi.advanceTimersByTime(35);
    expect(readSub(startWatermark).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 4, text: '同文段落' });
    const seg2Notices = new Map<string, RoundNotice>();
    collectRoundNotice(seg2Notices, seg1Row);
    f.report({ kind: 'driver.activity', target: f.target, header: header('seg-2'), sourceRef: 'seg-2/speech',
      activity: { kind: 'speech' }, body: '同文段落' });
    updates.committed({ changes: [...seg2Notices.values()], commitSequence: watermark(f.db), committedAtMs: 300 });
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toBeUndefined();

    // Segment 3 streams partial text then is interrupted before completion: draft clears & spoken content survives.
    draft('seg-3', 5, '被打断的已说内容');
    vi.advanceTimersByTime(35);
    const beforeInterrupt = watermark(f.db);
    expect(readSub(beforeInterrupt).speechDraft?.text).toBe('被打断的已说内容');
    f.report({ kind: 'driver.activity', target: f.target, header: header('seg-3'), sourceRef: 'seg-3/speech',
      activity: { kind: 'speech' }, body: '被打断的已说内容' });
    f.report({ kind: 'driver.terminal', target: f.target, header: header('term'), sourceRef: 'term-int', state: 'interrupted' });
    const termRow = { ref: { domain: 'occupancy.attempt', id: f.round.attemptId },
      expectedVersion: 1, next: { version: 2, value: { binding: { round: f.round }, state: 'released', terminalSourceId: 'term-int' } } };
    const endNotices = new Map<string, RoundNotice>();
    collectRoundNotice(endNotices, termRow);
    const terminalCommit = watermark(f.db);
    updates.committed({ changes: [...endNotices.values()], commitSequence: terminalCommit, committedAtMs: 400 });

    // Reconnecting from beforeInterrupt catches up roundChanges and cleared draft.
    const reconnect = readSub(beforeInterrupt);
    expect(reconnect.speechDraft).toBeUndefined();
    expect(reconnect.roundChanges).toContainEqual({
      roundId: f.round.roundId, attemptId: f.round.attemptId, state: 'idle',
      position: { commitSequence: terminalCommit, ordinal: expect.any(Number) },
    });

    // Formal round history keeps both identical-text paragraphs and the interrupted spoken segment.
    const history = readRoundActivity(f.db, { protocolMajor: 1, commandId: 'hist', method: 'conversation.readRounds',
      target: editor, params: { attemptId: f.round.attemptId } }, owner);
    const speeches = history.rounds[0]!.items.filter(item => item.activity.kind === 'speech');
    expect(speeches.map(s => [s.body, s.activity.speechSource])).toEqual([
      ['同文段落', 'action'], ['同文段落', 'action'], ['被打断的已说内容', 'action'],
    ]);
    expect(new Set(speeches.map(s => s.sourceId)).size).toBe(3);
    expect(history.rounds[0]!.unavailable).toEqual([]);
  } finally { updates.close(); vi.useRealTimers(); }
});

it('clears current draft when superseded and current speech commit in one transaction', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const viewer = conversationViewer(world, owner, true);
  const updates = new RoundUpdates(() => {});
  vi.useFakeTimers();
  const draft = (segmentId: string, sequence: number, text: string) => {
    const input: DraftInput = {
      attemptId: f.round.attemptId, tree: f.frame.tree, link,
      report: { kind: 'driver.speechDraft', target: f.target, header: header('d-' + sequence), segmentId, sequence, delta: text, observedAtMs: 100 + sequence },
    };
    f.write(tx => updates.receive({ ...tx, commitSequence: watermark(f.db) }, input));
  };
  try {
    // Case 1: same-tx multi-segment speechBodies: ['第一段', '第二段'] must clear current draft ('第二段').
    draft('seg-1', 1, '第一段');
    vi.advanceTimersByTime(0);
    draft('seg-2', 2, '第二段');
    const row1 = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f.round.attemptId, 'action', 'seg-1/speech', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f.round, activity: { kind: 'speech' }, body: '第一段' } } };
    const row2 = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f.round.attemptId, 'action', 'seg-2/speech', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f.round, activity: { kind: 'speech' }, body: '第二段' } } };
    const sameTxNotices = new Map<string, RoundNotice>();
    collectRoundNotice(sameTxNotices, row1);
    collectRoundNotice(sameTxNotices, row2);
    f.report({ kind: 'driver.activity', target: f.target, header: header('b1'), sourceRef: 'seg-1/speech', activity: { kind: 'speech' }, body: '第一段' });
    updates.committed({ changes: [...sameTxNotices.values()], commitSequence: watermark(f.db), committedAtMs: 200 });
    expect(updates.read(f.db, editor, viewer, false, false).speechDraft).toBeUndefined();
  } finally { updates.close(); vi.useRealTimers(); }
});

it('preserves rowid insert order in roundClosure when IDs sort inverted against arrival order', () => {
  const f2 = running();
  f2.write(tx => put(tx, { domain: 'execution.hostCommands', id: f2.frame.tree.launchId }, { link, tree: f2.frame.tree }));
  const viewer = conversationViewer(world, owner, true);
  const updates2 = new RoundUpdates(() => {});
  vi.useFakeTimers();
  try {
    const draft2 = (segmentId: string, sequence: number, text: string) => f2.write(tx => updates2.receive({ ...tx, commitSequence: watermark(f2.db) }, {
      attemptId: f2.round.attemptId, tree: f2.frame.tree, link,
      report: { kind: 'driver.speechDraft', target: f2.target, header: header('d2-' + sequence), segmentId, sequence, delta: text, observedAtMs: 200 + sequence },
    }));
    draft2('/block/2', 1, '第一');
    draft2('/block/10', 2, '第二');
    draft2('/block/3', 3, '第三');
    const rA = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f2.round.attemptId, 'action', '/block/2', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f2.round, activity: { kind: 'speech' }, body: '第一' } } };
    const rB = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f2.round.attemptId, 'action', '/block/10', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f2.round, activity: { kind: 'speech' }, body: '第二' } } };
    f2.write(tx => { tx.apply({ rows: [rA, rB] }); });
    // Before committed() wake-up arrives, read() runs roundClosure() directly against SQLite:
    // string id ordering flips '/block/10' ahead of '/block/2', whereas commit_sequence, rowid preserves write order!
    expect(updates2.read(f2.db, editor, viewer, false, false).speechDraft).toEqual({ roundId: f2.round.roundId, sequence: 3, text: '第三' });
  } finally { updates2.close(); vi.useRealTimers(); }
});

it('ignores late committed speechBodies at or below speechWatermark when superseded text matches', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const viewer = conversationViewer(world, owner, true);
  const updates = new RoundUpdates(() => {});
  vi.useFakeTimers();
  const draft = (segmentId: string, sequence: number, text: string) => f.write(tx => updates.receive({ ...tx, commitSequence: watermark(f.db) }, {
    attemptId: f.round.attemptId, tree: f.frame.tree, link,
    report: { kind: 'driver.speechDraft', target: f.target, header: header('late-same-' + sequence), segmentId, sequence, delta: text, observedAtMs: 100 + sequence },
  }));
  try {
    draft('seg-1', 1, '同文段落');
    vi.advanceTimersByTime(0);
    const seg1Row = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f.round.attemptId, 'action', 'seg-1/speech', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f.round, activity: { kind: 'speech' }, body: '同文段落' } } };
    const lateNotices = new Map<string, RoundNotice>();
    collectRoundNotice(lateNotices, seg1Row);
    f.report({ kind: 'driver.activity', target: f.target, header: header('late-seg-1'), sourceRef: 'seg-1/speech',
      activity: { kind: 'speech' }, body: '同文段落' });
    const seq1 = watermark(f.db);

    // read() clears seg-1 via roundClosure before its committed() wake-up arrives.
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toBeUndefined();

    // Two new drafts start after seq1; speechWatermark is seq1 and superseded holds seg-2 ('同文段落').
    draft('seg-2', 2, '同文段落');
    vi.advanceTimersByTime(0);
    draft('seg-3', 3, '第三段');

    // Late committed(seq1 <= speechWatermark) for seg-1 must not consume seg-2's superseded entry.
    updates.committed({ changes: [...lateNotices.values()], commitSequence: seq1, committedAtMs: 200 });

    // When seg-2 later commits, seg-3 must stay live rather than being cleared.
    const seg2Notices = new Map<string, RoundNotice>();
    collectRoundNotice(seg2Notices, { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f.round.attemptId, 'action', 'seg-2/speech', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f.round, activity: { kind: 'speech' }, body: '同文段落' } } });
    f.report({ kind: 'driver.activity', target: f.target, header: header('late-seg-2'), sourceRef: 'seg-2/speech',
      activity: { kind: 'speech' }, body: '同文段落' });
    updates.committed({ changes: [...seg2Notices.values()], commitSequence: watermark(f.db), committedAtMs: 300 });
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 3, text: '第三段' });
  } finally { updates.close(); vi.useRealTimers(); }
});

it('ignores late committed speechBodies at or below speechWatermark when superseded text differs without publishing early', () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const viewer = conversationViewer(world, owner, true);
  const updates = new RoundUpdates(() => {});
  vi.useFakeTimers();
  const draft = (segmentId: string, sequence: number, text: string) => f.write(tx => updates.receive({ ...tx, commitSequence: watermark(f.db) }, {
    attemptId: f.round.attemptId, tree: f.frame.tree, link,
    report: { kind: 'driver.speechDraft', target: f.target, header: header('late-diff-' + sequence), segmentId, sequence, delta: text, observedAtMs: 100 + sequence },
  }));
  try {
    draft('seg-1', 1, '第一段');
    vi.advanceTimersByTime(0);
    const seg1Row = { ref: { domain: 'execution.finalEvidence', id: JSON.stringify([f.round.attemptId, 'action', 'seg-1/speech', null]) },
      expectedVersion: 0, next: { version: 1, value: { round: f.round, activity: { kind: 'speech' }, body: '第一段' } } };
    const lateNotices = new Map<string, RoundNotice>();
    collectRoundNotice(lateNotices, seg1Row);
    f.report({ kind: 'driver.activity', target: f.target, header: header('late-diff-seg-1'), sourceRef: 'seg-1/speech',
      activity: { kind: 'speech' }, body: '第一段' });
    const seq1 = watermark(f.db);

    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toBeUndefined();

    // Publish seg-2, then start seg-3 within the 35ms throttle window before seg-2 commits.
    draft('seg-2', 2, '第二段');
    vi.advanceTimersByTime(0);
    draft('seg-3', 3, '第三段');

    // Late committed(seq1 <= speechWatermark) with different body '第一段' must not switch published draft early to seg-3.
    updates.committed({ changes: [...lateNotices.values()], commitSequence: seq1, committedAtMs: 200 });
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 2, text: '第二段' });

    vi.advanceTimersByTime(35);
    expect(updates.read(f.db, editor, viewer, true, false).speechDraft).toEqual({ roundId: f.round.roundId, sequence: 3, text: '第三段' });
  } finally { updates.close(); vi.useRealTimers(); }
});

it('wakes activity.subscribe on matching roundChanged broadcasts and preserves catch-up watermarks', async () => {
  const launch = 'f08-activity-' + randomUUID();
  const channel = new BroadcastChannel(launch + '/' + world.worldId);
  let calls = 0;
  const event1 = { eventId: 'e1', kind: 'round.test', commandId: 'c1', commitSequence: 5, ordinal: 0, target: editor, data: {} };
  const read = worldReaders({ instance: host, launch } as never, { localOwner: () => true } as never, {
    finalReader: () => ({ request({ request }: { request: { params: { after: { commitSequence: number; atCommitEnd?: boolean; ordinal?: number } } } }) {
      const { after } = request.params;
      calls++;
      if (calls === 1) return { events: [], from: after, through: { commitSequence: 4, atCommitEnd: true }, caughtUp: true };
      return {
        events: after.commitSequence < 5 ? [event1] : [],
        from: after, through: { commitSequence: 5, atCommitEnd: true }, caughtUp: true,
      };
    } }),
  } as never)['activity.subscribe']!;
  const sub = read({ protocolMajor: 1, method: 'activity.subscribe', commandId: 'act', target: world,
    params: { after: { commitSequence: 3, atCommitEnd: true }, roleId: editor.roleId } }, {
    caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return new AbortController().signal; } }),
  } as never)[Symbol.asyncIterator]();
  try {
    await expect(sub.next()).resolves.toMatchObject({
      done: false,
      value: { events: [], from: { commitSequence: 3, atCommitEnd: true }, through: { commitSequence: 4, atCommitEnd: true }, caughtUp: true },
    });
    const next = sub.next();
    await Promise.resolve();
    // Unrelated role and draft events must be ignored; matching roundChanged must wake subscriber immediately.
    channel.postMessage({ kind: 'speechDraft', roleId: editor.roleId });
    channel.postMessage({ kind: 'roundChanged', roleId: ceo.roleId });
    channel.postMessage({ kind: 'roundChanged', roleId: editor.roleId });
    await expect(next).resolves.toMatchObject({
      done: false,
      value: { events: [event1], from: { commitSequence: 4, atCommitEnd: true }, through: { commitSequence: 5, atCommitEnd: true }, caughtUp: true },
    });
  } finally {
    await sub.return?.();
    channel.close();
  }

  // Omitting roleId wakes activity.subscribe on any world role's roundChanged while still ignoring speechDraft.
  const allChannel = new BroadcastChannel(launch + '/' + world.worldId);
  let allCalls = 0;
  const anyEvent = { eventId: 'e-any', kind: 'round.test', commandId: 'c-any', commitSequence: 7, ordinal: 0, target: ceo, data: {} };
  const readAll = worldReaders({ instance: host, launch } as never, { localOwner: () => true } as never, {
    finalReader: () => ({ request({ request }: { request: { params: { after: { commitSequence: number; atCommitEnd?: boolean; ordinal?: number } } } }) {
      const { after } = request.params;
      allCalls++;
      if (allCalls === 1) return { events: [], from: after, through: { commitSequence: 5, atCommitEnd: true }, caughtUp: true };
      return {
        events: after.commitSequence < 7 ? [anyEvent] : [],
        from: after, through: { commitSequence: 7, atCommitEnd: true }, caughtUp: true,
      };
    } }),
  } as never)['activity.subscribe']!;
  const allSub = readAll({ protocolMajor: 1, method: 'activity.subscribe', commandId: 'act-all', target: world,
    params: { after: { commitSequence: 5, atCommitEnd: true } } }, {
    caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return new AbortController().signal; } }),
  } as never)[Symbol.asyncIterator]();
  try {
    await expect(allSub.next()).resolves.toMatchObject({
      done: false,
      value: { events: [], from: { commitSequence: 5, atCommitEnd: true }, through: { commitSequence: 5, atCommitEnd: true }, caughtUp: true },
    });
    const nextAny = allSub.next();
    await Promise.resolve();
    allChannel.postMessage({ kind: 'speechDraft', roleId: ceo.roleId });
    allChannel.postMessage({ kind: 'roundChanged', roleId: ceo.roleId });
    await expect(nextAny).resolves.toMatchObject({
      done: false,
      value: { events: [anyEvent], from: { commitSequence: 5, atCommitEnd: true }, through: { commitSequence: 7, atCommitEnd: true }, caughtUp: true },
    });
  } finally {
    await allSub.return?.();
    allChannel.close();
  }
});

it('enforces U07c speech attribution and dedup, unavailable fields, visibility scopes and U18 MCP schema without altering permissions', async () => {
  // Part 1: U07c speech sources, dedup, unavailable vs omitted
  const f = running();
  f.write(tx => {
    put(tx, { domain: 'execution.finalEvidence', id: 'rep-1' }, { round: f.round, holder: host, sourceId: 'rep-1', kind: 'reply',
      body: '同一句话', conversationId: 'owner/' + editor.roleId });
    put(tx, { domain: 'execution.mailSource', id: 'msg-1' }, { round: f.round, holder: host, sourceId: 'msg-1', kind: 'message',
      author: { ...world, kind: 'role', subjectId: editor.roleId }, body: '同一句话' });
    put(tx, { domain: 'execution.finalEvidence', id: 'act-1' }, { round: f.round, holder: host, sourceId: 'act-1', kind: 'action',
      activity: { kind: 'speech' }, body: '同一句话' });
    // Same source duplicated between memory.original and execution.finalEvidence must deduplicate by recordId!
    const dupId = JSON.stringify([host.deviceId, host.instanceId, 'act-1']);
    put(tx, { domain: 'memory.original', id: dupId },
      { recordId: dupId, round: f.round, holder: host, sourceId: 'act-1', kind: 'action', activity: { kind: 'speech' }, body: '同一句话' });
    // Tool call with no result before terminal reports unavailable result; missing command has no unavailable fileChange.
    put(tx, { domain: 'execution.finalEvidence', id: 'cmd-1' }, { round: f.round, holder: host, sourceId: 'cmd-1', kind: 'action',
      activity: { kind: 'command', toolCallId: 'c1', toolName: 'Bash' }, body: '{"cmd":"ls"}' });
  });
  f.report({ kind: 'driver.terminal', target: f.target, header: header('done'), sourceRef: 'term', state: 'completed' });
  const hist = readRoundActivity(f.db, { protocolMajor: 1, commandId: 'r', method: 'conversation.readRounds', target: editor,
    params: { attemptId: f.round.attemptId } }, owner);
  expect(hist.rounds[0]!.items.filter(i => i.activity.kind === 'speech').map(i => [i.sourceId, i.activity.speechSource]))
    .toEqual(expect.arrayContaining([['rep-1', 'reply'], ['msg-1', 'message'], ['act-1', 'action']]));
  expect(hist.rounds[0]!.items.filter(i => i.sourceId === 'act-1')).toHaveLength(1);
  expect(hist.rounds[0]!.unavailable).toEqual([
    { field: 'fileChange', toolCallId: 'c1', reason: '厂商未提供' },
    { field: 'result', toolCallId: 'c1', reason: '厂商未提供' },
  ]);

  // Part 2: Gi10 owner vs role inbox routing & no-arg reads
  const ask = inboxHandlers({ trustedOwner: c => c.principal === 'owner', canReadSource: () => true })['inbox.ask'];
  const asEditor = sessionCaller({ role: editor, execution: host, ...business('a'), sessionId: 's1', occupancyGeneration: 1,
    tree: { treeId: 't', launchId: 'l', treeGeneration: 1 }, tokenDigest: 'd', revoked: false });
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'ask-owner', method: 'inbox.ask', target: editor, params: {
    itemId: 'q-owner', messageId: 'm-owner', conversationId: 'owner/' + editor.roleId, body: '请问老板？',
    recipient: { ...world, kind: 'owner', subjectId: 'owner' },
  } }, asEditor, ask).status).toBe('applied');
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'ask-ceo', method: 'inbox.ask', target: editor, params: {
    itemId: 'q-ceo', messageId: 'm-ceo', conversationId: 'ed-ceo', body: '请问CEO？',
    recipient: { ...world, kind: 'role', subjectId: ceo.roleId },
  } }, asEditor, ask).status).toBe('applied');
  const ownerList = f.write(tx => readWorldView(f.db, tx, { caller: owner, trustedOwner: true,
    request: { protocolMajor: 1, commandId: 'l1', method: 'inbox.list', target: world, params: {} } })) as { items: { itemId: string }[] };
  expect(ownerList.items.map(i => i.itemId)).toEqual(['q-owner']);
  const noArgRead = f.write(tx => readWorldView(f.db, tx, { caller: owner, trustedOwner: true,
    request: { protocolMajor: 1, commandId: 'r1', method: 'conversation.read', target: editor, params: {} } })) as ConversationSnapshot;
  expect(noArgRead.entries.filter(e => e.kind === 'message').length).toBeGreaterThanOrEqual(2);

  // Part 3: U18 MCP schema targets, selection-on-node hint & invariant permissions
  const createCmd = { protocolMajor: 1 as const, method: 'organization.create' as const, commandId: 'seed', target: host,
    params: { presetId: 'default', workspace: repo } };
  const createdWorld = worldAddressFor(createCmd, owner);
  const db = openWorldDatabase({ path: ':memory:', world: createdWorld });
  try {
    const writer = worldTransactions(db, createdWorld, checkSessionWrite);
    const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
    const mail = mailHandlers(presets, createdWorld);
    expect(execute(writer, createCmd, owner, mail('organization.create')).status).toBe('applied');
    const rawRole = { ...createdWorld, roleId: 'raw' };
    const raw = issueSessionToken({ role: rawRole, execution: host, sessionId: 'raw', occupancyGeneration: 1,
      scope: 'world', worldId: createdWorld.worldId, tree: { treeId: 'raw', launchId: 'launch', treeGeneration: 1 } });
    writer.commit({ ...createCmd, commandId: 'tok' }, owner, tx => { tx.apply(raw.changes);
      return { commandId: 'tok', status: 'applied', commitSequence: tx.commitSequence, result: {} }; });
    const commands = { ...worldMutations(db, mail, c => c.principal === 'owner') };
    type Handler = (wire: Parameters<ReturnType<typeof createSessionTools>['call']>[0], caller: ReturnType<typeof sessionCaller>) => Promise<unknown>;
    const handlers = new Map<string, Handler>(Object.entries(commands).map(([m, h]) => [m, async (w, c) => execute(writer, { ...w, protocolMajor: 1 }, c, h)]));
    const tools = createSessionTools(groups, handlers);
    const sessions = worldSessions(db);
    async function callMcp(name: string, args: object, isError = false) {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      const http = 'POST /' + raw.secret + ' HTTP/1.1\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
      const rep = await sessionHttpReply(tools, { bytesBase64: Buffer.from(http).toString('base64'), commandId: randomUUID() },
        path => sessions.authenticate(sessionDigest(path), host));
      const payload = JSON.parse(JSON.parse(Buffer.from(rep, 'base64').toString().split('\r\n\r\n')[1]!).result.content[0].text);
      expect(JSON.parse(Buffer.from(rep, 'base64').toString().split('\r\n\r\n')[1]!).result.isError).toBe(isError);
      return payload;
    }
    const beforeRole = db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.role' AND id='raw'").get();
    const badSelection = await callMcp('organization_create', {
      target: createdWorld, expectedVersion: 0,
      params: { kind: 'node', id: 'lab', displayName: 'Skill实验室', executionScope: { scope: 'node', worldId: createdWorld.worldId, scopeId: 'lab' }, selection: { accountRef: 'a' } },
    }, true);
    expect(badSelection).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/params/kind' }, hint: expect.stringContaining('selection') });
    const missingBiz = await callMcp('organization_create', {
      target: createdWorld, expectedVersion: 0,
      params: { kind: 'node', id: 'lab', displayName: 'Skill实验室', executionScope: { scope: 'node', worldId: createdWorld.worldId } },
    }, true);
    expect(missingBiz).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/params/executionScope/scopeId' } });
    const created = await callMcp('organization_create', {
      target: createdWorld, expectedVersion: 0,
      params: { kind: 'node', id: 'lab', displayName: 'Skill实验室', executionScope: { scope: 'node', worldId: createdWorld.worldId, scopeId: 'lab' } },
    });
    expect(created).toMatchObject({ status: 'applied', result: { kind: 'node', id: 'lab', version: 1 } });
    expect(db.prepare("SELECT value_json FROM current_rows WHERE domain='organization.role' AND id='raw'").get()).toEqual(beforeRole);
  } finally { db.close(); }
});
