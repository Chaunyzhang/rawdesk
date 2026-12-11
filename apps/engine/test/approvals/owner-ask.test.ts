import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type * as D from '@rawdesk/contracts/driver';
import { checkExecutionFrame, openRoundDigest, type LiveExecution } from '@rawdesk/contracts/harness';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { checkIssuedPermission } from '../../src/execution/peer-approval.js';
import { launchRef, type Launch, type PeerRoute } from '../../src/execution/peer-placement.js';
import { inboxPermissionAnswers } from '../../src/execution/permission-answer.js';
import { answerInboxPermission, nativePermission, takePermissionReply } from '../../src/execution/provider-requests.js';
import type { LiveControl } from '../../src/execution/round-control.js';
import { ingestSubagentReport } from '../../src/execution/subagent-reports.js';
import { put } from '../../src/execution/wake.js';
import { editor, host, owner, world } from '../support/world.js';
import { header, link, running } from '../support/role-commands.js';

const validInboxItem = ownerValidator('#/definitions/InboxItem');
const capabilities: D.DriverCapabilities = { permissionReply: false, ownerAskReply: true, formReply: false, interrupt: true,
  intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };

// A round whose host answers only the questions it marks ownerAsk, as Claude's host does.
function asking(flags: Partial<Pick<D.ApprovalPending, 'ownerAsk' | 'brakeChecked' | 'input' | 'toolName'>> = { ownerAsk: true, brakeChecked: true },
  child?: D.SubagentRef) {
  const f = running();
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { capabilities, link, tree: f.frame.tree }));
  const permission: D.ApprovalPending = { ...f.permission, toolName: 'Write', input: { file_path: '/repo/a.txt' }, ...flags };
  f.report(permission);
  if (child) {
    f.write(tx => {
      ingestSubagentReport(f.db, tx, f.budget, link, f.session.tree, { kind: 'driver.subagent', session: f.session, target: f.target,
        header: header('child-start'), event: 'start', child, sourceRef: 'raw/child-start' }, 1000, true);
      ingestSubagentReport(f.db, tx, f.budget, link, f.session.tree, { kind: 'driver.subagent', session: f.session, target: f.target,
        header: header('child-ask'), event: 'approvalPending', requestId: permission.vendorRequestId, child, sourceRef: 'raw/child-ask' }, 1000);
    });
  }
  const key = JSON.stringify([f.round.attemptId, permission.vendorRequestId]);
  const itemId = JSON.stringify(['execution.permissionPending', key]);
  const take = (id: string, nowMs = 1000) => f.write(tx => takePermissionReply(tx, link, f.session, permission, f.action, child, id, nowMs));
  const answer = (option: string) => f.write(tx => {
    const item = tx.readRow({ domain: 'owner-inbox.item', id: itemId })!.value;
    return answerInboxPermission(tx, { protocolMajor: 1, target: world, commandId: 'answer-' + option, method: 'inbox.reply',
      params: { kind: 'answer', itemId, messageId: 'reply', causeKind: 'action', causeId: f.action.binding.actionId, option } }, item);
  });
  return { ...f, permission, key, itemId, take, answer };
}

it('puts an unlisted question of the chosen mode to the owner and sends the owner\'s answer', () => {
  const f = asking();
  expect(f.take('waiting')).toBeUndefined();
  expect(f.row('owner-inbox.item', f.itemId)).toMatchObject({ kind: 'execution.permissionPending', status: 'open',
    sourceId: f.action.binding.actionId, conversationId: f.intent.conversationId, body: expect.stringContaining('Write') });
  expect(f.row('approvals.approval', 'approval/' + f.action.binding.actionId)).toBeUndefined();
  // Asking again keeps the one card.
  expect(f.take('still-waiting')).toBeUndefined();
  expect(f.answer('maybe')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  expect(f.answer('deny')).toMatchObject({ role: f.round.role });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('resolved');
  expect(f.row('execution.providerRequest', f.key)).toMatchObject({ ownerAnswer: 'deny' });
  expect(f.answer('allow')).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  const reply = f.take('answer')!;
  expect(reply.frame.intent).toMatchObject({ kind: 'permissionReply', basis: 'ownerAnswer', decision: 'deny' });
  expect(checkExecutionFrame({ ...link, local: link.peer, peer: link.local }, reply.frame, reply.live)).toBeUndefined();
  expect(f.take('again')).toBeUndefined();
});

it('lets the owner allow, and closes the card when the Agent withdraws its question', () => {
  const f = asking();
  f.take('waiting');
  f.answer('allow');
  expect(f.take('answer')!.frame.intent).toMatchObject({ basis: 'ownerAnswer', decision: 'allow' });
  const g = asking();
  g.take('waiting');
  g.report({ kind: 'driver.vendorReply', outcome: 'cancelled', header: header('cancel'), target: g.target,
    vendorRequestId: g.permission.vendorRequestId, sourceRef: 'vendor/cancel' });
  expect(g.row('owner-inbox.item', g.itemId)?.status).toBe('resolved');
});

it('keeps the irreversible list first, unless the same call already went through it', () => {
  const listed = asking({ ownerAsk: true });
  listed.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: listed.action.binding.operation }] }));
  expect(listed.take('waiting')).toBeUndefined();
  expect(listed.row('approvals.approval', 'approval/' + listed.action.binding.actionId)).toMatchObject({ state: 'pending' });
  expect(listed.row('owner-inbox.item', listed.itemId)).toBeUndefined();
  const checked = asking();
  checked.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: checked.action.binding.operation }] }));
  expect(checked.take('waiting')).toBeUndefined();
  expect(checked.row('approvals.approval', 'approval/' + checked.action.binding.actionId)).toBeUndefined();
  expect(checked.row('owner-inbox.item', checked.itemId)).toMatchObject({ status: 'open' });
});

it('keeps an unanswered ownerAsk question open past 3 hours without expiring, and answers unlisted non-ownerAsk questions', () => {
  const f = asking();
  f.take('waiting');
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('open');
  // Even far past 3 hours (10_800_000 ms), no artificial expiry denial is issued.
  expect(f.take('late', Date.now() + 10_800_000 * 10)).toBeUndefined();
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('open');
  expect(f.answer('allow')).toMatchObject({ role: f.round.role });
  expect(f.take('late-answer', Date.now() + 10_800_000 * 10)!.frame.intent)
    .toMatchObject({ basis: 'ownerAnswer', decision: 'allow' });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('resolved');

  const legacy = asking({});
  expect(legacy.take('reply')!.frame.intent).toMatchObject({ basis: 'notListed', decision: 'allow' });
  expect(legacy.row('owner-inbox.item', legacy.itemId)).toBeUndefined();
});

it('runs Claude host -> engine past 3h -> late owner deny -> Claude receives deny -> card closes end-to-end', async () => {
  const hostModule = (name: string) => import(new URL('../../../driver-host/src/' + name + '.ts', import.meta.url).href);
  const hostRequire = createRequire(new URL('../../../driver-host/package.json', import.meta.url));
  const claudeSdk = await import(hostRequire.resolve('@rawdesk/driver-claude/sdk'));
  const { claudeAsksOwner } = await import(hostRequire.resolve('@rawdesk/driver-claude/events'));
  const { CheckpointFile } = await hostModule('checkpoint');
  const { HostedSession } = await hostModule('session');
  const { claudeProtocol, HostedSessions } = await hostModule('sessions');

  const f = running();
  const dir = await mkdtemp(join(tmpdir(), 'rd-pm-m3-e2e-'));
  const store = await CheckpointFile.load(join(dir, 'state'), f.frame.tree, 1, f.target.vendorSessionId);
  const ended = Promise.withResolvers<void>();
  onTestFinished(async () => { await store.release(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

  let callbacks!: { record(frame: TreeOutput): Promise<unknown>; permission(call: Record<string, unknown>): Promise<unknown> };
  const evidence = { sdkVersion: claudeSdk.claudeDriverVersion, cwd: dir, args: [], promptDigest: 'a'.repeat(64) };
  vi.spyOn(claudeSdk, 'startClaude').mockImplementation(((cfg: { executable: string }, _id: string, port: { launch(o: unknown): void; write(f: unknown): Promise<void> }, handlers: typeof callbacks) => {
    callbacks = handlers;
    port.launch({ command: cfg.executable, args: [], cwd: dir, env: {}, signal: new AbortController().signal });
    return { finished: ended.promise, launchEvidence: () => evidence, publishRawdeskMcp: async () => {},
      send(id: string) {
        void port.write({ tree: f.frame.tree, header: header('in-' + id), kind: 'tree.input',
          bytesBase64: Buffer.from(JSON.stringify({ type: 'user', uuid: id }) + '\n').toString('base64'), continued: false } as never);
      } };
  }) as never);

  const permit = { ...f.frame.permit, binding: { ...f.frame.permit.binding, driverVersion: claudeSdk.claudeDriverVersion, permissionMode: 'default' } };
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree: f.frame.tree, environment: {}, systemPrompt: '',
    model: permit.binding.model, grantVersion: permit.binding.grantVersion, driverVersion: claudeSdk.claudeDriverVersion,
    settingsVersion: permit.binding.settingsVersion, accountConfigVersion: permit.binding.accountConfigVersion,
    accountRef: permit.binding.accountRef, permissionMode: 'default',
    workspaceIdentity: { workspace: f.frame.workspace, volumeId: 'v', fileId: 'f' } };
  const session = new HostedSession(store, {
    proxy: { tree: f.frame.tree, header, launch: vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(),
      killed: false, exitCode: null, kill: () => false, endInput: async () => {} })), write: vi.fn(), acknowledge: vi.fn() },
    registration: async () => ({ ...host, engineLaunchId: link.engineLaunchId }),
    resolve: async () => config, consumePermit: async () => 'consumed' as const,
    admit: vi.fn(async () => ({ kind: 'unlisted' as const })),
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn(),
    opening: (launched: unknown) => ({ session: f.session, launch: launched,
      runtime: { execution: host, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }),
  }, f.session.driverLaunchId);
  const issued = new Map<string, object>();
  const executions = new Map<string, LiveExecution>();
  const endpoint = await new HostedSessions('claude', claudeSdk.claudeDriverVersion, f.session.driverLaunchId).bind(
    store, { execution: host, role: editor, sessionId: f.round.sessionId, occupancyGeneration: f.round.occupancyGeneration,
      driverId: 'claude', driverVersion: claudeSdk.claudeDriverVersion, vendorInstanceId: f.session.vendorInstanceId },
    1, claudeProtocol(session, () => claudeAsksOwner(config.permissionMode)), {
      issuedOpen: async (id: string) => issued.get(id) as never,
      consumePermit: async () => 'consumed' as const,
      execution: (id: string) => executions.get(id),
    });
  const delivered: Record<string, unknown>[] = [];
  const conn = { local: host, peer: host, generation: link.connectionGeneration, engineLaunchId: link.engineLaunchId,
    async deliver(report: Record<string, unknown>) { delivered.push(report); if (report.kind === 'driver.checkpoint') return {}; } };
  const handshake = await endpoint.handshake(conn, { kind: 'driver.handshake', tree: f.frame.tree, header: header('hs'), challenge: 'q' });
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { capabilities: handshake.capabilities, link, tree: f.frame.tree }));

  const openBody = { tree: f.frame.tree, workspace: f.frame.workspace, inputs: f.frame.inputs, permit };
  const openFrame = { kind: 'driver.openRoundV2' as const, header: header('open-m3'), ...openBody, parameterDigest: openRoundDigest(openBody) };
  issued.set('open-m3', { ...openFrame, originalRequestId: 'open-m3' });
  await endpoint.open(conn, openFrame);

  let seq = 0;
  const output = (body: object) => callbacks.record({ kind: 'tree.output', tree: f.frame.tree, header: header('o-' + ++seq),
    stream: 'stdout', sequence: seq, continued: false,
    bytesBase64: Buffer.from(JSON.stringify({ uuid: 'u-' + seq, session_id: f.target.vendorSessionId, ...body }) + '\n').toString('base64') } as TreeOutput);
  await output({ type: 'system', subtype: 'init', model: permit.binding.model });
  await output({ type: 'user', isReplay: true, message: { role: 'user', content: 'go' }, uuid: store.snapshot().active!.promptId });

  const input = { file_path: '/repo/a.txt', content: 'x' };
  await output({ type: 'control_request', request_id: 'ask-exp', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-exp', input } });
  const rawPending = [...delivered, ...store.snapshot().reports.map((r: { report: unknown }) => r.report)]
    .find((r): r is D.ApprovalPending => (r as D.ApprovalPending).kind === 'driver.approvalPending' && (r as D.ApprovalPending).vendorRequestId === 'ask-exp')!;
  const pending: D.ApprovalPending = { ...rawPending, header: header('ask-exp') };
  expect(pending).toMatchObject({ ownerAsk: true, brakeChecked: true });

  // Claude's SDK callback begins waiting on the owner's answer.
  const claudeWaiting = callbacks.permission({ requestId: 'ask-exp', toolUseId: 'tool-exp', tool: 'Write',
    input, signal: new AbortController().signal });

  // Engine receives the host's report and opens the owner inbox card without artificial 3h expiry.
  f.report(pending);
  const actionId = JSON.stringify([f.round.attemptId, 'action', pending.sourceRef, pending.toolCallId]);
  const expAction = f.write(tx => nativePermission(tx, actionId)!.action);
  const itemId = JSON.stringify(['execution.permissionPending', JSON.stringify([f.round.attemptId, pending.vendorRequestId])]);
  expect(expAction.binding.expiresAtMs).toBe(Number.MAX_SAFE_INTEGER);
  expect(f.write(tx => takePermissionReply(tx, link, f.session, pending, expAction, undefined, 'wait-exp', Date.now() + 20_000_000))).toBeUndefined();
  expect(f.row('owner-inbox.item', itemId)?.status).toBe('open');

  // Even past 10 hours, owner answer succeeds, closes the card, and emits ownerAnswer deny frame.
  f.write(tx => {
    const item = tx.readRow({ domain: 'owner-inbox.item', id: itemId })!.value;
    return answerInboxPermission(tx, { protocolMajor: 1, target: world, commandId: 'late-deny', method: 'inbox.reply',
      params: { kind: 'answer', itemId, messageId: 'late-deny-msg', causeKind: 'action', causeId: expAction.binding.actionId, option: 'deny' } }, item);
  });
  const issuedDeny = f.write(tx => takePermissionReply(tx, link, f.session, pending, expAction, undefined, 'deny-late', Date.now() + 40_000_000))!;
  expect(issuedDeny.frame.intent).toMatchObject({ kind: 'permissionReply', basis: 'ownerAnswer', decision: 'deny' });
  expect(f.row('owner-inbox.item', itemId)?.status).toBe('resolved');

  // Claude host executes the engine's ownerAnswer deny frame -> Claude receives the denial.
  const hostFrame = { ...issuedDeny.frame, permit };
  const hostLive: LiveExecution = { ...issuedDeny.live, permit };
  executions.set(hostFrame.header.requestId, hostLive);
  expect(await endpoint.execute(conn, hostFrame)).toMatchObject({ state: 'possiblySent' });
  expect(await claudeWaiting).toEqual({ behavior: 'deny', message: '老板没有同意这一步，未执行。' });
});

it('enforces owner-only answering via permission-answer.ts, rejects role and INSTANCE_MISMATCH, and wakes live or scheduled background subagents (M4)', () => {
  const f = asking();
  f.take('waiting');
  const ordinary = inboxHandlers({} as never)['inbox.reply'];
  const posted: unknown[] = [];
  const committed = { postMessage: (v: unknown) => posted.push(v) } as unknown as import('node:worker_threads').BroadcastChannel;
  const permissionsWake = vi.fn();
  const schedule = vi.fn();
  const liveControls = new Map<string, LiveControl>([[editor.roleId, { attemptId: f.round.attemptId, permissions: permissionsWake } as unknown as LiveControl]]);
  const reply = inboxPermissionAnswers(world, f.db, f.writer, liveControls, committed, schedule);

  const cmd = (commandId: string, option = 'allow', target = world) => ({
    protocolMajor: 1, commandId, target, method: 'inbox.reply',
    params: { kind: 'answer', itemId: f.itemId, messageId: 'm-' + commandId, causeKind: 'action', causeId: f.action.binding.actionId, option },
  });

  // 1. Role caller is rejected with ACCESS_DENIED; card stays open.
  const roleCaller = sessionCaller({ scope: 'node', worldId: world.worldId, scopeId: 'a', role: editor,
    tokenDigest: '1'.repeat(64), execution: host, revoked: false, occupancyGeneration: 1, sessionId: 's', tree: f.frame.tree });
  expect(reply(cmd('by-role'), roleCaller, ordinary)).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('open');

  // 2. Wrong world or wrong instance target gets INSTANCE_MISMATCH.
  expect(reply(cmd('wrong-world', 'allow', { ...world, worldId: 'other-world' }), owner, ordinary))
    .toMatchObject({ status: 'failed', error: { code: 'INSTANCE_MISMATCH', location: 'target' } });
  expect(reply(cmd('wrong-instance', 'allow', { ...world, instanceId: 'other-inst' }), owner, ordinary))
    .toMatchObject({ status: 'failed', error: { code: 'INSTANCE_MISMATCH', location: 'target' } });

  // 3. Local owner succeeds, resolves card, notifies committed, and wakes active liveControls.
  expect(reply(cmd('by-owner'), owner, ordinary)).toMatchObject({ status: 'applied' });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('resolved');
  expect(posted).toHaveLength(1);
  expect(permissionsWake).toHaveBeenCalledTimes(1);
  expect(schedule).not.toHaveBeenCalled();

  // 4. M4: When parent round has ended (not in liveControls), local owner answer wakes schedule(attemptId) for childPermissions().
  const bg = asking({ ownerAsk: true, brakeChecked: true }, { taskId: 'task-1', taskGeneration: 1 });
  bg.take('waiting');
  bg.report({ kind: 'driver.terminal', target: bg.target, header: header('parent-end'), state: 'completed', sourceRef: 'raw/end', finalText: 'done' });
  // S2 check: live background subagent's permissionPending card stays OPEN across parent terminal!
  expect(bg.row('owner-inbox.item', bg.itemId)?.status).toBe('open');
  const bgSchedule = vi.fn();
  const bgReply = inboxPermissionAnswers(world, bg.db, bg.writer, new Map(), committed, bgSchedule);
  expect(bgReply({
    protocolMajor: 1, commandId: 'bg-owner', target: world, method: 'inbox.reply',
    params: { kind: 'answer', itemId: bg.itemId, messageId: 'm-bg', causeKind: 'action', causeId: bg.action.binding.actionId, option: 'allow' },
  }, owner, ordinary)).toMatchObject({ status: 'applied' });
  expect(bgSchedule).toHaveBeenCalledWith(bg.round.attemptId);
});

it('resolves stale permissionPending cards on late owner reply and on round end (S2)', () => {
  // Case 1: Round ends while non-child card is open -> closeProviderRequests resolves the card immediately.
  const f = asking();
  f.take('waiting');
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('open');
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end'), state: 'completed', sourceRef: 'raw/end', finalText: 'done' });
  expect(f.row('owner-inbox.item', f.itemId)?.status).toBe('resolved');

  // Case 2: Card is still open in DB when request already closed/expired -> clicking reply resolves stale card, notifies committed, returns WRITE_CONFLICT.
  const g = asking();
  g.take('waiting');
  g.write(tx => {
    const cur = tx.readRow({ domain: 'execution.providerRequest', id: g.key })!.value;
    put(tx, { domain: 'execution.providerRequest', id: g.key }, { ...cur, closed: { outcome: 'cancelled', sourceRef: 'raw/c' } });
  });
  expect(g.row('owner-inbox.item', g.itemId)?.status).toBe('open');
  const posted: unknown[] = [];
  const committed = { postMessage: (v: unknown) => posted.push(v) } as unknown as import('node:worker_threads').BroadcastChannel;
  const reply = inboxPermissionAnswers(world, g.db, g.writer, new Map(), committed);
  const receipt = reply({
    protocolMajor: 1, commandId: 'late-click', target: world, method: 'inbox.reply',
    params: { kind: 'answer', itemId: g.itemId, messageId: 'm-late', causeKind: 'action', causeId: g.action.binding.actionId, option: 'allow' },
  }, owner, inboxHandlers({} as never)['inbox.reply']);
  expect(receipt).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(g.row('owner-inbox.item', g.itemId)?.status).toBe('resolved');
  expect(posted).toHaveLength(1);
});

it('retains full untruncated input and direct tool-call reference on permissionPending cards (S3)', () => {
  const longContent = 'x'.repeat(1200);
  const fullInput = { file_path: '/repo/long.txt', content: longContent };
  const child = { taskId: 'task-s3', taskGeneration: 1 };
  const f = asking({ ownerAsk: true, brakeChecked: true, toolName: 'Write', input: fullInput }, child);
  f.take('waiting');
  const item = f.row('owner-inbox.item', f.itemId)!;
  expect(validInboxItem({ ...item, createdAtMs: 1000 }), JSON.stringify(validInboxItem.errors)).toBe(true);
  // Body keeps existing wording while permissionRequest holds the full untruncated payload & direct reference.
  expect(item.body).toContain('Write');
  expect(item.permissionRequest).toEqual({
    round: f.round,
    toolCallId: f.permission.toolCallId,
    vendorRequestId: f.permission.vendorRequestId,
    toolName: 'Write',
    input: fullInput,
    child,
  });
  expect((item.permissionRequest as { input: { content: string } }).input.content.length).toBe(1200);
});

it('skips duplicate irreversible rule checks on remote checkIssuedPermission only for brakeChecked ownerAsk ownerAnswer (S10, S4)', () => {
  const f = asking({ ownerAsk: true, brakeChecked: true });
  f.take('waiting');
  f.answer('allow');
  const issued = f.take('answer')!;
  const launch = { kind: 'driver.openRoundV2', header: f.frame.header, tree: f.frame.tree, workspace: f.frame.workspace,
    inputs: f.frame.inputs, permit: f.frame.permit, parameterDigest: f.frame.parameterDigest } as unknown as Launch;
  const trustSubject = { peer: { mode: 'executor' as const, address: host, fingerprint: 'a'.repeat(64), allowedWorlds: [world] },
    connectionGeneration: link.connectionGeneration };
  const peer: PeerRoute = {
    world, execution: host, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration,
    trustVersion: 1, subject: trustSubject as never,
  } as unknown as PeerRoute;
  const evidenceRef = { domain: 'execution.finalEvidence', id: f.action.binding.actionId };
  // Seed world peer trust + launch + matching irreversible rule, with fresh occurredAtMs so nativePermission is not expired.
  f.write(tx => {
    put(tx, launchRef(f.round.attemptId), launch);
    put(tx, { domain: 'devices.trust', id: JSON.stringify([host.deviceId, host.instanceId]) }, {
      ...trustSubject, paired: true, decisionId: 'dec-trust' });
    put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
      rules: [{ ruleId: 'publish', operation: 'Write' }] });
    const ev = tx.readRow(evidenceRef)!.value;
    put(tx, evidenceRef, { ...ev, occurredAtMs: Date.now() });
  });
  // S10: ownerAnswer + ownerAsk + brakeChecked bypasses duplicate rule check.
  expect(() => f.write(tx => checkIssuedPermission(tx, launch, peer, issued.live))).not.toThrow();

  // Without brakeChecked: matching rule STILL blocks with WRITE_CONFLICT.
  f.write(tx => {
    const ev = tx.readRow(evidenceRef)!.value;
    const body = JSON.parse(String(ev.body));
    delete body.brakeChecked;
    put(tx, evidenceRef, { ...ev, body: JSON.stringify(body) });
  });
  let conflictErr: unknown;
  try { f.write(tx => checkIssuedPermission(tx, launch, peer, issued.live)); } catch (e) { conflictErr = e; }
  expect(conflictErr).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
});

it('propagates multi-option choices, metadata, and message flag from driver.approvalPending -> InboxItem -> inbox.reply -> PermissionReplyIntent', () => {
  const f = running();
  const capabilitiesMulti: D.DriverCapabilities = { permissionReply: true, ownerAskReply: true, formReply: false, interrupt: true,
    intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false };
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: f.frame.tree.launchId }, { capabilities: capabilitiesMulti, link, tree: f.frame.tree }));
  const options: [D.ApprovalOption, ...D.ApprovalOption[]] = [
    { optionId: 'accept', label: 'Accept once', kind: 'allow_once' },
    { optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' },
    { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
  ];
  const pending: D.ApprovalPending = {
    ...f.permission, ownerAsk: true, toolName: 'Bash', input: { command: 'curl https://example.com' },
    title: 'Allow network command', description: 'Accesses example.com', blockedPath: '/work',
    options, supportsMessage: true,
  };
  f.report(pending);
  const key = JSON.stringify([f.round.attemptId, pending.vendorRequestId]);
  const itemId = JSON.stringify(['execution.permissionPending', key]);
  expect(f.write(tx => takePermissionReply(tx, link, f.session, pending, f.action, undefined, 'wait-multi', 1000))).toBeUndefined();
  const item = f.row('owner-inbox.item', itemId)!;
  expect(validInboxItem({ ...item, createdAtMs: 1000 }), JSON.stringify(validInboxItem.errors)).toBe(true);
  expect(item).toMatchObject({
    options: ['accept', 'acceptForSession', 'decline'],
    permissionRequest: {
      options: [
        { optionId: 'accept', label: 'Accept once', kind: 'allow_once' },
        { optionId: 'acceptForSession', label: 'Accept for session', kind: 'allow_always' },
        { optionId: 'decline', label: 'Decline', kind: 'reject_once' },
      ],
      title: 'Allow network command', description: 'Accesses example.com', blockedPath: '/work', supportsMessage: true,
    },
  });

  // Invalid optionId rejected
  expect(f.write(tx => answerInboxPermission(tx, {
    protocolMajor: 1, target: world, commandId: 'bad-opt', method: 'inbox.reply',
    params: { kind: 'answer', itemId, messageId: 'm1', causeKind: 'action', causeId: f.action.binding.actionId, option: 'bogus' },
  }, item))).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

  // Selecting specific allow_always option + message propagates verbatim
  expect(f.write(tx => answerInboxPermission(tx, {
    protocolMajor: 1, target: world, commandId: 'good-opt', method: 'inbox.reply',
    params: { kind: 'answer', itemId, messageId: 'm2', causeKind: 'action', causeId: f.action.binding.actionId,
      option: 'acceptForSession', body: 'ok for this session' },
  }, item))).toMatchObject({ role: f.round.role });

  const reply = f.write(tx => takePermissionReply(tx, link, f.session, pending, f.action, undefined, 'reply-multi', 2000))!;
  expect(reply.frame.intent).toMatchObject({
    kind: 'permissionReply', basis: 'ownerAnswer', decision: 'allow',
    optionId: 'acceptForSession', message: 'ok for this session',
  });
  expect(checkExecutionFrame({ ...link, local: link.peer, peer: link.local }, reply.frame, reply.live)).toBeUndefined();

  // supportsMessage: false rejects non-empty body, while empty string "" is accepted as no message
  const g = running();
  g.write(tx => put(tx, { domain: 'execution.hostCommands', id: g.frame.tree.launchId }, { capabilities: capabilitiesMulti, link, tree: g.frame.tree }));
  const gPending: D.ApprovalPending = { ...g.permission, ownerAsk: true, toolName: 'Bash', options, supportsMessage: false };
  g.report(gPending);
  const gItemId = JSON.stringify(['execution.permissionPending', JSON.stringify([g.round.attemptId, gPending.vendorRequestId])]);
  g.write(tx => takePermissionReply(tx, link, g.session, gPending, g.action, undefined, 'g-wait', 1000));
  const gItem = g.row('owner-inbox.item', gItemId)!;
  expect(g.write(tx => answerInboxPermission(tx, {
    protocolMajor: 1, target: world, commandId: 'no-msg', method: 'inbox.reply',
    params: { kind: 'answer', itemId: gItemId, messageId: 'm3', causeKind: 'action', causeId: g.action.binding.actionId,
      option: 'decline', body: 'unsupported text' },
  }, gItem))).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  expect(g.write(tx => answerInboxPermission(tx, {
    protocolMajor: 1, target: world, commandId: 'empty-msg', method: 'inbox.reply',
    params: { kind: 'answer', itemId: gItemId, messageId: 'm4', causeKind: 'action', causeId: g.action.binding.actionId,
      option: 'decline', body: '' },
  }, gItem))).toMatchObject({ role: g.round.role });
  const emptyMsgReply = g.write(tx => takePermissionReply(tx, link, g.session, gPending, g.action, undefined, 'reply-empty-msg', 2000))!;
  expect(emptyMsgReply.frame.intent).toMatchObject({ kind: 'permissionReply', basis: 'ownerAnswer', decision: 'deny', optionId: 'decline' });
  expect(emptyMsgReply.frame.intent).not.toHaveProperty('message');
});

it('keeps peer ownerAnswer valid even past old 3h expiry windows', () => {
  const f = asking({ ownerAsk: true, brakeChecked: true });
  f.take('waiting');
  f.answer('allow');
  const issued = f.take('answer')!;
  const launch = { kind: 'driver.openRoundV2', header: f.frame.header, tree: f.frame.tree, workspace: f.frame.workspace,
    inputs: f.frame.inputs, permit: f.frame.permit, parameterDigest: f.frame.parameterDigest } as unknown as Launch;
  const trustSubject = { peer: { mode: 'executor' as const, address: host, fingerprint: 'a'.repeat(64), allowedWorlds: [world] },
    connectionGeneration: link.connectionGeneration };
  const peer: PeerRoute = {
    world, execution: host, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration,
    trustVersion: 1, subject: trustSubject as never,
  } as unknown as PeerRoute;
  f.write(tx => {
    put(tx, launchRef(f.round.attemptId), launch);
    put(tx, { domain: 'devices.trust', id: JSON.stringify([host.deviceId, host.instanceId]) }, {
      ...trustSubject, paired: true, decisionId: 'dec-trust' });
  });
  expect(issued.live.permission).toMatchObject({ basis: 'ownerAnswer' });
  expect(() => f.write(tx => checkIssuedPermission(tx, launch, peer, issued.live))).not.toThrow();

  // S4: ownerAnswer without ownerAsk on original request throws ACCESS_DENIED.
  const evidenceRef = { domain: 'execution.finalEvidence', id: f.action.binding.actionId };
  f.write(tx => {
    const ev = tx.readRow(evidenceRef)!.value;
    const body = JSON.parse(String(ev.body));
    delete body.ownerAsk;
    put(tx, evidenceRef, { ...ev, body: JSON.stringify(body) });
  });
  let err: unknown;
  try { f.write(tx => checkIssuedPermission(tx, launch, peer, issued.live)); } catch (e) { err = e; }
  expect(err).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
});
