import { expect, it, vi } from 'vitest';
import { getValidator } from '@rawdesk/contracts/base/validate';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { put } from '../../src/execution/wake.js';
import { RoundUpdates } from '../../src/runtime/round-updates.js';
import { readWorldView, type PublicRead } from '../../src/runtime/world-views.js';
import { header, link, running } from '../support/role-commands.js';
import type { ExclusivePosition } from '@rawdesk/contracts/base';
import { worldReaders } from '../../src/runtime/readers.js';
import { editor, host, owner } from '../support/world.js';

it('keeps draft cursors private to a single negotiated subscription and sends a fresh base on reconnect', async () => {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { link, tree: f.frame.tree }));
  const { roundId, attemptId } = f.round;
  let changed = new AbortController();
  const live = new RoundUpdates(() => { changed.abort(); changed = new AbortController(); });
  const read = worldReaders({ instance: host, launch: 'draft-test' } as never, { localOwner: () => true } as never, {
    finalReader: () => ({ request: (query: PublicRead) => f.write(tx => readWorldView(f.db, tx, query, live)) }),
  } as never)['conversation.subscribe']!;
  const open = (deltas: boolean) => read({ protocolMajor: 1, method: 'conversation.subscribe', commandId: 'draft', target: editor,
    params: { includeRoundActivity: true, ...(deltas && { draftDeltas: true }),
      after: { commitSequence: watermark(f.db), atCommitEnd: true } } }, {
    caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return changed.signal; } }),
  } as never)[Symbol.asyncIterator]();
  const publish = (sequence: number, delta: string) => {
    f.write(tx => live.receive({ ...tx, commitSequence: watermark(f.db) }, { attemptId, tree: f.frame.tree, link, report: { kind: 'driver.speechDraft',
      target: f.target, header: header('raw'), sequence, segmentId: 's', delta, observedAtMs: Date.now() } }));
    vi.advanceTimersByTime(35);
  };
  const validate = getValidator('#/definitions/ConversationUpdate');
  const next = async (stream: ReturnType<typeof open>) => {
    const { value } = await stream.next();
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
    return value;
  };
  vi.useFakeTimers();
  const current = open(true), legacy = open(false), again = open(true);
  try {
    publish(1, '😀');
    expect(await next(current)).toMatchObject({ speechDraft: { roundId, attemptId, segmentId: 's', sequence: 1, text: '😀' } });
    publish(2, '甲');
    publish(3, '乙');
    const frame = await next(current);
    expect(frame).toMatchObject({ speechAppend: { roundId, attemptId, segmentId: 's', baseSequence: 1,
      offsetUtf16: 2, sequence: 3, text: '甲乙' } });
    expect(frame).not.toHaveProperty('speechDraft');
    expect(await next(legacy)).toHaveProperty('speechDraft', { roundId, sequence: 3, text: '😀甲乙' });
    expect(await next(again)).toMatchObject({ speechDraft: { attemptId, segmentId: 's', text: '😀甲乙' } });
    live.committed({ changes: [{ round: f.round, clear: true }], commitSequence: watermark(f.db) + 1, committedAtMs: Date.now() });
    expect(await next(current)).toMatchObject({ draftCleared: true });
    publish(4, '新段');
    expect(await next(current)).toMatchObject({ speechDraft: { attemptId, segmentId: 's', text: '新段' } });
  } finally {
    await Promise.all([current.return?.(), legacy.return?.(), again.return?.()]);
    live.close();
    vi.useRealTimers();
  }
});

it('advances through empty snapshots and emits a first-delta timestamp only alongside a changed draft', async () => {
  const draft = { roundId: 'round', sequence: 3, text: 'hello' };
  const change = { roundId: 'round', attemptId: 'attempt', state: 'inRound', position: { commitSequence: 7, ordinal: 0 } };
  const itemEntry = {
    kind: 'ownerItem',
    key: { world: { deviceId: host.deviceId, instanceId: host.instanceId, worldId: editor.worldId }, itemId: 'updated-item' },
    createdPosition: { commitSequence: 8, ordinal: 0 },
    publishedPosition: { commitSequence: 8, ordinal: 0 },
    position: { commitSequence: 8, ordinal: 0 },
    value: { itemId: 'updated-item', kind: 'question', visibility: 'world', sourceRole: editor, conversationId: 'c1', sourceId: 's1', body: 'hi', status: 'open', scope: 'world', worldId: editor.worldId },
  };
  const cursors: ExclusivePosition[] = [];
  let changed = new AbortController();
  const pos = (commitSequence: number): ExclusivePosition => ({ commitSequence, atCommitEnd: true });
  const projected = [
    { from: pos(2), through: pos(4), caughtUp: true, entries: [] },
    { from: pos(4), through: pos(6), caughtUp: true, entries: [] }, // A different role committed.
    { from: pos(6), through: pos(7), caughtUp: true, entries: [], roundChanges: [change], timing: { firstDeltaAtMs: 40, commitSequence: 7, committedAtMs: 70 } },
    { from: pos(7), through: pos(8), caughtUp: true, entries: [itemEntry] },
  ];
  const read = worldReaders({ instance: host, launch: 'i16-test' } as never, { localOwner: () => true } as never, {
    finalReader: () => ({ request({ request }: { request: { params: { after: ExclusivePosition } } }) {
      cursors.push(request.params.after);
      const page = projected.shift();
      if (!page) throw Error('Unexpected additional read');
      changed.abort();
      changed = new AbortController();
      return { speechDraft: draft, timing: { firstDeltaAtMs: 40 }, ...page };
    } }),
  } as never)['conversation.subscribe']!;
  const stream = read({ protocolMajor: 1, method: 'conversation.subscribe', commandId: 'subscribe', target: editor,
    params: { includeTiming: true, includeRoundActivity: true, after: pos(2) } }, {
    caller: owner, signal: new AbortController().signal, world: () => ({ get changed() { return changed.signal; } }),
  } as never)[Symbol.asyncIterator]();
  try {
    expect((await stream.next()).value).toMatchObject({ speechDraft: draft, timing: { firstDeltaAtMs: 40 }, through: pos(4) });
    const second = (await stream.next()).value;
    expect(second).toMatchObject({ roundChanges: [change], timing: { committedAtMs: 70, commitSequence: 7 }, through: pos(7) });
    expect(second).not.toHaveProperty('speechDraft');
    expect(second).not.toHaveProperty('timing.firstDeltaAtMs');
    const third = (await stream.next()).value;
    expect(third).toMatchObject({ entries: [itemEntry], through: pos(8) });
    expect(third).not.toHaveProperty('timing');
    expect(cursors).toEqual([pos(2), pos(4), pos(6), pos(7)]);
  } finally { await stream.return?.(); }
});
