import { expect, it } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { createSessionTools } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';

const instance = { deviceId: 'd', instanceId: 'i' };
const company = { ...instance, companyId: 'c' };
const role = { ...company, roleId: 'raw' };
const scope = { scope: 'company', companyId: 'c' };
const location = { holder: instance, rootId: 'repo', relativePath: '.' };
const workspace = { ownerDeviceId: 'd', rootId: 'repo', relativePath: '.' };
const ref = { holder: instance, artifactId: 'artifact', version: 1, digest: 'a'.repeat(64) };
const dispatch = { workspace, ...scope, body: 'task', conversationId: 'chat', messageId: 'letter' };
const subject = { kind: 'role', id: 'raw' };
const session: SessionToken = { role, execution: instance, businessId: 'business', tokenDigest: 'digest',
  sessionId: 'raw', occupancyGeneration: 1, tree: { treeId: 't', launchId: 'l', treeGeneration: 1 }, revoked: false };

// Each example starts valid. Change one field (including adding a forbidden one)
// and check the public session validator's location before any handler runs.
type Example = [string, WireCommandEnvelope['target'], Record<string, unknown>, string, unknown, number?];
const examples: Example[] = [
  ['approvals.request', company, { operation: 'publish', report: 'ready', target: { kind: 'object', objectId: 'obj' } }, '/params/target/objectId', 0],
  ['approvals.read', company, { itemId: 'item' }, '/params/itemId', ''],
  ['devices.status', instance, {}, '/target/roleId', 'extra'],
  ['devices.capabilities', instance, {}, '/target/roleId', 'extra'],
  ['artifacts.read', company, { ref }, '/params/ref/version', 0],
  ['artifacts.register', role, { transfer: { uploadId: 'upload', asset: { scope, version: ref }, byteLength: 0, chunks: [] } }, '/params/transfer/uploadId', false],
  ['conversation.send', company, { kind: 'post', conversationId: 'chat', messageId: 'letter', body: 'hello' }, '/params/body', false],
  ['conversation.deliveryStatus', role, { conversationId: 'chat' }, '/params/conversationId', 42],
  ['conversation.send', company, { recipients: [role], body: 'hello', messageId: 'letter' }, '/params/recipients/0/roleId', undefined],
  ['assignments.dispatch', role, { workspace, offeredTo: { ...role, roleId: 'pm' }, body: 'task', messageId: 'letter' }, '/params/offeredTo/roleId', undefined],
  ['assignments.dispatch', role, { workspace, offeredTo: { ...role, roleId: 'pm' }, body: 'task', messageId: 'letter' }, '/params/workspace', undefined],
  ['assignments.dispatch', role, dispatch, '/params/workspace/rootId', false],
  ['assignments.deliver', role, { assignmentId: 'a', messageId: 'm', body: 'done', artifacts: [] }, '/params/artifacts', false],
  ['assignments.read', company, { assignmentId: 'a' }, '/params/assignmentId', false],
  ['workspaces.read', instance, { location }, '/params/location/rootId', false],
  ['workspaces.write', instance, { location, parent: { volumeId: 'v', fileId: 'f' }, writeMode: 'create', bytesBase64: '' }, '/params/bytesBase64', false],
  ['workspaces.diff', instance, { repository: location, baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) }, '/params/headCommit', false],
  ['workspaces.transfer', instance, { source: { location, version: 1 }, destination: location, files: [] }, '/params/targetRef', 'main'],
  ['organization.spawnWorker', role, { presetRoleKey: 'worker', displayName: 'Worker' }, '/params/displayName', 42],
  ['occupancy.start', role, { occupancyGeneration: 0 }, '/params/occupancyGeneration', false],
  ['occupancy.replace', role, { occupancyGeneration: 1, selection: { accountRef: 'agent' }, mode: 'carry' }, '/params/selection/accountRef', false],
  ['organization.update', company, { subject, restoreVersion: 1 }, '/params/restoreVersion', 0, 2],
  ['organization.reviseSettings', company, { subject, restoreVersion: 1 }, '/params/restoreVersion', false, 2],
  ['assignments.setGraph', role, { assignmentId: 'a', edges: [{ prerequisiteId: 'p', dependentId: 'q', onStatus: 'done', dispatch }] },
    '/params/edges/0/dispatch/businessId', 'unexpected', 1],
  ['inbox.reply', company, { kind: 'answer', itemId: 'q', messageId: 'm', causeKind: 'message', causeId: 'c', option: 'yes' }, '/params/option', false, 1],
  ['wakeups.wait', role, { waitId: 'w', scope, condition: { kind: 'allOf', conditions: [{ kind: 'deadline', atMs: 5 }] } },
    '/params/condition/conditions/0/atMs', undefined],
  ['wakeups.update', role, { kind: 'loop', loop: { loopId: 'l', scope, active: true } }, '/params/loop/active', 1, 1],
  ['wakeups.remove', role, { sourceId: 's' }, '/params/sourceId', false, 1],
  ['occupancy.close', role, { kind: 'placement', occupancyGeneration: 1 }, '/params/occupancyGeneration', false, 1],
  ['occupancy.interruptStatus', role, { attemptId: 'a' }, '/params/attemptId', false],
  ['memory.graph', company, { source: { holder: instance, sourceId: 's' } }, '/params/source/sourceId', false],
  ['inbox.list', company, scope, '/params/businessId', 'unexpected'],
];
const tools = createSessionTools(groups, new Map(examples.map(([method]) => [method, async () => 'accepted'])));

it.each(examples)('%s identifies the changed argument', async (method, target, params, path, replacement, expectedVersion) => {
  const command = structuredClone({ commandId: 'test', protocolMajor: 1, method, target, params, ...(expectedVersion && { expectedVersion }) });
  expect(await tools.call(command, session)).toBe('accepted');
  const keys = path.slice(1).split('/');
  const key = keys.pop()!;
  const parent = keys.reduce((obj, k) => obj[k] as Record<string, unknown>, command as Record<string, unknown>);
  if (replacement === undefined) delete parent[key];
  else parent[key] = replacement;
  await expect(tools.call(command, session)).rejects.toMatchObject({
    error: { code: 'INVALID_ARGUMENT', location: path }, hint: expect.any(String),
  });
});

it('only offers a role the reply kinds it can send', async () => {
  const input = tools.tools.find(tool => tool.name === 'inbox_reply')!.inputSchema;
  expect(JSON.stringify(input)).not.toMatch(/"forward"|"decision"/);
  for (const kind of ['decision', 'forward']) {
    await expect(tools.call({ commandId: 'reply', protocolMajor: 1, method: 'inbox.reply', target: company,
      expectedVersion: 1, params: { kind } }, session)).rejects.toMatchObject({
        error: { location: '/params/kind' }, hint: expect.stringMatching(/opinion.*answer/),
      });
  }
});

it.each([
  { method: 'assignments.dispatch', target: role, params: {}, choices: ['dispatch', 'conversationId, messageId, body, workspace'] },
  { method: 'conversation.send', target: company, params: { typo: 'letter' }, choices: ['destination, message', 'body, recipients'] },
  { method: 'conversation.deliveryStatus', target: role, params: {}, choices: ['source, sourceGeneration, commandId', 'conversationId'] },
])('$method lists the candidate shapes when params identifies none', async ({ method, target, params, choices }) => {
  const result = tools.call({ commandId: 'lookup', protocolMajor: 1, method, target, params }, session);
  for (const choice of choices) {
    await expect(result).rejects.toMatchObject({
      error: { code: 'INVALID_ARGUMENT', location: '/params' }, hint: expect.stringContaining(choice),
    });
  }
});

it('still identifies a required field shared by all placement shapes', async () => {
  await expect(tools.call({ commandId: 'start', protocolMajor: 1, method: 'occupancy.start', target: role, params: {} }, session))
    .rejects.toMatchObject({ error: { location: '/params/occupancyGeneration' }, hint: expect.stringContaining('occupancyGeneration') });
});

it('reports the object type at the wait condition when given an array', async () => {
  const params = { waitId: 'w', scope, condition: [] };
  await expect(tools.call({ commandId: 'wait', protocolMajor: 1, method: 'wakeups.wait', target: role, params }, session))
    .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/params/condition' }, hint: 'must be object' });
});

it('publishes direct dispatch and mail examples that the same MCP tools accept', async () => {
  for (const [method, name, target] of [['assignments.dispatch', 'assignments_dispatch', role],
    ['conversation.send', 'conversation_send', company]] as const) {
    const description = tools.tools.find(tool => tool.name === name)!.description;
    const params = JSON.parse(description.match(/params 示例 (\{.+?\})。/)![1]!);
    expect(description).toContain('省略 conversationId');
    expect(await tools.call({ commandId: 'example', protocolMajor: 1, method, target, params }, session)).toBe('accepted');
  }
});
