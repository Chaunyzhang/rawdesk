import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { ApprovalCard, RuleSet } from '@rawdesk/contracts/approval';
import type { InboxItem, OwnerChallenge } from '@rawdesk/contracts/owner';
import type { OwnerClient } from '../../src/main/owner-control.js';
import type { OwnerChange } from '../../src/preload/owner.js';
import type { Decision } from '../../src/renderer/approval/DecisionCard.js';

vi.mock('electron', () => ({ contextBridge: {}, ipcRenderer: { invoke: async () => undefined } }));

const { createOwnerApi } = await import('../../src/preload/owner.js');
const { createOwnerControl, ownerOperationsBuiltIn, previewChange } = await import('../../src/main/owner-control.js');
const { ChatItemsBody, OwnerItemsBody, itemsInChat } = await import('../../src/renderer/OwnerItems.js');
const {
  DecisionCard, DecisionCardBody, approvalCardFor, decisionChange, decisionLines,
} = await import('../../src/renderer/approval/DecisionCard.js');
const { RuleListBody, reviewRules, ruleFromForm, rulesChange, rulesLines } = await import('../../src/renderer/approval/RuleList.js');
const { decisionOperations, rulesTargetId } = await import('../../src/renderer/approval/operations.js');

const company: WorldAddress = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const ceo: RoleAddress = { ...company, roleId: 'ceo' };
const leader: RoleAddress = { ...company, roleId: 'leader' };
const roles = [{ address: ceo, displayName: 'CEO' }, { address: leader, displayName: '业务负责人' }];
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const testedAtMs = Date.UTC(2026, 11, 1, 9);
const expiresAtMs = Date.UTC(2026, 11, 2, 5);

const round = { attemptId: 'attempt-1', occupancyGeneration: 2, role: leader, roundId: 'round-7', sessionId: 'session-1' };

// A pending merge raised in the leader's chat, as approvals.read projects it at row version 3.
const pending: ApprovalCard = {
  approval: { approvalId: 'approval-1', actionId: 'action-1', itemId: 'item-9', state: 'pending' },
  version: 3,
  action: {
    binding: {
      actionId: 'action-1',
      originalAction: {
        causeId: 'cause-1', commandId: 'command-1', holder: { deviceId: 'mac-1', instanceId: 'prod' }, originalRef: 'original-1', round,
        settingsVersion: 'settings-4', sourceId: 'source-1', scope: 'world', worldId: company.worldId,
      },
      mailbox: { conversationId: 'owner/leader', messageId: 'message-5', role: leader },
      execution: { deviceId: 'mac-1', instanceId: 'prod' },
      scope: 'node', worldId: company.worldId, scopeId: 'rawdesk',
      request: {
        kind: 'vendor', vendorRequestId: 'vendor-req-1', toolCallId: 'toolu_1',
        target: { round, vendorConnectionGeneration: 1, vendorSessionId: 'claude-session-1' },
      },
      operation: 'git.merge',
      parameterDigest: 'c'.repeat(64),
      target: {
        kind: 'pullRequestMerge', pullRequest: { repository: 'github.com/chauny/rawdesk', number: 42 }, targetBranch: 'main',
        headSha: head, baseSha: base, strategy: 'squash',
      },
      grantVersion: 1,
      ruleVersion: 5,
      expiresAtMs,
    },
    bindingDigest: 'd'.repeat(64),
    coverage: [{
      path: 'preToolUse', scope: 'Bash(git merge)', outcome: 'intercepted', programVersion: '2.1.0', sdkVersion: '0.2.0',
      authMode: 'subscription', hostVersion: '1.0.0', testedAtMs, evidenceRef: 'evidence-1',
    }],
  },
};

const approvalItem: InboxItem = {
  itemId: 'item-9', kind: 'approval', visibility: 'owner', scope: 'node', worldId: company.worldId, scopeId: 'rawdesk', sourceRole: leader,
  conversationId: 'owner/leader', sourceId: 'action-1', body: '请批准合并 #42', status: 'open',
};

type Button = { label: string; disabled: boolean; click: () => void };

// Expands components without hooks and collects every button with its text, state and handler.
function buttons(node: ReactNode): Button[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (props: unknown) => ReactNode)(node.props));
  const inner = buttons(node.props.children);
  if (node.type !== 'button') return inner;
  return [{ label: renderToStaticMarkup(<>{node.props.children}</>), disabled: node.props.disabled === true, click: node.props.onClick! }, ...inner];
}

const button = (node: ReactNode, label: string) => {
  const found = buttons(node).find(candidate => candidate.label === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
};

// The approval card inside an item, up to the item id line that each view adds.
const cardHtml = (html: string) => html.slice(html.indexOf('<section aria-label="不可逆操作审批"'), html.indexOf('<small>事项号'));

// A trusted control client that issues the asked challenge and accepts the decision.
function fakeControl() {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const signed: [OwnerChallenge, string][] = [];
  const client = {
    instance: { deviceId: 'mac-1', instanceId: 'prod' },
    async command(request: { method: string; params: Record<string, unknown>; commandId: string; target: WorldAddress }) {
      sent.push(request);
      if (request.method === 'owner.challenge') {
        const challenge: OwnerChallenge = {
          challengeId: 'challenge-1', controlId: 'desk-1', world: request.target,
          request: request.params as OwnerChallenge['request'], expiresAtMs,
        };
        return { commandId: request.commandId, status: 'applied', commitSequence: 50, result: challenge };
      }
      return { commandId: request.commandId, status: 'applied', commitSequence: 51, result: { decisionId: 'decision-1' } };
    },
  } as unknown as OwnerClient;
  const control = createOwnerControl({ instanceId: 'prod', instanceRoot: '/tmp/rawdesk-test/prod' }, async () => client, {
    async confirmAndSign(challenge, digest) {
      signed.push([challenge, digest]);
      return { challenge, signature: 'c2lnbmVk' };
    },
  }, { ...decisionOperations, ...ownerOperationsBuiltIn });
  return { control, sent, signed };
}

it('shows one card by the same item id in the inbox and the source chat, and one click in each yields the same digest', async () => {
  // Both entry points mount the same DecisionCard, which reads by the item id; other kinds keep their own body.
  const cardFor = approvalCardFor({
    api: {} as never, mail: {} as never, roles, locale: 'zh', onOpenMessage: () => undefined, onOpenAction: () => undefined,
    onOpenRound: () => undefined,
  });
  const fromInboxList = cardFor(approvalItem);
  const fromChatList = cardFor(itemsInChat([approvalItem], leader, 'owner/leader')[0]!);
  for (const mounted of [fromInboxList, fromChatList]) {
    expect(isValidElement(mounted) && mounted.type).toBe(DecisionCard);
    expect(isValidElement(mounted) && mounted.props).toMatchObject({ itemId: 'item-9', company });
    expect(isValidElement(mounted) && mounted.key).toBe('mac-1\nprod\ncompany-1\nitem-9');
  }
  expect(cardFor({ ...approvalItem, kind: 'budget.alert' })).toBeUndefined();
  // The same item id in another company is another card.
  const elsewhere = cardFor({ ...approvalItem, sourceRole: { ...leader, worldId: 'company-2' } });
  expect(isValidElement(elsewhere) && elsewhere.key).not.toBe(isValidElement(fromInboxList) && fromInboxList.key);

  // The body each view shows once that read returns the card.
  const decided: Decision[] = [];
  const view = (card: ApprovalCard, reason: string) => () => (
    <DecisionCardBody
      card={card} roles={roles} locale="zh" reason={reason} onReason={() => undefined}
      onDecide={decision => decided.push(decision)} onOpenMessage={() => undefined} onOpenAction={() => undefined}
    />
  );
  const inbox = <OwnerItemsBody items={[approvalItem]} roles={roles} locale="zh" onOpenSource={() => undefined} cardFor={view(pending, '')} />;
  const chat = (
    <ChatItemsBody
      items={itemsInChat([approvalItem], leader, 'owner/leader')} roles={roles} locale="zh" onOpenInbox={() => undefined}
      cardFor={view(pending, '')}
    />
  );
  const inboxHtml = renderToStaticMarkup(inbox);
  const chatHtml = renderToStaticMarkup(chat);
  expect(cardHtml(inboxHtml)).toContain('data-approval-id="approval-1"');
  expect(cardHtml(chatHtml)).toBe(cardHtml(inboxHtml));
  expect(inboxHtml).toContain('<h3>不可逆操作审批 · 等老板决定</h3>');
  expect(inboxHtml).toContain('<dt>原岗</dt><dd>业务负责人 · 原轮 round-7</dd>');
  expect(inboxHtml).toContain('<dd>github.com/chauny/rawdesk #42 → main</dd>');
  expect(inboxHtml).toContain(`<dt>head</dt><dd><code>${head}</code></dd>`);
  expect(inboxHtml).toContain(`<dt>base</dt><dd><code>${base}</code> · 执行时同时核对 head 和 base 两端提交</dd>`);
  expect(inboxHtml).toContain('<dt>合并方式</dt><dd>压缩合并</dd>');
  expect(inboxHtml).toContain('<dt>有效期至</dt><dd>2026-12-02T05:00:00.000Z</dd>');
  expect(inboxHtml).toContain('<dt>清单版本</dt><dd>5 · 授权版本 1</dd>');
  expect(inboxHtml).toContain('厂商请求 vendor-req-1 · 工具调用 toolu_1 · 厂商会话 claude-session-1');
  expect(inboxHtml).toContain('PreToolUse 回调 · Bash(git merge) · 已拦住 · 程序 2.1.0 · SDK 0.2.0 · 登录方式 subscription · 宿主 1.0.0 · 实测于 2026-12-01T09:00:00.000Z · 证据 evidence-1');
  expect(inboxHtml).toContain('事项号 item-9');
  expect(chatHtml).toContain('事项号 item-9');

  // Rejecting needs a reason.
  expect(button(inbox, '驳回').disabled).toBe(true);
  expect(button(inbox, '批准').disabled).toBe(false);

  // One approval click in each view.
  button(inbox, '批准').click();
  button(chat, '批准').click();
  expect(decided).toEqual([{ outcome: 'approved' }, { outcome: 'approved' }]);
  const fromInbox = decisionChange(company, pending, decided[0]!, 'command-inbox');
  const fromChat = decisionChange(company, pending, decided[1]!, 'command-chat');
  const inboxPreview = previewChange(fromInbox, decisionOperations['approvals.approve']);
  const chatPreview = previewChange(fromChat, decisionOperations['approvals.approve']);
  expect(chatPreview).toEqual(inboxPreview);
  expect(inboxPreview).toMatchObject({ targetId: 'approval-1', targetVersion: 3 });
  expect(JSON.parse(inboxPreview.canonical)).toEqual({
    method: 'approvals.approve', target: company, expectedVersion: 3,
    params: { approvalId: 'approval-1', actionId: 'action-1', bindingDigest: 'd'.repeat(64) },
  });
  expect(decisionLines(fromInbox, pending, roles, 'zh').summary).toBe('批准：git.merge · github.com/chauny/rawdesk #42 → main');

  // The same reason typed in either view yields the same rejection digest; the reason goes verbatim.
  const reason = '  先开分支保护再合并 ';
  const rejectInbox = <OwnerItemsBody items={[approvalItem]} roles={roles} locale="zh" onOpenSource={() => undefined} cardFor={view(pending, reason)} />;
  const rejectChat = <ChatItemsBody items={[approvalItem]} roles={roles} locale="zh" onOpenInbox={() => undefined} cardFor={view(pending, reason)} />;
  button(rejectInbox, '驳回').click();
  button(rejectChat, '驳回').click();
  expect(decided.slice(2)).toEqual([{ outcome: 'rejected', reason }, { outcome: 'rejected', reason }]);
  const rejections = [2, 3].map(index => previewChange(
    decisionChange(company, pending, decided[index]!, `reject-${index}`), decisionOperations['approvals.reject'],
  ));
  expect(rejections[1]).toEqual(rejections[0]);
  expect(JSON.parse(rejections[0]!.canonical).params.reason).toBe(reason);
  expect(rejections[0]!.digest).not.toBe(inboxPreview.digest);
  const rejectLines = decisionLines(decisionChange(company, pending, decided[2]!, 'r'), pending, roles, 'zh');
  expect(rejectLines.impact).toBe('驳回和原因会原样发回 业务负责人，由它自己调整方案继续做。');
});

it('leaves signing to the main process: the renderer sends an unsigned change and only the native signer signs', async () => {
  const change: OwnerChange = decisionChange(company, pending, { outcome: 'approved' }, 'command-inbox');
  expect(change.params).not.toHaveProperty('proof');

  // The renderer bridge can prepare and confirm, nothing else touches the owner key.
  const api = createOwnerApi({ invoke: async () => undefined });
  expect(Object.keys(api)).toEqual(['inboxList', 'systemMessages', 'inboxRead', 'budget', 'usageHistory', 'grants', 'prepare', 'confirm', 'credentials', 'saveCredential']);

  const { control, sent, signed } = fakeControl();
  const shown = control.prepare(change);
  if (!shown.ok) throw new Error('prepare failed');
  expect(shown.value.digest).toBe(previewChange(change, decisionOperations['approvals.approve']).digest);
  const receipt = await control.confirm(change, shown.value.digest);
  expect(receipt).toMatchObject({ status: 'applied', result: { decisionId: 'decision-1' } });
  expect(signed).toHaveLength(1);
  expect(signed[0]![1]).toBe(shown.value.digest);
  expect(signed[0]![0].request).toEqual({
    operation: 'approvals.approve', operationDigest: shown.value.digest, targetId: 'approval-1', targetVersion: 3,
  });
  expect(sent[1]).toMatchObject({
    method: 'approvals.approve', commandId: 'command-inbox', expectedVersion: 3,
    params: { approvalId: 'approval-1', proof: { signature: 'c2lnbmVk' } },
  });

  // The approval components never reach the main process or the native signer. The main-process
  // registry loads no React and reaches the main process only for types.
  const read = (file: string) => readFileSync(join(import.meta.dirname, '../../src/renderer/approval', file), 'utf8');
  for (const file of ['DecisionCard.tsx', 'RuleList.tsx', 'operations.ts']) {
    expect(read(file)).not.toContain('@rawdesk/system-integrations');
    expect(read(file)).not.toMatch(/confirmAndSign|signature/);
  }
  for (const file of ['DecisionCard.tsx', 'RuleList.tsx']) expect(read(file)).not.toContain('/main/');
  const registry = read('operations.ts').split('\n').filter(line => line.startsWith('import '));
  expect(registry.every(line => line.startsWith('import type '))).toBe(true);
  expect(registry.some(line => line.includes('react') || line.includes('.tsx') || line.includes('Budget'))).toBe(false);
});

it('shows server states with their reasons and still opens the source message and action', () => {
  const expired: ApprovalCard = {
    ...pending, version: 4,
    approval: { ...pending.approval, state: 'expired' },
    reason: '审批已过有效期，原厂商请求已超时',
  };
  const opened: unknown[] = [];
  const body = (
    <DecisionCardBody
      card={expired} roles={roles} locale="zh" reason="" onReason={() => undefined} onDecide={() => undefined}
      onOpenMessage={mailbox => opened.push(mailbox)} onOpenAction={action => opened.push(action)}
    />
  );
  const html = renderToStaticMarkup(body);
  expect(html).toContain('<h3>不可逆操作审批 · 已过期</h3>');
  expect(html).toContain('<p role="status">原因 审批已过有效期，原厂商请求已超时</p>');
  expect(buttons(body).map(found => found.label)).toEqual(['打开原岗消息', '打开原行动']);
  button(body, '打开原岗消息').click();
  button(body, '打开原行动').click();
  expect(opened).toEqual([pending.action.binding.mailbox, pending.action.binding.originalAction]);

  const changed = renderToStaticMarkup(
    <DecisionCardBody
      card={{ ...pending, approval: { ...pending.approval, state: 'targetChanged' }, reason: 'PR head 已变为新提交' }}
      roles={roles} locale="zh" reason="" onReason={() => undefined} onOpenMessage={() => undefined} onOpenAction={() => undefined}
    />,
  );
  expect(changed).toContain('不可逆操作审批 · 目标已改变');
  expect(changed).toContain('原因 PR head 已变为新提交');

  // Approved and released, outcome not observed: the service says it needs reconciliation.
  const unknown = renderToStaticMarkup(
    <DecisionCardBody
      card={{
        ...pending, version: 5, approval: { ...pending.approval, state: 'approved' },
        decision: { decisionId: 'decision-1', approvalId: 'approval-1', actionId: 'action-1', outcome: 'approved' },
        consumption: {
          consumptionId: 'consumption-1', approvalId: 'approval-1', actionId: 'action-1', decisionId: 'decision-1', commandId: 'merge-1',
          consumedAtMs: testedAtMs, dispatchState: 'possiblySent',
        },
        result: { actionId: 'action-1', consumptionId: 'consumption-1', state: 'unknown' },
      }}
      roles={roles} locale="zh" reason="" onReason={() => undefined} onOpenMessage={() => undefined} onOpenAction={() => undefined}
    />,
  );
  expect(unknown).toContain('<dt>决定</dt><dd>已批准 · 决定号 decision-1</dd>');
  expect(unknown).toContain('<dt>放行记录</dt><dd>可能已发出 · consumption-1 · 2026-12-01T09:00:00.000Z</dd>');
  expect(unknown).toContain('<dt>执行结果</dt><dd>待核对</dd>');

  // A card without measured coverage claims none.
  const bare = renderToStaticMarkup(
    <DecisionCardBody
      card={{ ...pending, action: { ...pending.action, coverage: [] } }}
      roles={roles} locale="zh" reason="" onReason={() => undefined} onOpenMessage={() => undefined} onOpenAction={() => undefined}
    />,
  );
  expect(bare).toContain('没有实测覆盖记录，这张卡不声称这条路径已拦住。');

  // A command-type hook is its own path, not the managed git/gh wrapper.
  const hooked = renderToStaticMarkup(
    <DecisionCardBody
      card={{ ...pending, action: { ...pending.action, coverage: [{ ...pending.action.coverage[0]!, path: 'commandHook', outcome: 'unconfirmed' }] } }}
      roles={roles} locale="zh" reason="" onReason={() => undefined} onOpenMessage={() => undefined} onOpenAction={() => undefined}
    />,
  );
  expect(hooked).toContain('<li>命令型 Hook · Bash(git merge) · 未确认 · ');
});

it('replaces the rule list the owner read, at its version, under the company rule-list target', () => {
  const read: RuleSet = { version: 2, rules: [{ ruleId: 'rule-1', operation: 'git.merge', repository: 'github.com/chauny/rawdesk', targetBranch: 'main' }] };
  expect(renderToStaticMarkup(<RuleListBody rules={read.rules} version={read.version} locale="zh" />))
    .toContain('<li>git.merge · 仓库 github.com/chauny/rawdesk · 目标分支 main</li>');
  expect(renderToStaticMarkup(<RuleListBody rules={[]} version={0} locale="zh" />)).toContain('清单是空的');

  const form = { ruleId: 'rule-2', operation: ' gh.release ', repository: '', targetBranch: '', parameters: '{"draft":false}' };
  const added = ruleFromForm(form);
  expect(added).toEqual({ ruleId: 'rule-2', operation: 'gh.release', parameters: { draft: false } });
  expect(ruleFromForm({ ...form, parameters: '[1]' })).toBeUndefined();
  expect(ruleFromForm({ ...form, operation: ' ' })).toBeUndefined();

  const change = rulesChange(company, read, [added!], 'rules-1');
  expect(change).toEqual({
    operation: 'approvals.setRules', commandId: 'rules-1', company, params: { rules: [added] }, expectedVersion: 2,
  });
  expect(rulesLines(change, read, 'zh').summary).toBe('不可逆清单改为 1 条（新增 1 条，删去 1 条）');
  expect(rulesTargetId(company)).toBe('approvals.rules:company-1');

  // The change under review keeps its base. After it applies, a fresh read equals the new list, and the
  // summary still compares against the list the owner reviewed, matching the version shown beside it.
  const review = reviewRules(company, read, [added!], 'rules-2');
  const shown = rulesLines(review.change, review.base, 'zh');
  const reread: RuleSet = { version: 3, rules: [added!] };
  expect(review.base).toBe(read);
  expect(review.change.expectedVersion).toBe(review.base.version);
  expect(rulesLines(review.change, review.base, 'zh')).toEqual(shown);
  expect(shown.summary).toBe('不可逆清单改为 1 条（新增 1 条，删去 1 条）');
  expect(rulesLines(review.change, reread, 'zh').summary).toBe('不可逆清单改为 1 条（新增 0 条，删去 0 条）');
  expect(previewChange(change, { targetId: () => rulesTargetId(company) })).toMatchObject({ targetId: 'approvals.rules:company-1', targetVersion: 2 });
});
