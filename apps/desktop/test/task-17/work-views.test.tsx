import { isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Receipt, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { AssignmentView, DeliveryView, OccupancyStatus, WorkerView, Worktree } from '@rawdesk/contracts/work';
import type { Outcome } from '../../src/preload/mail.js';
import {
  WorkerRows, commandIdFor, loadWorkers, namer, settleCommand, spawnAction,
  type WorkAction, type WorkApi, type WorkLink, type WorkRequest,
} from '../../src/renderer/work/Workers.js';
import { AssignmentBody, createWorktreeAction } from '../../src/renderer/work/Assignment.js';
import { DeliveryRow, deliverAction, registerAction, type ArtifactInput } from '../../src/renderer/work/Delivery.js';

// Expands plain function components and collects every button with its label and click handler.
function buttons(node: ReactNode): { label: string; disabled: boolean; click: () => void }[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (props: unknown) => ReactNode)(node.props));
  const inner = buttons(node.props.children);
  return node.type === 'button'
    ? [{ label: renderToStaticMarkup(<>{node.props.children}</>), disabled: !!node.props.disabled, click: node.props.onClick! }, ...inner]
    : inner;
}

const company = { deviceId: 'mac-1', instanceId: 'prod', worldId: 'company-1' };
const at = (roleId: string): RoleAddress => ({ ...company, roleId });
const pm: RoleSummary = { address: at('pm'), displayName: 'PM' };
const ceo: RoleSummary = { address: at('ceo'), displayName: 'CEO' };
const leader: RoleSummary = { address: at('leader'), displayName: 'Leader' };
const workspace = { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: '.' };
// Lowercase hex in the lengths work.json requires.
const baseCommit = 'ba5e'.repeat(10);
const commit = 'c0ffee10'.repeat(5);
const digest = 'd1'.repeat(32);

const status = (role: RoleAddress, generation?: number, state: 'inRound' | 'idle' = 'inRound'): OccupancyStatus => ({
  role, paused: false, commitSequence: 9,
  ...(generation === undefined ? {} : {
    attempt: {
      state,
      binding: {
        accountConfigVersion: 'a1', accountRef: 'acct', accountWindowIds: [], scope: 'node', worldId: company.worldId, scopeId: 'business', driverVersion: 'd1',
        execution: { deviceId: 'mac-1', instanceId: 'prod' }, grantVersion: 1, model: 'm', relationVersion: 1,
        ruleVersion: 1, settingsVersion: 's1',
        round: { attemptId: `attempt-${role.roleId}`, occupancyGeneration: generation, role, roundId: 'r1', sessionId: `s-${role.roleId}` },
      },
    },
  }),
});

const worker = (roleId: string, generation: number, version: number, archived = false): WorkerView => ({
  conversationId: `owner/${roleId}`,
  displayName: 'Worker',
  occupancy: status(at(roleId), generation),
  worker: { archived, scope: 'node', worldId: company.worldId, scopeId: 'business', initiatorRole: at('pm'), commandId: `spawn-${roleId}`, presetRoleKey: 'worker', role: at(roleId), version },
});

// Two workers with the same name and different role ids.
const workerA = worker('worker-a', 2, 5);
const workerB = worker('worker-b', 3, 6);

it('lists roles and two same-name workers with their running state, and each opens its own chat and close target', () => {
  const links: WorkLink[] = [];
  const actions: WorkAction[] = [];
  const rows = WorkerRows({
    roles: [{ role: ceo, status: status(ceo.address, 1, 'idle') }, { role: pm, status: status(pm.address) }, { role: leader }],
    workers: [workerA, workerB], locale: 'zh', onOpen: link => links.push(link), onRun: action => actions.push(action),
  });
  const html = renderToStaticMarkup(rows);
  expect(html).toContain('CEO · 空闲');
  expect(html).toContain('PM · 还没有运行');
  // A status that could not be read is not shown as never run.
  expect(html).toContain('Leader · 状态未读出');
  expect(html).not.toContain('Leader · 还没有运行');
  expect(html).toContain('Worker · worker-a · 正在跑一轮 · 上级 PM');
  expect(html).toContain('Worker · worker-b · 正在跑一轮 · 上级 PM');

  const found = buttons(rows);
  expect(found.map(button => button.label)).toEqual(['打开聊天', '打开聊天', '打开聊天', '打开聊天', '收回', '打开聊天', '收回']);
  found[3]!.click();
  found[5]!.click();
  found[6]!.click();
  expect(links).toEqual([
    { kind: 'chat', role: at('worker-a'), displayName: 'Worker · worker-a', conversationId: 'owner/worker-a' },
    { kind: 'chat', role: at('worker-b'), displayName: 'Worker · worker-b', conversationId: 'owner/worker-b' },
  ]);
  // Closing is conditional on the worker row version.
  expect(actions).toEqual([{
    method: 'occupancy.close', target: at('worker-b'), params: { occupancyGeneration: 3 }, expectedVersion: 6,
  }]);
});

it('spawns a worker under the chosen parent with the preset role', () => {
  expect(spawnAction(at('pm'), 'Worker', 'worker')).toEqual({
    method: 'organization.spawnWorker', target: at('pm'), params: { displayName: 'Worker', presetRoleKey: 'worker' },
  });
});

it('sends each action to its own target with a command id that holds until a committed receipt', async () => {
  const sent: (WorkRequest<'occupancy.close'> & { commandId: string })[] = [];
  let next: Receipt<Record<string, unknown>> = {
    commandId: 'x', status: 'needsReconciliation',
    error: { code: 'EFFECT_UNKNOWN', retry: 'reconcileFirst', location: 'desktop', correlationId: 'c' },
  };
  const api = { command: async (request: never) => { sent.push(request); return next; } } as unknown as WorkApi;
  const ids = new Map<string, string>();
  const closeB: WorkAction = { method: 'occupancy.close', target: at('worker-b'), params: { occupancyGeneration: 3 }, expectedVersion: 6 };
  const closeA: WorkAction = { method: 'occupancy.close', target: at('worker-a'), params: { occupancyGeneration: 2 }, expectedVersion: 5 };
  const closeBNewer: WorkAction = { ...closeB, expectedVersion: 7 };

  const send = async (action: WorkAction) => {
    const receipt = await api.command({ ...action, commandId: commandIdFor(ids, action) } as never);
    settleCommand(ids, action, receipt as Receipt<Record<string, unknown>>);
  };
  await send(closeB);
  await send(closeB);
  await send(closeA);
  await send(closeBNewer);
  next = { commandId: sent[0]!.commandId, status: 'applied', commitSequence: 10, result: {} };
  await send(closeB);
  await send(closeB);

  expect(sent.map(request => [request.method, request.target.roleId])).toEqual([
    ['occupancy.close', 'worker-b'], ['occupancy.close', 'worker-b'], ['occupancy.close', 'worker-a'],
    ['occupancy.close', 'worker-b'], ['occupancy.close', 'worker-b'], ['occupancy.close', 'worker-b'],
  ]);
  expect(sent.map(request => request.expectedVersion)).toEqual([6, 6, 5, 7, 6, 6]);
  // An unknown result keeps the key; another target or a newer read version gets its own; after commit the next one is new.
  expect(sent[1]!.commandId).toBe(sent[0]!.commandId);
  expect(sent[2]!.commandId).not.toBe(sent[0]!.commandId);
  expect(sent[3]!.commandId).not.toBe(sent[0]!.commandId);
  expect(sent[4]!.commandId).toBe(sent[0]!.commandId);
  expect(sent[5]!.commandId).not.toBe(sent[0]!.commandId);
});

it('reads every worker page from the company target', async () => {
  const requests: WorkRequest<'organization.listWorkers'>[] = [];
  const page = (workers: WorkerView[], nextCursor?: string) => ({
    ok: true as const,
    value: {
      workers,
      position: {
        complete: nextCursor === undefined, connectionGeneration: 1, filter: {}, snapshotId: 'snap', target: company, watermark: 9,
        ...(nextCursor ? { nextCursor } : {}),
      },
    },
  });
  const api = {
    query: async (request: WorkRequest<'organization.listWorkers'>): Promise<Outcome<unknown>> => {
      requests.push(request);
      return request.params.cursor ? page([workerB]) : page([workerA], 'cursor-2');
    },
  } as unknown as WorkApi;
  const listed = await loadWorkers(api, company);
  expect(listed).toEqual({ ok: true, value: [workerA, workerB] });
  expect(requests).toEqual([
    { method: 'organization.listWorkers', target: company, params: {} },
    { method: 'organization.listWorkers', target: company, params: { cursor: 'cursor-2' } },
  ]);
});

const origin = { role: at('pm'), conversationId: 'owner/pm', messageId: 'dispatch-mail-1' };
const assignment = { assignmentId: 'assignment-1', scope: 'node' as const, worldId: company.worldId, scopeId: 'business', dispatchCommandId: 'dispatch-1', origin, workspace };
const tree = (worker: RoleAddress, state: 'active' | 'released', version = 1): Worktree => ({
  worktreeId: `tree-${worker.roleId}`, assignmentId: 'assignment-1', baseCommit, holder: { deviceId: 'mac-1', instanceId: 'prod' },
  repository: { fileId: 'f0', volumeId: 'v1', workspace },
  checkout: { fileId: 'f1', volumeId: 'v1', workspace: { ...workspace, relativePath: `trees/${worker.roleId}` } },
  state, version, worker,
});
// Participants are the role and its occupancy generation, plus the round when the role itself acted in one.
const claim = {
  assignmentId: 'assignment-1', claimVersion: 2, commandId: 'claim-1',
  claimant: { role: at('worker-a'), occupancyGeneration: 2, round: workerA.occupancy.attempt!.binding.round },
};
const delivered: DeliveryView = {
  recordId: 'record-7',
  artifacts: [{
    assignmentId: 'assignment-1', byteLength: 120, commit, contentRef: 'blob-1', worktreeId: 'tree-worker-a',
    pullRequest: { repository: 'github.com/Chaunyzhang/rawdesk', number: 41 },
    ref: { artifactId: 'artifact-1', digest, holder: { deviceId: 'mac-1', instanceId: 'prod' }, version: 1 },
    tests: [{ command: 'pnpm test', result: 'passed' }],
  }],
  delivery: {
    artifacts: [], assignmentId: 'assignment-1', claimVersion: 2, commandId: 'deliver-1', deliveryId: 'delivery-1',
    mail: { role: at('pm'), conversationId: 'owner/pm', messageId: 'delivery-mail-1' },
    sender: claim.claimant,
    initiator: { ...company, kind: 'role', subjectId: 'worker-a' },
  },
};

it('offers the claim to each same-name worker by its own role id', () => {
  const view: AssignmentView = { assignment, deliveries: [], version: 7, worktrees: [] };
  const actions: WorkAction[] = [];
  const body = AssignmentBody({
    view, workers: [workerA, workerB], name: namer([pm], [workerA, workerB]), locale: 'zh',
    onOpen: () => {}, onRun: action => actions.push(action),
  });
  const claims = buttons(body).filter(button => button.label === '由它领取');
  claims.forEach(button => button.click());
  expect(actions).toEqual([
    { method: 'assignments.claim', target: at('worker-a'), params: { assignmentId: 'assignment-1' }, expectedVersion: 7 },
    { method: 'assignments.claim', target: at('worker-b'), params: { assignmentId: 'assignment-1' }, expectedVersion: 7 },
  ]);
});

it('still opens the delivery from the original assignment after the worker is closed', () => {
  const closedA = worker('worker-a', 2, 8, true);
  const view: AssignmentView = {
    assignment, claim, recordId: 'record-1', version: 4,
    worktrees: [tree(at('worker-a'), 'released'), tree(at('worker-b'), 'active', 3)], deliveries: [delivered],
  };
  const links: WorkLink[] = [];
  const actions: WorkAction[] = [];
  const body = AssignmentBody({
    view, workers: [closedA, workerB], name: namer([pm], [closedA, workerB]), locale: 'zh',
    onOpen: link => links.push(link), onRun: action => actions.push(action),
  });
  const html = renderToStaticMarkup(body);
  expect(html).toContain('领取者 Worker · worker-a · 领取版本 2 · 已收回');
  expect(html).toContain('交货 delivery-1 · 来自 Worker · worker-a · 发起人 Worker · worker-a · 原记录号 record-7');
  expect(html).toContain(`提交 ${commit} · PR github.com/Chaunyzhang/rawdesk#41`);
  expect(html).toContain('测试：pnpm test → passed');

  const found = buttons(body);
  expect(found.map(button => button.label)).toEqual([
    '打开原聊天', '打开聊天', '释放', '打开原派单', '打开交货信', '打开交货人聊天',
  ]);
  found.forEach(button => button.click());
  expect(links).toEqual([
    { kind: 'chat', role: at('pm'), displayName: 'PM', conversationId: 'owner/pm', messageId: 'dispatch-mail-1' },
    { kind: 'chat', role: at('worker-a'), displayName: 'Worker · worker-a', conversationId: 'owner/worker-a' },
    { kind: 'assignment', company, assignmentId: 'assignment-1' },
    { kind: 'chat', role: at('pm'), displayName: 'PM', conversationId: 'owner/pm', messageId: 'delivery-mail-1' },
    { kind: 'chat', role: at('worker-a'), displayName: 'Worker · worker-a' },
  ]);
  // Only the active worktree can be released, at its own worker.
  expect(actions).toEqual([{
    method: 'workspaces.releaseWorktree', target: at('worker-b'), params: { worktreeId: 'tree-worker-b' }, expectedVersion: 3,
  }]);
});

it('creates worktrees, registers artifacts and delivers as the claimant', () => {
  const view: AssignmentView = { assignment, claim, version: 3, worktrees: [], deliveries: [] };
  expect(createWorktreeAction(view, 'trees/worker-a', 'main', '')).toEqual({
    method: 'workspaces.createWorktree', target: at('worker-a'),
    params: {
      assignmentId: 'assignment-1', repository: workspace, baseRevision: 'main',
      checkout: { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: 'trees/worker-a' },
    },
  });
  const input: ArtifactInput = {
    commit, file: 'dist/out.txt', testCommand: 'pnpm test', testResult: 'passed',
    prRepository: 'github.com/Chaunyzhang/rawdesk', prNumber: '41',
  };
  const checkout = tree(at('worker-a'), 'active');
  expect(registerAction('assignment-1', at('worker-a'), checkout, input)).toEqual({
    method: 'artifacts.register', target: at('worker-a'),
    params: {
      assignmentId: 'assignment-1', worktreeId: 'tree-worker-a', commit,
      file: { ownerDeviceId: 'mac-1', rootId: 'root-1', relativePath: 'trees/worker-a/dist/out.txt' },
      tests: [{ command: 'pnpm test', result: 'passed' }],
      pullRequest: { repository: 'github.com/Chaunyzhang/rawdesk', number: 41 },
    },
  });
  // Half-filled PR, a malformed or unsafe PR number, or a test result without its command is not sent.
  for (const change of [
    { prNumber: '' }, { prRepository: '' }, { prNumber: '#41' }, { prNumber: '0' }, { prNumber: '9007199254740992' },
    { testCommand: '' },
  ]) {
    expect(registerAction('assignment-1', at('worker-a'), checkout, { ...input, ...change })).toBeUndefined();
  }
  expect(registerAction('assignment-1', at('worker-a'), checkout, { ...input, prRepository: '', prNumber: '', testCommand: '', testResult: '' })?.params)
    .toMatchObject({ tests: [] });
  // With a claim, the delivery names the claim version.
  expect(deliverAction(view, at('worker-a'), delivered.artifacts, '做完了', 'mail-9')).toEqual({
    method: 'assignments.deliver', target: at('worker-a'),
    params: { assignmentId: 'assignment-1', claimVersion: 2, artifacts: [delivered.artifacts[0]!.ref], body: '做完了', messageId: 'mail-9' },
  });
});

it('lets the owner deliver without a claim and shows the owner as the actual initiator', () => {
  const unclaimed: AssignmentView = { assignment, version: 3, worktrees: [], deliveries: [] };
  expect(deliverAction(unclaimed, at('pm'), [], '老板直接交', 'mail-10')).toEqual({
    method: 'assignments.deliver', target: at('pm'),
    params: { assignmentId: 'assignment-1', artifacts: [], body: '老板直接交', messageId: 'mail-10' },
  });
  const byOwner: DeliveryView = {
    artifacts: [],
    delivery: {
      artifacts: [], assignmentId: 'assignment-1', commandId: 'deliver-2', deliveryId: 'delivery-2',
      mail: { role: at('pm'), conversationId: 'owner/pm', messageId: 'mail-10' },
      sender: { role: at('pm'), occupancyGeneration: 1 },
      initiator: { ...company, kind: 'owner', subjectId: 'owner' },
    },
  };
  const html = renderToStaticMarkup(
    <ul><DeliveryRow view={byOwner} name={namer([pm], [])} locale="zh" onOpen={() => {}} /></ul>,
  );
  expect(html).toContain('交货 delivery-2 · 来自 PM · 发起人 老板');
});
