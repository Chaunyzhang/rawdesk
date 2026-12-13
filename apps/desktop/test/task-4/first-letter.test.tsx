import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, expectTypeOf, it, vi } from 'vitest';
import type {
  CommandError, CreatedOrganization, Receipt, RoleAddress, SentMessage, WorldAddress,
} from '@rawdesk/contracts/base';
import type { Draft, MailApi, MailSnapshot, MailUpdate, MailView, Outcome, WorldChange, WorldOutcome } from '../../src/preload/mail.js';

const exposed = vi.hoisted(() => ({ name: '', api: undefined as unknown }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => Object.assign(exposed, { name, api }) },
  ipcRenderer: { invoke: async () => undefined, on: () => undefined, removeListener: () => undefined },
}));

const { createMailApi, exposeMailApi, mailChannels, mailGlobal, worldChange } = await import('../../src/preload/mail.js');
const {
  followRequest, readOrganizationRequest, readRequest, selectInstance, sendRequest, watchWorldRequest,
} = await import('../../src/main/shell.js');
const {
  ChatBody, applySnapshot, applyUpdate, draftFor, editDraft, emptyChat, settleDraft, startPass, takePage,
} = await import('../../src/renderer/ChatBody.js');

const company = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const ceo: RoleAddress = { ...company, roleId: 'ceo' };
const roles = [{ address: ceo, displayName: 'CEO' }];
const workspace = { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: '.' };
const organization: CreatedOrganization = { world: company, roles, version: 1, workspace };

it('renders the original role, message id and 已收件 from one fixed receipt', () => {
  const receipt: Receipt<SentMessage> = {
    commandId: 'command-1', status: 'received', commitSequence: 7,
    result: {
      messageId: 'letter-1',
      deliveries: [{ messageId: 'letter-1', recipient: ceo, memberVersion: 1, commitSequence: 7, status: 'pending' }],
    },
  };
  const html = renderToStaticMarkup(
    <ChatBody
      role={roles[0]!} roles={roles} chat={emptyChat} draft="" sending={false} lastReceipt={receipt} streamEnded={false} locale="zh"
      onDraft={() => {}} onSend={() => {}} onReload={() => {}}
    />,
  );
  expect(html).toContain('<h2>CEO</h2>');
  expect(html).toContain('已收件 · 消息号 letter-1');
  expect(html).toContain('CEO：待送达');
});

it('keeps the draft beside a write conflict', () => {
  const failed: Receipt<SentMessage> = {
    commandId: 'command-2', status: 'failed',
    error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location: 'conversations', correlationId: 'c-1' },
  };
  const html = renderToStaticMarkup(
    <ChatBody
      role={roles[0]!} roles={roles} chat={emptyChat} draft="请读 issue #12" sending={false} lastReceipt={failed}
      streamEnded={false} locale="zh" onDraft={() => {}} onSend={() => {}} onReload={() => {}}
    />,
  );
  expect(html).toContain('提交冲突');
  expect(html).toContain('>请读 issue #12</textarea>');
});

it('sends to the original role with the company workspace reference', () => {
  const draft: Draft = { commandId: 'command-1', messageId: 'letter-1', body: '请读 issue #12', recipient: ceo };
  expect(sendRequest(organization, draft)).toEqual({
    protocolMajor: 1, commandId: 'command-1', method: 'conversation.send', target: company,
    params: {
      conversationId: 'owner/ceo', messageId: 'letter-1', body: '请读 issue #12', recipients: [ceo], mentions: [ceo], workspace,
    },
  });
  // The mailbox view covers the role's whole mailbox. The owner view adds the role's replies to the owner.
  expect(readRequest(ceo, 'mailbox').params).toEqual({});
  expect(followRequest(ceo, 'mailbox', 7).params).toEqual({ after: { commitSequence: 7, atCommitEnd: true } });
  expect(readRequest(ceo, 'owner', 'cursor-2').params).toEqual({ conversationId: 'owner/ceo', includeRoundActivity: true, cursor: 'cursor-2' });
  expect(followRequest(ceo, 'owner', 7).params).toEqual({ conversationId: 'owner/ceo', includeRoundActivity: true, after: { commitSequence: 7, atCommitEnd: true } });
});

it('restores the roster from organization.read on the handshake instance', () => {
  const instance = { deviceId: 'mac-1', instanceId: 'prod' };
  expect(readOrganizationRequest(instance)).toMatchObject({
    protocolMajor: 1, method: 'organization.read', target: instance, params: {},
  });
});

it('shows a role reply addressed only to the owner', () => {
  const reply = {
    messageId: 'reply-1', conversationId: 'owner/ceo', body: '收到，我先读 issue。', commandId: 'command-9',
    commitSequence: 9, memberVersion: 1, recipients: [], workspace,
    sender: { kind: 'role' as const, subjectId: 'ceo', worldId: 'company-1', deviceId: 'mac-1', instanceId: 'prod' },
    scope: 'world' as const, worldId: 'company-1',
  };
  const html = renderToStaticMarkup(
    <ChatBody
      role={roles[0]!} roles={roles} chat={{ ...emptyChat, messages: [reply] }} draft="" sending={false}
      streamEnded={false} locale="zh" onDraft={() => {}} onSend={() => {}} onReload={() => {}}
    />,
  );
  expect(html).toContain('<strong>CEO</strong>');
  expect(html).toContain('收到，我先读 issue。');
  expect(html).toContain('消息号 reply-1<span> · 只回复老板</span>');
});

it('keeps a failed draft with its ids and clears only the draft that was committed', () => {
  const sent = draftFor('请读 issue #12');
  expect(editDraft(sent, '请读 issue #12')).toBe(sent);
  expect(editDraft(sent, '请读 issue #13').commandId).not.toBe(sent.commandId);

  const conflict: Receipt<SentMessage> = {
    commandId: sent.commandId, status: 'failed',
    error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location: 'conversations', correlationId: 'c-1' },
  };
  expect(settleDraft(sent, sent, conflict)).toBe(sent);

  const received: Receipt<SentMessage> = {
    commandId: sent.commandId, status: 'received', commitSequence: 7, result: { messageId: sent.messageId, deliveries: [] },
  };
  expect(settleDraft(sent, sent, received).body).toBe('');
  const typedMeanwhile = draftFor('下一条');
  expect(settleDraft(typedMeanwhile, sent, received)).toBe(typedMeanwhile);
});

it('merges snapshots without regressing deliveries or taking an older connection generation', () => {
  const delivery = (status: 'pending' | 'received', commitSequence: number) =>
    ({ messageId: 'letter-1', recipient: ceo, memberVersion: 1, commitSequence, status });
  const position = (watermark: number, connectionGeneration: number) => ({
    complete: true, connectionGeneration, filter: {}, snapshotId: `s-${watermark}`, target: ceo, watermark,
  });
  const page = (watermark: number, connectionGeneration: number, deliveries = [delivery('pending', 7)]) =>
    ({ messages: [], deliveries, position: position(watermark, connectionGeneration) });

  const followed = applyUpdate(applySnapshot(emptyChat, page(7, 2)), {
    commitSequence: 9, messages: [], deliveries: [delivery('received', 9)],
  });
  expect(followed.watermark).toBe(9);
  const replayed = applySnapshot(followed, page(8, 2));
  expect(replayed.deliveries).toEqual([delivery('received', 9)]);
  expect(applySnapshot(followed, page(12, 1))).toBe(followed);

  const pass = takePage(takePage(startPass(emptyChat), page(12, 2))!, page(10, 2))!;
  expect(pass.after).toBe(10);
  expect(takePage(pass, page(14, 1))).toBeUndefined();
});

it('selects an explicitly named instance only', () => {
  expect(selectInstance(['RawDesk', '--instance=dev_1'], '/Users/a')).toEqual({
    instanceId: 'dev_1',
    instanceRoot: '/Users/a/Library/Application Support/RawDesk/instances/dev_1',
    userData: '/Users/a/Library/Application Support/RawDesk/instances/dev_1/desktop',
  });
  expect(selectInstance(['RawDesk', '--instance', 'prod'], '/Users/a').instanceId).toBe('prod');
  expect(() => selectInstance(['RawDesk', '--instance', '--inspect'], '/Users/a')).toThrow();
  expect(() => selectInstance(['RawDesk'], '/Users/a')).toThrow();
});

it('exposes only the fixed mail channels with the declared types', async () => {
  const calls: unknown[][] = [];
  const api = createMailApi({
    invoke: async (...args: unknown[]) => { calls.push(args); },
    on: () => undefined as never,
    removeListener: () => undefined as never,
  });
  const draft: Draft = { commandId: 'command-1', messageId: 'letter-1', body: 'hi', recipient: ceo };
  await api.send(draft);
  await api.read(ceo, 'owner', 'cursor-2');
  expect(calls).toEqual([[mailChannels.send, draft], [mailChannels.read, ceo, 'owner', 'cursor-2']]);

  exposeMailApi();
  expect(exposed.name).toBe(mailGlobal);
  expect(Object.keys(exposed.api as object).sort()).toEqual(['chooseWorkspace', 'current', 'follow', 'read', 'send', 'watchWorld']);

  expectTypeOf<Window['rawdeskMail']>().toEqualTypeOf<MailApi>();
  expectTypeOf<MailApi['current']>().returns.resolves.toEqualTypeOf<WorldOutcome>();
  expectTypeOf<MailApi['send']>().parameters.toEqualTypeOf<[Draft]>();
  expectTypeOf<MailApi['send']>().returns.resolves.toEqualTypeOf<Receipt<SentMessage>>();
  expectTypeOf<MailApi['read']>().returns.resolves.toEqualTypeOf<Outcome<MailSnapshot>>();
  expectTypeOf<MailApi['follow']>().parameters.toEqualTypeOf<[
    RoleAddress, MailView, number, (update: MailUpdate) => void, (error?: CommandError) => void,
  ]>();
  expectTypeOf<MailApi['watchWorld']>().parameters.toEqualTypeOf<[
    WorldAddress, number, (change: WorldChange) => void, (error?: CommandError) => void,
  ]>();
});

it('follows the whole world with activity.subscribe after the read watermark and tells the page how much changed', async () => {
  const calls: unknown[][] = [];
  const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const api = createMailApi({
    invoke: async (...args: unknown[]) => { calls.push(args); },
    on: ((channel: string, listener: (event: unknown, ...args: unknown[]) => void) => { listeners.set(channel, listener); }) as never,
    removeListener: ((channel: string) => { listeners.delete(channel); }) as never,
  });
  const world: WorldAddress = company;
  const changes: WorldChange[] = [];
  const stop = api.watchWorld(world, 41, change => changes.push(change), () => undefined);
  const [channel, id, target, after] = calls[0] as [string, string, unknown, number];
  expect([channel, target, after]).toEqual([mailChannels.watchWorld, world, 41]);
  listeners.get(mailChannels.update)?.({}, 'someone-else', { events: 9, commitSequence: 99 });
  listeners.get(mailChannels.update)?.({}, id, worldChange({ events: [{} as never, {} as never], from: { commitSequence: 41, atCommitEnd: true }, through: { commitSequence: 43, atCommitEnd: true }, caughtUp: true }));
  expect(changes).toEqual([{ events: 2, commitSequence: 43 }]);
  stop();
  expect(calls[1]).toEqual([mailChannels.unfollow, id]);
  expect(watchWorldRequest(world, 41)).toMatchObject({ method: 'activity.subscribe', target: world, params: { after: { commitSequence: 41, atCommitEnd: true } } });
});

it('lets the renderer consume only public state', () => {
  const allowed = new Set(['react', '@rawdesk/contracts/base', '../preload/mail.js', './errors.js', './names.js', './ChatBody.js']);
  for (const file of ['Roster.tsx', 'ChatBody.tsx', 'errors.ts']) {
    const source = readFileSync(join(import.meta.dirname, '../../src/renderer', file), 'utf8');
    for (const [, statement = '', from = ''] of source.matchAll(/^import (.*?) from '([^']+)';$/gms)) {
      expect(allowed, `${file} imports ${from}`).toContain(from);
      if (from.startsWith('@rawdesk/') || from.startsWith('../preload/')) expect(statement).toMatch(/^type /);
    }
  }
});
