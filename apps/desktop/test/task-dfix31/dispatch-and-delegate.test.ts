import { expect, it } from 'vitest';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import type { SystemMessage } from '@rawdesk/contracts/owner';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { sampleTimeline, item, occupancy, roundRef, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { dispatchReceiptsIn, dispatchedIn, isDispatch } from '../../src/ui/features/desk/dispatch.js';
import { assignmentView, chatView, dispatchState, dispatchStatus } from '../../src/ui/features/desk/view.js';
import { workText } from '../../src/ui/features/desk/work-text.js';

const base = worlds.typical;
const roleId = base.chat.roleId;
const ref = roundRef(roleId, 310);
const leader = base.organization.worlds[0]!.roles.find((r) => r.address.roleId !== roleId)!;
let n = 0;
const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}) =>
  item(ref, n++, kind, body, extra);

const makeAssignment = (assignmentId: string, more: Partial<AssignmentView> = {}): AssignmentView => ({
  version: 1,
  assignment: {
    assignmentId,
    dispatchCommandId: 'c-1',
    scope: 'world',
    worldId: base.organization.worlds[0]!.world.worldId,
    offeredTo: leader.address,
    origin: { role: base.organization.worlds[0]!.roles[0]!.address, conversationId: 'direct/x', messageId: 'm-1' },
    workspace: { ownerDeviceId: 'device-1', rootId: 'root-1', relativePath: '.' },
  },
  worktrees: [],
  deliveries: [],
  ...more,
});

const withRound = (items: RoundActivityItem[], extra: Partial<World> = {}): World => ({
  ...base,
  ...extra,
  chat: { ...base.chat, timeline: sampleTimeline([{ round: ref, state: 'inRound', items, unavailable: [] }]) },
});

const roundWork = (w: World) => chatView(w).rounds.find((r) => r.id === ref.roundId)!.work;

it('marks a newly delegated temporary worker (claimed: true) as waiting when its agent is not ready, and clears once ready or running', () => {
  const worker = { ...leader.address, roleId: 'worker-new-1' };
  const delegateResult = {
    worker,
    displayName: '排查登录问题',
    created: true,
    assignmentId: 'a-del-1',
    conversationId: 'direct/del-1',
    claimed: true,
    reasonCode: 'notConnected' as const,
    reason: '这个岗位没连 Agent，连上后自动开工。',
  };
  const items = [
    at('toolCall', JSON.stringify({ params: { task: '排查登录问题', prompt: '检查日志' } }), {
      toolName: 'mcp__rawdesk__assignments_delegate',
      toolCallId: 'del-1',
    }),
    at('toolResult', JSON.stringify([{ type: 'text', text: JSON.stringify({ status: 'applied', result: delegateResult }) }]), {
      toolName: 'mcp__rawdesk__assignments_delegate',
      toolCallId: 'del-1',
    }),
  ];
  const claimed = makeAssignment('a-del-1', {
    state: { assignmentId: 'a-del-1', status: 'claimed', assignee: worker, version: 2 },
  });

  // 1) 新建临时 Worker 已自动 claimed，但 agents 绑定是 missing / suspectedIdentityChange：不能误判为“进行中”
  const missingRow = roundWork(
    withRound(items, {
      dispatches: new Map([['a-del-1', claimed]]),
      agents: new Map([[worker.roleId, 'missing']]),
      occupancy: new Map([[worker.roleId, occupancy(worker.roleId, 'none')]]),
    }),
  )[0]!;
  expect(missingRow.dispatch).toMatchObject({
    state: 'waiting',
    text: '等待连接 Agent',
    reasonCode: 'notConnected',
    reason: '这个岗位没连 Agent，连上后自动开工。',
  });

  const suspectedRow = roundWork(
    withRound(items, {
      dispatches: new Map([['a-del-1', claimed]]),
      agents: new Map([[worker.roleId, 'suspectedIdentityChange']]),
      occupancy: new Map([[worker.roleId, occupancy(worker.roleId, 'none')]]),
    }),
  )[0]!;
  expect(suspectedRow.dispatch).toMatchObject({ state: 'waiting', text: 'Agent 不可用', reasonCode: 'agentUnavailable' });

  // 2) 老板给它连上 Agent（agents -> explicit）：旧回执里的 notConnected 失效，恢复“进行中”
  const connectedRow = roundWork(
    withRound(items, {
      dispatches: new Map([['a-del-1', claimed]]),
      agents: new Map([[worker.roleId, 'explicit']]),
      occupancy: new Map([[worker.roleId, occupancy(worker.roleId, 'none')]]),
    }),
  )[0]!;
  expect(connectedRow.dispatch).toEqual({ state: 'claimed', text: '进行中' });
});

it('reads loginRequired, quotaExhausted (with/without retryAtMs), and rateLimited from DelegateResult and AssignmentView, drops expired/worked reasons, and formats cross-day dates', () => {
  const worker = { ...leader.address, roleId: 'worker-quota-1' };
  const now = new Date(2026, 11, 8, 14, 0).getTime();
  const retryAtMs = new Date(2026, 11, 8, 15, 30).getTime();
  const claimed = makeAssignment('a-q-1', {
    state: { assignmentId: 'a-q-1', status: 'claimed', assignee: worker, version: 2 },
  });
  const idleWorld = {
    now,
    agents: new Map([[worker.roleId, 'explicit' as const]]),
    occupancy: new Map([[worker.roleId, occupancy(worker.roleId, 'none')]]),
  };

  // loginRequired via DelegateResult receipt
  expect(
    dispatchStatus(idleWorld, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'loginRequired',
      reason: '这个岗位的 Agent 还没登录，老板登录后自动开工。',
    }),
  ).toMatchObject({ state: 'waiting', text: '需重新登录', reasonCode: 'loginRequired' });

  // quotaExhausted with retryAtMs directly on AssignmentView (per main work.json), same day
  const quotaWithTime = {
    ...claimed,
    reasonCode: 'quotaExhausted' as const,
    reason: '这个岗位的 Agent 额度用完了，预计 15点30分恢复，恢复后自动开工。',
    retryAtMs,
  };
  expect(dispatchState(idleWorld, quotaWithTime)).toBe('waiting');
  expect(dispatchStatus(idleWorld, quotaWithTime)).toMatchObject({
    state: 'waiting',
    text: '额度已用完（预计 15点30分恢复）',
    reasonCode: 'quotaExhausted',
    retryAtMs,
  });

  // 裁决 #2：retryAtMs 已经过去（<= now）时不再显示“预计 X点X分恢复”，也不保留过期 retryAtMs
  const expiredRetry = new Date(2026, 11, 8, 13, 0).getTime();
  const expiredStatus = dispatchStatus(idleWorld, claimed, {
    assignmentId: 'a-q-1',
    worker,
    claimed: true,
    reasonCode: 'rateLimited',
    reason: '暂时被限流',
    retryAtMs: expiredRetry,
  });
  expect(expiredStatus).toMatchObject({ state: 'waiting', text: '限流中', reasonCode: 'rateLimited' });
  expect(expiredStatus).not.toHaveProperty('retryAtMs');

  // 裁决 #4：恢复时间不是今天时要带上日期（跨天与跨年）
  const tomorrowMs = new Date(2026, 11, 9, 9, 5).getTime();
  expect(
    dispatchStatus(idleWorld, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'quotaExhausted',
      retryAtMs: tomorrowMs,
    }),
  ).toMatchObject({ state: 'waiting', text: '额度已用完（预计 12月9日 9点05分恢复）', reasonCode: 'quotaExhausted', retryAtMs: tomorrowMs });

  const nextYearMs = new Date(2027, 0, 1, 8, 0).getTime();
  expect(
    dispatchStatus(idleWorld, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'rateLimited',
      retryAtMs: nextYearMs,
    }),
  ).toMatchObject({ state: 'waiting', text: '限流中（预计 2027年1月1日 8点00分恢复）', reasonCode: 'rateLimited', retryAtMs: nextYearMs });

  // quotaExhausted without retryAtMs
  expect(
    dispatchStatus(idleWorld, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'quotaExhausted',
      reason: '这个岗位的 Agent 额度用完了，恢复后自动开工。',
    }),
  ).toMatchObject({ state: 'waiting', text: '额度已用完', reasonCode: 'quotaExhausted' });

  // rateLimited
  expect(
    dispatchStatus(idleWorld, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'rateLimited',
      reason: '这个岗位的 Agent 暂时被限流，稍后自动重试。',
    }),
  ).toMatchObject({ state: 'waiting', text: '限流中', reasonCode: 'rateLimited' });

  // Once the worker actually starts running (inRound), stale reasonCode is ignored
  const runningWorld = {
    ...idleWorld,
    occupancy: new Map([[worker.roleId, occupancy(worker.roleId, 'inRound')]]),
  };
  expect(dispatchStatus(runningWorld, quotaWithTime)).toEqual({ state: 'claimed', text: '进行中' });

  // 裁决 #2：岗位跑完一轮停下（released / idle / waitingOwner），单子还没交货时，不再显示回执里的旧未就绪原因
  for (const stoppedState of ['released', 'idle', 'waitingOwner'] as const) {
    const stoppedWorld = {
      ...idleWorld,
      occupancy: new Map([[worker.roleId, occupancy(worker.roleId, stoppedState)]]),
    };
    expect(
      dispatchStatus(stoppedWorld, claimed, {
        assignmentId: 'a-q-1',
        worker,
        claimed: true,
        reasonCode: 'rateLimited',
        reason: '派单时曾限流',
        retryAtMs,
      }),
    ).toEqual({ state: 'claimed', text: '进行中' });
  }
  // RealDesk 记录过派单后已开过工（dispatchesWorked），即使 occupancy 后续为空也不再复现旧回执原因
  expect(
    dispatchStatus({ ...idleWorld, dispatchesWorked: new Set(['a-q-1']) }, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'loginRequired',
      reason: '派单时未登录',
    }),
  ).toEqual({ state: 'claimed', text: '进行中' });
  // 开过工以后若实时状态再次缺 Agent，以实时状态为准（不沿用旧回执的 retryAtMs）
  const stoppedMissing = {
    ...idleWorld,
    agents: new Map([[worker.roleId, 'missing' as const]]),
    occupancy: new Map([[worker.roleId, occupancy(worker.roleId, 'released')]]),
  };
  expect(
    dispatchStatus(stoppedMissing, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'rateLimited',
      reason: '旧原因',
      retryAtMs,
    }),
  ).toEqual({ state: 'waiting', text: '等待连接 Agent', reasonCode: 'notConnected' });

  // Once loginRequired reminder is cleared in systemMessages, stale receipt loginRequired clears too
  const clearedLogin: SystemMessage = {
    itemId: 'sys-login-1',
    category: 'reminder',
    kind: 'execution.ACCOUNT_LOGIN_REQUIRED',
    body: '已恢复',
    details: {},
    sourceRole: worker,
    scope: 'world',
    worldId: worker.worldId,
    createdAtMs: 1,
    updatedAtMs: 2,
    state: 'cleared',
  };
  expect(
    dispatchStatus({ ...idleWorld, systemMessages: [clearedLogin] }, claimed, {
      assignmentId: 'a-q-1',
      worker,
      claimed: true,
      reasonCode: 'loginRequired',
      reason: '未登录',
    }),
  ).toEqual({ state: 'claimed', text: '进行中' });
});

it('recognizes bare Codex and Antigravity RawDesk tool names, unwraps Codex item.result.content, and handles inbox_ask', () => {
  const worker = { ...leader.address, roleId: 'worker-codex' };
  const codexCall = at(
    'toolCall',
    JSON.stringify({
      type: 'mcpToolCall',
      id: 'cx-1',
      server: 'rawdesk',
      tool: 'assignments_delegate',
      arguments: { params: { task: '修构建脚本', prompt: '检查 CI', to: 'pm' } },
    }),
    { toolName: 'assignments_delegate', toolCallId: 'cx-1' },
  );
  const codexResult = at(
    'toolResult',
    JSON.stringify({
      type: 'mcpToolCall',
      id: 'cx-1',
      server: 'rawdesk',
      tool: 'assignments_delegate',
      status: 'completed',
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'applied',
              result: {
                worker,
                displayName: '产品经理',
                created: false,
                assignmentId: 'a-cx-1',
                conversationId: 'direct/cx-1',
                claimed: false,
                reasonCode: 'rateLimited',
                reason: '这个岗位的 Agent 暂时被限流，稍后自动重试。',
              },
            }),
          },
        ],
      },
    }),
    { toolName: 'assignments_delegate', toolCallId: 'cx-1' },
  );
  const codexAsk = at(
    'toolCall',
    JSON.stringify({
      type: 'mcpToolCall',
      id: 'cx-ask',
      server: 'rawdesk',
      tool: 'inbox_ask',
      arguments: { params: { itemId: 'q-cx-1', body: '确认发版？' } },
    }),
    { toolName: 'inbox_ask', toolCallId: 'cx-ask' },
  );

  expect(isDispatch(codexCall)).toBe(true);
  const view = { round: ref, state: 'inRound', items: [codexCall, codexResult, codexAsk], unavailable: [] } as RoundActivityView;
  expect([...dispatchedIn(view)]).toEqual([[codexCall.sourceId, 'a-cx-1']]);
  expect(dispatchReceiptsIn(view).get(codexCall.sourceId)).toMatchObject({
    assignmentId: 'a-cx-1',
    displayName: '产品经理',
    reasonCode: 'rateLimited',
  });

  const resolvedQuestion = {
    itemId: 'q-cx-1',
    round: ref,
    sourceId: 'q-cx-1',
    kind: 'decision',
    body: '确认发版？',
    status: 'resolved' as const,
    sourceRole: { ...leader.address, roleId },
    conversationId: `owner/${roleId}`,
    scope: 'world' as const,
    visibility: 'world' as const,
    worldId: leader.address.worldId,
    responses: [{ kind: 'decision' as const, option: '发版' } as unknown as NonNullable<World['inbox']['items'][number]['responses']>[number]],
  };
  const a = makeAssignment('a-cx-1', { assignment: { ...makeAssignment('a-cx-1').assignment, offeredTo: worker } });
  const chat = chatView(
    withRound([codexCall, codexResult, codexAsk], {
      dispatches: new Map([['a-cx-1', a]]),
      inbox: { ...base.inbox, items: [resolvedQuestion] },
    }),
  );
  const round = chat.rounds.find((r) => r.id === ref.roundId)!;
  // 建议改 #2：to 是预设 key 'pm' 时，优先用回执里的 displayName（产品经理）
  expect(round.work[0]).toMatchObject({
    text: '派给 产品经理：修构建脚本',
    dispatch: { state: 'waiting', text: '限流中', reasonCode: 'rateLimited' },
    roleId: 'worker-codex',
  });
  // 已答卡按引擎轮号挂回原轮
  expect(round.cards.map((c) => [c.id, c.answer])).toEqual([['q-cx-1', '发版']]);
  expect(workText(codexAsk)).toBe('找老板');
});

it('reads toRole for transfers, dispatch.offeredTo for peer dispatches, hides unknown UUID in delegateText, and filters non-local/archived roleId', () => {
  const nameOf = (id: string) => (id === leader.address.roleId ? leader.displayName : id);

  // 建议改 #1：assignments_transfer 读契约字段 toRole
  const transfer = at(
    'toolCall',
    JSON.stringify({ params: { actionId: 'act-1', assignmentId: 'a-1', stateVersion: 1, toRole: leader.address, reason: '改派' } }),
    { toolName: 'assignments_transfer', toolCallId: 'tr-1' },
  );
  expect(workText(transfer, nameOf)).toBe(`转派给 ${leader.displayName}`);

  // 跨世界派单（PeerDispatchParams）在 params.dispatch.offeredTo 下
  const peerRole = { deviceId: 'dev-remote', instanceId: 'inst-remote', worldId: 'world-remote', roleId: 'remote-leader' };
  const peerDispatch = at(
    'toolCall',
    JSON.stringify({ params: { dispatch: { offeredTo: peerRole, body: '协助检查' } } }),
    { toolName: 'mcp__rawdesk__assignments_dispatch', toolCallId: 'peer-1' },
  );
  expect(workText(peerDispatch, nameOf, '远端负责人')).toBe('派单给 远端负责人');

  // 建议改 #2：delegate 的 to 是未知 UUID 时不直接露出原始 UUID
  const uuidDelegate = at(
    'toolCall',
    JSON.stringify({ params: { task: '跑检查', prompt: 'run', to: '00000000-0000-4000-8000-000000000099' } }),
    { toolName: 'assignments_delegate', toolCallId: 'u-1' },
  );
  expect(workText(uuidDelegate, nameOf)).toBe('派给 岗位：跑检查');
  expect(workText(uuidDelegate, nameOf, '核查员')).toBe('派给 核查员：跑检查');

  // 跨世界派单和已归档 Worker 不设置可点击的 roleId；开放派单仅有 claim 时能拿到 claimant roleId
  const peerCall = at('toolCall', JSON.stringify({ params: { dispatch: { offeredTo: peerRole } } }), {
    toolName: 'assignments_dispatch',
    toolCallId: 'p-call',
  });
  const peerRes = at(
    'toolResult',
    JSON.stringify({ status: 'applied', result: { assignment: { assignmentId: 'a-peer', offeredTo: peerRole } } }),
    { toolName: 'assignments_dispatch', toolCallId: 'p-call' },
  );
  const archivedWorker = base.workers.workers[0]!;
  const archCall = at('toolCall', JSON.stringify({ params: { offeredTo: archivedWorker.worker.role } }), {
    toolName: 'assignments_dispatch',
    toolCallId: 'a-call',
  });
  const archRes = at(
    'toolResult',
    JSON.stringify({ status: 'applied', result: { assignment: { assignmentId: 'a-arch', offeredTo: archivedWorker.worker.role } } }),
    { toolName: 'assignments_dispatch', toolCallId: 'a-call' },
  );
  const openCall = at('toolCall', JSON.stringify({ params: { body: '谁有空接一下' } }), {
    toolName: 'assignments_dispatch',
    toolCallId: 'o-call',
  });
  const openRes = at(
    'toolResult',
    JSON.stringify({ status: 'applied', result: { assignment: { assignmentId: 'a-open' } } }),
    { toolName: 'assignments_dispatch', toolCallId: 'o-call' },
  );

  const peerAssign = makeAssignment('a-peer', {
    assignment: { ...makeAssignment('a-peer').assignment, offeredTo: peerRole },
  });
  const archAssign = makeAssignment('a-arch', {
    assignment: { ...makeAssignment('a-arch').assignment, offeredTo: archivedWorker.worker.role },
  });
  const baseOpen = makeAssignment('a-open').assignment;
  const { offeredTo: _omit, ...openAssignmentWithoutOffer } = baseOpen;
  const openAssign = makeAssignment('a-open', {
    assignment: openAssignmentWithoutOffer,
    claim: { assignmentId: 'a-open', claimant: { role: leader.address, occupancyGeneration: 1 }, commandId: 'c-cl', claimVersion: 2 },
  });

  const rows = roundWork(
    withRound([peerCall, peerRes, archCall, archRes, openCall, openRes], {
      workers: {
        ...base.workers,
        workers: base.workers.workers.map((x, idx) => (idx === 0 ? { ...x, worker: { ...x.worker, archived: true } } : x)),
      },
      dispatches: new Map([
        ['a-peer', peerAssign],
        ['a-arch', archAssign],
        ['a-open', openAssign],
      ]),
    }),
  );
  expect(rows[0]).not.toHaveProperty('roleId');
  expect(rows[1]).not.toHaveProperty('roleId');
  expect(rows[2]?.roleId).toBe(leader.address.roleId);
});

it('uses a live startup blocker for a claimed delegate even after prior attempts, then retires the historical receipt', () => {
  const worker = leader.address;
  const info = { toolName: 'assignments_delegate', toolCallId: 'review-call' };
  const items = [
    at('toolCall', JSON.stringify({ params: { task: '复核', to: worker.roleId } }), info),
    at('toolResult', JSON.stringify({ status: 'applied', result: {
      assignmentId: 'review', worker, claimed: true, reasonCode: 'workspaceUnavailable', reason: '工作目录不可用',
    } }), info),
  ];
  const claimed = makeAssignment('review', { state: { assignmentId: 'review', status: 'claimed', assignee: worker, version: 2 } });
  const w = withRound(items, { occupancy: new Map(), agents: new Map(), dispatches: new Map() });
  const status = () => roundWork(w)[0]?.dispatch;
  expect(status()).toMatchObject({ state: 'waiting', text: '工作目录不可用' });
  w.dispatchesWorked = new Set(['review']);
  w.dispatches!.set('review', { ...claimed, reasonCode: 'startFailed', reason: '请检查启动设置。' });
  expect(status()).toMatchObject({ state: 'waiting', text: '岗位启动失败', reason: '请检查启动设置。' });
  w.now = new Date(2026, 11, 11, 13, 0).getTime();
  const retryAtMs = w.now + 60_000;
  w.assignment = { ...claimed, reasonCode: 'workspaceUnavailable', retryAtMs };
  expect(assignmentView(w).blocked).toBe('工作目录不可用（预计 13点01分重试）');
  w.now = retryAtMs;
  expect(assignmentView(w).blocked).toBe('工作目录不可用');
  w.dispatchesWorked.clear();
  w.dispatches!.set('review', claimed);
  w.assignment = claimed;
  expect(assignmentView(w).blocked).toBeUndefined();
  expect(status()).toEqual({ state: 'claimed', text: '进行中' });
});
