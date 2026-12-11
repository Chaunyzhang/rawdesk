import { afterAll, expect, it } from 'vitest';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import type { ConversationList } from '@rawdesk/contracts/collaboration';
import { operations } from '@rawdesk/contracts/collaboration/operations';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';
import { readBlindReply } from '@rawdesk/sqlite-store/group-read';
import { drainDbPools, worldProof } from './world-fixture.js';

afterAll(() => { drainDbPools(); });

it('reads the current group and message times with the caller’s blind visibility', async () => {
  const f = worldProof();
  const leader = f.caller('leader');
  const ceo = f.caller('raw');
  const pm = f.caller('pm');
  const worker = f.caller('worker');
  expect(f.write(f.request('organization.create', { kind: 'role', id: 'observer', displayName: '旁听岗位',
    executionScope: { scope: 'world', worldId: f.world.worldId } }, 0)).status).toBe('applied');
  const observer = f.caller('observer');
  const members = ['leader', 'raw', 'pm', 'worker'].map(f.author);
  let now = 100;
  const handlers = groupHandlers({ now: () => now, trustedOwner: caller => caller.principal === 'owner',
    readBlindReply: (...args) => readBlindReply(f.database, ...args) });
  const open = (conversationId: string, collector?: typeof members[number]) => f.write(f.request('conversation.open',
    { conversationId, members, ...(collector && { collector }) }), leader, handlers['conversation.open']);
  expect(open('ordinary')).toMatchObject({ status: 'applied' });
  now = 110;
  expect(open('blind', f.author('raw'))).toMatchObject({ status: 'applied' });
  now = 150;
  expect(f.write(f.request('conversation.send', { kind: 'post', conversationId: 'blind', messageId: 'public',
    body: '公开题目' }), leader, handlers['conversation.send'])).toMatchObject({ status: 'received' });
  now = 200;
  expect(f.write(f.request('conversation.send', { kind: 'blindReply', conversationId: 'blind', replyId: 'private',
    body: '私下答复' }), leader, handlers['conversation.send'])).toMatchObject({ status: 'received' });

  const list = f.request('conversation.list', {});
  const ownerPage = await f.query(list) as ConversationList;
  expect(getValidator(operations['conversation.list'].result)(ownerPage)).toBe(true);
  expect(ownerPage.items).toEqual([
    { conversationId: 'blind', kind: 'blind', memberVersion: 1, members, collector: f.author('raw'), createdAtMs: 110, lastMessageAtMs: 200 },
    { conversationId: 'ordinary', kind: 'group', memberVersion: 1, members, createdAtMs: 100, lastMessageAtMs: null },
  ]);
  expect((await f.tools.call(list, pm.session) as ConversationList).items.map(item => item.lastMessageAtMs)).toEqual([150, null]);
  expect((await f.tools.call(list, observer.session) as ConversationList).items.map(item => item.conversationId)).toEqual(['ordinary']);
  const read = f.request('conversation.members', { conversationId: 'blind' });
  await expect(f.tools.call(read, observer.session)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
  await expect(f.tools.call({ ...list, target: { ...f.world, worldId: 'other' } }, leader.session))
    .rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  const untrustedOwner = { ...f.owner, source: { ...f.owner.source, deviceId: 'other-device' } };
  for (const request of [list, read]) {
    await expect(f.query(request, untrustedOwner)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  }

  now = 250;
  expect(f.write(f.request('conversation.send', { kind: 'reveal', conversationId: 'blind', replyId: 'private',
    memberVersion: 1, messageId: 'published', recipients: [pm.session.role] }), ceo, handlers['conversation.send']))
    .toMatchObject({ status: 'applied' });
  expect((await f.tools.call(list, pm.session) as ConversationList).items[0]).toMatchObject({ lastMessageAtMs: 250 });
  expect((await f.tools.call(list, worker.session) as ConversationList).items[0]).toMatchObject({ lastMessageAtMs: 150 });

  const next = [f.author('leader'), f.author('raw')];
  expect(f.write(f.request('conversation.setMembers', { conversationId: 'blind', members: next }, 1), f.owner,
    handlers['conversation.setMembers'])).toMatchObject({ status: 'applied', result: { memberVersion: 2 } });
  const current = await f.query(read);
  expect(getValidator(operations['conversation.members'].result)(current)).toBe(true);
  expect(current).toEqual({ conversationId: 'blind', kind: 'blind', collector: f.author('raw'), members: next, memberVersion: 2 });
  expect(f.write(f.request('conversation.setMembers', { conversationId: 'blind', members }, 1), f.owner,
    handlers['conversation.setMembers'])).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  await expect(f.tools.call(read, pm.session)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect((await f.query(list) as ConversationList).items[0]).toMatchObject({ createdAtMs: 110, memberVersion: 2, lastMessageAtMs: 250 });
});

it('paginates visible groups by ID and reports unknown times for old records', async () => {
  const f = worldProof();
  const pm = f.caller('pm');
  const ids = Array.from({ length: 51 }, (_, n) => 'group-' + String(n).padStart(2, '0'));
  const rows = ids.map(id => ({ ref: { domain: 'conversations.membership', id }, expectedVersion: 0, next: {
    version: 1, value: { kind: 'group', members: [f.author('leader')] } as Record<string, unknown>,
  } }));
  rows.push({ ref: { domain: 'conversations.membership', id: 'group-00-blind' }, expectedVersion: 0, next: {
    version: 1, value: { kind: 'blind', members: [f.author('leader')], collector: f.author('leader') },
  } }, { ref: { domain: 'conversations.membership', id: 'implicit' }, expectedVersion: 0,
    next: { version: 1, value: { members: [f.author('leader')] } } });
  f.apply({ rows });
  const beforeTimes = { kind: 'blindReply', conversationId: 'group-00-blind', replyId: 'old', body: '旧答复' } as const;
  const oldCommand = f.request('conversation.send', beforeTimes);
  expect(f.write(oldCommand, f.owner, {
    decide: tx => fileBlindReply(tx, beforeTimes, f.author('leader'), oldCommand.commandId),
  })).toMatchObject({ status: 'received' });

  const first = await f.tools.call(f.request('conversation.list', {}), pm.session) as ConversationList;
  expect(first.items.map(group => group.conversationId)).toEqual(ids.slice(0, 50));
  expect(first.position).toMatchObject({ complete: false, nextCursor: expect.any(String) });
  const last = await f.tools.call(f.request('conversation.list', { cursor: first.position.nextCursor }), pm.session) as ConversationList;
  expect(last.items).toEqual([{ conversationId: ids[50], kind: 'group', members: [f.author('leader')], memberVersion: 1, lastMessageAtMs: null }]);
  expect(last.position.complete).toBe(true);
  expect(last.position).not.toHaveProperty('nextCursor');
  await expect(f.query(f.request('conversation.list', { cursor: '!invalid' }))).rejects.toMatchObject({
    error: { code: 'INVALID_ARGUMENT', location: 'params.cursor' },
  });
  const owner = await f.query(f.request('conversation.list', {})) as ConversationList;
  expect(owner.items.find(group => group.conversationId === 'group-00-blind')).toEqual({
    conversationId: 'group-00-blind', kind: 'blind', memberVersion: 1,
    members: [f.author('leader')], collector: f.author('leader'), lastMessageAtMs: expect.any(Number),
  });
});
