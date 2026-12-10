import { expect, it } from 'vitest';
import { recordFileReceipt } from '../../../src/files.js';
import type { WorkspaceWriteReceipt } from '@rawdesk/contracts/work';

const holder = { deviceId: 'holder', instanceId: 'office' };
const target = { holder, rootId: 'work', relativePath: 'chapter' };
const current = { location: target, identity: { volumeId: '9', fileId: '11' }, version: 1, digest: 'a'.repeat(64) };
const unknown: WorkspaceWriteReceipt = { commandId: 'action', state: 'unknown', reason: 'missing evidence' };
const written: WorkspaceWriteReceipt = { commandId: 'action', state: 'written', current };

it('records the original action once, and replaces unknown only with evidence for that target', () => {
  const first = recordFileReceipt({ readRow: () => undefined }, holder, 'action', target, unknown).rows[0]!;
  const reader = { readRow: () => first.next };
  const confirmed = recordFileReceipt(reader, holder, 'action', target, written).rows[0]!;
  expect(confirmed.ref).toEqual(first.ref);
  expect(confirmed.expectedVersion).toBe(1);
  expect(recordFileReceipt({ readRow: () => confirmed.next }, holder, 'action', target, written).rows).toEqual([]);
  expect(() => recordFileReceipt(reader, holder, 'other', target, written))
    .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'File receipt does not match the requested object' }));
  expect(() => recordFileReceipt(reader, holder, 'action', { ...target, rootId: 'other' }, written))
    .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'File receipt does not match the requested object' }));
  expect(() => recordFileReceipt({ readRow: () => confirmed.next }, holder, 'action', target, unknown))
    .toThrow(expect.objectContaining({ code: 'WRITE_CONFLICT' }));
});

it('accepts a separately named proposal from the same holder', () => {
  const proposed = { ...current, location: { ...target, relativePath: 'chapter-copy' }, version: 2 };
  const receipt: WorkspaceWriteReceipt = { commandId: 'action', state: 'conflict', current, proposed };
  expect(recordFileReceipt({ readRow: () => undefined }, holder, 'action', target, receipt).rows[0]!.next.value.receipt).toEqual(receipt);
});
