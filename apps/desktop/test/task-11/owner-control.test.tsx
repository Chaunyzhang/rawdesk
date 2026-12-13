import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, expectTypeOf, it, vi } from 'vitest';
import type { WorldAddress, Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type { GrantSnapshot, InboxItem, OwnerChallenge, SignedProof } from '@rawdesk/contracts/owner';
import type { BudgetSnapshot, LedgerBalance, OccupancyStatus, RoundBinding } from '@rawdesk/contracts/round';
import type { OwnerClient } from '../../src/main/owner-control.js';
import type { GrantChange, LimitChange, OwnerApi, OwnerChange, OwnerResult } from '../../src/preload/owner.js';

const exposed = vi.hoisted(() => ({ name: '', api: undefined as unknown }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => Object.assign(exposed, { name, api }) },
  ipcRenderer: { invoke: async () => undefined },
}));

const { createOwnerApi, exposeOwnerApi, ownerChannels, ownerGlobal } = await import('../../src/preload/owner.js');
const {
  canonicalJson, createOwnerControl, mountOwnerControl, ownerOperationsBuiltIn, previewChange,
} = await import('../../src/main/owner-control.js');
const { BudgetBody, ChangePreview, limitChangeFor, limitLines, parseLimit, resultText, spent } = await import('../../src/renderer/Budget.js');
const { grantLines, grantVersion, loadGrants } = await import('../../src/renderer/Privacy.js');
const { ChatItemsBody, OwnerItemsBody, itemsInChat, loadItems } = await import('../../src/renderer/OwnerItems.js');

const company: WorldAddress = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const ceo: RoleAddress = { ...company, roleId: 'ceo' };
const leader: RoleAddress = { ...company, roleId: 'leader' };
const roles = [{ address: ceo, displayName: 'CEO' }, { address: leader, displayName: '业务负责人' }];
const instance = { instanceId: 'prod', instanceRoot: '/tmp/rawdesk-test/prod' };
const observedAtMs = Date.UTC(2026, 11, 2, 4);

// Two fixed items: a business alert raised in the CEO chat and a company stop raised in the leader chat.
const items: InboxItem[] = [
  {
    itemId: 'item-1', kind: 'budget.alert', visibility: 'owner', scope: 'node', worldId: company.worldId, scopeId: 'business', sourceRole: ceo,
    conversationId: 'owner/ceo', sourceId: 'ledger-business-80', body: '业务预算 business 已用 80%', status: 'open',
  },
  {
    itemId: 'item-2', kind: 'budget.alert', visibility: 'owner', scope: 'node', worldId: company.worldId, scopeId: 'business', sourceRole: leader,
    conversationId: 'owner/leader', sourceId: 'ledger-company-100', body: '公司全局预算已用 100%，新派单已停', status: 'open',
  },
];

// Expands components without hooks and collects every button with its text and handler.
function buttons(node: ReactNode): { label: string; click: () => void }[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (props: unknown) => ReactNode)(node.props));
  const inner = buttons(node.props.children);
  return node.type === 'button' ? [{ label: renderToStaticMarkup(<>{node.props.children}</>), click: node.props.onClick! }, ...inner] : inner;
}

it('shows the same budget item in the inbox and in its source chat, and each jumps by the same item id', async () => {
  const opened: unknown[] = [];
  const inbox = <OwnerItemsBody items={items} roles={roles} locale="zh" onOpenSource={source => opened.push(source)} />;
  const html = renderToStaticMarkup(inbox);
  expect(html).toContain('<strong>预算提醒</strong> · 待处理 · 来自 CEO · 和老板的对话');
  expect(html).toContain('业务预算 business 已用 80%');
  expect(html).toContain('来自 业务负责人 · 和老板的对话');
  expect(html).toContain('公司全局预算已用 100%，新派单已停');

  const inChat = itemsInChat(items, ceo, 'owner/ceo');
  expect(inChat.map(item => item.itemId)).toEqual(['item-1']);
  const jumped: string[] = [];
  const chat = <ChatItemsBody items={inChat} roles={roles} locale="zh" focusItemId="item-1" onOpenInbox={id => jumped.push(id)} />;
  const chatHtml = renderToStaticMarkup(chat);
  expect(chatHtml).toContain('aria-current="true" data-item-id="item-1"');
  expect(chatHtml).toContain('事项号 item-1');
  expect(chatHtml).not.toContain('item-2');

  const [openFirst, openSecond] = buttons(inbox);
  expect(openFirst!.label).toBe('打开原聊天');
  openFirst!.click();
  openSecond!.click();
  expect(opened).toEqual([
    { itemId: 'item-1', role: ceo, conversationId: 'owner/ceo' },
    { itemId: 'item-2', role: leader, conversationId: 'owner/leader' },
  ]);
  const [openInbox] = buttons(chat);
  expect(openInbox!.label).toBe('在收件箱查看');
  openInbox!.click();
  expect(jumped).toEqual(['item-1']);

  // A jump to an item the list no longer has (resolved meanwhile) reads it by the same id.
  const resolved: InboxItem = { ...items[0]!, itemId: 'item-3', status: 'resolved' };
  const reads: string[] = [];
  const api: Pick<OwnerApi, 'inboxList' | 'inboxRead'> = {
    inboxList: async () => ({ ok: true, value: { items, position: {
      snapshotId: 's-1', watermark: 9, complete: true, connectionGeneration: 1, filter: {}, target: company,
    } } }),
    inboxRead: async (_, itemId) => {
      reads.push(itemId);
      return { ok: true, value: resolved };
    },
  };
  const loaded = await loadItems(api, company, undefined, 'item-3');
  expect(reads).toEqual(['item-3']);
  if (!loaded.ok) throw new Error('load failed');
  expect(itemsInChat(loaded.value, ceo, 'owner/ceo').map(item => item.itemId)).toEqual(['item-1', 'item-3']);
  await loadItems(api, company, undefined, 'item-1');
  expect(reads).toEqual(['item-3']);
});

const basis = { kind: 'reported', sourceRef: 'claude-turn-7', observedAtMs } as const;

it('shows the applicable money, subscription percent, reading source and estimate', () => {
  const snapshot: BudgetSnapshot = {
    commitSequence: 41,
    node: {
      scope: { kind: 'node', scopeId: 'business', currency: 'USD' }, used: 12_500_000, reserved: 2_500_000, correction: 0,
      limit: 50_000_000, limitVersion: 2, basis,
    },
    world: {
      scope: { kind: 'world', scopeId: 'company-1', currency: 'USD' }, used: 12_500_000, reserved: 2_500_000, correction: -250_000, limitVersion: 0, basis,
    },
    accountWindows: [{
      scope: { kind: 'accountWindow', scopeId: 'account-1', windowId: 'five_hour' }, used: 7_960, reserved: 0, correction: 0, limit: 10_000, limitVersion: 1,
      basis: { kind: 'estimated', sourceRef: 'local-estimate-3', observedAtMs, confidence: 'medium', reason: '额度窗口未回报，按本机用量估' },
    }],
  };
  const html = renderToStaticMarkup(<BudgetBody view={{ company, snapshot }} locale="zh" />);
  expect(html).toContain('业务预算 business');
  expect(html).toContain('已用 12.50 USD · 在途预留 2.50 USD · 上限 50.00 USD · 已用加在途占上限 30%');
  expect(html).toContain('订正 -0.25 USD · 未设上限');
  expect(html).toContain('厂商回报 · 来源 claude-turn-7 · 读数时间 2026-12-02T04:00:00.000Z');
  expect(html).toContain('账号 account-1 · five_hour');
  // 79.6% reads as 79%, below the 80% reminder line.
  expect(html).toContain('已用 79.60% · 在途预留 0.00% · 上限 100.00% · 已用加在途占上限 79%');
  expect(html).toContain('估算 · 可信度 中 · 依据 额度窗口未回报，按本机用量估 · 来源 local-estimate-3');
  expect(renderToStaticMarkup(<BudgetBody view={{ company }} locale="zh" />)).toContain('这个岗位现在没有在跑的轮次');

  const stopped = { ...snapshot, node: { ...snapshot.node!, limit: 0 } };
  expect(renderToStaticMarkup(<BudgetBody view={{ company, snapshot: stopped }} locale="zh" />))
    .toContain('上限 0.00 USD · 上限为 0，这个范围已停新派单');

  // A ledger with only a limit set has no usage posting and so no reading source; it still shows.
  const { basis: _basis, ...noUsage } = snapshot.world;
  const bare = renderToStaticMarkup(<BudgetBody view={{ company, snapshot: { ...snapshot, world: { ...noUsage, used: 0, reserved: 0, correction: 0, limit: 5_000_000 } } }} locale="zh" />);
  expect(bare).toContain('<strong>世界全局预算</strong><p>已用 0.00 USD · 在途预留 0.00 USD · 上限 5.00 USD · 已用加在途占上限 0%</p></li>');

  const money = snapshot.node!.scope;
  const window = snapshot.accountWindows[0]!.scope;
  expect(parseLimit(money, '50')).toBe(50_000_000);
  expect(parseLimit(money, '0')).toBe(0);
  expect(parseLimit(money, '0.000001')).toBe(1);
  expect(parseLimit(money, '0.0000001')).toBeUndefined();
  expect(parseLimit(window, '80.5')).toBe(8_050);
  expect(parseLimit(window, '100.01')).toBeUndefined();
});

const limitChange: LimitChange = {
  operation: 'budget.setLimit', commandId: 'limit-1', company,
  params: { limit: { scope: { kind: 'node', scopeId: 'business', currency: 'USD' }, limit: 80_000_000 } }, expectedVersion: 3,
};
const grantChange: GrantChange = {
  operation: 'privacy.setGrant', commandId: 'grant-1', company, expectedVersion: 0,
  params: { grant: { scope: 'node', worldId: company.worldId, scopeId: 'business', execution: { deviceId: 'mac-1', instanceId: 'prod' }, credentialRef: 'keychain:github-business', granted: true } },
};

it('words each change with its summary, target, effect and digest on screen', () => {
  const lines = limitLines(limitChange, 'zh');
  expect(lines).toEqual({
    summary: '业务预算 business：上限改为 80.00 USD',
    target: 'company-1 · mac-1/prod',
    impact: '用到 80% 提醒一次；已用加在途到 100% 后，这个范围停止新派单和唤醒。正在跑的轮次照常结束，来信照常收下。',
  });
  const preview = previewChange(limitChange, ownerOperationsBuiltIn['budget.setLimit']!);
  const shown = renderToStaticMarkup(<ChangePreview lines={lines} preview={preview} locale="zh" />);
  expect(shown).toContain('<dt>操作</dt><dd>业务预算 business：上限改为 80.00 USD</dd>');
  expect(shown).toContain('<dt>目标</dt><dd>company-1 · mac-1/prod · budget.limit:node:business</dd>');
  expect(shown).toContain('<dt>依据版本</dt><dd>3</dd>');
  expect(shown).toContain(`<dt>影响</dt><dd>${lines.impact}</dd>`);
  expect(shown).toContain(`<dt>操作摘要</dt><dd><code>${preview.digest}</code></dd>`);

  expect(grantLines(grantChange, 'zh').summary).toBe('允许业务 business 在 mac-1/prod 上使用凭据 keychain:github-business');
  const revoke = { ...grantChange, params: { grant: { ...grantChange.params.grant, granted: false } } };
  expect(grantLines(revoke, 'zh').summary).toBe('撤回业务 business 在 mac-1/prod 上使用凭据 keychain:github-business 的授权');
  expect(previewChange(grantChange, ownerOperationsBuiltIn['privacy.setGrant']!).targetId)
    .toBe('privacy.grant:node:company-1:business:mac-1:prod:keychain:github-business');
});

it('takes expectedVersion only from the row versions the reads return', async () => {
  const ledger: LedgerBalance = { scope: limitChange.params.limit.scope, used: 0, reserved: 0, correction: 0, limitVersion: 0 };
  expect(limitChangeFor(company, ledger, 80_000_000, 'limit-9')).toEqual({ ...limitChange, commandId: 'limit-9', expectedVersion: 0 });
  expect(limitChangeFor(company, { ...ledger, limitVersion: 3 }, 80_000_000, 'limit-1')).toEqual(limitChange);

  // privacy.listGrants is read page by page for the business; the matching row gives the version.
  const { grant } = grantChange.params;
  const other = { ...grant, credentialRef: 'keychain:npm-business' };
  const pages: GrantSnapshot[] = [
    { grants: [{ grant: other, version: 1 }], position: {
      snapshotId: 'g-1', watermark: 12, complete: false, connectionGeneration: 1, filter: {}, target: company, nextCursor: 'page-2',
    } },
    { grants: [{ grant: { ...grant, granted: false }, version: 5 }], position: {
      snapshotId: 'g-1', watermark: 12, complete: true, connectionGeneration: 1, filter: {}, target: company,
    } },
  ];
  const asked: unknown[] = [];
  const read = await loadGrants({
    grants: async (target, params) => {
      asked.push([target, params]);
      return { ok: true, value: pages[asked.length - 1]! };
    },
  }, company, 'business');
  expect(asked).toEqual([[company, { scope: 'node', worldId: company.worldId, scopeId: 'business' }], [company, { scope: 'node', worldId: company.worldId, scopeId: 'business', cursor: 'page-2' }]]);
  if (!read.ok) throw new Error('read failed');
  // A revoked grant keeps its version; granting it again is checked against that version.
  expect(grantVersion(grant, read.value)).toBe(5);
  expect(grantVersion(other, read.value)).toBe(1);
  expect(grantVersion({ ...grant, credentialRef: 'keychain:new' }, read.value)).toBe(0);
  expect(grantVersion(grant, [])).toBe(0);
});

it('digests the canonical request without the proof', () => {
  expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 'é' }], c: 'x' }, u: undefined }))
    .toBe('{"a":{"c":"x","d":[2,{"y":"é","z":1}]},"b":1}');
  const operation = ownerOperationsBuiltIn['budget.setLimit']!;
  const preview = previewChange(limitChange, operation);
  expect(preview.canonical).toBe(
    '{"expectedVersion":3,"method":"budget.setLimit","params":{"limit":{"limit":80000000,"scope":{"currency":"USD","kind":"node","scopeId":"business"}}},' +
    '"target":{"deviceId":"mac-1","instanceId":"prod","worldId":"company-1"}}');
  expect(preview.digest).toBe(createHash('sha256').update(preview.canonical).digest('hex'));
  expect(preview).toMatchObject({ targetId: 'budget.limit:node:business', targetVersion: 3 });
  // Key order, the command id and a stray proof do not move the digest.
  const reordered: OwnerChange = {
    expectedVersion: 3, params: { proof: 'x', limit: { limit: 80_000_000, scope: { scopeId: 'business', currency: 'USD', kind: 'node' } } },
    company, commandId: 'other', operation: 'budget.setLimit',
  };
  expect(previewChange(reordered, operation).digest).toBe(preview.digest);
});

type Answer = SignedProof | 'cancelled';
type Sent = { method: string; params: Record<string, unknown>; commandId: string; expectedVersion?: number };

// A trusted control client that issues the challenge it was asked for and records every request.
function fakeControl(answer: Answer, options: {
  tamper?: (challenge: OwnerChallenge) => OwnerChallenge;
  submit?: (request: Sent) => Promise<unknown>;
  query?: (request: { method: string; params: Record<string, unknown> }) => Promise<unknown>;
  operations?: Parameters<typeof createOwnerControl>[3];
} = {}) {
  const sent: Sent[] = [];
  const queried: { method: string; params: Record<string, unknown> }[] = [];
  const signed: [OwnerChallenge, string][] = [];
  let connects = 0;
  const client = {
    instance: { deviceId: 'mac-1', instanceId: 'prod' },
    async command(request: Sent & { target: WorldAddress }) {
      sent.push(request);
      if (request.method === 'owner.challenge') {
        const challenge: OwnerChallenge = {
          challengeId: `challenge-${sent.length}`, controlId: 'desk-1', world: request.target,
          request: request.params as OwnerChallenge['request'], expiresAtMs: Date.UTC(2026, 11, 2, 5),
        };
        return { commandId: request.commandId, status: 'applied', commitSequence: 42, result: options.tamper ? options.tamper(challenge) : challenge };
      }
      if (options.submit) return options.submit(request);
      return { commandId: request.commandId, status: 'applied', commitSequence: 43, result: { decisionId: 'decision-1', version: 4 } };
    },
    async query(request: { method: string; params: Record<string, unknown> }) {
      queried.push(request);
      if (!options.query) throw new Error('not used');
      return options.query(request);
    },
  } as unknown as OwnerClient;
  const control = createOwnerControl(instance, async () => {
    connects += 1;
    return client;
  }, {
    async confirmAndSign(challenge, digest) {
      signed.push([challenge, digest]);
      return answer === 'cancelled' ? answer : { ...answer, challenge };
    },
  }, options.operations);
  return { control, sent, queried, signed, connects: () => connects };
}

const proof = { challenge: undefined as unknown as OwnerChallenge, signature: 'c2lnbmVk' };

async function shownDigest(control: ReturnType<typeof fakeControl>['control'], change: OwnerChange) {
  const shown = control.prepare(change);
  if (!shown.ok) throw new Error('prepare failed');
  return shown.value.digest;
}

it('sends nothing to the engine after the owner cancels the system confirmation', async () => {
  const { control, sent, signed } = fakeControl('cancelled');
  const digest = await shownDigest(control, limitChange);
  const result = await control.confirm(limitChange, digest);
  expect(result).toEqual({ status: 'cancelled' });
  expect(spent(result)).toBe(false);
  expect(resultText(result, 'zh')).toBe('已取消本人确认，没有提交');
  expect(sent.map(request => request.method)).toEqual(['owner.challenge']);
  expect(sent[0]!.params).toEqual({
    operation: 'budget.setLimit', operationDigest: digest, targetId: 'budget.limit:node:business', targetVersion: 3,
  });
  expect(signed[0]![1]).toBe(digest);
});

it('submits only the signed response of this confirmation, once, with the original command id', async () => {
  const { control, sent } = fakeControl(proof);
  const result = await control.confirm(limitChange, await shownDigest(control, limitChange));
  expect(sent.map(request => request.method)).toEqual(['owner.challenge', 'budget.setLimit']);
  const submitted = sent[1]!;
  expect(submitted).toMatchObject({ commandId: 'limit-1', expectedVersion: 3 });
  expect(submitted.params).toEqual({
    limit: limitChange.params.limit,
    proof: { signature: 'c2lnbmVk', challenge: expect.objectContaining({ challengeId: 'challenge-1', request: sent[0]!.params }) },
  });
  expect(spent(result)).toBe(true);
  expect(resultText(result, 'zh')).toBe('已生效 · 决定号 decision-1 · 版本 4');
});

it('asks the owner to check first after an unknown outcome and reconnects after a lost one', async () => {
  // The transport resolves an unknown outcome.
  const resolved = fakeControl(proof, {
    submit: async request => ({
      commandId: request.commandId, status: 'needsReconciliation',
      error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', location: 'transport', correlationId: 'c-1' },
    }),
  });
  const first = await resolved.control.confirm(limitChange, await shownDigest(resolved.control, limitChange));
  expect(first).toMatchObject({ status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', retry: 'reconcileFirst' } });
  expect(spent(first)).toBe(true);
  expect(resultText(first, 'zh')).toBe('待核对 · 不确定后台是否已收下。先核对结果');

  // The connection drops after the signed command was written.
  const lost = fakeControl(proof, { submit: async () => Promise.reject(new Error('socket closed')) });
  const second = await lost.control.confirm(limitChange, await shownDigest(lost.control, limitChange));
  expect(second).toMatchObject({ status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', retry: 'reconcileFirst' } });
  await lost.control.confirm(grantChange, await shownDigest(lost.control, grantChange));
  expect(lost.connects()).toBe(2);
});

it('refuses an unseen change, a challenge for another version and an unregistered operation', async () => {
  const unseen = fakeControl(proof);
  const digest = await shownDigest(unseen.control, limitChange);
  const edited = { ...limitChange, params: { limit: { ...limitChange.params.limit, limit: 90_000_000 } } };
  expect(await unseen.control.confirm(edited, digest)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  expect(unseen.connects()).toBe(0);

  const swapped = fakeControl(proof, { tamper: challenge => ({ ...challenge, request: { ...challenge.request, targetVersion: 2 } }) });
  expect(await swapped.control.confirm(limitChange, digest)).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(swapped.signed).toEqual([]);
  expect(swapped.sent.map(request => request.method)).toEqual(['owner.challenge']);

  const unregistered: OwnerChange = { ...limitChange, operation: 'approvals.approve' };
  expect(unseen.control.prepare(unregistered)).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
  expect(await unseen.control.confirm(unregistered, digest)).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(unseen.connects()).toBe(0);
  expect(unseen.control.prepare({ ...limitChange, params: {} })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
});

it('lets a later desk module register its own owner-confirmed operation', async () => {
  const approve: OwnerChange = {
    operation: 'approvals.approve', commandId: 'approve-1', company, params: { approvalId: 'approval-1' }, expectedVersion: 2,
  };
  const extended = fakeControl(proof, {
    operations: { ...ownerOperationsBuiltIn, 'approvals.approve': { targetId: params => `approval:${String(params.approvalId)}` } },
  });
  await extended.control.confirm(approve, await shownDigest(extended.control, approve));
  expect(extended.sent[0]!.params).toMatchObject({ operation: 'approvals.approve', targetId: 'approval:approval-1', targetVersion: 2 });
  expect(extended.sent[1]).toMatchObject({
    method: 'approvals.approve', commandId: 'approve-1', expectedVersion: 2,
    params: { approvalId: 'approval-1', proof: { signature: 'c2lnbmVk' } },
  });
});

it('keeps a healthy connection when a request names a company on another device', async () => {
  const control = fakeControl('cancelled');
  const elsewhere = { ...limitChange, company: { ...company, deviceId: 'mac-2' } };
  expect(await control.control.confirm(elsewhere, await shownDigest(control.control, elsewhere)))
    .toMatchObject({ status: 'failed', error: { code: 'INSTANCE_MISMATCH' } });
  await control.control.confirm(limitChange, await shownDigest(control.control, limitChange));
  expect(control.connects()).toBe(1);
});

it('reads only the subscription windows that apply to the role\'s current round', async () => {
  const binding = { scope: 'node', worldId: company.worldId, scopeId: 'business', accountRef: 'account-1', accountWindowIds: ['five_hour'] } as RoundBinding;
  const ledger = (windowId: string): LedgerBalance =>
    ({ scope: { kind: 'accountWindow', scopeId: 'account-1', windowId }, used: 0, reserved: 0, correction: 0, limitVersion: 0 });
  const snapshot: BudgetSnapshot = {
    commitSequence: 9, accountWindows: [ledger('five_hour'), ledger('seven_day')],
    node: { scope: { kind: 'node', scopeId: 'business', currency: 'USD' }, used: 0, reserved: 0, correction: 0, limitVersion: 0 },
    world: { scope: { kind: 'world', scopeId: 'company-1', currency: 'USD' }, used: 0, reserved: 0, correction: 0, limitVersion: 0 },
  };
  const reader = (windows: string[]) => fakeControl('cancelled', {
    query: async request => request.method === 'occupancy.status'
      ? { role: ceo, paused: false, commitSequence: 9, attempt: { binding: { ...binding, accountWindowIds: windows }, state: 'inRound' } } satisfies OccupancyStatus
      : snapshot,
  });

  const one = reader(['five_hour']);
  const view = await one.control.budget({ role: ceo });
  if (!view.ok) throw new Error('read failed');
  expect(one.queried[1]!.params).toEqual({ scope: 'node', worldId: company.worldId, scopeId: 'business', accountRef: 'account-1' });
  expect(view.value.snapshot!.accountWindows.map(window => window.scope.windowId)).toEqual(['five_hour']);

  const none = reader([]);
  const bare = await none.control.budget({ role: ceo });
  if (!bare.ok) throw new Error('read failed');
  expect(none.queried[1]!.params).toEqual({ scope: 'node', worldId: company.worldId, scopeId: 'business' });
  expect(bare.value.snapshot!.accountWindows).toEqual([]);
});

it('reads grant versions over the trusted connection with privacy.listGrants', async () => {
  const page: GrantSnapshot = { grants: [{ grant: grantChange.params.grant, version: 2 }], position: {
    snapshotId: 'g-2', watermark: 3, complete: true, connectionGeneration: 1, filter: {}, target: company,
  } };
  const reader = fakeControl('cancelled', { query: async () => page });
  expect(await reader.control.grants(company, { scope: 'node', worldId: company.worldId, scopeId: 'business' })).toEqual({ ok: true, value: page });
  expect(reader.queried).toEqual([expect.objectContaining({
    method: 'privacy.listGrants', target: company, params: { scope: 'node', worldId: company.worldId, scopeId: 'business' },
  })]);
  expect(await reader.control.grants({ ...company, instanceId: 'dev' }, { scope: 'node', worldId: company.worldId, scopeId: 'business' }))
    .toMatchObject({ ok: false, error: { code: 'INSTANCE_MISMATCH' } });
});

it('gives the renderer ten fixed channels and no way to sign', async () => {
  const calls: unknown[][] = [];
  const api = createOwnerApi({ invoke: async (...args: unknown[]) => calls.push(args) });
  expect(Object.keys(api).sort()).toEqual(['budget', 'confirm', 'credentials', 'grants', 'inboxList', 'inboxRead', 'prepare', 'saveCredential', 'systemMessages', 'usageHistory']);
  await api.confirm(limitChange, 'f'.repeat(64));
  expect(calls).toEqual([[ownerChannels.confirm, limitChange, 'f'.repeat(64)]]);
  exposeOwnerApi();
  expect(exposed.name).toBe(ownerGlobal);
  expectTypeOf<Window['rawdeskOwner']>().toEqualTypeOf<OwnerApi>();
  expectTypeOf<OwnerApi['confirm']>().parameters.toEqualTypeOf<[OwnerChange, string]>();
  expectTypeOf<OwnerApi['confirm']>().returns.resolves.toEqualTypeOf<OwnerResult>();
  expectTypeOf<OwnerResult>().toEqualTypeOf<{ status: 'cancelled' } | Receipt>();

  const mounted: string[] = [];
  mountOwnerControl({ instance: { ...instance, userData: '' }, handle: channel => mounted.push(channel) }, async () => {
    throw new Error('not used');
  }, { confirmAndSign: async () => 'cancelled' });
  expect(mounted.sort()).toEqual(Object.values(ownerChannels).sort());

  const allowed = new Set([
    'react', './errors.js', './Budget.js', './names.js', '@rawdesk/contracts/base', '@rawdesk/contracts/owner', '@rawdesk/contracts/round',
    '../preload/owner.js', '../preload/mail.js',
  ]);
  for (const file of ['Budget.tsx', 'Privacy.tsx', 'OwnerItems.tsx']) {
    const source = readFileSync(join(import.meta.dirname, '../../src/renderer', file), 'utf8');
    const imports = [...source.matchAll(/^import (.*?) from '([^']+)';$/gms)];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, statement = '', from = ''] of imports) {
      expect(allowed, `${file} imports ${from}`).toContain(from);
      if (from.startsWith('@rawdesk/') || from.startsWith('../preload/')) expect(statement, `${file}: ${from}`).toMatch(/^type /);
    }
  }
});
