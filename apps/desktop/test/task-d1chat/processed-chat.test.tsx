import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConversationSnapshot, CreatedOrganization, RoleAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { RoundActivityItem, RoundActivityView } from '@rawdesk/contracts/original';
import { mailSnapshot, type MailSnapshot, type MailUpdate } from '../../src/preload/mail.js';
import { occupancy, position, worlds, type World } from '../../src/ui/features/desk/fixtures.js';
import { RealDesk } from '../../src/ui/features/desk/real.js';
import { chatView, sidebarView } from '../../src/ui/features/desk/view.js';
import { ChatPage } from '../../src/ui/pages/ChatPage.js';

const worldAddr = {
  deviceId: '097ae56f-71aa-4fd4-8648-ff4de112ef65',
  instanceId: 'dev-951780c8-5cb6-438f-9602-7933961d8ff6',
  worldId: '655e35840799aebb087f836c01c5aeb00b0414db207ce7e8a3368bbd3eb4bb1e',
};
const rawRole: RoleAddress = { ...worldAddr, roleId: 'raw' };
const leaderRole: RoleAddress = { ...worldAddr, roleId: 'leader' };
const ownerSender = { ...worldAddr, kind: 'owner' as const, subjectId: 'owner' };
const workspaceRef = {
  ownerDeviceId: worldAddr.deviceId,
  rootId: 'f5f01570-eb58-487d-8c8b-62578f1c8dea',
  relativePath: '.',
};

const msg1Id = '77829787-e50b-4ae2-9589-5ad760bacfcf';
const msg2Id = 'bd6e096b-fefa-435c-9b01-eca38da7f3c9';
const reply1SourceId = '["e0b5c705-1ba3-4d35-8832-7282bbcd06d6","reply","ac2d3f39-71f1-47bd-abf2-b74a18e27e2c/265d9d06-8a75-45ae-aec4-b63324ba3ea7",null]';
const reply2SourceId = '["0bdb9485-8371-4d13-85b1-0f232d24c873","reply","ac2d3f39-71f1-47bd-abf2-b74a18e27e2c/78d81a87-3be3-4832-80d7-2258bfe73149",null]';
const round1Ref = {
  role: rawRole,
  attemptId: 'e0b5c705-1ba3-4d35-8832-7282bbcd06d6',
  roundId: '0dc04a06-b934-4376-8d25-fb1098b065be',
  sessionId: '6915e315-1bdb-4885-b1cc-dc3f4641911a',
  occupancyGeneration: 1,
};
const round2Ref = {
  role: rawRole,
  attemptId: '0bdb9485-8371-4d13-85b1-0f232d24c873',
  roundId: '886dcd52-1c87-4b09-a15f-02aa0b381d3f',
  sessionId: '6915e315-1bdb-4885-b1cc-dc3f4641911a',
  occupancyGeneration: 1,
};

const msg1Body = 'hi';
const reply1Body = '老板好！我是 RAW，您的贴身管家。目前还没有在跟的事项，今天想先办哪件？';
const msg2Body = '帮我在公司里派一个leader负责rawdesk这个项目的bug检查';
const reply2Body = '我已经把 rawdesk 的 bug 检查派给了公司里的 Leader，但它现在还没开工：这个岗位还没接上 AI 助手。';

/** 裁剪自验收实录 `conversation read --role=raw --conversation=owner/raw` 原样返回：两条已处理来信（deliveries 为空）+ 两条 roundReply */
const rawEngineConversationSnapshot: ConversationSnapshot = {
  entries: [
    {
      kind: 'message',
      key: { world: worldAddr, messageId: msg1Id },
      createdPosition: { commitSequence: 6, ordinal: 0 },
      publishedPosition: { commitSequence: 6, ordinal: 0 },
      position: { commitSequence: 27, ordinal: 0 },
      mailState: 'processed',
      deliveries: [],
      value: {
        messageId: msg1Id,
        conversationId: 'owner/raw',
        body: msg1Body,
        recipients: [rawRole],
        sender: ownerSender,
        memberVersion: 1,
        commandId: '745eff6c-bea2-4d63-b645-1edb6701cfd2',
        commitSequence: 6,
        scope: 'world',
        worldId: worldAddr.worldId,
        mentions: [rawRole],
        workspace: workspaceRef,
        recordId: JSON.stringify([worldAddr.deviceId, worldAddr.instanceId, msg1Id]),
      },
    },
    {
      kind: 'roundReply',
      key: { world: worldAddr, attemptId: round1Ref.attemptId, sourceId: reply1SourceId },
      createdPosition: { commitSequence: 33, ordinal: 0 },
      publishedPosition: { commitSequence: 33, ordinal: 0 },
      position: { commitSequence: 33, ordinal: 0 },
      value: {
        round: round1Ref,
        sourceId: reply1SourceId,
        conversationId: 'owner/raw',
        body: reply1Body,
        commitSequence: 33,
      },
    },
    {
      kind: 'message',
      key: { world: worldAddr, messageId: msg2Id },
      createdPosition: { commitSequence: 34, ordinal: 0 },
      publishedPosition: { commitSequence: 34, ordinal: 0 },
      position: { commitSequence: 47, ordinal: 0 },
      mailState: 'processed',
      deliveries: [],
      value: {
        messageId: msg2Id,
        conversationId: 'owner/raw',
        body: msg2Body,
        recipients: [rawRole],
        sender: ownerSender,
        memberVersion: 1,
        commandId: '66d1d3f6-6620-4d86-b47b-d555b344de76',
        commitSequence: 34,
        scope: 'world',
        worldId: worldAddr.worldId,
        mentions: [rawRole],
        workspace: workspaceRef,
        recordId: JSON.stringify([worldAddr.deviceId, worldAddr.instanceId, msg2Id]),
      },
    },
    {
      kind: 'roundReply',
      key: { world: worldAddr, attemptId: round2Ref.attemptId, sourceId: reply2SourceId },
      createdPosition: { commitSequence: 98, ordinal: 0 },
      publishedPosition: { commitSequence: 98, ordinal: 0 },
      position: { commitSequence: 98, ordinal: 0 },
      value: {
        round: round2Ref,
        sourceId: reply2SourceId,
        conversationId: 'owner/raw',
        body: reply2Body,
        commitSequence: 98,
      },
    },
  ] as ConversationSnapshot['entries'],
  position: {
    snapshotId: '7412aac5-2b33-4cf2-bcde-e1685c78c60a',
    target: rawRole,
    filter: { conversationId: 'owner/raw' },
    watermark: 98,
    connectionGeneration: 1,
    complete: true,
  },
  resumeAfter: { commitSequence: 98, atCommitEnd: true },
};

const org: CreatedOrganization = {
  world: worldAddr,
  version: 1,
  workspace: workspaceRef,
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

function rawWorld(options: { conversation: MailSnapshot; deliveries?: DeliveryStatus; rounds?: RoundActivityView[] }): World {
  return {
    ...structuredClone(worlds.zero),
    organization: { worlds: [org] },
    occupancy: new Map([['raw', occupancy('raw', 'none')]]),
    agents: new Map([['raw', 'explicit']]),
    seats: new Map([['raw', { bindingVersion: 1, occupancyGeneration: 1, scope: { scope: 'world', worldId: worldAddr.worldId }, driverId: 'claude', model: 'default' }]]),
    chat: {
      roleId: 'raw',
      conversation: options.conversation,
      deliveries: options.deliveries ?? {
        messages: [],
        corrections: [],
        processed: [
          { messageId: msg1Id, conversationId: 'owner/raw', completedPosition: { commitSequence: 27, ordinal: 0 } },
          { messageId: msg2Id, conversationId: 'owner/raw', completedPosition: { commitSequence: 47, ordinal: 0 } },
        ],
        position: position('raw-deliveries'),
      },
      rounds: { rounds: options.rounds ?? [], position: position('raw-rounds') },
    },
  };
}

function renderChat(w: World): string {
  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    ...(typeof prev === 'object' && prev ? prev : {}),
    rawdeskAgents: { icons: async () => ({}), logins: async () => [], models: async () => [], canLogin: () => true, login: async () => ({ ok: true, value: true }) },
    rawdeskFiles: { pick: async () => [] },
  };
  try {
    return renderToStaticMarkup(<ChatPage sidebar={sidebarView(w)} chat={chatView(w)} />);
  } finally {
    (globalThis as { window?: unknown }).window = prev;
  }
}

function timeline(w: World): { kind: 'ask' | 'reply'; id: string; text: string }[] {
  const view = chatView(w);
  const out: { kind: 'ask' | 'reply'; id: string; text: string }[] = [];
  for (const r of view.rounds) {
    for (const seg of r.segments) {
      for (const a of seg.asks) out.push({ kind: 'ask', id: a.id, text: a.text });
      for (const rep of seg.reply) out.push({ kind: 'reply', id: rep.id, text: rep.text });
    }
  }
  for (const a of view.queued) out.push({ kind: 'ask', id: a.id, text: a.text });
  return out;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.useRealTimers();
});

async function flush(n = 30) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

it('renders both processed owner letters and both RAW replies in engine order from the raw conversation.read snapshot', () => {
  const snap = mailSnapshot(rawEngineConversationSnapshot);

  // 1) 仅有 conversation.read 快照（deliveries.messages 与 rounds.rounds 均为空）时，4 条记录一条不少且顺序严格匹配引擎
  const fromReadOnly = rawWorld({ conversation: snap, rounds: [] });
  expect(timeline(fromReadOnly)).toEqual([
    { kind: 'ask', id: msg1Id, text: msg1Body },
    { kind: 'reply', id: reply1SourceId, text: reply1Body },
    { kind: 'ask', id: msg2Id, text: msg2Body },
    { kind: 'reply', id: reply2SourceId, text: reply2Body },
  ]);
  const htmlReadOnly = renderChat(fromReadOnly);
  const pos1 = htmlReadOnly.indexOf(msg1Body);
  const pos2 = htmlReadOnly.indexOf(reply1Body);
  const pos3 = htmlReadOnly.indexOf(msg2Body);
  const pos4 = htmlReadOnly.indexOf(reply2Body);
  expect(pos1).toBeGreaterThan(-1);
  expect(pos2).toBeGreaterThan(pos1);
  expect(pos3).toBeGreaterThan(pos2);
  expect(pos4).toBeGreaterThan(pos3);

  // 2) 同时带 conversation.readRounds（含 intervention 与 speech 原件）时，4 条记录同样一条不少、不重复且顺序一致
  const r1Items: RoundActivityItem[] = [
    {
      round: round1Ref,
      holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
      sourceId: 'ev-int-1',
      recordId: 'ev-int-1',
      commitSequence: 27,
      activity: { kind: 'intervention' },
      body: JSON.stringify({ state: 'consumed', round: round1Ref, messageId: msg1Id }),
    },
    {
      round: round1Ref,
      holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
      sourceId: reply1SourceId,
      recordId: reply1SourceId,
      conversationId: 'owner/raw',
      commitSequence: 33,
      activity: { kind: 'speech', speechSource: 'reply' },
      body: reply1Body,
    },
  ];
  const r2Items: RoundActivityItem[] = [
    {
      round: round2Ref,
      holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
      sourceId: 'ev-int-2',
      recordId: 'ev-int-2',
      commitSequence: 47,
      activity: { kind: 'intervention' },
      body: JSON.stringify({ state: 'consumed', round: round2Ref, messageId: msg2Id }),
    },
    {
      round: round2Ref,
      holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
      sourceId: reply2SourceId,
      recordId: reply2SourceId,
      conversationId: 'owner/raw',
      commitSequence: 98,
      activity: { kind: 'speech', speechSource: 'reply' },
      body: reply2Body,
    },
  ];
  const withRounds = rawWorld({
    conversation: snap,
    rounds: [
      { round: round1Ref, state: 'released', items: r1Items, unavailable: [] },
      { round: round2Ref, state: 'released', items: r2Items, unavailable: [] },
    ],
  });
  expect(timeline(withRounds)).toEqual([
    { kind: 'ask', id: msg1Id, text: msg1Body },
    { kind: 'reply', id: reply1SourceId, text: reply1Body },
    { kind: 'ask', id: msg2Id, text: msg2Body },
    { kind: 'reply', id: reply2SourceId, text: reply2Body },
  ]);
  const htmlWithRounds = renderChat(withRounds);
  expect(htmlWithRounds.split(reply1Body).length - 1).toBe(1);
  expect(htmlWithRounds.split(reply2Body).length - 1).toBe(1);

  // 3) readRounds 已有两轮但尚未带上 speech / intervention 时，仍由 conversation.read 补齐两条来信与两段回复，且不丢不重
  const laggingRounds = rawWorld({
    conversation: snap,
    rounds: [
      { round: round1Ref, state: 'released', items: [], unavailable: [] },
      { round: round2Ref, state: 'released', items: [], unavailable: [] },
    ],
  });
  expect(timeline(laggingRounds)).toEqual([
    { kind: 'ask', id: msg1Id, text: msg1Body },
    { kind: 'reply', id: reply1SourceId, text: reply1Body },
    { kind: 'ask', id: msg2Id, text: msg2Body },
    { kind: 'reply', id: reply2SourceId, text: reply2Body },
  ]);
});

it('keeps the owner bubble visible through the entire send -> inFlight -> processed -> empty deliveries -> reply lifecycle', async () => {
  vi.useFakeTimers();

  let currentConv: ConversationSnapshot = {
    entries: [],
    position: { snapshotId: 's-0', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 0, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 0, atCommitEnd: true },
  };
  let currentMailbox: ConversationSnapshot = {
    entries: [],
    position: { snapshotId: 'mb-0', target: rawRole, filter: {}, watermark: 0, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 0, atCommitEnd: true },
  };
  let currentDelivery: DeliveryStatus = { messages: [], corrections: [], processed: [], position: position('d-0') };
  let currentRounds: RoundActivityView[] = [];
  let currentOcc = occupancy('raw', 'none');
  let holdSend = true;
  let releaseSend: (() => void) | undefined;
  let sentDraft: { messageId: string; commandId: string; body: string } | undefined;
  let onUpdate: ((u: MailUpdate) => void) | undefined;

  const win: Record<string, unknown> = {
    rawdeskMail: {
      current: async () => ({ ok: true, value: { instanceId: worldAddr.instanceId, company: org } }),
      chooseWorkspace: async () => ({ ok: true, value: { instanceId: worldAddr.instanceId, company: org } }),
      send: async (draft: { messageId: string; commandId: string; body: string }) => {
        sentDraft = draft;
        if (holdSend) {
          await new Promise<void>((resolve) => {
            releaseSend = resolve;
          });
        }
        return {
          commandId: draft.commandId,
          status: 'received',
          commitSequence: 6,
          result: { messageId: draft.messageId, deliveries: [] },
        };
      },
      read: async (_role: RoleAddress, view: string) => ({
        ok: true,
        value: mailSnapshot(view === 'owner' ? currentConv : currentMailbox),
      }),
      follow: (_role: RoleAddress, _view: string, _after: number, cb: (u: MailUpdate) => void) => {
        onUpdate = cb;
        return () => {
          if (onUpdate === cb) onUpdate = undefined;
        };
      },
    },
    rawdeskOwner: {
      inboxList: async () => ({ ok: true, value: { items: [], position: position('in') } }),
      systemMessages: async () => ({ ok: true, value: { messages: [], position: position('sys') } }),
      inboxRead: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      budget: async () => ({ ok: true, value: { company: worldAddr } }),
      grants: async () => ({ ok: true, value: { grants: [], position: position('g') } }),
      prepare: async () => ({ ok: false, error: { code: 'ACCESS_DENIED', retry: 'none', location: 'test', correlationId: '' } }),
      confirm: async () => ({ status: 'cancelled' }),
    },
    rawdeskWork: {
      query: async (req: { method: string; target?: RoleAddress }) => {
        if (req.method === 'organization.listWorkers') return { ok: true, value: { workers: [], position: position('w') } };
        if (req.method === 'occupancy.status') return { ok: true, value: currentOcc };
        return { ok: true, value: {} };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskIntervention: {
      query: async () => ({ ok: true, value: currentDelivery }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskOriginals: {
      rounds: async () => ({ ok: true, value: { rounds: currentRounds, position: position('r') } }),
    },
    rawdeskApproval: {
      approval: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      rules: async () => ({ ok: true, value: { version: 1, rules: [] } }),
    },
    rawdeskOrganization: {
      query: async (req: { method: string }) => (req.method === 'organization.read' ? { ok: true, value: { worlds: [org] } } : { ok: true, value: {} }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
      folders: async () => [],
      chooseFolder: async () => ({ ok: true, value: undefined }),
      pickFolder: async () => ({ ok: true, value: undefined }),
    },
    rawdeskHarness: {
      query: async (req: { method: string; params?: { view?: string } }) => {
        if (req.method === 'agents.bindings') {
          return {
            ok: true,
            value: {
              roles: [
                {
                  role: rawRole,
                  source: 'explicit',
                  bindingVersion: 1,
                  occupancyGeneration: 0,
                  scope: { scope: 'world', worldId: worldAddr.worldId },
                  ...(req.params?.view === 'agents' ? { agent: { driverId: 'claude' }, model: 'default' } : {}),
                },
              ],
            },
          };
        }
        return { ok: true, value: { catalog: [] } };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskCollaboration: {
      query: async () => ({ ok: true, value: { settings: { enabled: false, sound: false }, version: 1 } }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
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
    rawdeskFiles: { pick: async () => [] },
  };

  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  cleanups.push(() => {
    vi.clearAllTimers();
    (globalThis as { window?: unknown }).window = prev;
  });

  const desk = new RealDesk();
  await flush(40);

  const visibleTexts = () => timeline(desk.worldFor('raw')).map((e) => e.text);

  // 阶段 0：尚未发消息前，空对话应显示空态提示
  expect(renderChat(desk.worldFor('raw'))).toContain('和 RAW 说点什么');

  // 阶段 1：老板按回车发 "hi"，回执尚未返回 -> 先显示气泡立即出现，且不再残留空态提示
  const sendingPromise = desk.send('raw', 'hi');
  await flush(5);
  expect(sentDraft?.body).toBe('hi');
  const firstId = sentDraft!.messageId;
  expect(desk.worldFor('raw').chat.sending?.map((s) => s.messageId)).toEqual([firstId]);
  expect(visibleTexts()).toEqual(['hi']);
  const stage1Html = renderChat(desk.worldFor('raw'));
  expect(stage1Html).toContain('hi');
  expect(stage1Html).not.toContain('和 RAW 说点什么');

  // 阶段 2：引擎收件在途（inFlight），deliveryStatus 含 queued -> chat.sending 被引擎接手并清掉，气泡无缝保持
  const mkMsgEntry = (id: string, body: string, seq: number, mailState: 'inFlight' | 'processed', posSeq: number) => ({
    kind: 'message' as const,
    key: { world: worldAddr, messageId: id },
    createdPosition: { commitSequence: seq, ordinal: 0 },
    publishedPosition: { commitSequence: seq, ordinal: 0 },
    position: { commitSequence: posSeq, ordinal: 0 },
    mailState,
    deliveries: mailState === 'inFlight'
      ? [{ messageId: id, recipient: rawRole, memberVersion: 1, status: 'received' as const, commitSequence: seq, position: { commitSequence: seq, ordinal: 0 } }]
      : [],
    value: {
      messageId: id,
      conversationId: 'owner/raw',
      body,
      recipients: [rawRole],
      sender: ownerSender,
      memberVersion: 1,
      commandId: sentDraft!.commandId,
      commitSequence: seq,
      scope: 'world' as const,
      worldId: worldAddr.worldId,
      mentions: [rawRole],
      workspace: workspaceRef,
    },
  });

  // 阶段 2a：conversation.read 先看到在途信、deliveryStatus 滞后 1 拍还未看到 -> chat.sending 保留直至引擎接上，气泡不闪失
  currentConv = {
    entries: [mkMsgEntry(firstId, 'hi', 6, 'inFlight', 6)] as ConversationSnapshot['entries'],
    position: { snapshotId: 's-6', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 6, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 6, atCommitEnd: true },
  };
  releaseSend!();
  await sendingPromise;
  await vi.advanceTimersByTimeAsync(0);
  await flush(40);
  expect(desk.worldFor('raw').chat.sending?.map((s) => s.messageId)).toEqual([firstId]);
  expect(visibleTexts()).toEqual(['hi']);

  // 阶段 2b：deliveryStatus 追上返回 queued -> chat.sending 清掉并无缝切到引擎数据，气泡保持可见
  currentDelivery = {
    messages: [{ message: { role: rawRole, conversationId: 'owner/raw', messageId: firstId }, commandId: sentDraft!.commandId, state: 'queued' }],
    corrections: [],
    processed: [],
    position: position('d-6'),
  };
  await vi.advanceTimersByTimeAsync(1500);
  await flush(40);
  expect(desk.worldFor('raw').chat.sending).toEqual([]);
  expect(visibleTexts()).toEqual(['hi']);

  // 阶段 3：引擎刚开第一轮、deliveryStatus 已带 round，但 readRounds 尚未追上（竞态）-> 气泡仍不消失
  currentDelivery = {
    messages: [{ message: { role: rawRole, conversationId: 'owner/raw', messageId: firstId }, commandId: sentDraft!.commandId, state: 'dispatching', round: round1Ref }],
    corrections: [],
    processed: [],
    position: position('d-10'),
  };
  currentOcc = { ...occupancy('raw', 'starting'), attempt: { ...occupancy('raw', 'starting').attempt!, binding: { ...occupancy('raw', 'starting').attempt!.binding, round: round1Ref } } };
  await vi.advanceTimersByTimeAsync(1500);
  await flush(40);
  expect(visibleTexts()).toEqual(['hi']);

  // 阶段 4：引擎消费完该信并完成回收（commit 27），mailState=processed、deliveries=[]、deliveryStatus.messages=[]，第一轮仍在跑 -> 气泡绝不消失！
  currentConv = {
    entries: [mkMsgEntry(firstId, 'hi', 6, 'processed', 27)] as ConversationSnapshot['entries'],
    position: { snapshotId: 's-27', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 27, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 27, atCommitEnd: true },
  };
  currentDelivery = {
    messages: [],
    corrections: [],
    processed: [{ messageId: firstId, conversationId: 'owner/raw', completedPosition: { commitSequence: 27, ordinal: 0 } }],
    position: position('d-27'),
  };
  currentRounds = [
    {
      round: round1Ref,
      state: 'inRound',
      items: [
        {
          round: round1Ref,
          holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
          sourceId: 'ev-int-hi',
          recordId: 'ev-int-hi',
          commitSequence: 27,
          activity: { kind: 'intervention' },
          body: JSON.stringify({ state: 'consumed', round: round1Ref, messageId: firstId }),
        },
      ],
      unavailable: [],
    },
  ];
  currentOcc = { ...occupancy('raw', 'inRound'), attempt: { ...occupancy('raw', 'inRound').attempt!, binding: { ...occupancy('raw', 'inRound').attempt!.binding, round: round1Ref } } };
  await vi.advanceTimersByTimeAsync(1500);
  await flush(40);
  expect(visibleTexts()).toEqual(['hi']);

  // 阶段 5：第一轮跑完写出 roundReply（commit 33）-> 老板的 "hi" 和 RAW 回复都在且顺序对
  currentConv = {
    entries: [
      mkMsgEntry(firstId, 'hi', 6, 'processed', 27),
      {
        kind: 'roundReply',
        key: { world: worldAddr, attemptId: round1Ref.attemptId, sourceId: reply1SourceId },
        createdPosition: { commitSequence: 33, ordinal: 0 },
        publishedPosition: { commitSequence: 33, ordinal: 0 },
        position: { commitSequence: 33, ordinal: 0 },
        value: { round: round1Ref, sourceId: reply1SourceId, conversationId: 'owner/raw', body: reply1Body, commitSequence: 33 },
      },
    ] as ConversationSnapshot['entries'],
    position: { snapshotId: 's-33', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 33, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 33, atCommitEnd: true },
  };
  currentRounds = [
    {
      ...currentRounds[0]!,
      state: 'released',
      items: [
        ...currentRounds[0]!.items,
        {
          round: round1Ref,
          holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
          sourceId: reply1SourceId,
          recordId: reply1SourceId,
          conversationId: 'owner/raw',
          commitSequence: 33,
          activity: { kind: 'speech', speechSource: 'reply' },
          body: reply1Body,
        },
      ],
    },
  ];
  currentOcc = occupancy('raw', 'none');
  await vi.advanceTimersByTimeAsync(1500);
  await flush(40);
  expect(visibleTexts()).toEqual(['hi', reply1Body]);

  // 阶段 6：发第二句后引擎极快完成（首次 readChat 时就已是 processed、deliveryStatus.messages=[]）-> chat.sending 正常清掉不泄漏、气泡全程不消失
  holdSend = true;
  releaseSend = undefined;
  const secondSend = desk.send('raw', msg2Body);
  await flush(5);
  const secondId = sentDraft!.messageId;
  expect(visibleTexts()).toEqual(['hi', reply1Body, msg2Body]);

  currentConv = {
    entries: [
      ...currentConv.entries,
      mkMsgEntry(secondId, msg2Body, 34, 'processed', 47),
      {
        kind: 'roundReply',
        key: { world: worldAddr, attemptId: round2Ref.attemptId, sourceId: reply2SourceId },
        createdPosition: { commitSequence: 98, ordinal: 0 },
        publishedPosition: { commitSequence: 98, ordinal: 0 },
        position: { commitSequence: 98, ordinal: 0 },
        value: { round: round2Ref, sourceId: reply2SourceId, conversationId: 'owner/raw', body: reply2Body, commitSequence: 98 },
      },
    ] as ConversationSnapshot['entries'],
    position: { snapshotId: 's-98', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 98, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 98, atCommitEnd: true },
  };
  currentDelivery = {
    messages: [],
    corrections: [],
    processed: [
      { messageId: firstId, conversationId: 'owner/raw', completedPosition: { commitSequence: 27, ordinal: 0 } },
      { messageId: secondId, conversationId: 'owner/raw', completedPosition: { commitSequence: 47, ordinal: 0 } },
    ],
    position: position('d-98'),
  };
  releaseSend!();
  await secondSend;
  await vi.advanceTimersByTimeAsync(0);
  await flush(40);
  expect(desk.worldFor('raw').chat.sending).toEqual([]);
  expect(visibleTexts()).toEqual(['hi', reply1Body, msg2Body, reply2Body]);

  // 阶段 7：mailbox 里来自别的岗位的已处理传话（deliveries=[]）不会被 elsewhere() 过滤掉，
  // 且带出 mailbox 快照里的 messagePositions，与老板对话同 commitSequence 时严格按 ordinal 排序
  const ownerSeq102Id = 'owner-seq-102';
  const peerMsgId = 'peer-processed-msg';
  currentConv = {
    entries: [
      ...currentConv.entries,
      {
        ...mkMsgEntry(ownerSeq102Id, '我顺手补充一句', 102, 'processed', 103),
        createdPosition: { commitSequence: 102, ordinal: 1 },
        publishedPosition: { commitSequence: 102, ordinal: 1 },
      },
    ] as ConversationSnapshot['entries'],
    position: { snapshotId: 's-103', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 103, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 103, atCommitEnd: true },
  };
  currentMailbox = {
    entries: [
      {
        kind: 'message',
        key: { world: worldAddr, messageId: peerMsgId },
        createdPosition: { commitSequence: 102, ordinal: 2 },
        publishedPosition: { commitSequence: 102, ordinal: 2 },
        position: { commitSequence: 103, ordinal: 0 },
        mailState: 'processed',
        deliveries: [],
        value: {
          messageId: peerMsgId,
          conversationId: 'direct/leader-raw',
          body: 'Leader 已完成初步排查',
          recipients: [rawRole],
          sender: { ...worldAddr, kind: 'role', subjectId: 'leader' },
          memberVersion: 1,
          commandId: 'cmd-peer',
          commitSequence: 102,
          scope: 'world',
          worldId: worldAddr.worldId,
        },
      },
    ] as ConversationSnapshot['entries'],
    position: { snapshotId: 'mb-103', target: rawRole, filter: {}, watermark: 103, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 103, atCommitEnd: true },
  };
  await vi.advanceTimersByTimeAsync(1500);
  await flush(40);
  expect(desk.worldFor('raw').chat.elsewhere?.messagePositions).toEqual({
    [peerMsgId]: { commitSequence: 102, ordinal: 2 },
  });
  expect(visibleTexts()).toEqual(['hi', reply1Body, msg2Body, reply2Body, '我顺手补充一句', 'Leader 已完成初步排查']);

  // 顺带核对未传 deliveries.messages 时不丢任何已处理且无后续轮次的来信，以及同 commitSequence 按 ordinal 保序
  const sameCommitSnap = mailSnapshot({
    entries: [
      {
        ...rawEngineConversationSnapshot.entries[0]!,
        createdPosition: { commitSequence: 50, ordinal: 0 },
        value: { ...(rawEngineConversationSnapshot.entries[0]!.value as Record<string, unknown>), commitSequence: 50 },
      },
      {
        ...rawEngineConversationSnapshot.entries[1]!,
        createdPosition: { commitSequence: 50, ordinal: 1 },
        value: { ...(rawEngineConversationSnapshot.entries[1]!.value as Record<string, unknown>), commitSequence: 50 },
      },
      {
        ...rawEngineConversationSnapshot.entries[2]!,
        createdPosition: { commitSequence: 50, ordinal: 2 },
        value: { ...(rawEngineConversationSnapshot.entries[2]!.value as Record<string, unknown>), commitSequence: 50 },
      },
    ] as ConversationSnapshot['entries'],
    position: { ...rawEngineConversationSnapshot.position, watermark: 50 },
    resumeAfter: { commitSequence: 50, atCommitEnd: true },
  });
  expect(timeline(rawWorld({ conversation: sameCommitSnap, rounds: [] })).map((e) => e.text)).toEqual([
    msg1Body,
    reply1Body,
    msg2Body,
  ]);
});

it('clears an ended speech draft once conversation.read carries the matching roundReply even when readRounds lacks that round', async () => {
  vi.useFakeTimers();

  let currentConv: ConversationSnapshot = {
    entries: [rawEngineConversationSnapshot.entries[0]!],
    position: { snapshotId: 's-27', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 27, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 27, atCommitEnd: true },
    speechDraft: { roundId: round1Ref.roundId, sequence: 3, text: '老板好！我是 RAW' },
  };
  let roundsOutcome: { ok: true; value: { rounds: RoundActivityView[]; position: ReturnType<typeof position> } } | { ok: false; error: { code: 'HOST_OFFLINE'; retry: 'sameCommand'; location: string; correlationId: string } } = {
    ok: true,
    value: { rounds: [], position: position('r-empty') },
  };
  let onUpdate: ((u: MailUpdate) => void) | undefined;

  const win: Record<string, unknown> = {
    rawdeskMail: {
      current: async () => ({ ok: true, value: { instanceId: worldAddr.instanceId, company: org } }),
      chooseWorkspace: async () => ({ ok: true, value: { instanceId: worldAddr.instanceId, company: org } }),
      send: async () => ({ commandId: 'c', status: 'applied', result: {} }),
      read: async (_role: RoleAddress, view: string) => ({
        ok: true,
        value: view === 'owner'
          ? mailSnapshot(currentConv)
          : mailSnapshot({ entries: [], position: currentConv.position, resumeAfter: currentConv.resumeAfter }),
      }),
      follow: (_role: RoleAddress, _view: string, _after: number, cb: (u: MailUpdate) => void) => {
        onUpdate = cb;
        return () => {
          if (onUpdate === cb) onUpdate = undefined;
        };
      },
    },
    rawdeskOwner: {
      inboxList: async () => ({ ok: true, value: { items: [], position: position('in') } }),
      systemMessages: async () => ({ ok: true, value: { messages: [], position: position('sys') } }),
      inboxRead: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      budget: async () => ({ ok: true, value: { company: worldAddr } }),
      grants: async () => ({ ok: true, value: { grants: [], position: position('g') } }),
      prepare: async () => ({ ok: false, error: { code: 'ACCESS_DENIED', retry: 'none', location: 'test', correlationId: '' } }),
      confirm: async () => ({ status: 'cancelled' }),
    },
    rawdeskWork: {
      query: async (req: { method: string }) => {
        if (req.method === 'organization.listWorkers') return { ok: true, value: { workers: [], position: position('w') } };
        if (req.method === 'occupancy.status') return { ok: true, value: occupancy('raw', 'inRound') };
        return { ok: true, value: {} };
      },
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskIntervention: {
      query: async () => ({ ok: true, value: { messages: [], corrections: [], processed: [], position: position('d') } }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskOriginals: {
      rounds: async () => roundsOutcome,
    },
    rawdeskApproval: {
      approval: async () => ({ ok: false, error: { code: 'NOT_FOUND', retry: 'none', location: 'test', correlationId: '' } }),
      rules: async () => ({ ok: true, value: { version: 1, rules: [] } }),
    },
    rawdeskOrganization: {
      query: async (req: { method: string }) => (req.method === 'organization.read' ? { ok: true, value: { worlds: [org] } } : { ok: true, value: {} }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
      folders: async () => [],
      chooseFolder: async () => ({ ok: true, value: undefined }),
      pickFolder: async () => ({ ok: true, value: undefined }),
    },
    rawdeskHarness: {
      query: async (req: { method: string }) => (req.method === 'agents.bindings' ? { ok: true, value: { roles: [] } } : { ok: true, value: { catalog: [] } }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
    },
    rawdeskCollaboration: {
      query: async () => ({ ok: true, value: { settings: { enabled: false, sound: false }, version: 1 } }),
      command: async () => ({ commandId: 'c', status: 'applied', result: {} }),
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
    rawdeskFiles: { pick: async () => [] },
  };

  const prev = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = win;
  cleanups.push(() => {
    vi.clearAllTimers();
    (globalThis as { window?: unknown }).window = prev;
  });

  const desk = new RealDesk();
  await flush(40);
  expect(desk.worldFor('raw').chat.drafts).toEqual({ [round1Ref.roundId]: '老板好！我是 RAW' });

  // readRounds 缺这一轮（且本次读失败，排除 confirmedGone 路径），仅凭 conversation.read 已有的 roundReply + draftCleared 即可收起草稿
  roundsOutcome = { ok: false, error: { code: 'HOST_OFFLINE', retry: 'sameCommand', location: 'test', correlationId: 'c' } };
  currentConv = {
    entries: [rawEngineConversationSnapshot.entries[0]!, rawEngineConversationSnapshot.entries[1]!],
    position: { snapshotId: 's-33', target: rawRole, filter: { conversationId: 'owner/raw' }, watermark: 33, connectionGeneration: 1, complete: true },
    resumeAfter: { commitSequence: 33, atCommitEnd: true },
  };
  onUpdate?.({ messages: [], deliveries: [], commitSequence: 33, draftCleared: true });
  await flush(40);

  expect(desk.worldFor('raw').chat.drafts).toBeUndefined();
  const view = chatView(desk.worldFor('raw'));
  expect(view.rounds.find((r) => r.id === round1Ref.roundId)?.draft).toBeUndefined();
  expect(timeline(desk.worldFor('raw'))).toEqual([
    { kind: 'ask', id: msg1Id, text: msg1Body },
    { kind: 'reply', id: reply1SourceId, text: reply1Body },
  ]);
  const html = renderChat(desk.worldFor('raw'));
  expect(html.split(reply1Body).length - 1).toBe(1);
});

it('does not synthesize an extra round for a role-sent owner message such as an approval report or displace an active round', () => {
  const approvalReportBody = '申请合并 PR #12 到 main，测试全过。';
  const snap = mailSnapshot({
    entries: [
      rawEngineConversationSnapshot.entries[0]!,
      {
        kind: 'message',
        key: { world: worldAddr, messageId: 'approval-report-msg' },
        createdPosition: { commitSequence: 29, ordinal: 0 },
        publishedPosition: { commitSequence: 29, ordinal: 0 },
        position: { commitSequence: 29, ordinal: 0 },
        mailState: 'processed',
        deliveries: [],
        value: {
          messageId: 'approval-report-msg',
          conversationId: 'owner/raw',
          body: approvalReportBody,
          recipients: [],
          sender: { ...worldAddr, kind: 'role', subjectId: 'raw' },
          memberVersion: 1,
          commandId: 'cmd-approval-report',
          commitSequence: 29,
          scope: 'world',
          worldId: worldAddr.worldId,
        },
      },
    ] as ConversationSnapshot['entries'],
    position: { ...rawEngineConversationSnapshot.position, watermark: 29 },
    resumeAfter: { commitSequence: 29, atCommitEnd: true },
  });
  const liveRound: RoundActivityView = {
    round: round1Ref,
    state: 'inRound',
    items: [
      {
        round: round1Ref,
        holder: { deviceId: worldAddr.deviceId, instanceId: worldAddr.instanceId },
        sourceId: 'src-speech-1',
        recordId: 'src-speech-1',
        commitSequence: 28,
        activity: { kind: 'speech', speechSource: 'action' },
        body: '正在提 PR。',
      },
    ],
    unavailable: [],
  };
  const w: World = {
    ...rawWorld({
      conversation: snap,
      deliveries: { messages: [], corrections: [], processed: [{ messageId: msg1Id, conversationId: 'owner/raw', completedPosition: { commitSequence: 27, ordinal: 0 } }], position: position('d') },
      rounds: [liveRound],
    }),
    occupancy: new Map([['raw', occupancy('raw', 'inRound')]]),
  };
  w.chat.sending = [{ messageId: 'interject-1', commandId: 'cmd-int', text: '等等先别合' }];

  const view = chatView(w);
  expect(view.rounds).toHaveLength(1);
  expect(view.rounds[0]!.id).toBe(round1Ref.roundId);
  expect(view.rounds[0]!.reply.map((r) => r.text)).toEqual(['正在提 PR。']);
  // 正在跑的轮次仍在最后一位，老板的插话留在这一轮里标为 inject，而不是掉进底部 queued
  expect(view.queued).toEqual([]);
  expect(view.rounds[0]!.asks.find((a) => a.id === 'interject-1')?.delivery).toBe('inject');
});
