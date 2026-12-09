import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import type { Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { asMember, closedRecipientHint, membershipRef } from '@rawdesk/conversations/members';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { archiveClosesWorker } from '../../../src/execution/archive-worker.js';
import { placementCommands } from '../../../src/execution/handoff-worker.js';
import { put } from '../../../src/execution/wake.js';
import { createSessionTools } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { account, business, ceo, editor, fixture, owner, studio, world } from '../../stage-2/task-4/fixture.js';

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const unused = (): never => { throw new Error('Unexpected external operation'); };

// The editor of business a sends a temporary Worker out; the owner and the ceo share a group with both.
function studioWithWorker() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  const assignments = assignmentHandlers({ settingsFor: () => ({ ...account, relationVersion: 1, settingsVersion: '1' }),
    artifacts: { registered: unused }, sessions: {
      revoke(tx, role, generation) {
        const keys = f.db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.role.roleId'=?
          AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`).all(role.roleId, generation);
        return revokeSessionTokens(tx, keys.map(row => String(row.id)));
      },
    } });
  const placement = placementCommands(f.db, { closeWorker: assignments['occupancy.close'], resolveTarget: () => undefined,
    canReadArtifact: () => true });
  const chat = groupHandlers({ trustedOwner: () => true, readBlindReply: () => undefined });
  const mail = mailHandlers(presets, world);
  const run = (handler: CommandHandler, method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>,
    options: { id?: string; version?: number; caller?: AuthenticatedCaller } = {}) =>
    execute(writer, { protocolMajor: 1, commandId: options.id ?? randomUUID(), method, target, params,
      ...(options.version !== undefined && { expectedVersion: options.version }) }, options.caller ?? owner, handler);
  const spawned = run(assignments['organization.spawnWorker'], 'organization.spawnWorker', editor,
    { presetRoleKey: editor.roleId, displayName: 'FDE 调研' }, { id: 'spawn' });
  if ('error' in spawned) throw Error(JSON.stringify(spawned.error));
  const worker = (spawned.result as { role: RoleAddress }).role;
  const members = [asMember(editor), asMember(ceo), asMember(worker)];
  for (const conversationId of ['group/leaders', 'group/fde']) {
    expect(run(chat['conversation.open'], 'conversation.open', world, { conversationId, members }).status).toBe('applied');
  }
  const read = (domain: string, id: string) => commit('test.read', tx => tx.readRow({ domain, id }));
  const close = (command: WireCommandEnvelope, caller: AuthenticatedCaller) =>
    Promise.resolve(execute(writer, command, caller, placement['occupancy.close']));
  const archive = (command: WireCommandEnvelope, caller: AuthenticatedCaller) =>
    Promise.resolve(execute(writer, command, caller, mail('organization.archive')));
  return { f, worker, run, read, commit, placement, chat, mail, close, archive };
}

function result(receipt: Receipt) {
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  return receipt.result;
}

it('closes a temporary Worker with nothing but its address and takes it out of every group it sat in', () => {
  const s = studioWithWorker();
  const closed = s.run(s.placement['occupancy.close'], 'occupancy.close', s.worker, {}, { id: 'close' });
  expect(result(closed)).toMatchObject({ role: s.worker, archived: true, version: 2 });
  expect(s.read('occupancy.current', s.worker.roleId)?.value.sessionId).toBeUndefined();
  for (const conversationId of ['group/leaders', 'group/fde']) {
    expect(s.read(membershipRef(conversationId).domain, conversationId)).toMatchObject({ version: 2,
      value: { kind: 'group', members: [asMember(editor), asMember(ceo)] } });
  }
  // The same command again replays the receipt; a second close of an already closed Worker is refused.
  expect(s.run(s.placement['occupancy.close'], 'occupancy.close', s.worker, {}, { id: 'close' })).toEqual(closed);
  expect(s.run(s.placement['occupancy.close'], 'occupancy.close', s.worker, {}, { id: 'again' })).toMatchObject({ status: 'failed' });
  // Ending a permanent placement still names the version it saw.
  expect(s.run(s.placement['occupancy.close'], 'occupancy.close', editor, { kind: 'placement', occupancyGeneration: 1 }))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'expectedVersion' } });
});

it('refuses mail, mentions and membership for a closed Worker with a plain reason, and posts around it', () => {
  const s = studioWithWorker();
  result(s.run(s.placement['occupancy.close'], 'occupancy.close', s.worker, {}));
  // A group written before closing took Workers out still lists it.
  s.commit('legacy group', tx => put(tx, membershipRef('group/old'), { kind: 'group', members: [asMember(editor), asMember(s.worker)] }));
  const post = (params: Record<string, unknown>) => s.run(s.chat['conversation.send'], 'conversation.send', world,
    { kind: 'post', conversationId: 'group/old', messageId: randomUUID(), body: '今天的进展', ...params });
  const posted = result(post({})) as { deliveries: { recipient: RoleAddress }[] };
  expect(posted.deliveries.map(d => d.recipient)).toEqual([editor]);
  expect(post({ mentions: [s.worker] })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.mentions' },
    hint: closedRecipientHint });
  expect(s.run(s.chat['conversation.setMembers'], 'conversation.setMembers', world,
    { conversationId: 'group/leaders', members: [asMember(editor), asMember(s.worker)] }))
    .toMatchObject({ error: { location: 'params.members' }, hint: closedRecipientHint });
  const direct = s.run(s.mail('conversation.send'), 'conversation.send', world, { ...business('a'),
    recipients: [s.worker], messageId: randomUUID(), body: '还在吗', workspace: studio });
  expect(direct).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' },
    hint: closedRecipientHint });
  // Others in the world still get their mail.
  expect(s.run(s.mail('conversation.send'), 'conversation.send', world, { ...business('a'),
    recipients: [editor], messageId: randomUUID(), body: '收到', workspace: studio }).status).toBe('received');
});

it('closes an open temporary Worker when it is archived, once, and leaves other archives as they were', async () => {
  const s = studioWithWorker();
  const archive = archiveClosesWorker(s.f.db, s.archive, s.close);
  const subject = { kind: 'role', id: s.worker.roleId };
  const command = (commandId: string, expectedVersion: number): WireCommandEnvelope =>
    ({ protocolMajor: 1, commandId, method: 'organization.archive', target: world, params: { subject }, expectedVersion });
  const version = s.read('organization.role', s.worker.roleId)!.version;

  // A stale version closes nothing.
  expect(await archive(command('stale', version + 1), owner)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(s.read('organization.worker', s.worker.roleId)?.value.archived).toBe(false);

  const archived = await archive(command('archive', version), owner);
  expect(archived).toMatchObject({ status: 'applied', result: { subject, changedFields: ['archived'] } });
  expect(s.read('owner-inbox.item', String(result(archived).itemId))?.value.body)
    .toBe('老板撤回了岗位「FDE 调研」。');
  expect(s.read('organization.worker', s.worker.roleId)?.value.archived).toBe(true);
  expect(s.read('occupancy.current', s.worker.roleId)?.value.sessionId).toBeUndefined();
  expect(s.read('conversations.membership', 'group/fde')?.value.members).toEqual([asMember(editor), asMember(ceo)]);
  expect(await archive(command('archive', version), owner)).toEqual(archived);

  // A permanent role is archived exactly as before: nothing to close.
  const ceoVersion = s.read('organization.role', ceo.roleId)!.version;
  expect(await archive({ ...command('ceo', ceoVersion), params: { subject: { kind: 'role', id: ceo.roleId } } }, owner))
    .toMatchObject({ status: 'applied' });
  expect(s.read('organization.worker', ceo.roleId)).toBeUndefined();
});

it('tells a role in plain words how to close a Worker and asks for nothing the engine can read itself', () => {
  type Tool = { name: string; description: string; inputSchema: { required?: string[]; properties: Record<string, { oneOf?: { required?: string[] }[] }> } };
  const methods = new Set(groups.flatMap(group => Object.keys(group.operations)));
  const listed = new Map((createSessionTools(groups, new Map([...methods].map(method => [method, async () => ({})]))).tools as Tool[])
    .map(tool => [tool.name, tool]));
  const close = listed.get('occupancy_close')!;
  expect(close.description).toContain('收回你派出的临时 Worker');
  expect(close.inputSchema.required).not.toContain('expectedVersion');
  expect(close.inputSchema.properties.params!.oneOf!.map(option => option.required ?? [])).toEqual([[], ['kind', 'occupancyGeneration']]);
  expect(listed.get('organization_archive')!.description).toContain('归档还没收回的临时 Worker 就是收回它');
});
