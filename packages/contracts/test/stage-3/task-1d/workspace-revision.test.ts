import { Ajv } from 'ajv';
import workSchema from '@rawdesk/contracts/schema/work.json' with { type: 'json' };
import driverSchema from '@rawdesk/contracts/schema/driver.json' with { type: 'json' };
import baseSchema from '@rawdesk/contracts/schema/base.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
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

it('preserves the result shapes accepted by strict pre-revision readers', () => {
  // Freeze the result definitions from ebc87d0. Their nested types are shared.
  const legacy = JSON.parse(readFileSync(new URL('./legacy-results.json', import.meta.url), 'utf8'));
  const schemas = [{ $id: driverSchema.$id, definitions: driverSchema.definitions }, { $id: baseSchema.$id, definitions: baseSchema.definitions }, { $id: workSchema.$id, definitions: { ...workSchema.definitions, ...legacy } }];
  const ajv = new Ajv({ schemas, strict: false });
  for (const [name, result, revision] of [
    ['WorkspaceListing', listing, directoryRevision], ['WorkspaceCommitGraph', graph, gitRevision],
  ] as const) {
    const oldReader = ajv.getSchema(workSchema.$id + '#/definitions/' + name)!;
    expect(oldReader(result)).toBe(true);
    expect(oldReader({ ...result, revision })).toBe(false);
    expect(oldReader.errors).toContainEqual(expect.objectContaining({ keyword: 'additionalProperties', params: { additionalProperty: 'revision' } }));
  }
});
