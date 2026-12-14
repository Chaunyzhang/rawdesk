import type { Timeline } from '../../src/ui/features/desk/timeline.js';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreatedOrganization, RoleAddress } from '@rawdesk/contracts/base';
import type { RoundActivityItem, RoundActivityView, SpeechDraft } from '@rawdesk/contracts/original';
import type { InboxItem, SystemMessage } from '@rawdesk/contracts/owner';
import type { AssignmentView } from '@rawdesk/contracts/work';
import type { MailUpdate } from '../../src/preload/mail.js';
import { appendDraft, staleDraft } from '../../src/ui/features/desk/draft-gate.js';
import { withDraft } from '../../src/ui/features/desk/timeline.js';
import { item, message, occupancy, position, reportTimeline, roundRef, sampleTimeline } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { chatHistory, chatView, globalReminders, inboxItems, roundStatus } from '../../src/ui/features/desk/view.js';

const worldAddr = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-1' };
const rawRole: RoleAddress = { ...worldAddr, roleId: 'raw' };
const leaderRole: RoleAddress = { ...worldAddr, roleId: 'leader' };

const org: CreatedOrganization = {
  world: worldAddr,
  version: 1,
  workspace: { ownerDeviceId: 'dev-1', rootId: 'r-1', relativePath: '.' },
  roles: [
    { address: rawRole, displayName: 'RAW' },
    { address: leaderRole, displayName: 'Leader' },
  ],
  structure: {
    objects: [
      { subject: { kind: 'world', id: worldAddr.worldId }, version: 1, archived: false, values: { displayName: '我的世界', executionScope: { scope: 'world', worldId: worldAddr.worldId } } },
      { subject: { kind: 'role', id: 'raw' }, version: 1, archived: false, values: { displayName: 'RAW', executionScope: { scope: 'world', worldId: worldAddr.worldId } } },
      { subject: { kind: 'role', id: 'leader' }, version: 1, archived: false, values: { displayName: 'Leader', executionScope: { scope: 'world', worldId: worldAddr.worldId } } },
    ],
  },
};

interface Harness {
  desk: RealDesk;
  push: (update: Partial<MailUpdate>) => void;
  setDraft: (s?: SpeechDraft) => void;
  setRounds: (r: RoundActivityView[]) => void;
  setInbox: (items: InboxItem[]) => void;
  setSystem: (result: { ok: true; value: { messages: SystemMessage[]; position: ReturnType<typeof position> } } | { ok: false; error: { code: 'HOST_OFFLINE'; retry: 'sameCommand'; location: string; correlationId: string } }) => void;
  setAssignment: (id: string, view: AssignmentView) => void;
  setOccupancy: (roleId: string, status: ReturnType<typeof occupancy>) => void;
  holdAssignmentRead: () => () => void;
  counts: { deliveryRead: number; timelineRead: number; orgRead: number; assignmentRead: number };
  commands: unknown[];
  cleanup: () => void;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.useRealTimers();
});

async function flush(n = 30) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

async function mountRealDesk(initial: { capacity?: () => Promise<string[]>; timeline?: (role: RoleAddress, params: { cursor?: string; ifTag?: string }) => Timeline; draft?: SpeechDraft; rounds?: RoundActivityView[]; system?: SystemMessage[]; inbox?: InboxItem[] } = {}): Promise<Harness> {
  vi.useFakeTimers();
  let draft = initial.draft;
  let roundsList: RoundActivityView[] = initial.rounds ?? [];
  let inboxList: InboxItem[] = initial.inbox ?? [];
  let systemResult:
    | { ok: true; value: { messages: SystemMessage[]; position: ReturnType<typeof position> } }
    | { ok: false; error: { code: 'HOST_OFFLINE'; retry: 'sameCommand'; location: string; correlationId: string } } = {
    ok: true,
    value: { messages: initial.system ?? [], position: position('sys') },
  };
  const assignments = new Map<string, AssignmentView>();
  // Both readers report the same persisted world watermark. Mutating an
  // occupation advances it, even if no new chat message was sent.
  let watermark = 1;
  const occupancies = new Map<string, ReturnType<typeof occupancy>>();
  let assignmentGate: Promise<void> | undefined;
  let onUpdate: ((u: MailUpdate) => void) | undefined;
  const counts = { deliveryRead: 0, timelineRead: 0, orgRead: 0, assignmentRead: 0 };

  const commands: unknown[] = [];
  const win: Record<string, unknown> = {
    rawdeskMail: {
      current: async () => ({ ok: true, value: { instanceId: 'inst-1', company: org } }),
      chooseWorkspace: async () => ({ ok: true, value: { instanceId: 'inst-1', company: org } }),
      send: async () => ({ commandId: 'c', status: 'applied', result: {} }),
      follow: (_role: RoleAddress, _view: string, _after: number, cb: (u: MailUpdate) => void) => {
        onUpdate = cb;
        return () => {
          if (onUpdate === cb) onUpdate = undefined;
        };
      },
    },
    rawdeskOwner: {
      inboxList: async () => ({ ok: true, value: { items: inboxList, position: position('in') } }),
      systemMessages: async () => systemResult,
      inboxRead: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      budget: async () => ({ ok: true, value: { company: worldAddr } }),
      grants: async () => ({ ok: true, value: { grants: [], position: position('g') } }),
      prepare: async () => ({ ok: false, error: { code: 'ACCESS_DENIED', retry: 'none', location: 'test', correlationId: '' } }),
      confirm: async () => ({ status: 'cancelled' }),
    },
    rawdeskWork: {
      query: async (req: { method: string; target?: RoleAddress; params: Record<string, unknown> }) => {
        if (req.method === 'organization.listWorkers') return { ok: true, value: { workers: [], position: { ...position('w'), watermark } } };
        const statusFor = (roleId: string) => ({
          ...(occupancies.get(roleId) ?? { occupancyGeneration: 1, paused: false }),
          role: { ...worldAddr, roleId }, commitSequence: watermark,
        });
        if (req.method === 'occupancy.status') return { ok: true, value: statusFor(req.target?.roleId ?? 'raw') };
        if (req.method === 'occupancy.statuses') return { ok: true, value: { statuses: (req.params['roleIds'] as string[]).map(statusFor) } };
        if (req.method === 'assignments.revisions') return { ok: true, value: { revisions: [...assignments.values()].map(a => ({
          assignmentId: a.assignment.assignmentId, version: a.version, stateVersion: a.state?.version ?? 0,
        })) } };
        if (req.method === 'assignments.read') {
          counts.assignmentRead++;
          if (assignmentGate) await assignmentGate;
          const a = assignments.get(String(req.params['assignmentId']));
          return a ? { ok: true, value: a } : { ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } };
        }
        return { ok: true, value: {} };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskIntervention: {
      query: async () => {
        counts.deliveryRead++;
        return { ok: true, value: { messages: [], corrections: [], processed: [], position: position('d') } };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskOriginals: {
      timeline: async (role: RoleAddress, params: { cursor?: string }) => {
        if (initial.timeline && role.roleId === 'raw') return { ok: true, value: structuredClone(initial.timeline(role, params)) };
        counts.timelineRead++;
        return { ok: true, value: { ...sampleTimeline(roundsList), speechDraft: draft } };
      },
    },
    rawdeskApproval: {
      approval: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      rules: async () => ({ ok: true, value: { version: 1, rules: [] } }),
    },
    rawdeskOrganization: {
      query: async (req: { method: string }) => {
        if (req.method === 'organization.read') {
          counts.orgRead++;
          return { ok: true, value: { worlds: [org] } };
        }
        return { ok: true, value: {} };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
      folders: async () => [],
      chooseFolder: async () => ({ ok: true, value: undefined }),
      pickFolder: async () => ({ ok: true, value: undefined }),
    },
    rawdeskHarness: {
      query: async (req: { method: string }) => {
        if (req.method === 'occupancy.capacity' && initial.capacity) return { ok: true, value: {
          execution: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
          queuedLaunchIds: await initial.capacity(),
        } };
        if (req.method === 'agents.bindings') return { ok: true, value: { roles: [] } };
        return { ok: true, value: {} };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskCollaboration: {
      query: async () => ({ ok: true, value: { settings: { enabled: false, sound: false }, version: 1 } }),
      command: async (cmd: unknown) => {
        commands.push(cmd);
        return { commandId: 'c', status: 'applied', result: {} };
      },
    },
    rawdeskRuntime: {
      status: async () => ({ status: { ok: true, value: {} } }),
      rollback: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskAgents: {
      icons: async () => ({}),
      logins: async () => [],
      models: async () => [],
      canLogin: () => true,
      login: async () => ({ ok: true, value: true }),
    },
  };

  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;

  const desk = new RealDesk();
  await flush(40);
  if (!onUpdate) throw new Error('RealDesk did not subscribe to mail.follow during mount');

  const cleanup = () => {
    vi.clearAllTimers();
    (globalThis as { window?: unknown }).window = prev;
  };
  cleanups.push(cleanup);

  return {
    commands,
    desk,
    push: (u) => {
      if (!onUpdate) throw new Error('mail.follow subscriber not attached');
      onUpdate({ messages: [], deliveries: [], commitSequence: 10, ...u });
    },
    setDraft: (s) => {
      draft = s;
    },
    setRounds: (r) => {
      roundsList = r;
    },
    setInbox: (items) => {
      inboxList = items;
    },
    setSystem: (r) => {
      systemResult = r;
    },
    setAssignment: (id, view) => {
      assignments.set(id, view);
    },
    setOccupancy: (roleId, status) => {
      watermark++;
      occupancies.set(roleId, status);
    },
    holdAssignmentRead: () => {
      let release!: () => void;
      assignmentGate = new Promise<void>((r) => {
        release = () => {
          assignmentGate = undefined;
          r();
        };
      });
      return release;
    },
    counts,
    cleanup,
  };
}

it('clears a snapshot draft when draftCleared was missed, handles trimmed/relay speech and subsequent tool call, and ignores subagent speech', async () => {
  const ref = roundRef('raw', 1);
  let seq = 0;
  const at = (kind: RoundActivityItem['activity']['kind'], body: string, extra: Partial<RoundActivityItem['activity']> = {}) =>
    item(ref, seq++, kind, body, extra);

  // 1) 打开对话时经 conversation.timeline 拿到草稿；随后没收到 draftCleared 推送，下一轮快照无草稿且落库了带尾空格的正式 speech + 工具调用
  const h = await mountRealDesk({
    draft: { roundId: ref.roundId, sequence: 5, text: '我先查一下代码 ' },
    rounds: [{ round: ref, state: 'inRound', items: [], unavailable: [] }],
  });
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toMatchObject({ text: '我先查一下代码 ' });

  // 子代理发言碰巧带相同前缀（parentToolCallId 有值），不能误清主岗位草稿
  h.setDraft({ roundId: ref.roundId, sequence: 6, text: '我先查一下代码 ' });
  h.setRounds([
    { round: ref, state: 'inRound', items: [at('speech', '我先查一下代码 ', { parentToolCallId: 'sub-1' })], unavailable: [] },
  ]);
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toMatchObject({ text: '我先查一下代码 ' });

  // 随后该段说完并进入调工具（客户端从未收到 draftCleared），conversation.timeline 不再返回 speechDraft，且 formal speech 被 trim
  // 同时轮里还有一条子代理 speech（parentToolCallId 有值）
  h.setDraft();
  h.setRounds([
    {
      round: ref,
      state: 'inRound',
      items: [
        at('speech', '我先查一下代码', { speechSource: 'action' }),
        at('toolCall', '{"file_path":"a.ts"}', { toolName: 'Read', toolCallId: 'r-1' }),
        at('speech', '已找到问题所在', { parentToolCallId: 'sub-1' }),
      ],
      unavailable: [],
    },
  ]);
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  // 草稿必须收起，不能在工具调用后反弹重复显示
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toBeUndefined();
  expect(chatView(h.desk.worldFor('raw')).rounds[0]!.draft).toBeUndefined();

  // 2) 新一段草稿碰巧与子代理 speech 同文：seen.closed 为真时，said 不能把子代理发言当成主岗位已说过而误丢新草稿；
  //    随后经 conversation_send 发给老板（无主岗位 speech 记录）且收到 draftCleared -> 同样能收起
  h.push({ speechDraft: { roundId: ref.roundId, sequence: 20, text: '已找到问题所在' } });
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toMatchObject({ text: '已找到问题所在' });
  h.setDraft();
  h.setRounds([
    {
      round: ref,
      state: 'inRound',
      items: [
        at('speech', '我先查一下代码', { speechSource: 'action' }),
        at('toolCall', '{"file_path":"a.ts"}', { toolName: 'Read', toolCallId: 'r-1' }),
        at(
          'toolCall',
          JSON.stringify({ params: { messageId: 'm-r1', conversationId: 'owner/raw', body: '已找到问题所在', recipients: [] } }),
          { toolName: 'mcp__rawdesk__conversation_send', toolCallId: 's-1' },
        ),
      ],
      unavailable: [],
    },
  ]);
  h.push({ draftCleared: true });
  await flush();
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toBeUndefined();

  // 3) 另一段草稿收到 draftCleared 后未落库匹配 speech，但模型接着调用了新工具 -> 必须收起
  h.push({ speechDraft: { roundId: ref.roundId, sequence: 30, text: '准备跑测试' } });
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toMatchObject({ text: '准备跑测试' });
  h.setDraft();
  h.setRounds([
    {
      round: ref,
      state: 'inRound',
      items: [
        at('speech', '我先查一下代码', { speechSource: 'action' }),
        at('toolCall', '{"file_path":"a.ts"}', { toolName: 'Read', toolCallId: 'r-1' }),
        at(
          'toolCall',
          JSON.stringify({ params: { messageId: 'm-r1', conversationId: 'owner/raw', body: '已找到问题所在', recipients: [] } }),
          { toolName: 'mcp__rawdesk__conversation_send', toolCallId: 's-1' },
        ),
        at('command', '{"command":"pnpm test"}', { toolName: 'Bash', toolCallId: 'b-2' }),
      ],
      unavailable: [],
    },
  ]);
  h.push({ draftCleared: true });
  await flush();
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toBeUndefined();
});

it('streams to the active chat without invalidating the desk, prior rounds or unrelated IPC', async () => {
  const first = roundRef('raw', 1), ref = roundRef('raw', 2);
  const h = await mountRealDesk({ rounds: [
    { round: first, state: 'idle', items: [item(first, 1, 'speech', '上轮回答')], unavailable: [] },
    { round: ref, state: 'inRound', items: [], unavailable: [] },
  ] });
  const shared = vi.fn(), local = vi.fn();
  const stop = h.desk.subscribeDraft(local);
  h.desk.subscribe(shared);
  const history = chatHistory(h.desk.worldFor('raw'));
  const priorReads = h.counts.timelineRead;
  const ids = { roundId: ref.roundId, attemptId: ref.attemptId, segmentId: 's' };
  const base = { ...ids, sequence: 1, text: '我😀' };
  const append = { ...ids, sequence: 4, baseSequence: 1, offsetUtf16: 3, text: '说' };
  h.push({ speechDraft: base });
  h.push({ speechAppend: append });
  const draft = h.desk.worldFor('raw').chat.timeline.speechDraft;
  expect(draft).toMatchObject({ ...ids, text: '我😀说', sequence: 4 });
  const chat = withDraft(history, draft);
  expect(chat.rounds[0]).toBe(history.rounds[0]);
  expect(chat.rounds.at(-1)?.draft).toBe('我😀说');
  expect(history.rounds.at(-1)?.draft).toBeUndefined();
  expect(local).toHaveBeenCalledTimes(2);
  expect(shared).not.toHaveBeenCalled();
  expect(h.counts.timelineRead).toBe(priorReads);
  stop();
  h.push({ speechDraft: { ...base, segmentId: 'other', sequence: 5, text: '新段' } });
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft?.text).toBe('新段');
  expect(local).toHaveBeenCalledTimes(2);
  for (const mismatch of [{ attemptId: 'other' }, { roundId: 'another' }, { segmentId: 'other' }, { offsetUtf16: 2 },
    { baseSequence: 2 }, { sequence: 1 }]) expect(appendDraft(base, { ...append, ...mismatch })).toBeUndefined();
});

it('does not trigger pull or full refresh when a draft-only update is stale or unchanged', async () => {
  const ref = roundRef('raw', 2);
  const h = await mountRealDesk({
    rounds: [{ round: ref, state: 'inRound', items: [], unavailable: [] }],
  });

  h.push({ speechDraft: { roundId: ref.roundId, sequence: 10, text: '正在整理方案' } });
  await flush();
  const timelineBefore = h.counts.timelineRead;
  const orgBefore = h.counts.orgRead;

  // 推送旧序号草稿 & 重复相同文本草稿：被去重丢弃，绝不触发 pull / refresh
  h.push({ speechDraft: { roundId: ref.roundId, sequence: 8, text: '正在整理' } });
  h.push({ speechDraft: { roundId: ref.roundId, sequence: 10, text: '正在整理方案' } });
  await flush();
  expect(h.counts.timelineRead).toBe(timelineBefore);
  expect(h.counts.orgRead).toBe(orgBefore);
});

it('distinguishes attemptId in SeenDraft on retry and initializes chat on agent.login / agent.rescan / role.connect', async () => {
  // 建议改 #4：同 roundId 换新 attemptId，sequence 归零后不误判为旧草稿
  const seen = { roundId: 'r-retry', attemptId: 'att-1', sequence: 40, text: '上次失败前的话', closed: true as const };
  expect(staleDraft({ roundId: 'r-retry', attemptId: 'att-2', sequence: 1, text: '上次' }, seen)).toBe(false);
  expect(staleDraft({ roundId: 'r-retry', attemptId: 'att-1', sequence: 1, text: '上次' }, seen)).toBe(true);

  // 建议改 #4：leader 还没读过 readChat（chats.get('leader') 未初始化），直接执行 agent.login / agent.rescan / role.connect 必须生效
  const h = await mountRealDesk();
  await h.desk.engine({ kind: 'agent.login', roleId: 'leader', driverId: 'claude' });
  expect(h.desk.worldFor('leader').chat.login).toBe('done');

  await h.desk.engine({ kind: 'agent.rescan', roleId: 'leader' });
  expect(h.desk.worldFor('leader').chat.scans).toBe(1);

  await h.desk.engine({ kind: 'role.connect', roleId: 'leader', driverId: 'claude', model: 'sonnet' });
  expect(h.desk.worldFor('leader').chat.connect).toBe('done');
});

it('keeps system.messages isolated from inbox, retains previous system messages on transient read failure, and re-reads delivered assignments', async () => {
  const ref = roundRef('raw', 3);
  const sysMsg: SystemMessage = {
    itemId: 'sys-build-1',
    kind: 'runtime.buildFailed',
    category: 'error',
    body: 'RawDesk 新版本没能构建成功，当前版本继续运行。',
    details: {},
    scope: 'world',
    worldId: worldAddr.worldId,
    createdAtMs: 1,
    updatedAtMs: 2,
  };
  const agentCard: InboxItem = {
    itemId: 'card-1',
    sourceId: 'src-1',
    kind: 'decision',
    body: '是否切换方案？',
    status: 'open',
    sourceRole: leaderRole,
    conversationId: 'owner/leader',
    scope: 'world',
    visibility: 'world',
    worldId: worldAddr.worldId,
  };
  const dispatchCall = item(ref, 0, 'toolCall', JSON.stringify({ params: { offeredTo: leaderRole, body: '交付后测试撤回' } }), {
    toolName: 'mcp__rawdesk__assignments_dispatch',
    toolCallId: 'd-1',
  });
  const dispatchRes = item(
    ref,
    1,
    'toolResult',
    JSON.stringify({ status: 'applied', result: { assignment: { assignmentId: 'a-live-1', offeredTo: leaderRole } } }),
    { toolName: 'mcp__rawdesk__assignments_dispatch', toolCallId: 'd-1' },
  );
  const deliveredAssign: AssignmentView = {
    version: 2,
    assignment: {
      assignmentId: 'a-live-1',
      dispatchCommandId: 'c-1',
      scope: 'world',
      worldId: worldAddr.worldId,
      offeredTo: leaderRole,
      origin: { role: rawRole, conversationId: 'direct/1', messageId: 'm-1' },
      workspace: { ownerDeviceId: 'dev-1', rootId: 'r-1', relativePath: '.' },
    },
    state: { assignmentId: 'a-live-1', status: 'claimed', assignee: leaderRole, version: 2 },
    worktrees: [],
    deliveries: [{ artifacts: [], delivery: { assignmentId: 'a-live-1', deliveryId: 'del-1' } } as unknown as AssignmentView['deliveries'][number]],
  };

  const h = await mountRealDesk({
    rounds: [{ round: ref, state: 'released', items: [dispatchCall, dispatchRes], unavailable: [] }],
    inbox: [agentCard],
    system: [sysMsg],
  });
  h.setAssignment('a-live-1', deliveredAssign);
  await vi.advanceTimersByTimeAsync(1500);
  await flush();

  // 必须改 #4：系统消息独立存放，不进 inboxItems，无 sourceRole 也不被丢弃
  expect(inboxItems(h.desk.world).map((i) => i.itemId)).toEqual(['card-1']);
  expect(globalReminders(h.desk.world).map((r) => r.id)).toEqual(['sys-build-1']);

  // 单次 systemMessages 读取失败时，保留上一次的系统提醒，不闪退清空
  h.setSystem({ ok: false, error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: '' } });
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  expect(globalReminders(h.desk.world).map((r) => r.id)).toEqual(['sys-build-1']);

  // 已交货单子只查版本，版本不变就不重读交付历史。
  const readsAfterDelivered = h.counts.assignmentRead;
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  expect(h.counts.assignmentRead).toBe(readsAfterDelivered);

  // 撤回操作成功：在新的 assignments.read 返回前，缓存里的单子仍保留（状态标签不闪掉），返回后更新为 withdrawn
  h.setAssignment('a-live-1', {
    ...deliveredAssign,
    state: { assignmentId: 'a-live-1', status: 'withdrawn', assignee: leaderRole, version: 3 },
  });
  const releaseRead = h.holdAssignmentRead();
  await h.desk.engine({ kind: 'assignment.withdraw', assignmentId: 'a-live-1', reason: '不再需要' });
  await flush();
  // 重读未完成前，dispatches 里仍保留原条目不消失
  expect(h.desk.world.dispatches?.get('a-live-1')?.deliveries).toHaveLength(1);
  expect(h.counts.assignmentRead).toBe(readsAfterDelivered + 1);
  releaseRead();
  await flush();
  expect(h.desk.world.dispatches?.get('a-live-1')?.state?.status).toBe('withdrawn');

  // 裁决 #2（RealDesk 端到端）：派单时回执带 rateLimited，目标岗位开过工（inRound）后停下（released）且未交货，不再显示旧回执原因
  const ref2 = roundRef('raw', 4);
  const futureRetry = Date.now() + 60 * 60_000;
  const delCall = item(ref2, 0, 'toolCall', JSON.stringify({ params: { task: '核查脚本', prompt: 'check', to: leaderRole.roleId } }), {
    toolName: 'mcp__rawdesk__assignments_delegate',
    toolCallId: 'del-w1',
  });
  const delRes = item(
    ref2,
    1,
    'toolResult',
    JSON.stringify({
      status: 'applied',
      result: {
        worker: leaderRole,
        displayName: 'Leader',
        created: false,
        assignmentId: 'a-worked-1',
        conversationId: 'direct/w1',
        claimed: true,
        reasonCode: 'rateLimited',
        reason: '派单时暂时限流',
        retryAtMs: futureRetry,
      },
    }),
    { toolName: 'mcp__rawdesk__assignments_delegate', toolCallId: 'del-w1' },
  );
  const workedAssign: AssignmentView = {
    version: 2,
    assignment: {
      assignmentId: 'a-worked-1',
      dispatchCommandId: 'c-w1',
      scope: 'world',
      worldId: worldAddr.worldId,
      offeredTo: leaderRole,
      origin: { role: rawRole, conversationId: 'direct/w1', messageId: 'm-w1' },
      workspace: { ownerDeviceId: 'dev-1', rootId: 'r-1', relativePath: '.' },
    },
    state: { assignmentId: 'a-worked-1', status: 'claimed', assignee: leaderRole, version: 2 },
    worktrees: [],
    deliveries: [],
  };
  h.setRounds([{ round: ref2, state: 'released', items: [delCall, delRes], unavailable: [] }]);
  const delegated = () => chatView(h.desk.worldFor('raw')).rounds.find((r) => r.id === ref2.roundId)!;
  h.setAssignment('a-worked-1', workedAssign);
  h.setOccupancy('leader', occupancy('leader', 'none'));
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  // 还没开过工时，显示回执里的限流原因
  expect(delegated().work[0]!.dispatch?.state).toBe('waiting');

  // 岗位开工（inRound）后停下（released），单子还没交货
  h.setOccupancy('leader', occupancy('leader', 'inRound'));
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  h.setOccupancy('leader', occupancy('leader', 'released'));
  await vi.advanceTimersByTimeAsync(1500);
  await flush();
  expect(h.desk.world.dispatchesWorked?.has('a-worked-1')).toBe(true);
  expect(delegated().work[0]!.dispatch).toEqual({ state: 'claimed', text: '进行中' });
});

it('prepends the cursor page and refreshes a previously loaded ask when its reply arrives', async () => {
  const older = reportTimeline('raw');
  const action = older.entries.find(e => e.kind === 'action')!;
  action.value.askStatus = 'pending';
  const latest = sampleTimeline([{ round: roundRef('raw', 2), state: 'idle', unavailable: [], items: [item(roundRef('raw', 2), 0, 'speech', '下一轮')] }]);
  latest.position.nextCursor = 'opaque-position';
  const h = await mountRealDesk({ timeline: (target, params) => {
    expect(target).toEqual(rawRole);
    if (params.cursor === 'opaque-position') return older;
    if (Object.keys(params).length) throw new Error('wrong cursor');
    return latest;
  } });
  const view = () => chatView(h.desk.worldFor('raw'));
  expect(view().rounds.map(r => r.id)).toEqual(['raw-round-2']);
  await h.desk.earlier('raw');
  expect(view().rounds.map(r => r.id)).toEqual(['raw-round-1', 'raw-round-2']);
  expect(view().cursor).toBeUndefined();
  expect(view().rounds[0]!.work.at(-1)?.askStatus).toBe('等回复');
  await flush();
  action.value.askStatus = 'answered';
  h.push({ roundsChanged: true });
  await flush();
  expect(view().rounds.map(r => r.work.at(-1)?.askStatus)).toEqual(['已回复', undefined]);
});

it('hands off an optimistic owner bubble by message id even before any delivery status arrives', async () => {
  const timeline = sampleTimeline([]);
  const h = await mountRealDesk({ timeline: () => timeline });
  const sent = h.desk.send('raw', '进展如何？');
  const world = () => h.desk.worldFor('raw');
  const id = world().chat.sending![0]!.messageId;
  expect(chatView(world()).queued.map(a => a.id)).toEqual([id]);
  const value = message(id, 'owner/raw', '进展如何？', 'raw');
  timeline.entries.push({ kind: 'message', commitSequence: 1, status: 'pending', value });
  await sent;
  await flush();
  expect(world().chat.sending).toEqual([]);
  expect(chatView(world()).queued.map(a => a.id)).toEqual([id]);
  timeline.entries = [{ kind: 'message', commitSequence: 1, status: 'consumed', value }];
  h.push({ roundsChanged: true });
  await flush();
  expect(chatView(world()).rounds.flatMap(r => r.asks.map(a => a.id))).toEqual([id]);
  expect(chatView(world()).queued).toEqual([]);
});

it.each(['skip', 'answer'] as const)('uses the newest question version and source for %s', async kind => {
  const timeline = reportTimeline('raw');
  const card = timeline.entries.find(e => e.kind === 'card')!.value;
  const inbox = [{ ...card, version: kind === 'skip' ? 1 : 4 }];
  const h = await mountRealDesk({ timeline: () => timeline, inbox });
  await h.desk.engine(kind === 'skip' ? { kind: 'item.skip', itemId: card.itemId } : { kind: 'item.answer', itemId: card.itemId, option: '不用' });
  expect(h.commands).toEqual([expect.objectContaining({
    method: 'inbox.reply', expectedVersion: kind === 'skip' ? 2 : 4,
    params: { itemId: 'report-question', causeKind: 'message', causeId: 'report-source',
      ...(kind === 'skip' ? { kind: 'skip' } : { kind: 'decision', option: '不用', messageId: expect.any(String) }) },
  })]);
});

it('does not show an empty prefetch while refreshing a newly assigned role', async () => {
  const h = await mountRealDesk({ rounds: [] });
  await flush();
  const round = roundRef('leader', 1);
  h.setRounds([{ round, state: 'idle', unavailable: [], items: [item(round, 0, 'speech', '已完成')] }]);
  const before = h.counts.timelineRead;
  h.desk.go({ page: 'chat', roleId: 'leader' });
  expect(h.desk.worldFor('leader').chat.loading).toBe(true);
  await flush();
  expect(h.counts.timelineRead - before).toBe(1);
  expect(chatView(h.desk.worldFor('leader')).rounds[0]?.id).toBe(round.roundId);
});

it('groups unplaced project peers only with matching link and folder, preserving explicit placement', async () => {
  const { rolePlacements } = await import('../../src/ui/features/desk/placement.js');
  const company = structuredClone(org);
  const objects = company.structure!.objects;
  const folder = { ...company.workspace!, relativePath: '验收' };
  const leader = objects.find(o => o.subject.id === 'leader')!;
  leader.values.defaultRoot = folder;
  company.roles.push({ address: { ...leaderRole, roleId: 'data' }, displayName: '数据岗' });
  objects.push({ ...leader, subject: { kind: 'role', id: 'data' }, values: { ...leader.values, displayName: '数据岗' } });
  objects.push({ subject: { kind: 'node', id: 'lab' }, version: 1, archived: false, values: {
    displayName: '专项验收', roots: { preferredRoot: folder, roots: [{ kind: 'folder', workspace: folder }] },
  } });
  const lab = objects.at(-1)!;
  const groups = () => rolePlacements(company).roleGroupOf;
  expect(groups().get('leader')).toBeUndefined();
  lab.values.relations = [{ relationId: 'pair', kind: 'link', from: { kind: 'role', id: 'leader' },
    to: { kind: 'role', id: 'data' }, responsibility: '验收' }];
  expect([...groups().values()]).toEqual([undefined, 'lab', 'lab']);
  objects.push({ ...lab, subject: { kind: 'node', id: 'other' } });
  expect(groups().get('leader')).toBeUndefined();
  leader.nodeId = 'lab';
  expect(groups().get('leader')).toBe('lab');
});


it('matches local launch queue evidence to the current attempt without blocking chat', async () => {
  const sample = Promise.withResolvers<string[]>();
  const capacity = vi.fn(() => sample.promise);
  const seat = occupancy('raw', 'starting');
  const attempt = seat.attempt!;
  attempt.binding.execution = { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId };
  attempt.tree = { treeId: 'tree', treeGeneration: 1, launchId: 'launch' };
  const h = await mountRealDesk({ capacity, rounds: [{ round: attempt.binding.round,
    state: 'starting', items: [], unavailable: [] }] });
  const status = () => roundStatus(chatView(h.desk.worldFor('raw')).rounds.at(-1)!, []);
  expect(capacity).not.toHaveBeenCalled();
  h.setOccupancy('raw', seat);
  h.push({ roundsChanged: true });
  await flush();
  expect(status()).toBe('启动中');
  sample.resolve(['launch']);
  await flush();
  expect(status()).toBe('等待启动资源');
  expect(capacity).toHaveBeenCalledTimes(1);
  h.setRounds([{ round: attempt.binding.round, state: 'inRound', items: [], unavailable: [] }]);
  h.setOccupancy('raw', { ...seat, attempt: { ...attempt, state: 'inRound' } });
  h.push({ roundsChanged: true });
  await flush();
  expect(status()).toBe('思考中');
  expect(h.desk.world.waitingLaunch).toBeUndefined();
});

it('retains a tagged conversation and reads pending status from the same snapshot without another query', async () => {
  const history = sampleTimeline([]);
  history.historyTag = 'snapshot-a';
  history.entries.push({ kind: 'message', status: 'pending', deliveryState: 'queued', commitSequence: 1,
    value: message('incoming', 'owner/raw', '测试消息', 'raw') });
  const timeline = vi.fn((_role: RoleAddress, params: { ifTag?: string }) =>
    params.ifTag === history.historyTag ? { ...history, unchanged: true, entries: [] } : history);
  const h = await mountRealDesk({ timeline });
  const view = () => h.desk.worldFor('raw');
  const initial = view().chat.timeline.entries;
  h.setOccupancy('raw', occupancy('raw', 'inRound'));
  h.push({ roundsChanged: true });
  await flush(50);
  expect(timeline).toHaveBeenCalledWith(expect.anything(), { ifTag: 'snapshot-a' });
  expect(view().chat.timeline.entries).toBe(initial);
  expect(chatView(view()).queued[0]?.delivery).toBe('queued');
  expect(h.counts.deliveryRead).toBe(0);
  history.historyTag = 'snapshot-b';
  history.entries = [];
  h.push({ roundsChanged: true });
  await flush(50);
  expect(view().chat.timeline.entries).toEqual([]);
});

it('reorders retained timeline rows, removes absent ones and recovers from a stale reference', async () => {
  const history = sampleTimeline([]);
  const row = (id: string): Timeline['entries'][number] => ({ kind: 'message', commitSequence: 1,
    value: message(id, 'owner/raw', id, 'raw') });
  const first = row('first'), second = row('second'), third = row('third');
  let stage = 0;
  const h = await mountRealDesk({ timeline: (_role, params: { ifTag?: string }) => {
    if (stage === 0) return { ...history, historyTag: 'a', entries: [first, second] };
    if (stage === 1 && params.ifTag === 'a') return { ...history, historyTag: 'b', entries: [third], entryOrder: [-1, 0] };
    if (stage === 1) return { ...history, historyTag: 'b', unchanged: true, entries: [] };
    if (params.ifTag) return { ...history, historyTag: 'c', entries: [], entryOrder: [100] };
    return { ...history, historyTag: 'c', entries: [third] };
  } });
  stage = 1;
  h.push({ roundsChanged: true });
  await flush(50);
  expect(h.desk.worldFor('raw').chat.timeline.entries).toEqual([third, first]);
  stage = 2;
  h.push({ roundsChanged: true });
  await flush(50);
  expect(h.desk.worldFor('raw').chat.timeline.entries).toEqual([third]);
});

it('clears a completed draft even when durable history has not changed', async () => {
  const ref = roundRef('raw', 1);
  const history = sampleTimeline([{ round: ref, state: 'inRound', items: [], unavailable: [] }]);
  const h = await mountRealDesk({ timeline: (_role, params) => params.ifTag
    ? { ...history, entries: [], unchanged: true, historyTag: 'same' }
    : { ...history, historyTag: 'same', speechDraft: { roundId: ref.roundId, sequence: 1, text: 'draft' } } });
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft?.text).toBe('draft');
  h.push({ draftCleared: true });
  await flush(50);
  expect(h.desk.worldFor('raw').chat.timeline.speechDraft).toBeUndefined();
});
