import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { archiveSealedSegments, type SealedSegment } from '../../src/raw-segments.js';

it('reports the first worker error if exit follows between sealed inputs', async () => {
  let worker!: EventEmitter;
  const fakeWorker = () => {
    const emitter = new EventEmitter();
    worker = emitter;
    return Object.assign(emitter, {
      postMessage({ sourceFile, ...segment }: SealedSegment) {
        emitter.emit('message', { segment: { ...segment, file: sourceFile + '.zst', bytes: 18, sha256: 'a'.repeat(64) } });
      },
      terminate() {},
    }) as never;
  };
  const failure = Error('archive worker original error');
  const tree = { treeId: 'tree', launchId: 'launch', treeGeneration: 1 };
  const first: SealedSegment = { tree, attemptId: 'attempt', scope: 'node', worldId: 'world', scopeId: 'business',
    sourceFile: 'first', stream: 'rawOutput', first: 1, last: 1 };
  const local = { deviceId: 'device', instanceId: 'prod' };
  async function* inputs() {
    yield first;
    worker.emit('error', failure);
    worker.emit('exit', 1);
    yield { ...first, sourceFile: 'second', first: 2, last: 2 };
  }
  await expect(archiveSealedSegments('/unused', inputs(), {
    header: () => ({ protocolMajor: 1, sender: local, receiver: local, requestId: 'ack', engineLaunchId: 'engine', connectionGeneration: 1 }),
    commit: async segment => ({ stream: segment.stream, consumer: 'archive', contiguousThrough: segment.last, gaps: [] }),
    acknowledge: async () => {},
  }, fakeWorker)).rejects.toBe(failure);
});
