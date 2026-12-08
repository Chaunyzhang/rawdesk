import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type {
  CommandEnvelope, CreatedOrganization, Message, MessageAuthor, RecipientReceipt, RoleAddress, SentMessage,
} from '@rawdesk/contracts/base';
import type { OriginalSource } from '@rawdesk/contracts/approval';
import type { Correction } from '@rawdesk/contracts/intervention';

vi.mock('electron', () => ({ contextBridge: {}, ipcRenderer: { invoke: async () => undefined } }));

const { sendRequest } = await import('../../src/main/shell.js');
const { ChatBody, correctDraft, draftFor, editDraft, emptyChat, outgoing, settleDraft } = await import('../../src/renderer/ChatBody.js');

// The backend's own mailbox and correction rules, unchanged. Loaded by path so the desktop build does not depend on them.
const domain = (file: string) => fileURLToPath(new URL(`../../../../packages/domains/conversations/src/${file}`, import.meta.url));
const { sendMessage } = await import(domain('mailbox.ts')) as {
  sendMessage(command: CommandEnvelope<'conversation.send'>, context: {
    sender: MessageAuthor; workspace: CreatedOrganization['workspace']; hasRole(role: RoleAddress): boolean;
    commitSequence: number; membership?: { version: number; value: { members: MessageAuthor[] } };
  }): { message: Message; result: SentMessage; wakeRecipients: RoleAddress[] };
};
const { correct } = await import(domain('delivery.ts')) as {
  correct(
    tx: { readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined },
    mail: Message, delivery: RecipientReceipt, originalAction: OriginalSource,
  ): { result: Correction };
};

const company = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const at = (roleId: string): RoleAddress => ({ ...company, roleId });
const ceo = at('ceo');
const roles = [{ address: ceo, displayName: 'CEO' }, { address: at('leader'), displayName: '业务负责人' }];
const workspace = { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: '.' };
const organization: CreatedOrganization = { world: company, roles, version: 1, workspace };

const owner: MessageAuthor = { ...company, kind: 'owner', subjectId: 'owner' };
const member = (roleId: string): MessageAuthor => ({ ...company, kind: 'role', subjectId: roleId });

// After the CEO dispatched work, the owner's conversation with the CEO has four members.
const fourMembers = { version: 3, value: { members: [owner, member('ceo'), member('leader'), member('worker-a')] } };
const mailbox = (request: CommandEnvelope<'conversation.send'>) => sendMessage(request, {
  sender: owner, workspace, hasRole: () => true, commitSequence: 40, membership: fourMembers,
});

// The CEO action the owner corrects, as the approval card carries it.
const round = { role: ceo, occupancyGeneration: 2, sessionId: 'session-1', roundId: 'round-7', attemptId: 'attempt-1' };
const action: OriginalSource = {
  scope: 'world', worldId: company.worldId,
  sourceId: '["attempt-1","action","toolu_1","toolu_1"]', originalRef: 'toolu_1', commandId: 'command-0', causeId: 'cause-0',
  holder: { deviceId: 'mac-1', instanceId: 'prod' }, round, settingsVersion: 'settings-4',
};

it('names the chat role as recipient and mention, so it wakes in a conversation with more than two members', () => {
  const draft = editDraft(draftFor(''), '把 #42 的测试补上再合并');
  const request = sendRequest(organization, outgoing(draft, ceo));
  expect(request.params).toEqual({
    conversationId: 'owner/ceo', messageId: draft.messageId, body: '把 #42 的测试补上再合并',
    recipients: [ceo], mentions: [ceo], workspace,
  });
  expect(request.commandId).toBe(draft.commandId);

  // The mailbox rule wakes every written recipient (engine i18); the mention is kept for group conversations.
  expect(mailbox(request).wakeRecipients).toEqual([ceo]);
  const { mentions: _, ...unnamed } = request.params;
  expect(mailbox({ ...request, params: unnamed }).wakeRecipients).toEqual([ceo]);
});

it('sends a correction with causeKind correction and the action source id, which the backend accepts as one', () => {
  const draft = editDraft(correctDraft(draftFor(''), action.sourceId), '不要直接合并，先让 Leader 复核');
  const request = sendRequest(organization, outgoing(draft, ceo));
  expect(request.params).toEqual({
    conversationId: 'owner/ceo', messageId: draft.messageId, body: '不要直接合并，先让 Leader 复核',
    recipients: [ceo], mentions: [ceo], workspace, causeKind: 'correction', causeId: action.sourceId,
  });

  const { message, result, wakeRecipients } = mailbox(request);
  expect(wakeRecipients).toEqual([ceo]);
  // The writer's correction check: the action's role, its source id and its stored round source all match.
  const stored = { domain: 'memory.roundSource', id: action.sourceId };
  const tx = { readRow: (ref: { domain: string; id: string }) =>
    ref.domain === stored.domain && ref.id === stored.id ? { version: 1, value: { ...action } } : undefined };
  expect(correct(tx, message, result.deliveries[0]!, action).result).toEqual({
    commandId: draft.commandId, originalAction: action,
    message: { messageId: draft.messageId, conversationId: 'owner/ceo', role: ceo },
  });
});

it('keeps one command per text and target, and drops the target once the correction commits', () => {
  const plain = draftFor('先停一下');
  const correcting = correctDraft(plain, action.sourceId);
  // Same text, new target: a new command, so a resend never repeats the plain letter with a cause.
  expect(correcting).toMatchObject({ body: '先停一下', correctionOf: action.sourceId });
  expect(correcting.commandId).not.toBe(plain.commandId);
  expect(correctDraft(correcting, action.sourceId)).toBe(correcting);
  expect(editDraft(correcting, '先停一下，等我看完').correctionOf).toBe(action.sourceId);
  // Cancelling goes back to a plain letter.
  expect(correctDraft(correcting, undefined).correctionOf).toBeUndefined();

  const committed = settleDraft(correcting, correcting, {
    commandId: correcting.commandId, status: 'applied', commitSequence: 41, result: { messageId: correcting.messageId, deliveries: [] },
  });
  expect(committed.body).toBe('');
  expect(committed.correctionOf).toBeUndefined();
});

type Button = { label: string; click: () => void };
function buttons(node: ReactNode): Button[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (props: unknown) => ReactNode)(node.props));
  const inner = buttons(node.props.children);
  return node.type === 'button' ? [{ label: renderToStaticMarkup(<>{node.props.children}</>), click: node.props.onClick! }, ...inner] : inner;
}

// 纠正 now starts from each round item (task-s1viewdesk); the chat box shows the action it corrects.
it('shows the action a correction names above the chat box, and cancelling drops it', () => {
  let cancelled = 0;
  const box = (
    <ChatBody
      role={roles[0]!} roles={roles} chat={emptyChat} draft="" sending={false} streamEnded={false} locale="zh"
      correcting={action} onCancelCorrecting={() => { cancelled += 1; }}
      onDraft={() => {}} onSend={() => {}} onReload={() => {}}
    />
  );
  expect(renderToStaticMarkup(box)).toContain('纠正动作 toolu_1 · 原轮 round-7');
  buttons(box).find(b => b.label === '取消纠正')!.click();
  expect(cancelled).toBe(1);
});
