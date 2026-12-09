import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { revisionRef } from '@rawdesk/command-runtime/organization-ports';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type { InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import { organizationObject, organizationRef } from '@rawdesk/organization/relations';
import { createSessionTools } from '../../../src/mcp/server.js';
import { groups } from '../../../src/runtime/readers.js';
import { readWorldView } from '../../../src/runtime/world-views.js';
import { put } from '../../../src/execution/wake.js';
import { editor, fixture, global, host, office, owner, world } from '../../stage-2/task-4/fixture.js';

const raw = { ...world, roleId: 'raw' };

async function checkEdit(byOwner: boolean) {
  const f = fixture();
  try {
    const subject = { kind: 'role' as const, id: editor.roleId };
    const before = { prompt: '整理需求', configurations: [{ name: '日常', harness: 'codex', model: '旧模型' }] };
    const settings = { prompt: '安排访谈', configurations: [{ name: '日常', harness: 'codex', model: '新模型' }] };
    f.write(tx => {
      f.configure(tx, raw, global, 'RAW', 1);
      for (const [role, name] of [[raw, 'RAW'], [editor, 'PM']] as const) {
        const key = { kind: 'role' as const, id: role.roleId };
        const ref = organizationRef(key);
        const row = tx.readRow(ref)!;
        const organization = row.value.organization as { values: Record<string, unknown> };
        put(tx, ref, { ...row.value, organization: { ...organization, values: { ...organization.values, displayName: name },
          settingsVersion: 2, settings: before } });
        put(tx, revisionRef(key, 2), { state: organizationObject(tx, key), summary: { subject: key, version: 2,
          author: { ...world, kind: 'owner', subjectId: owner.subjectId }, itemId: 'seed-' + role.roleId, changedFields: [] } });
      }
      put(tx, { domain: 'notifications.settings', id: world.worldId }, { enabled: true, sound: true });
    });
    const asRole = (role: RoleAddress) => sessionCaller({ role, execution: host, scope: 'node', worldId: world.worldId, scopeId: 'a', sessionId: 'work',
      occupancyGeneration: 1, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 },
      tokenDigest: 'a'.repeat(64), revoked: false });
    const caller = byOwner ? owner : asRole(raw);
    const actor = byOwner ? '老板' : 'RAW';
    const chatRole = byOwner ? editor : raw;
    const conversationId = 'owner/' + chatRole.roleId;
    const envelope = (method: string, params: Record<string, unknown>, target: typeof world | RoleAddress = world) =>
      ({ protocolMajor: 1, commandId: method, method, params, target });
    const read = (method: string, params = {}, target = world, after?: number) => f.write(tx =>
      readWorldView(f.db, tx, { caller: owner, trustedOwner: true, request: envelope(method, params, target), ...(after !== undefined && { after }) }));
    expect(f.post(undefined, '请调整 PM 的提示词和模型', office, raw).status).toBe('received');
    const ask = inboxHandlers({ trustedOwner: c => c.principal === 'owner', canReadSource: () => true })['inbox.ask'];
    const question = envelope('inbox.ask', { itemId: 'question', messageId: 'ask', conversationId, body: '何时交付？',
      recipient: { ...world, subjectId: owner.subjectId, kind: 'owner' } }, chatRole);
    expect(execute(f.writer, question, asRole(chatRole), ask).status).toBe('applied');

    const { position } = read('inbox.list') as InboxSnapshot;
    if (!byOwner) {
      const peerChat = 'raw-pm';
      const itemId = 'question-for-pm';
      const peerQuestion = { ...envelope('inbox.ask', { itemId, messageId: 'ask-pm', conversationId: peerChat,
        body: '访谈什么时候开始？', recipient: { ...world, kind: 'role', subjectId: editor.roleId } }, raw), commandId: 'ask-pm' };
      expect(execute(f.writer, peerQuestion, asRole(raw), ask).status).toBe('applied');
      expect.soft(read('conversation.read', { conversationId: peerChat }, editor)).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ kind: 'ownerItem', key: expect.objectContaining({ itemId }) })]),
      });
      expect.soft(read('conversation.subscribe', {
        conversationId: peerChat, after: { commitSequence: position.watermark, atCommitEnd: true },
      }, editor)).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ kind: 'ownerItem', key: expect.objectContaining({ itemId }) })]),
      });
      expect(read('inbox.read', { itemId })).toMatchObject({ itemId, body: '访谈什么时候开始？',
        sourceRole: raw, recipient: { kind: 'role', subjectId: editor.roleId } });
    }
    const revise = organizationHandlers({
      id: 'flat', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [], nodes: [], roles: [], relations: [],
    })['organization.reviseSettings'];
    const edit = { ...envelope('organization.reviseSettings', { subject, settings }), expectedVersion: 2 };
    const tools = createSessionTools(groups, new Map([[edit.method,
      async (command, role) => execute(f.writer, command, role, revise)]]));
    const receipt = byOwner ? execute(f.writer, edit, owner, revise) : await tools.call(edit, asRole(raw).session) as Receipt;
    if (!byOwner) {
      for (const field of ['limit', 'grant', 'rules']) {
        const invalid = { ...edit, commandId: 'forbidden-' + field, expectedVersion: 3,
          params: { subject, settings: { ...settings, [field]: {} } } };
        await expect(tools.call(invalid, asRole(raw).session)).rejects.toMatchObject({
          error: { code: 'INVALID_ARGUMENT', location: '/params/settings/' + field },
        });
      }
    }
    expect(receipt.status).toBe('applied');
    if (!('result' in receipt)) throw Error('Missing revision receipt');
    const { itemId } = receipt.result;
    const after = { afterSequence: position.watermark };

    expect(read('inbox.list')).toMatchObject({ items: [{ itemId: 'question' }] });
    expect(read('inbox.subscribe', after, world, position.watermark)).toMatchObject({ items: [] });
    expect.soft(read('conversation.read', { conversationId }, chatRole)).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ kind: 'ownerItem', key: expect.objectContaining({ itemId: 'question' }) })]),
    });
    expect.soft(() => read('inbox.read', { itemId })).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    expect.soft(f.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: String(itemId) })?.value.status)).toBe('resolved');
    expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='notifications.intent' AND json_extract(value_json,'$.itemId')=?")
      .all(String(itemId))).toEqual([]);

    const notices = (read('system.messages') as SystemMessagePage).messages;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ itemId, kind: 'organization.changed', category: 'notification' });
    expect.soft(notices[0]!.body).toBe(actor + '更新了岗位「PM」的提示词、模型配置。');
    expect(read('system.subscribe', after, world, position.watermark)).toMatchObject({ messages: notices });

    expect(read('revisions.list', { subject })).toMatchObject({ revisions: [
      { itemId, version: 3, previousVersion: 2, author: { kind: caller.principal, subjectId: caller.subjectId },
        changedFields: expect.arrayContaining(['settings.prompt', 'settings.configurations']) },
      { version: 2 },
    ] });
    expect(read('revisions.read', { subject, version: 2 })).toMatchObject({ state: { settings: before } });
    const restore = { ...edit, commandId: 'restore', expectedVersion: 3, params: { subject, restoreVersion: 2 } };
    expect(execute(f.writer, restore, caller, revise)).toMatchObject({ status: 'applied', result: { version: 4, restoredFrom: 2 } });
    expect(read('revisions.read', { subject, version: 4 })).toMatchObject({ state: { settings: before } });
  } finally { f.db.close(); }
}

it('#19 keeps RAW and owner edits to the PM prompt and model in notifications and restorable revisions', async () => {
  await checkEdit(false);
  await checkEdit(true);
});
