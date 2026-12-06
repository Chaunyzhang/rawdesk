import { expect, it } from 'vitest';
import { checkWorkspaceCommand, operations, type OperationTypes } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';

const holder = { deviceId: 'source-device', instanceId: 'source-instance' };
const location = { holder, rootId: 'drafts', relativePath: '.' };
const destination = { holder: { deviceId: 'target-device', instanceId: 'target-instance' }, rootId: 'received', relativePath: '.' };
const position = { snapshotId: 'snapshot-1', target: holder, filter: {}, watermark: 0, connectionGeneration: 1, complete: true };
const listing = {
  position, directory: { volumeId: 'volume-1', fileId: '18446744073709551612' }, entries: [],
} satisfies OperationTypes['workspaces.list']['result'];
const commit = 'a'.repeat(40);
const graph = {
  position, repository: location, commits: [{ commit, parents: [], refs: ['refs/heads/main'] }],
} satisfies OperationTypes['workspaces.gitGraph']['result'];
const directoryRevision = { location, version: 1 };
const gitRevision = { location, version: 2, commit };
const validateListing = getValidator(operations['workspaces.list'].result);
const validateGraph = getValidator(operations['workspaces.gitGraph'].result);
const transfer = { protocolMajor: 1, method: 'workspaces.transfer', target: holder, commandId: 'first-transfer' };

it('still accepts list and graph results that omit revision', () => {
  expect(validateListing(listing)).toBe(true);
  expect(validateGraph(graph)).toBe(true);
});

it('accepts a directory listing or a Git read revision as the source of the first transfer', () => {
  const directoryListing = { ...listing, revision: directoryRevision } satisfies OperationTypes['workspaces.list']['result'];
  const gitListing = { ...listing, revision: gitRevision } satisfies OperationTypes['workspaces.list']['result'];
  const gitGraph = { ...graph, revision: gitRevision } satisfies OperationTypes['workspaces.gitGraph']['result'];
  expect(validateListing(directoryListing)).toBe(true);
  expect(validateListing(gitListing)).toBe(true);
  expect(validateGraph(gitGraph)).toBe(true);

  const params = { destination, files: [] };
  expect(checkWorkspaceCommand(holder, { ...transfer, params: { ...params, source: directoryListing.revision } })).toBeUndefined();
  for (const { revision } of [gitListing, gitGraph]) {
    expect(checkWorkspaceCommand(holder, { ...transfer, params: {
      ...params, source: revision, targetRef: 'refs/heads/delivery',
    } })).toBeUndefined();
  }
  expect(checkWorkspaceCommand(holder, { ...transfer, params })).toBe('INVALID_ARGUMENT');
});

it('rejects malformed revisions instead of accepting them as absent', () => {
  for (const revision of [null, { version: 1 }, { location }, { location, version: 0 }, { ...gitRevision, commit: 'HEAD' }]) {
    expect(validateListing({ ...listing, revision })).toBe(false);
    expect(validateGraph({ ...graph, revision })).toBe(false);
  }
});
