import { expect, it } from 'vitest';
import type { ExclusivePosition } from '@rawdesk/contracts/base';
import { worldReaders } from '../../../src/runtime/readers.js';
import { editor, host, owner } from '../../stage-2/task-4/fixture.js';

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
