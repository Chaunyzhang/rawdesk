import { expect, it } from 'vitest';
import { checkWorkspaceTransferReceipt } from '@rawdesk/contracts/devices';

it('accepts a recovered transfer only for the originally requested checkout and revision', () => {
  const location = { holder: { deviceId: 'source', instanceId: 'a' }, rootId: 'docs', relativePath: '.' };
  const destination = { ...location, holder: { deviceId: 'destination', instanceId: 'b' }, relativePath: 'checkout' };
  const source = { location, commit: 'a'.repeat(40), version: 2 };
  const request = { commandId: 'second-transfer', params: { source, destination, files: [], targetRef: 'refs/heads/handoff' } };
  const received = { location: destination, version: 3, commit: source.commit };
  const receipt = { commandId: request.commandId, source, destination, chunks: [], state: 'received', received };
  expect(checkWorkspaceTransferReceipt(request, receipt)).toBeUndefined();
  expect(checkWorkspaceTransferReceipt(request, { ...receipt, commandId: 'first-transfer' })).toBe('WRITE_CONFLICT');
  expect(checkWorkspaceTransferReceipt(request, { ...receipt, received: { ...received, commit: 'b'.repeat(40) } })).toBe('WRITE_CONFLICT');
});
