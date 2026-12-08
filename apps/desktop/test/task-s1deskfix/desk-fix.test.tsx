import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { CommandError, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { ApprovalCard, OriginalSource } from '@rawdesk/contracts/approval';
import type { ActivityDetail, RoundActivityItem } from '@rawdesk/contracts/original';
import type { BudgetSnapshot, LedgerBalance, RoundBinding } from '@rawdesk/contracts/round';
import type { BudgetSource } from '../../src/preload/owner.js';
import type { WorkApi } from '../../src/renderer/work/Workers.js';

vi.mock('electron', () => ({ contextBridge: {}, ipcRenderer: { invoke: async () => undefined } }));

const { BudgetBody, limitChangeFor, readBudgetView } = await import('../../src/renderer/Budget.js');
const { accountsInUse, budgetTargetKey, latestOnly, listedAccounts, readAccounts, readFor } = await import('../../src/renderer/BusinessBudget.js');
const { ActivityRow } = await import('../../src/renderer/chat/Rounds.js');
const { readableItem } = await import('../../src/renderer/chat/ItemText.js');
const { chatRole, companyKey, namedRoles, roleName } = await import('../../src/renderer/names.js');
const { DecisionCardBody } = await import('../../src/renderer/approval/DecisionCard.js');
const { ItemCard } = await import('../../src/renderer/OwnerItems.js');

const company = { deviceId: 'mac-1', instanceId: 'dev-1', worldId: 'company-1' };
const at = (roleId: string): RoleAddress => ({ ...company, roleId });
const holder = { deviceId: 'mac-1', instanceId: 'dev-1' };
const workerId = 'b49276b4-4d2b-47bd-a437-e22fd550d8cf';
const worker = at(workerId);
const roster: RoleSummary[] = [
  { address: at('ceo'), displayName: 'CEO' }, { address: at('leader'), displayName: 'Leader' }, { address: at('pm'), displayName: 'PM' },
];
const round = (role: RoleAddress, n: number) => ({ role, occupancyGeneration: 1, sessionId: `s-${n}`, roundId: `r-${n}`, attemptId: `a-${n}` });
const binding = (role: RoleAddress, n: number, businessId: string, accountRef: string, accountWindowIds: string[]): RoundBinding => ({
  accountConfigVersion: 'v1', accountRef, accountWindowIds, scope: 'node', worldId: role.worldId, scopeId: businessId, driverVersion: 'd1', execution: holder, grantVersion: 1,
  model: 'claude', relationVersion: 1, ruleVersion: 1, settingsVersion: 'settings-1', round: round(role, n),
} as RoundBinding);
const decode = (html: string) => html.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

// ---- 1. The budget page lists the account windows of the accounts the business runs on, with no round running.

const usd = (kind: 'node' | 'world', scopeId: string, used: number, limit?: number): LedgerBalance => ({
  scope: { kind, scopeId, currency: 'USD' }, used, reserved: 0, correction: 0, limitVersion: limit === undefined ? 0 : 3,
  ...(limit === undefined ? {} : { limit }),
});
const window = (accountRef: string, windowId: string, used: number, limit: number): LedgerBalance => ({
  scope: { kind: 'accountWindow', scopeId: accountRef, windowId }, used, reserved: 0, correction: 0, limit, limitVersion: 2,
  basis: { kind: 'reported', sourceRef: 'claude-rate-limit', observedAtMs: Date.UTC(2026, 11, 3, 4) },
});
// budget.read returns only the windows of the account it was asked about, as readBudget does.
const windows: Record<string, LedgerBalance[]> = {
  'acct-main': [window('acct-main', 'five_hour', 1300, 10_000), window('acct-main', 'seven_day', 400, 10_000)],
  'acct-spare': [],
};
const read = (accountRef?: string): BudgetSnapshot => ({
  node: usd('node', 'business', 2_200_000, 5_000_000), world: usd('world', company.worldId, 2_400_000),
  accountWindows: accountRef === undefined ? [] : windows[accountRef] ?? [], commitSequence: 1337,
});

function workApi(failRole?: string): { api: WorkApi; asked: string[] } {
  const asked: string[] = [];
  const statuses: Record<string, RoundBinding | undefined> = {
    // The leader's last round ended (idle): its binding still names the account.
    leader: binding(at('leader'), 1, 'business', 'acct-main', ['five_hour', 'seven_day']),
    pm: binding(at('pm'), 2, 'business', 'acct-main', ['five_hour']),
    // Another business's round on another account is not this page's.
    ceo: binding(at('ceo'), 3, 'business-2', 'acct-other', ['five_hour']),
  };
  const api = {
    query: async (request: { method: string; target: RoleAddress; params: { cursor?: string } }) => {
      asked.push(`${request.method} ${request.target.roleId ?? request.target.worldId} ${request.params.cursor ?? ''}`.trim());
      if (request.method === 'organization.listWorkers') {
        // Two pages: a closed worker whose last round had no quota window comes on the second.
        const view = (role: RoleAddress, archived: boolean, last?: RoundBinding) => ({
          conversationId: `owner/${role.roleId}`, displayName: '补验 Worker',
          worker: { role, initiatorRole: at('leader'), presetRoleKey: 'worker', archived, scope: 'node', worldId: company.worldId, scopeId: 'business', version: 2 },
          occupancy: { role, paused: false, commitSequence: 900, ...(last && { attempt: { state: 'idle', binding: last } }) },
        });
        return request.params.cursor === undefined
          ? { ok: true, value: { workers: [view(at('worker-new'), false)], position: { nextCursor: 'p2' } } }
          : { ok: true, value: { workers: [view(worker, true, binding(worker, 4, 'business', 'acct-spare', []))], position: {} } };
      }
      if (request.target.roleId === failRole) {
        return { ok: false, error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: 'c' } };
      }
      const last = statuses[request.target.roleId];
      return { ok: true, value: { role: request.target, paused: false, commitSequence: 900, ...(last && { attempt: { state: 'idle', binding: last } }) } };
    },
    command: async () => { throw new Error('not used'); },
  } as unknown as WorkApi;
  return { api, asked };
}

it('finds the accounts a business runs on from each role and worker latest round, with no round running', async () => {
  const { api, asked } = workApi();
  const found = await readAccounts(api, company, roster, 'business');
  expect(found).toEqual({ accounts: [
    { accountRef: 'acct-main', windowIds: ['five_hour', 'seven_day'] },
    { accountRef: 'acct-spare', windowIds: [] },
  ] });
  expect(asked.sort()).toEqual([
    'occupancy.status ceo', 'occupancy.status leader', 'occupancy.status pm',
    `organization.listWorkers ${company.worldId}`, `organization.listWorkers ${company.worldId} p2`,
  ].sort());

  // A status that could not be read is said, with the accounts from the reads that worked.
  const partial = await readAccounts(workApi('leader').api, company, roster, 'business');
  expect(partial.error?.code).toBe('HOST_OFFLINE');
  expect(partial.accounts).toEqual([{ accountRef: 'acct-main', windowIds: ['five_hour'] }, { accountRef: 'acct-spare', windowIds: [] }]);

  expect(accountsInUse([undefined], 'business')).toEqual([]);
});

it('reads the budget once per account in use and lists every window with its limit to change', async () => {
  const calls: BudgetSource[] = [];
  const owner = {
    budget: async (source: BudgetSource) => {
      calls.push(source);
      return { ok: true as const, value: { company, snapshot: read('params' in source ? source.params.accountRef : undefined) } };
    },
  };
  const source: BudgetSource = { company, params: { scope: 'node', worldId: company.worldId, scopeId: 'business' } };
  const accounts = [{ accountRef: 'acct-main', windowIds: ['five_hour', 'seven_day'] }, { accountRef: 'acct-spare', windowIds: [] }];
  const outcome = await readBudgetView(owner, source, accounts);
  expect(calls).toEqual([
    { company, params: { scope: 'node', worldId: company.worldId, scopeId: 'business', accountRef: 'acct-main' } },
    { company, params: { scope: 'node', worldId: company.worldId, scopeId: 'business', accountRef: 'acct-spare' } },
  ]);
  expect(outcome.ok).toBe(true);
  const view = outcome.ok ? outcome.value : undefined;
  expect(view?.snapshot?.accountWindows.map(balance => balance.scope)).toEqual([
    { kind: 'accountWindow', scopeId: 'acct-main', windowId: 'five_hour' },
    { kind: 'accountWindow', scopeId: 'acct-main', windowId: 'seven_day' },
  ]);

  const edits: LedgerBalance[] = [];
  const html = renderToStaticMarkup(<BudgetBody view={view!} accounts={accounts} locale="zh" onEdit={balance => edits.push(balance)} />);
  expect(html).toContain('本业务在用的账号：acct-main、acct-spare（取自各岗位和 Worker 最近一轮）');
  expect(html).toContain('账号 acct-spare 跑的轮没有额度窗口，账号额度这道刹车对它不适用。');
  expect(html).toContain('<strong>账号 acct-main · five_hour</strong><p>已用 13.00% · 在途预留 0.00% · 上限 100.00% · 已用加在途占上限 13%</p>');
  expect(html).toContain('<strong>账号 acct-main · seven_day</strong>');
  // Every ledger line, the two windows included, has its own 改上限. The change goes through the owner confirmation.
  expect(html.match(/改上限/g)).toHaveLength(4);
  const change = limitChangeFor(company, view!.snapshot!.accountWindows[0]!, 2000, 'command-1');
  expect(change).toEqual({
    operation: 'budget.setLimit', commandId: 'command-1', company, expectedVersion: 2,
    params: { limit: { scope: { kind: 'accountWindow', scopeId: 'acct-main', windowId: 'five_hour' }, limit: 2000 } },
  });

  // No account in use: one read as before, and the page says why there is no window.
  calls.length = 0;
  const none = await readBudgetView(owner, source, []);
  expect(calls).toEqual([source]);
  expect(renderToStaticMarkup(<BudgetBody view={none.ok ? none.value : { company }} accounts={[]} locale="zh" />))
    .toContain('本业务还没有岗位或 Worker 跑过轮，没有在用的账号，所以没有账号额度账。');

  // Any failed read fails the view: nothing half-read is shown as the whole.
  const error: CommandError = { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: 'c' };
  const failing = { budget: async (one: BudgetSource) =>
    'params' in one && one.params.accountRef === 'acct-spare' ? { ok: false as const, error } : owner.budget(one) };
  expect(await readBudgetView(failing, source, accounts)).toEqual({ ok: false, error });

  // A role's round view is unchanged: no account line, one read.
  calls.length = 0;
  await readBudgetView(owner, { role: at('pm') });
  expect(calls).toEqual([{ role: at('pm') }]);
  expect(renderToStaticMarkup(<BudgetBody view={{ company }} locale="zh" />)).not.toContain('在用的账号');
});

// ---- 2. Round items that are recorded facts read as a sentence, with the raw record folded under it.

const r = round(worker, 9);
let seq = 400;
const item = (activity: ActivityDetail, body: unknown): RoundActivityItem => {
  seq += 1;
  return { round: r, holder, sourceId: `src-${seq}`, recordId: `rec-${seq}`, commitSequence: seq, activity,
    body: typeof body === 'string' ? body : JSON.stringify(body) };
};
const letter = 'a. 先领单。\nb. 在工作树里新建 fixtures/acceptance/s1b-worker.txt。';
const actionId = '["a-9","action","s/1","toolu_01"]';

// Bodies in the shapes the engine wrote in the Stage-1 acceptance (accept-s1b evidence/rounds-*.json).
const cases: [RoundActivityItem, string, string?][] = [
  [item({ kind: 'intervention' }, { state: 'vendorAccepted', round: r, evidenceRef: 'vs/u1', messageId: 's1b-dispatch-msg-1', body: letter }),
    '已送达，厂商已接收 · 消息号 s1b-dispatch-msg-1', letter],
  [item({ kind: 'intervention' }, { state: 'consumed', round: r, evidenceRef: 'vs/u2', messageId: 'm-2', body: '先别动 main' }),
    '已送达，已进入这一轮 · 消息号 m-2', '先别动 main'],
  [item({ kind: 'intervention' }, { state: 'dispatching', round: r, messageId: 'm-3', body: 'x' }), '还没送达，正在交给厂商 · 消息号 m-3', 'x'],
  [item({ kind: 'interrupt' }, { commandId: 'c-1', round: r, cancelState: 'vendorAcknowledged', replyRef: 'rep', terminal: { state: 'interrupted' } }),
    '打断：厂商已应答取消 · 这一轮被打断后结束'],
  [item({ kind: 'approval' }, { approvalId: `approval/${actionId}`, decisionId: 'a1a9', itemId: `approval.item/${actionId}` }), '老板已批准这次动作'],
  [item({ kind: 'approval' }, { approvalId: 'ap', actionId, decisionId: 'a1a9', consumptionId: 'd6e4', commandId: 'mt/1', consumedAtMs: 1, dispatchState: 'releasedUnconfirmed' }),
    '批准已用在这次动作上（只能用一次），已放行原调用，结果还没确认'],
  [item({ kind: 'approval' }, { actionId, consumptionId: 'd6e4', state: 'confirmed', resultCommit: '0ef7603759e478a6b9c77dc2e88df29f9b693e51',
    evidenceRef: 'https://github.com/chaunyzhang/rawdesk-sandbox/commit/0ef7603' }),
  '动作已执行，结果已确认 · 提交 0ef7603', 'https://github.com/chaunyzhang/rawdesk-sandbox/commit/0ef7603'],
  [item({ kind: 'approval' }, { decisionId: 'd', approvalId: 'ap', actionId, outcome: 'rejected', reason: '先跑测试' }), '老板已驳回这次动作', '先跑测试'],
  [item({ kind: 'terminal' }, { kind: 'driver.terminal', target: { round: r }, sourceRef: 'v/1', state: 'completed', activityVersion: 1, finalText: '都做完了' }),
    '这一轮正常结束'],
  [item({ kind: 'terminal' }, { kind: 'driver.terminal', target: { round: r }, sourceRef: 'v/2', state: 'failed', error: { code: 'VENDOR', vendorReason: 'rate limited' } }),
    '这一轮失败结束', 'rate limited'],
  [item({ kind: 'command', toolName: 'Bash', toolCallId: 'toolu_02' }, { kind: 'driver.toolRequest', target: { round: r }, toolName: 'Bash', toolCallId: 'toolu_02', input: { command: 'ls' } }),
    '驱动记下的工具请求：Bash'],
  [item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50, session_id: 's' }), '在思考（约 50 个 token）'],
  [item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'vcs_state_changed', kind: 'push', branch: 's1b-worker', cwd: '/tmp/w' }), '推送了分支 s1b-worker'],
  [item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'code_change_published', provider: 'github', url: 'https://github.com/Chaunyzhang/rawdesk-sandbox/pull/12',
    repo: 'Chaunyzhang/rawdesk-sandbox', identifier: '12', action: 'created', branch: 's1b-worker' }),
  '新建了代码变更 #12（Chaunyzhang/rawdesk-sandbox）', 'https://github.com/Chaunyzhang/rawdesk-sandbox/pull/12'],
  [item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'some_new_event' }), '厂商事件：some_new_event'],
  [item({ kind: 'backgroundTask', taskId: 'bwbl' }, { task_id: 'bwbl', run_id: 'r', task_type: 'local_bash', description: 'sleep 20 && echo done' }),
    '后台任务：sleep 20 && echo done'],
  [item({ kind: 'backgroundTask', taskId: 'bwbl', toolCallId: 'toolu_03' }, { type: 'system', subtype: 'task_started', task_id: 'bwbl', description: 'sleep 20 && echo done', is_backgrounded: true }),
    '后台任务开始：sleep 20 && echo done'],
  [item({ kind: 'backgroundTask', taskId: 'a08' }, { type: 'system', subtype: 'task_updated', task_id: 'a08', patch: { status: 'completed', end_time: 1 } }), '任务已完成'],
  [item({ kind: 'backgroundTask', taskId: 'a08', toolCallId: 'toolu_04' }, { type: 'system', subtype: 'task_notification', task_id: 'a08', status: 'completed',
    output_file: '/tmp/a08.output', summary: '是的，文件只有一行。' }), '任务已完成', '是的，文件只有一行。'],
  [item({ kind: 'backgroundTask', taskId: 'bwbl' }, { subtype: 'background_tasks_changed', removed: 'bwbl' }), '后台任务 bwbl 已移出列表'],
  [item({ kind: 'subagent', taskId: 'a08', toolCallId: 'toolu_04' }, { type: 'system', subtype: 'task_started', task_id: 'a08', description: '核对文件行数',
    subagent_type: 'general-purpose', prompt: '只读核对文件是否只有一行' }), '子代理开始：核对文件行数', '只读核对文件是否只有一行'],
];

it('shows a recorded fact as a short sentence the owner can read, with the raw record folded and kept whole', () => {
  for (const [shown, sentence, detail] of cases) {
    expect(readableItem(shown, 'zh'), shown.body).toEqual(detail === undefined ? { text: sentence } : { text: sentence, detail });
    const html = decode(renderToStaticMarkup(<ActivityRow item={shown} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />));
    expect(html).toContain(`<p style="margin:0">${sentence}</p>`);
    if (detail !== undefined) expect(html).toContain(detail);
    // The raw record is under 原始内容, whole, and not shown open as the item's text.
    expect(html).toContain(`<details><summary>原始内容</summary><pre style="white-space:pre-wrap;margin:0">${shown.body}</pre></details>`);
    expect(html.indexOf(shown.body)).toBeGreaterThan(html.indexOf('<summary>原始内容</summary>'));
    // 纠正 and 查看原话 stay on the item.
    expect(html).toContain('>纠正</button>');
    expect(html).toContain('>查看原话</button>');
  }
});

it('keeps text, tool input and output, and facts of an unknown shape as they are', () => {
  const kept = [
    item({ kind: 'speech' }, '{"looks":"like json"}'),
    item({ kind: 'toolCall', toolName: 'ToolSearch', toolCallId: 't1' }, { query: 'select:mcp__rawdesk__assignments_claim', max_results: 5 }),
    item({ kind: 'command', toolName: 'Bash', toolCallId: 't2' }, { command: 'git status --short' }),
    item({ kind: 'subagent', toolName: 'Agent', toolCallId: 't3' }, { description: '核对文件行数', prompt: '只读核对', subagent_type: 'general-purpose' }),
    item({ kind: 'toolResult', toolCallId: 't2' }, { commandId: 'c', status: 'failed', error: { code: 'WRITE_CONFLICT' } }),
    item({ kind: 'intervention' }, '老板直接回复：合并完成后，请在回复里写上合并提交号的前 7 位。'),
    item({ kind: 'intervention' }, { state: 'someFutureState', messageId: 'm' }),
    item({ kind: 'approval' }, '申请批准 git.merge'),
    item({ kind: 'backgroundTask', taskId: 'bg' }, { status: 'running', command: 'sleep 30' }),
  ];
  for (const shown of kept) {
    expect(readableItem(shown, 'zh'), shown.body).toBeUndefined();
    const html = decode(renderToStaticMarkup(<ActivityRow item={shown} locale="zh" onCorrect={() => {}} onOpenOriginal={() => {}} />));
    expect(html).not.toContain('原始内容');
    expect(html).toContain(shown.body);
  }
});

// ---- 3. A role or worker is shown by name; the id is added only to tell two of the same name apart.

const named: RoleSummary[] = [...roster, { address: worker, displayName: '补验 Worker' }];

it('names a role or worker, and adds the id only for a shared name', () => {
  expect(roleName(named, worker)).toBe('补验 Worker');
  expect(roleName(named, at('leader'))).toBe('Leader');
  const twins = [...named, { address: at('w-2'), displayName: '补验 Worker' }];
  expect(roleName(twins, worker)).toBe(`补验 Worker · ${workerId}`);
  expect(roleName(twins, at('w-2'))).toBe('补验 Worker · w-2');
  expect(roleName(twins, at('leader'))).toBe('Leader');
  // An id in no list has no name to show.
  expect(roleName(named, at('gone'))).toBe('gone');
});

const action: OriginalSource = {
  scope: 'world', worldId: company.worldId,
  sourceId: '["a-9","action","s/1","toolu_01"]', originalRef: 'toolu_01', commandId: 'c-0', causeId: 'm-0', holder, round: r, settingsVersion: 'settings-1',
};
const card = {
  approval: { approvalId: 'approval-1', actionId: 'action-1', itemId: 'item-9', state: 'pending' },
  version: 1, round: r, report: '', options: ['说明一下改动'],
  action: {
    bindingDigest: 'd'.repeat(64), coverage: [],
    binding: {
      actionId: 'action-1', originalAction: action, scope: 'node', worldId: company.worldId, scopeId: 'business', execution: holder,
      mailbox: { conversationId: `owner/${workerId}`, messageId: 'm-5', role: worker },
      request: { kind: 'vendor', vendorRequestId: 'v-1', toolCallId: 'toolu_01', target: { round: r, vendorConnectionGeneration: 1, vendorSessionId: 'vs' } },
      operation: 'git.merge', parameterDigest: 'c'.repeat(64), grantVersion: 1, ruleVersion: 1, expiresAtMs: 0,
      target: { kind: 'pullRequestMerge', pullRequest: { repository: 'Chaunyzhang/rawdesk-sandbox', number: 12 }, targetBranch: 'main', headSha: 'a'.repeat(40), strategy: 'merge' },
    },
  },
} as unknown as ApprovalCard;

it('shows the worker name on the card and the owner item, not its role id', () => {
  const html = renderToStaticMarkup(
    <DecisionCardBody
      card={card} roles={named} locale="zh" reason="" onReason={() => {}} onOpenMessage={() => {}} onOpenAction={() => {}}
      reply={{ text: '', sending: false, onText: () => {}, onOption: () => {}, onSend: () => {} }}
    />,
  );
  expect(html).toContain('点选项或回复会发信给 补验 Worker，不算批准。');
  expect(html).toContain('<dt>原岗</dt><dd>补验 Worker · 原轮 r-9</dd>');
  expect(html).not.toContain(workerId);

  const item = renderToStaticMarkup(<ItemCard item={{
    itemId: 'item-9', kind: 'approval', visibility: 'owner', scope: 'node', worldId: company.worldId, scopeId: 'business', sourceRole: worker,
    conversationId: `owner/${workerId}`, sourceId: 'action-1', body: '申请批准 git.merge', status: 'open',
  } as never} roles={named} locale="zh" />);
  expect(item).toContain('<strong>审批</strong> · 待处理 · 来自 补验 Worker · 和老板的对话</header>');
  expect(item).not.toContain(workerId);
});

// ---- Review round 2 (Neon 2047).

// 1. The chat heading is named from the current list, by the same rule, and only from the company on screen.
it('names the chat from the current list, so a worker opened before its name was read gets it, and twins get the id', () => {
  const opened = { address: worker, displayName: workerId };
  // The worker list is not read yet: the page keeps what it was opened with.
  const before = namedRoles(roster, undefined, company);
  expect(chatRole(before, workerId, opened)).toBe(opened);
  // Read later: the same page now shows the name.
  const read = { companyKey: companyKey(company), workers: [{ address: worker, displayName: '补验 Worker' }] };
  const after = namedRoles(roster, read, company);
  expect(chatRole(after, workerId, opened)).toEqual({ address: worker, displayName: '补验 Worker' });
  // Opened from the Worker page with "name · id": the heading uses the same rule as everywhere else.
  expect(chatRole(after, workerId, { address: worker, displayName: `补验 Worker · ${workerId}` })?.displayName).toBe('补验 Worker');
  // Two workers of the same name: each gets its id.
  const twins = namedRoles(roster, { ...read, workers: [...read.workers, { address: at('w-2'), displayName: '补验 Worker' }] }, company);
  expect(chatRole(twins, workerId, opened)?.displayName).toBe(`补验 Worker · ${workerId}`);
  expect(chatRole(twins, 'leader', undefined)?.displayName).toBe('Leader');
  // A roster role listed again as a worker is listed once.
  expect(namedRoles(roster, { ...read, workers: [{ address: at('leader'), displayName: 'Leader' }] }, company)).toEqual(roster);
  // A list read for another company names nothing here.
  const other = { ...company, worldId: 'company-2' };
  expect(namedRoles(roster, read, other)).toEqual(roster);
  expect(chatRole(namedRoles(roster, read, other), workerId, opened)).toBe(opened);
  expect(namedRoles(roster, read, undefined)).toEqual(roster);
  // No page role and no match: nothing selected.
  expect(chatRole(after, undefined, undefined)).toBeUndefined();
});

// 2. Status reads failed and no account was found: whether anything ran is unknown, so "nothing ran" is not said.
it('does not say no round ran when the status reads failed and found no account', async () => {
  const offline: CommandError = { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: 'c' };
  const down = { query: async () => ({ ok: false, error: offline }), command: async () => { throw new Error('not used'); } } as unknown as WorkApi;
  const found = await readAccounts(down, company, roster, 'business');
  expect(found).toEqual({ accounts: [], error: offline });
  const key = budgetTargetKey(company, 'business');
  expect(listedAccounts({ key, ...found })).toBeUndefined();
  // Without accounts the ledger reads the business once and shows no account line at all.
  const owner = { budget: async () => ({ ok: true as const, value: { company, snapshot: read() } }) };
  const view = await readBudgetView(owner, { company, params: { scope: 'node', worldId: company.worldId, scopeId: 'business' } }, listedAccounts({ key, ...found }));
  const html = renderToStaticMarkup(<BudgetBody view={view.ok ? view.value : { company }} accounts={listedAccounts({ key, ...found })} locale="zh" />);
  expect(html).not.toContain('还没有岗位或 Worker 跑过轮');
  expect(html).not.toContain('在用的账号');
  expect(html).toContain('业务预算 business');
  // Reads that worked still list what they found; a clean read with nothing found says nothing ran.
  const some = { key, accounts: [{ accountRef: 'acct-main', windowIds: ['five_hour'] }], error: offline };
  expect(listedAccounts(some)).toEqual(some.accounts);
  expect(listedAccounts({ key, accounts: [] })).toEqual([]);
});

// 3. Only the latest read is shown, and only for the company and business on screen.
it('takes only the latest accounts read, and never shows a read for another company or business', async () => {
  const gate = latestOnly();
  const shown: string[] = [];
  let release: (value: string) => void = () => {};
  const slow = new Promise<string>(resolve => { release = resolve; });
  const load = async (answer: Promise<string>) => {
    const latest = gate.start();
    const value = await answer;
    if (latest()) shown.push(value);
  };
  // 重新读取 pressed while the first read is still out: the first answer arrives last and is dropped.
  const first = load(slow);
  await load(Promise.resolve('second'));
  release('first');
  await first;
  expect(shown).toEqual(['second']);
  // After the page closes or its target changes, nothing earlier is taken.
  const late = load(new Promise(resolve => setTimeout(() => resolve('after stop'), 1)));
  gate.stop();
  await late;
  expect(shown).toEqual(['second']);

  const key = budgetTargetKey(company, 'business');
  const stored = { key, accounts: [{ accountRef: 'acct-main', windowIds: [] }] };
  expect(readFor(stored, key)).toBe(stored);
  expect(readFor(stored, budgetTargetKey({ ...company, worldId: 'company-2' }, 'business'))).toBeUndefined();
  expect(readFor(stored, budgetTargetKey(company, 'business-2'))).toBeUndefined();
  expect(readFor(undefined, key)).toBeUndefined();
});

// 4. A subagent call with a tool name is the tool's own input, even when that input has type or subtype fields.
it('keeps a subagent tool call input as it is', () => {
  const call = item({ kind: 'subagent', toolName: 'Agent', toolCallId: 't9' }, { type: 'system', subtype: 'task_started', description: 'x', prompt: 'p' });
  expect(readableItem(call, 'zh')).toBeUndefined();
  const typed = item({ kind: 'subagent', toolName: 'Task', toolCallId: 't10' }, { description: '核对', prompt: 'p', type: 'research' });
  expect(readableItem(typed, 'zh')).toBeUndefined();
  // The vendor's own task_started event for the subagent carries no tool name and still reads as a sentence.
  const event = item({ kind: 'subagent', taskId: 'a1', toolCallId: 't9' }, { type: 'system', subtype: 'task_started', description: '核对', prompt: 'p' });
  expect(readableItem(event, 'zh')).toEqual({ text: '子代理开始：核对', detail: 'p' });
});

// 5. An approval record with another outcome is not read as approved; vendor wording never shows undefined.
it('reads only known approval outcomes and words repository events without undefined', () => {
  expect(readableItem(item({ kind: 'approval' }, { approvalId: 'ap', decisionId: 'd', actionId, outcome: 'expired' }), 'zh')).toBeUndefined();
  expect(readableItem(item({ kind: 'approval' }, { approvalId: 'ap', decisionId: 'd', actionId, outcome: 'approved' }), 'zh')).toEqual({ text: '老板已批准这次动作' });
  const published = (body: Record<string, unknown>) => readableItem(item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'code_change_published', ...body }), 'zh')?.text;
  const repo = 'Chaunyzhang/rawdesk-sandbox';
  expect(published({ action: 'updated', repo, identifier: '12' })).toBe(`更新了代码变更 #12（${repo}）`);
  expect(published({ action: 'merged', repo, identifier: '12' })).toBe(`合并了代码变更 #12（${repo}）`);
  expect(published({ action: 'labeled', repo, identifier: '12' })).toBe(`代码变更 #12（${repo}）：labeled`);
  expect(published({ repo, identifier: '12' })).toBe(`厂商报告了代码变更 #12（${repo}），没说是什么动作`);
  expect(published({ action: 'created' })).toBe('新建了代码变更');
  const vcs = (body: Record<string, unknown>) => readableItem(item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'vcs_state_changed', ...body }), 'zh')?.text;
  expect(vcs({ kind: 'commit' })).toBe('代码仓库有变化：commit');
  expect(vcs({})).toBe('代码仓库有变化');
  for (const body of [{}, { action: 'x' }, { identifier: 3 }]) {
    expect(published(body)).not.toContain('undefined');
    expect(readableItem(item({ kind: 'vendorEvent' }, { type: 'system', subtype: 'code_change_published', ...body }), 'en')?.text).not.toContain('undefined');
  }
});
