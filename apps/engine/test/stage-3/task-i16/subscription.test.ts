import { expect, it } from 'vitest';
import { companyReaders } from '../../../src/runtime/readers.js';
import { editor, host, owner } from '../../stage-2/task-4/fixture.js';

it('advances through empty snapshots and emits a first-delta timestamp only alongside a changed draft', async () => {
  const draft = { roundId: 'round', sequence: 3, text: 'hello' };
  const change = { roundId: 'round', attemptId: 'attempt', state: 'inRound', commitSequence: 7 };
  const cursors: number[] = [];
  let changed = new AbortController();
  const projected = [
    { position: { watermark: 4 } },
    { position: { watermark: 6 } }, // A different role committed.
    { position: { watermark: 7 }, roundChanges: [change], timing: { firstDeltaAtMs: 40, commitSequence: 7, committedAtMs: 70 } },
    { position: { watermark: 8 }, itemIds: ['updated-item'] },
  ];
  const read = companyReaders({ instance: host, launch: 'i16-test' } as never, { localOwner: () => true } as never, {
    finalReader: () => ({ request({ after }: { after: number }) {
      cursors.push(after);
      const page = projected.shift();
      if (!page) throw Error('Unexpected additional read');
      changed.abort();
      changed = new AbortController();
      return { messages: [], deliveries: [], speechDraft: draft, timing: { firstDeltaAtMs: 40 }, ...page };
    } }),
  } as never)['conversation.subscribe']!;
  const stream = read({ protocolMajor: 1, method: 'conversation.subscribe', commandId: 'subscribe', target: editor,
    params: { includeTiming: true, includeRoundActivity: true, afterSequence: 2 } }, {
    caller: owner, signal: new AbortController().signal, company: () => ({ get changed() { return changed.signal; } }),
  } as never)[Symbol.asyncIterator]();
  try {
    expect((await stream.next()).value).toMatchObject({ speechDraft: draft, timing: { firstDeltaAtMs: 40 }, commitSequence: 4 });
    const second = (await stream.next()).value;
    expect(second).toMatchObject({ roundChanges: [change], timing: { committedAtMs: 70, commitSequence: 7 } });
    expect(second).not.toHaveProperty('speechDraft');
    expect(second).not.toHaveProperty('timing.firstDeltaAtMs');
    const third = (await stream.next()).value;
    expect(third).toMatchObject({ itemIds: ['updated-item'] });
    expect(third).not.toHaveProperty('timing');
    expect(cursors).toEqual([2, 4, 6, 7]);
  } finally { await stream.return?.(); }
});
