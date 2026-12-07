import { expect, it } from 'vitest';
import { originalId } from '@rawdesk/memory/originals';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { put } from '../../../src/execution/wake.js';
import { applyFinalCollection, consumeFinal, readFinalChanges, readFinalPosition, resolveFinalChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { business, editor, fixture, host, repo, world } from '../../stage-2/task-4/fixture.js';

it('K214 a historical mail without its context cannot hide a readable sibling in the same commit', async () => {
  const f = fixture();
  try {
    const scope = business('a');
    f.post(scope, 'template', repo, editor);
    const before = watermark(f.db);
    f.write(tx => applyFinalCollection(tx, { after: 0, sequence: before, entries: [] }));
    const source = f.write(tx => {
      const template = tx.readRow({ domain: 'conversations.message', id: 'template' })!.value;
      for (const id of ['a-missing', 'b-readable']) put(tx, { domain: 'conversations.message', id },
        { ...template, messageId: id, body: id, commitSequence: tx.commitSequence });
      put(tx, { domain: 'execution.mailContext', id: 'b-readable' }, { ...scope, role: editor, occurredAtMs: 1000 });
      return tx.commitSequence;
    });
    const mail = mailEvidence(f.db, world.worldId);
    const unexpected = (): never => { throw Error('Unexpected source in this mail commit'); };
    async function scan() {
      const stop = new AbortController();
      await consumeFinal({ sourceChanged: stop.signal, position: async () => readFinalPosition(f.db),
        after: async sequence => readFinalChanges(f.db, sequence),
        resolve: async change => resolveFinalChange(f.db, change, { mail, round: unexpected, approval: unexpected, owner: unexpected, event: () => [] }),
        async write(batch) {
          const position = f.write(tx => applyFinalCollection(tx, batch));
          stop.abort();
          return position;
        } }, stop.signal);
    }
    await scan();
    expect(readFinalPosition(f.db)).toEqual({ throughSequence: before, gapSequence: source, gapSourceId: 'a-missing' });
    const original = (sourceId: string) => f.write(tx => tx.readRow({ domain: 'memory.original', id: originalId({ holder: host, sourceId }) }));
    expect(original('a-missing')).toBeUndefined();
    const sibling = original('b-readable');
    expect(sibling?.value.body).toBe('b-readable');
    f.write(tx => put(tx, { domain: 'execution.mailContext', id: 'a-missing' }, { ...scope, role: editor, occurredAtMs: 900 }));
    await scan();
    expect(readFinalPosition(f.db)).toEqual({ throughSequence: source });
    expect(original('a-missing')?.value.body).toBe('a-missing');
    expect(original('b-readable')).toEqual(sibling);
  } finally { f.db.close(); }
});

it('a technical failure reading one original leaves the durable collection position intact', async () => {
  const f = fixture();
  const stop = new AbortController();
  try {
    f.post(business('a'), 'original', repo, editor);
    const previous = readFinalPosition(f.db);
    const failed = Error('Reader connection interrupted');
    const run = consumeFinal({ sourceChanged: stop.signal, position: async () => readFinalPosition(f.db),
      after: async sequence => readFinalChanges(f.db, sequence).filter(change => change.sourceId === 'original'),
      resolve: async () => { throw failed; },
      async write(batch) {
        stop.abort();
        return f.write(tx => applyFinalCollection(tx, batch));
      } }, stop.signal);
    await expect(run).rejects.toBe(failed);
    expect(readFinalPosition(f.db)).toEqual(previous);
  } finally { stop.abort(); f.db.close(); }
});
