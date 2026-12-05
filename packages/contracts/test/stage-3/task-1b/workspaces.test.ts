import { expect, expectTypeOf, it } from 'vitest';
import { checkPortPreviewReceipt, checkWorkspaceCommand, checkWorkspaceTransferReceipt,
  operations, type OperationTypes } from '@rawdesk/contracts/devices';
import { checkExecutionPlacement } from '@rawdesk/contracts/devices/execution';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as harness } from '@rawdesk/contracts/harness/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import { company, execution, otherInstance, samples } from './samples.js';

const { write, chunkProgress } = samples;
const { location, base, ...content } = write.params;
const command = (method: string, target: object, params: object) => ({ protocolMajor: 1, method, target, params, commandId: 'cmd' });

it('keeps original placement commands usable and routes qualified device, account and workspace fields only to the new reader', () => {
  const role = { ...company, roleId: 'editor' };
  const placement = { ...execution, workspace: { ownerDeviceId: execution.deviceId, rootId: 'drafts', relativePath: '.' } };
  const selection = { accountRef: 'account-7' };
  const spawn = { presetRoleKey: 'editor', displayName: 'Editor' };
  const start = { occupancyGeneration: 0 };
  const replace = { occupancyGeneration: 4, selection, mode: 'carry' };
  for (const [method, params, original] of [
    ['organization.spawnWorker', spawn, work], ['occupancy.start', start, harness], ['occupancy.replace', replace, harness],
  ] as const) {
    const old = command(method, role, params);
    const placed = command(method, role, { ...params, ...placement, selection });
    expect(original()(old)).toBe(true);
    expect(devices()(old)).toBe(true);
    expect(devices()(placed)).toBe(true);
    expect(original()(placed)).toBe(false);
  }
  const params = { ...spawn, ...placement, selection };
  const account = { accountRef: 'account-7', version: 2, registration: { execution, driverId: 'official', configRef: 'cfg', authMode: 'subscription' } } as const;
  expect(checkExecutionPlacement(execution, account, params)).toBeUndefined();
  expect(checkExecutionPlacement(otherInstance, account, params)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkExecutionPlacement(execution, { ...account, registration: { ...account.registration, execution: otherInstance } }, params))
    .toBe('PEER_IDENTITY_MISMATCH');
  expect(checkExecutionPlacement(execution, account, { ...params, selection: { accountRef: 'different' } })).toBe('INVALID_ARGUMENT');
  expectTypeOf<OperationTypes['conversation.deliveryStatus']['result']>().toEqualTypeOf<DeliveryStatus<'wire'>>();
});

it('qualifies the write baseline and opened parent and returns two independently readable versions on conflict', () => {
  expect(checkWorkspaceCommand(execution, write)).toBeUndefined();
  expect(checkWorkspaceCommand(otherInstance, write)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkWorkspaceCommand(execution, { ...write, params: { ...write.params, base: { ...base, location: { ...location, holder: otherInstance } } } }))
    .toBe('PEER_IDENTITY_MISMATCH');
  expect(devices()({ ...write, params: { ...content, location } })).toBe(false);
  const create = { writeMode: 'create', location, parent: write.params.parent, bytesBase64: '' };
  expect(devices()({ ...write, params: create })).toBe(true);
  expect(devices()({ ...write, params: { ...create, base } })).toBe(false);
  expect(devices()({ ...write, params: { writeMode: 'create', location, bytesBase64: '' } })).toBe(false);
  const proposed = { ...base!, location: { ...location, relativePath: 'chapter-conflict.txt' },
    identity: { volumeId: 'volume-2', fileId: '993' }, digest: samples.segment.digest, version: 8 };
  const conflict = { commandId: write.commandId, state: 'conflict', current: base, proposed };
  const result = devices(operations['workspaces.write'].result);
  expect(result(conflict)).toBe(true);
  expect(result({ state: 'conflict', commandId: write.commandId, current: base })).toBe(false);
  for (const revision of [conflict.current, conflict.proposed]) {
    expect(checkWorkspaceCommand(execution, command('workspaces.read', execution, { revision }))).toBeUndefined();
  }
  expect(checkWorkspaceCommand(execution, command('workspaces.diff', execution, { before: base, after: proposed }))).toBeUndefined();
});

it('keeps a pinned transfer pending through a missing chunk and checks the received holder and version', () => {
  const host = { deviceId: 'desk', instanceId: 'studio' };
  const source = { location: { holder: host, rootId: 'drafts', relativePath: '.' }, version: 6, commit: 'a'.repeat(40) };
  const destination = { holder: execution, rootId: 'received', relativePath: '.' };
  const request = { commandId: 'transfer-2', params: { source, destination, targetRef: 'refs/heads/delivery', files: [] } };
  expect(checkWorkspaceCommand(host, command('workspaces.transfer', host, request.params))).toBeUndefined();
  const pending = { source, destination, commandId: request.commandId, state: 'transferring' as const, chunks: [chunkProgress] };
  expect(checkWorkspaceTransferReceipt(request, pending)).toBeUndefined();
  const received = { location: destination, version: 1, commit: source.commit };
  expect(checkWorkspaceTransferReceipt(request, { ...pending, state: 'received', received })).toBe('INVALID_ARGUMENT');
  const asset = chunkProgress.asset;
  const chunk = { ...chunkProgress, ready: true, received: [...chunkProgress.received, ...chunkProgress.missing], missing: [],
    readableAs: { ...asset, version: { ...asset.version, holder: execution } } };
  const complete = { ...pending, state: 'received' as const, received, chunks: [chunk] };
  expect(checkWorkspaceTransferReceipt(request, complete)).toBeUndefined();
  expect(checkWorkspaceTransferReceipt(request, { ...complete, received: { ...received, location: { ...destination, holder: otherInstance } } }))
    .toBe('PEER_IDENTITY_MISMATCH');
  expect(checkWorkspaceTransferReceipt(request, { ...complete, received: { ...received, location: { ...destination, rootId: 'another-root' } } }))
    .toBe('WRITE_CONFLICT');
  expect(checkWorkspaceTransferReceipt(request, { ...complete, received: { ...received, commit: 'b'.repeat(40) } })).toBe('WRITE_CONFLICT');
});

it('gives Git and listener views to the owner and binds the preview to its client, endpoint and connection', () => {
  for (const method of ['workspaces.gitGraph', 'devices.listPorts', 'devices.openPortPreview'] as const) {
    expect(operations[method]).toMatchObject({ callers: ['owner'], cli: null, mcp: null });
  }
  for (const method of ['workspaces.list', 'workspaces.find', 'workspaces.read', 'workspaces.write', 'workspaces.diff', 'workspaces.transfer'] as const) {
    expect(operations[method].callers).toContain('role');
    expect(operations[method].mcp).toBe(method.replace('.', '_'));
  }
  const binding = { clientSessionId: 'preview-A', connectionGeneration: 7, listener: { address: '::1', port: 8080 } };
  const preview = { holder: execution, binding, state: 'open' as const, tunnelId: 'tunnel-A' };
  expect(checkPortPreviewReceipt(execution, binding, preview)).toBeUndefined();
  expect(checkPortPreviewReceipt(otherInstance, binding, preview)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPortPreviewReceipt(execution, { ...binding, connectionGeneration: 8 }, preview)).toBe('WRITE_CONFLICT');
  expect(checkPortPreviewReceipt(execution, { ...binding, clientSessionId: 'preview-B' }, preview)).toBe('WRITE_CONFLICT');
  const validate = devices(operations['devices.openPortPreview'].result);
  expect(validate({ holder: execution, binding, state: 'failed' })).toBe(false);
  expect(validate({ holder: execution, binding, state: 'failed', error: {
    code: 'HOST_OFFLINE', location: 'connection', retry: 'sameCommand', correlationId: 'preview-A' } })).toBe(true);
});
