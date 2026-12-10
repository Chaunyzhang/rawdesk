import { expect, it } from 'vitest';
import type { ConversationEntry } from '@rawdesk/contracts/base';
import { readGroupDeliveryStatus, readGroupMailbox } from '../../src/group-read.js';
import { canReadMailSource, readMailOriginal } from '../../src/source-visibility.js';
import { business, ceo, census, completion, editor, fixture, host, offerer, sender, studio, world } from '../stage-3/task-3g-15/fixture.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [{ readRoleActivity }] = await Promise.all(['packages/search-views/src/role-activity.ts'].map(load));

const viewer = (kind: 'owner' | 'role', subjectId: string) => ({ author: { ...world, kind, subjectId }, trustedOwner: kind === 'owner' });
const owner = viewer('owner', 'owner'), recipient = viewer('role', editor.roleId), colleague = viewer('role', ceo.roleId);
// A role of another world on the same device.
const stranger = { author: { ...world, worldId: 'elsewhere', kind: 'role' as const, subjectId: editor.roleId }, trustedOwner: false };
// The letter fields a chat entry shows besides its text.
const shown = (item?: ConversationEntry) => item?.kind === 'message'
  ? { groupId: item.value.groupId, mentions: item.value.mentions, relationId: item.value.relationId, workspace: item.value.workspace } : undefined;

it('answers the normal reads of a deleted letter from memory and the original round: text, permissions, round, accounts and other outbox', () => {
  const f = fixture();
  const complete = completion(f.db, f.writer);
  const body = '交付：三份样稿。\n请周五前回复，附 "引号" 与 \\ 反斜杠。';
  const sent = sender(f.writer)('read-me', [editor], body);
  const opened = f.open(editor, business('a'), studio);
  f.accept(opened.frame);
  f.finish(opened.frame);
  // An open offer in the editor's group and relation: no round takes it, so it goes in the same deletion.
  f.write((tx: unknown) => f.configure(tx, editor, business('a'), '编辑', 2, [{ relationId: 'a', kind: 'collaborates',
    from: { kind: 'role', id: editor.roleId }, to: { kind: 'node', id: 'a' }, responsibility: '写稿' }]));
  expect(offerer(f, f.writer)('open-offer', { groupId: 'a', relationId: 'a' }).status).toBe('applied');
  const { record_id: recordId } = f.db.prepare('SELECT record_id FROM memory_message_map WHERE message_id=?').get('read-me') as { record_id: string };
  const entry = (page: { entries: ConversationEntry[] }, messageId = 'read-me') =>
    page.entries.find(item => item.kind === 'message' && item.value.messageId === messageId);
  const rows = (sql: string) => f.db.prepare(sql).all();
  const reads = () => ({
    original: readMailOriginal(f.db, owner, recordId),
    recipient: readMailOriginal(f.db, recipient, recordId)?.body,
    permissions: [owner, recipient, colleague, stranger].map(reader => [readMailOriginal(f.db, reader, recordId)?.body,
      canReadMailSource(f.db, reader, { holder: host, sourceId: 'read-me' })]),
    chat: entry(readGroupMailbox(f.db, owner, { role: editor, conversationId: 'desk/editor' })),
    offer: entry(readGroupMailbox(f.db, owner, { role: ceo, conversationId: 'offers' }), 'open-offer'),
    recipientChat: entry(readGroupMailbox(f.db, recipient, { role: editor, conversationId: 'desk/editor' }))?.value.body,
    colleagueChat: entry(readGroupMailbox(f.db, colleague, { role: ceo, conversationId: 'desk/editor' }))?.value.body,
    status: readGroupDeliveryStatus(f.db, owner, editor, { commandId: 'send/read-me' }),
    activity: readRoleActivity(f.db, owner, { scope: { world, roleId: editor.roleId }, snapshotId: 'g15', connectionGeneration: 1 }).events,
    round: rows("SELECT id, version, value_json FROM current_rows WHERE domain IN ('execution.openInput','occupancy.attempt','execution.mailIntent') ORDER BY domain, id"),
    accounts: rows("SELECT domain, id, version, value_json FROM current_rows WHERE domain LIKE 'budget.%' ORDER BY domain, id"),
    outbox: rows('SELECT action_id, kind, payload_json, commit_sequence FROM outbox ORDER BY action_id'),
  });
  const before = reads();
  expect(before.original).toMatchObject({ body });
  expect(before.status.messages).toMatchObject([{ message: { messageId: 'read-me' }, state: 'consumed', round: opened.round }]);
  expect(before.accounts.length).toBeGreaterThan(0);
  expect(before.outbox.length).toBeGreaterThan(0);

  expect(before.offer).toMatchObject({ mailState: 'inFlight' });
  const done = complete().find(item => item.messageId === 'read-me');
  expect(census(f.db, 'read-me')).toMatchObject({ message: 0, deliveries: 0, roundDeliveries: 0, inputs: 0, completions: 1 });
  expect(census(f.db, 'open-offer')).toMatchObject({ message: 0, deliveries: 0, completions: 1 });
  const after = reads();
  // Verbatim original and its permissions come from memory.
  expect(after.original).toEqual(before.original);
  expect(after.original!.body).toBe(body);
  expect(after.recipient).toBe(body);
  // Every reader keeps exactly the access it had: the world's roles read it, another world does not.
  expect(before.permissions.map(([text]) => text)).toEqual([body, body, body, undefined]);
  expect(after.permissions).toEqual(before.permissions);
  // The chat shows the same letter, now processed, with no per-role receipts left.
  expect(after.chat).toMatchObject({ mailState: 'processed', value: { messageId: 'read-me', body, sender: before.chat!.value.sender,
    recipients: [editor], conversationId: 'desk/editor' } });
  expect(after.chat!.deliveries ?? []).toEqual([]);
  // The same entry keeps its mentions, group, relation and folder; the open offer carries all four.
  expect(shown(before.chat)).toEqual({ mentions: [editor], workspace: studio });
  expect(shown(after.chat)).toEqual(shown(before.chat));
  expect(shown(before.offer)).toEqual({ groupId: 'a', mentions: [], relationId: 'a', workspace: studio });
  expect(after.offer).toMatchObject({ mailState: 'processed', value: { messageId: 'open-offer', body: before.offer!.value.body } });
  expect(shown(after.offer)).toEqual(shown(before.offer));
  expect(after.recipientChat).toBe(body);
  expect(after.colleagueChat).toBe(before.colleagueChat);
  // The delivery query answers from the completion position; the original round, the accounts and the other outbox stay.
  expect(after.status).toMatchObject({ messages: [], processed: [{ messageId: 'read-me', conversationId: 'desk/editor', completedPosition: done!.position }] });
  expect(after.activity).toEqual(before.activity);
  expect(after.round).toEqual(before.round);
  expect(after.accounts).toEqual(before.accounts);
  expect(after.outbox).toEqual(before.outbox);
  expect(sender(f.writer)('read-me', [editor], body)).toEqual(sent);
});
