import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assignmentHandlers, workReadDomains, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { HarnessRequest } from '@rawdesk/command-runtime/harness-ports';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { WorkRequest } from '@rawdesk/command-runtime/work-ports';
import type { Receipt, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import type { SessionToken } from '@rawdesk/contracts/work';
import { asMember, closedRecipientHint, membershipRef } from '@rawdesk/conversations/members';
import { membershipVersionRef } from '@rawdesk/command-runtime/collaboration-ports';
import { readBlindReply, readGroupDeliveryStatus, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { archiveClosesWorker, archiveWorkerHandler } from '../../src/execution/archive-worker.js';
import { confirmTree } from '../../src/execution/dispatch.js';
import { placementExecution, placementRunner } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport, interventionMailHandler, mailNotSent, takeInterventionMail } from '../../src/execution/intervene.js';
import type { ReleaseSeat } from '../../src/execution/peer-placement.js';
import { occurrenceReady, recoverWakeWork, registeredSources } from '../../src/execution/triggers.js';
import { occupancyStatus, put, refreshWake } from '../../src/execution/wake.js';
import { createSessionTools } from '../../src/mcp/server.js';
import { letterCompletion } from '../../src/runtime/final-collection.js';
import { groups } from '../../src/runtime/readers.js';
import { mailHandlers } from '../../src/runtime/mail-routes.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { account, business, ceo, editor, fixture, global as worldScope, host, office, owner, studio, world } from '../support/world.js';

const unused = (): never => { throw new Error('Unexpected external operation'); };
const validFailedReceipt = baseValidator('#/definitions/FailedReceipt');
const validHarness = harnessValidator('#');

// Compile-time contract checks: worker close omits expectedVersion; placement close requires it.
type Assert<T extends true> = T;
type PlacementCloseRequest = Extract<HarnessRequest<'occupancy.close'>, { params: { kind: 'placement' } }>;
type WorkerCloseRequest = Exclude<HarnessRequest<'occupancy.close'>, { params: { kind: 'placement' } }>;
type PlacementWithoutVersion = {
  protocolMajor: 1; commandId: string; method: 'occupancy.close'; target: RoleAddress;
  params: { kind: 'placement'; occupancyGeneration: number };
};
const _typeChecks: [
  Assert<undefined extends WorkRequest<'occupancy.close'>['expectedVersion'] ? true : false>,
  Assert<undefined extends WorkerCloseRequest['expectedVersion'] ? true : false>,
  Assert<undefined extends PlacementCloseRequest['expectedVersion'] ? false : true>,
  Assert<PlacementWithoutVersion extends HarnessRequest<'occupancy.close'> ? false : true>,
] = [true, true, true, true];
const _workerWorkReq: WorkRequest<'occupancy.close'> = {
  protocolMajor: 1, commandId: 'type-work', method: 'occupancy.close', target: editor, params: {},
};
const _workerHarnessReq: HarnessRequest<'occupancy.close'> = {
  protocolMajor: 1, commandId: 'type-harness-worker', method: 'occupancy.close', target: editor, params: {},
};
const _placementHarnessReq: HarnessRequest<'occupancy.close'> = {
  protocolMajor: 1, commandId: 'type-harness-placement', method: 'occupancy.close', target: editor,
  expectedVersion: 1, params: { kind: 'placement', occupancyGeneration: 1 },
};
void [_typeChecks, _workerWorkReq, _workerHarnessReq, _placementHarnessReq];

function studioWithWorker(options: { onRelease?: (seat: ReleaseSeat) => Promise<void> } = {}) {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  const commit = worldCommit(writer, world, owner);
  const released: ReleaseSeat[] = [];
  const release = vi.fn(async (seat: ReleaseSeat) => {
    await options.onRelease?.(seat);
    released.push(seat);
  });
  const assignments = assignmentHandlers({
    settingsFor: () => ({ ...account, relationVersion: 1, settingsVersion: '1' }),
    artifacts: { registered: unused },
    sessions: {
      revoke(tx, role, generation) {
        const keys = f.db.prepare(`SELECT id FROM current_rows WHERE domain='session.token' AND value_json->>'$.role.roleId'=?
          AND value_json->>'$.occupancyGeneration'=? AND value_json->>'$.revoked'=0`).all(role.roleId, generation);
        return revokeSessionTokens(tx, keys.map(row => String(row.id)));
      },
    },
  });
  const placement = placementExecution(f.db, writer, commit, {
    closeWorker: assignments['occupancy.close'],
    resolveTarget: () => undefined,
    canReadArtifact: () => true,
  }, release);
  const chat = groupHandlers({ trustedOwner: () => true, readBlindReply: (...args) => readBlindReply(f.db, ...args) });
  const inbox = inboxHandlers({ trustedOwner: () => true, canReadSource: () => true });
  const mail = mailHandlers(world);
  const archive = archiveClosesWorker(f.db, mail('organization.archive'), placement.handlers);
  const close = placement.handlers.get('occupancy.close')!;
  const run = (handler: CommandHandler, method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>,
    opts: { id?: string; version?: number; caller?: AuthenticatedCaller } = {}) =>
    execute(writer, {
      protocolMajor: 1, commandId: opts.id ?? randomUUID(), method, target, params,
      ...(opts.version !== undefined && { expectedVersion: opts.version }),
    }, opts.caller ?? owner, handler);
  const spawn = (displayName = 'FDE 调研', id: string = randomUUID()) => {
    const spawned = run(assignments['organization.spawnWorker'], 'organization.spawnWorker', editor,
      { baseRoleId: editor.roleId, displayName }, { id });
    if ('error' in spawned) throw Error(JSON.stringify(spawned.error));
    return (spawned.result as { role: RoleAddress }).role;
  };
  const worker = spawn('FDE 调研', 'spawn');
  const members = [asMember(editor), asMember(ceo), asMember(worker)];
  for (const conversationId of ['group/leaders', 'group/fde']) {
    expect(run(chat['conversation.open'], 'conversation.open', world, { conversationId, members }).status).toBe('applied');
  }
  const read = (domain: string, id: string) => commit('test.read', tx => tx.readRow({ domain, id }));
  return { f, writer, worker, spawn, run, read, commit, assignments, placement, chat, inbox, mail, close, archive, release, released };
}

function result(receipt: Receipt) {
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function sessionFor(s: ReturnType<typeof studioWithWorker>, role: RoleAddress, digest = 'tok-' + role.roleId): SessionToken {
  const current = s.read('occupancy.current', role.roleId)!.value as { sessionId: string; occupancyGeneration: number };
  const token: SessionToken = {
    tokenDigest: digest,
    role,
    execution: host,
    tree: { launchId: 'launch-' + role.roleId, treeId: 'tree-' + role.roleId, treeGeneration: 1 },
    sessionId: current.sessionId,
    occupancyGeneration: current.occupancyGeneration,
    scope: 'node',
    worldId: world.worldId,
    scopeId: 'a',
    revoked: false,
  };
  s.commit('test.token', tx => put(tx, { domain: 'session.token', id: digest }, token as unknown as Record<string, unknown>));
  return token;
}

function seatEditor(s: ReturnType<typeof studioWithWorker>, digest = 'tok-ed'): AuthenticatedCaller {
  s.commit('seat.editor', tx => put(tx, { domain: 'occupancy.current', id: editor.roleId }, {
    ...account, ...business('a'), role: editor, sessionId: 'sess-editor', occupancyGeneration: 1, relationVersion: 1, settingsVersion: '1',
  }));
  return sessionCaller(sessionFor(s, editor, digest));
}

function runLetterCompletion(s: ReturnType<typeof studioWithWorker>) {
  const letters = letterCompletion(s.f.db, world);
  const completed = [];
  while (letters.queued()) completed.push(...letters.complete(s.writer, owner).completed);
  return { letters, completed };
}

function setupInFlightRound(s: ReturnType<typeof studioWithWorker>) {
  const sendWithIntervention = interventionMailHandler(s.mail('conversation.send'));
  expect(s.run(sendWithIntervention, 'conversation.send', world, {
    ...business('a'), recipients: [s.worker], messageId: 'm-inflight', body: '开工', workspace: studio,
  }).status).toBe('received');
  const opened = s.f.open(s.worker, business('a'), studio);
  const { header, tree, workspace, permit: { binding } } = opened.frame;
  const link = { local: host, peer: host, ...header };
  const target = { round: opened.round, vendorSessionId: opened.round.sessionId, vendorConnectionGeneration: 1 };
  s.f.write(tx => {
    confirmTree(tx, opened.round.attemptId, link, {
      kind: 'tree.identity', tree, header, challenge: 'nonce',
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 },
    });
    ingestInterventionReport(s.f.db, tx, s.f.budget, link, tree, {
      kind: 'driver.roundOpenedV2',
      header: { ...header, requestId: 'open/' + opened.round.attemptId }, target, openRequestId: header.requestId,
      sourceRef: 'open/' + opened.round.attemptId, workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath },
      session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
      runtime: {
        execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion,
        actualDriverVersion: binding.driverVersion, configurationDigest: 'cfg',
      },
      actualModel: binding.model,
    });
  });
  expect(s.run(sendWithIntervention, 'conversation.send', world, {
    ...business('a'), recipients: [s.worker], messageId: 'm-midround', body: '补一条中途消息', workspace: studio,
  }).status).toBe('received');
  const batch = s.f.write(tx => takeInterventionMail(s.f.db, tx, opened.round, 'inRound'))!;
  expect(batch.messageIds).toEqual(['m-midround']);
  const token = sessionFor(s, s.worker, 'tok-inflight');
  return { opened, header, tree, link, target, batch, token };
}

it('closes a temporary Worker via placementExecution while preserving owner and direct chats', async () => {
  const s = studioWithWorker();
  expect(s.run(s.mail('conversation.send'), 'conversation.send', world, {
    ...business('a'), recipients: [s.worker], messageId: 'direct-owner', body: '开干', workspace: studio,
  }).status).toBe('received');
  const directConv = 'direct/' + JSON.stringify([editor.roleId, s.worker.roleId].sort());
  const editorCaller = seatEditor(s, 'tok-editor-live');
  expect(s.run(s.mail('conversation.send'), 'conversation.send', world, {
    ...business('a'), recipients: [s.worker], messageId: 'direct-role', body: '同步一下', workspace: studio,
  }, { caller: editorCaller }).status).toBe('received');
  const ownerBefore = s.read(membershipRef('owner/' + s.worker.roleId).domain, 'owner/' + s.worker.roleId);
  const directBefore = s.read(membershipRef(directConv).domain, directConv);

  const closeCmd: WireCommandEnvelope = { protocolMajor: 1, commandId: 'close', method: 'occupancy.close', target: s.worker, params: {} };
  const closed = await s.close(closeCmd, owner);
  expect(result(closed)).toMatchObject({ role: s.worker, archived: true, version: 2 });
  expect(s.release).toHaveBeenCalledTimes(1);
  expect(s.released[0]).toMatchObject({ role: s.worker, occupancyGeneration: 1, execution: host, trees: [] });
  expect(s.read('occupancy.handoff', closed.actionId!)).toBeUndefined();
  expect(s.read('occupancy.placement', s.worker.roleId)?.value.state).toBe('closed');
  expect(s.read('occupancy.current', s.worker.roleId)?.value.sessionId).toBeUndefined();
  for (const conversationId of ['group/leaders', 'group/fde']) {
    expect(s.read(membershipRef(conversationId).domain, conversationId)).toMatchObject({
      version: 2, value: { kind: 'group', members: [asMember(editor), asMember(ceo)] },
    });
    expect(s.read(membershipVersionRef(conversationId, 1).domain, membershipVersionRef(conversationId, 1).id)?.value).toMatchObject({
      memberVersion: 1, members: [asMember(editor), asMember(ceo), asMember(s.worker)],
    });
  }
  expect(s.read(membershipRef('owner/' + s.worker.roleId).domain, 'owner/' + s.worker.roleId)).toEqual(ownerBefore);
  expect(s.read(membershipRef(directConv).domain, directConv)).toEqual(directBefore);
});

it('replays occupancy.close idempotently, rejects stale generation or version, and requires expectedVersion for placement close', async () => {
  const s = studioWithWorker();
  const closeCmd: WireCommandEnvelope = { protocolMajor: 1, commandId: 'close', method: 'occupancy.close', target: s.worker, params: {} };
  const closed = await s.close(closeCmd, owner);
  expect(await s.close(closeCmd, owner)).toEqual(closed);
  expect(s.release).toHaveBeenCalledTimes(1);
  expect(await s.close({ ...closeCmd, commandId: 'again' }, owner)).toMatchObject({ status: 'failed' });

  const w2 = s.spawn('核对版本');
  expect(await s.close({
    protocolMajor: 1, commandId: 'stale-gen', method: 'occupancy.close', target: w2, params: { occupancyGeneration: 99 },
  }, owner)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(await s.close({
    protocolMajor: 1, commandId: 'stale-ver', method: 'occupancy.close', target: w2, expectedVersion: 99, params: {},
  }, owner)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
  expect(s.read('organization.worker', w2.roleId)?.value.archived).toBe(false);

  expect(s.run(s.assignments['occupancy.close'], 'occupancy.close', w2, {}).status).toBe('applied');
  expect(s.read('organization.worker', w2.roleId)?.value.archived).toBe(true);

  const badPlacement: WireCommandEnvelope = {
    protocolMajor: 1, commandId: 'bad-placement', method: 'occupancy.close', target: editor,
    params: { kind: 'placement', occupancyGeneration: 1 },
  };
  expect(validHarness(badPlacement)).toBe(false);
  expect(validHarness({ ...badPlacement, expectedVersion: 1 })).toBe(true);
  expect(validHarness({ protocolMajor: 1, commandId: 'ok-worker', method: 'occupancy.close', target: w2, params: {} })).toBe(true);
  expect(await s.close(badPlacement, owner)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params' } });
});

it('retires occupied members together, withdraws pending work and retries only the failed release on org archive', async () => {
  let retryId = '';
  const studioWorld = studioWithWorker({ async onRelease(seat) {
    if (seat.role.roleId === retryId) throw Error('release unavailable');
  } });
  const { run, mail, assignments, archive, released, chat, inbox, commit } = studioWorld;
  const applied = result(run(mail('organization.apply'), 'organization.apply', world, { requestId: 'studio', steps: [
    { op: 'org', key: 'studio', displayName: '工作室' },
    { op: 'node', org: { key: 'studio' }, key: 'press', displayName: '出版', kind: 'business',
      carriesBudget: false, carriesCredentials: false, executionScope: 'world' },
    { op: 'role', org: { key: 'studio' }, node: { key: 'press' }, key: 'writer', displayName: '撰稿', executionScope: { id: 'a' },
      responsibility: '撰稿', prompt: '撰稿' },
  ] }));
  const keys = applied.keys as { studio: string; press: string; writer: string };
  const writer = { ...world, roleId: keys.writer };
  const spawn = (displayName: string) => result(run(assignments['organization.spawnWorker'], 'organization.spawnWorker', editor,
    { baseRoleId: writer.roleId, displayName })).role as RoleAddress;
  const first = spawn('校对');
  const second = spawn('排版');
  result(run(chat['conversation.open'], 'conversation.open', world, { conversationId: 'group/proof',
    members: [editor, ceo, first, second].map(asMember) }));
  const { token, tree } = setupInFlightRound({ ...studioWorld, worker: writer });
  const caller = sessionCaller(token);
  const { assignmentId } = result(run(assignments['assignments.dispatch'], 'assignments.dispatch', editor, {
    ...business('a'), offeredTo: writer, messageId: 'm-order', body: '起草', workspace: studio,
  })).assignment as { assignmentId: string };
  result(run(assignments['assignments.claim'], 'assignments.claim', writer, { assignmentId }, { version: 1, caller }));
  result(run(inbox['inbox.ask'], 'inbox.ask', writer, { itemId: 'question', messageId: 'ask', conversationId: 'owner/' + writer.roleId,
    recipient: { ...world, kind: 'owner', subjectId: 'owner' }, requestKind: 'question', body: '确认标题' }, { caller }));
  const subject = { kind: 'org', id: keys.studio };
  const editorCaller = seatEditor(studioWorld);
  const command = { protocolMajor: 1, commandId: 'retire-org', method: 'organization.archive', target: world, params: { subject }, expectedVersion: 1 };
  const summary = { domain: 'occupancy.summary', id: second.roleId };
  commit('seed.summary', tx => put(tx, summary, { handoffId: 'waiting', phase: 'waiting' }));
  expect(await archive({ ...command, commandId: 'busy' }, editorCaller)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(released).toEqual([]);
  commit('clear.summary', tx => tx.apply({ deletes: [{ ref: summary, expectedVersion: 1 }] }));
  retryId = second.roleId;
  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  onTestFinished(() => stderr.mockRestore());
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } })
    .filter(line => line.kind === 'fault' && line.segment === 'occupancy-handoff');
  const receipt = await archive(command, editorCaller);
  expect(faults()).toEqual([expect.objectContaining({ callId: expect.any(String) })]);
  expect(result(receipt)).toMatchObject({ subject, version: 2 });
  expect(released.map(seat => seat.role.roleId).sort()).toEqual([writer.roleId, first.roleId].sort());
  expect(released.find(seat => seat.role.roleId === writer.roleId)?.trees).toEqual([tree]);
  retryId = '';
  expect(await archive(command, editorCaller)).toEqual(receipt);
  expect(released.map(seat => seat.role.roleId).sort()).toEqual([writer.roleId, first.roleId, second.roleId].sort());
  const read = snapshotReader(studioWorld.f.db);
  const events = read({ eventsAfter: 0 }).events.filter(event => event.kind === 'organization.changed' && event.commandId === command.commandId);
  expect(events.map(event => event.data.revisions)).toEqual(expect.arrayContaining(
    [keys.studio, keys.press, keys.writer, first.roleId, second.roleId].map(id => [expect.objectContaining({
      subject: expect.objectContaining({ id }), version: 2, changedFields: ['archived'],
    })])));
  const snapshot = read({ domains: [...workReadDomains['assignments.read'], ...workReadDomains['organization.listWorkers']] });
  const views = workViews(snapshot, () => undefined);
  const request = { protocolMajor: 1 as const, commandId: 'read', target: world };
  const workers = views['organization.listWorkers']({ ...request, method: 'organization.listWorkers', params: {} }, 1).workers;
  expect(workers.filter(view => view.worker.archived).map(view => view.worker.role.roleId).sort()).toEqual([first.roleId, second.roleId].sort());
  expect(occupancyStatus(snapshot, writer)).toMatchObject({ attempt: { state: 'needsReconciliation' } });
  expect(views['assignments.read']({ ...request, method: 'assignments.read', params: { assignmentId } })).toMatchObject({
    state: { status: 'withdrawn', version: 3 }, actions: [{ kind: 'withdraw', fromRole: writer, receipt: { commandId: command.commandId } }],
  });
  const query = (method: string, params: Record<string, unknown>) => commit('test.read', tx => readWorldView(studioWorld.f.db, tx,
    { caller: owner, trustedOwner: true, request: { ...request, method, params } as never }));
  expect(query('inbox.list', {})).toMatchObject({ items: [
    { itemId: 'question', status: 'resolved', questionState: 'stopped', version: 2 },
  ] });
  expect(query('conversation.members', { conversationId: 'group/proof' })).toMatchObject({ members: [asMember(editor), asMember(ceo)] });
});

it('rejects organization.archive atomically during stale versions, pending handoff, or summary waits', async () => {
  const s = studioWithWorker();
  const subject = { kind: 'role', id: s.worker.roleId };
  const cmd = (commandId: string, expectedVersion: number): WireCommandEnvelope =>
    ({ protocolMajor: 1, commandId, method: 'organization.archive', target: world, params: { subject }, expectedVersion });
  const version = s.read('organization.role', s.worker.roleId)!.version;

  expect(await s.archive(cmd('stale', version + 1), owner)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(s.read('organization.worker', s.worker.roleId)?.value.archived).toBe(false);

  s.commit('seed.handoff', tx => put(tx, { domain: 'occupancy.placement', id: s.worker.roleId }, { handoffId: 'h-busy', state: 'pendingHandoff' }));
  expect(await s.archive(cmd('during-handoff', version), owner)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(s.read('organization.role', s.worker.roleId)?.version).toBe(version);
  expect(s.read('organization.worker', s.worker.roleId)?.value.archived).toBe(false);
  expect(s.f.db.prepare("SELECT COUNT(*) AS n FROM current_rows WHERE domain='owner-inbox.item'").get()?.n).toBe(0);
  expect(s.read('conversations.membership', 'group/fde')?.value.members).toHaveLength(3);
  s.commit('clear.handoff', tx => tx.apply({ deletes: [{ ref: { domain: 'occupancy.placement', id: s.worker.roleId }, expectedVersion: 1 }] }));

  s.commit('seed.summary', tx => put(tx, { domain: 'occupancy.summary', id: s.worker.roleId }, { handoffId: 'sum-1', phase: 'waiting' }));
  expect(await s.archive(cmd('during-summary', version), owner)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(s.read('organization.role', s.worker.roleId)?.version).toBe(version);
  expect(s.read('organization.worker', s.worker.roleId)?.value.archived).toBe(false);
  expect(s.f.db.prepare("SELECT COUNT(*) AS n FROM current_rows WHERE domain='owner-inbox.item'").get()?.n).toBe(0);
});

it('keeps pendingHandoff after release failure and completes idempotent archive-close on retry', async () => {
  let failOnce = true;
  const s = studioWithWorker({
    async onRelease() {
      if (failOnce) {
        failOnce = false;
        throw new Error('supervisor release unavailable');
      }
    },
  });
  const subject = { kind: 'role', id: s.worker.roleId };
  const cmd: WireCommandEnvelope = {
    protocolMajor: 1, commandId: 'archive', method: 'organization.archive', target: world, params: { subject },
    expectedVersion: s.read('organization.role', s.worker.roleId)!.version,
  };

  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } });
  const pendingArchive = await s.archive(cmd, owner);
  expect(pendingArchive).toMatchObject({
    status: 'applied', actionId: expect.any(String), result: { subject, changedFields: ['archived'] },
  });
  expect(faults()).toContainEqual(expect.objectContaining({ kind: 'fault', segment: 'occupancy-handoff', callId: pendingArchive.actionId }));
  stderr.mockRestore();
  expect(s.placement.pending()).toEqual([pendingArchive.actionId]);
  expect(s.read('occupancy.placement', s.worker.roleId)?.value).toEqual({ handoffId: pendingArchive.actionId, state: 'pendingHandoff' });
  expect(s.read('occupancy.handoff', pendingArchive.actionId!)).toBeDefined();
  expect(s.f.db.prepare("SELECT COUNT(*) AS n FROM command_receipts WHERE command_id='archive/close'").get()?.n).toBe(0);
  const rows = s.f.db.prepare(`SELECT domain, id, version, value_json, commit_sequence FROM current_rows
    WHERE domain IN ('occupancy.current','occupancy.attempt','occupancy.dispatch','occupancy.summary')`).all()
    .map(r => ({
      ref: { domain: String(r.domain), id: String(r.id) },
      row: { version: Number(r.version), value: JSON.parse(String(r.value_json)) },
      commitSequence: Number(r.commit_sequence),
    }));
  const wm = Number((s.f.db.prepare('SELECT commit_sequence AS n FROM world_state').get() as { n: number }).n);
  const status = occupancyStatus({ watermark: wm, rows, events: [] }, s.worker);
  expect(status).toMatchObject({ role: s.worker, paused: false });
  expect(status.occupancyGeneration).toBeUndefined();

  const archived = await s.archive(cmd, owner);
  expect(archived).toEqual(pendingArchive);
  expect(s.placement.pending()).toEqual([]);
  expect(s.read('occupancy.handoff', pendingArchive.actionId!)).toBeUndefined();
  expect(s.read('occupancy.placement', s.worker.roleId)?.value).toEqual({ handoffId: pendingArchive.actionId, state: 'closed' });
  expect(s.read('owner-inbox.item', String(result(archived).itemId))?.value.body).toBe('老板撤回了岗位「FDE 调研」。');
  expect(s.read('organization.worker', s.worker.roleId)?.value.archived).toBe(true);
  expect(s.read('occupancy.current', s.worker.roleId)?.value.sessionId).toBeUndefined();
  expect(s.read('conversations.membership', 'group/fde')?.value.members).toEqual([asMember(editor), asMember(ceo)]);
  expect(await s.archive(cmd, owner)).toEqual(archived);
  expect(s.release).toHaveBeenCalledTimes(2);
});

it('resumes crash-interrupted archive handoff, resolves close/archive races, and archives permanent roles without release', async () => {
  const s = studioWithWorker();
  const archiveCmd = (commandId: string, expectedVersion: number, roleId: string): WireCommandEnvelope => ({
    protocolMajor: 1, commandId, method: 'organization.archive', target: world, params: { subject: { kind: 'role', id: roleId } }, expectedVersion,
  });

  const wCrash = s.spawn('崩溃恢复');
  const crashVer = s.read('organization.role', wCrash.roleId)!.version;
  const combined = archiveWorkerHandler(s.mail('organization.archive'), placementRunner(s.placement.handlers)!.closeHandler);
  const committed = execute(s.writer, archiveCmd('crash-arch', crashVer, wCrash.roleId), owner, combined);
  expect(committed.status).toBe('applied');
  expect(s.placement.pending()).toEqual([committed.actionId]);
  await s.placement.resume(committed.actionId!);
  expect(s.placement.pending()).toEqual([]);
  expect(s.read('occupancy.placement', wCrash.roleId)?.value.state).toBe('closed');

  const wRaceA = s.spawn('竞态A');
  const raceAVer = s.read('organization.role', wRaceA.roleId)!.version;
  const closedA = await s.close({ protocolMajor: 1, commandId: 'race-close-a', method: 'occupancy.close', target: wRaceA, params: {} }, owner);
  expect(closedA.status).toBe('applied');
  const archA = await s.archive(archiveCmd('race-arch-a', raceAVer, wRaceA.roleId), owner);
  expect(archA.status).toBe('applied');
  expect(await s.archive(archiveCmd('race-arch-a', raceAVer, wRaceA.roleId), owner)).toEqual(archA);

  const wRaceB = s.spawn('竞态B');
  const raceBVer = s.read('organization.role', wRaceB.roleId)!.version;
  const archB = await s.archive(archiveCmd('race-arch-b', raceBVer, wRaceB.roleId), owner);
  expect(archB.status).toBe('applied');
  expect(await s.close({ protocolMajor: 1, commandId: 'race-close-b', method: 'occupancy.close', target: wRaceB, params: {} }, owner))
    .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
  expect(await s.archive(archiveCmd('race-arch-b', raceBVer, wRaceB.roleId), owner)).toEqual(archB);

  const callsBefore = s.release.mock.calls.length;
  const ceoVer = s.read('organization.role', ceo.roleId)!.version;
  expect(await s.archive(archiveCmd('ceo', ceoVer, ceo.roleId), owner)).toMatchObject({ status: 'applied' });
  expect(s.read('organization.worker', ceo.roleId)).toBeUndefined();
  expect(s.release.mock.calls.length).toBe(callsBefore);
});

it('tears down an in-flight round, revokes session tokens, and resolves open form inbox items on close', async () => {
  const s = studioWithWorker();
  const { opened, token } = setupInFlightRound(s);

  s.commit('seed.form', tx => {
    const reqKey = JSON.stringify([opened.round.attemptId, 'req-1']);
    put(tx, { domain: 'execution.providerRequest', id: reqKey }, {
      attemptId: opened.round.attemptId, requestId: 'req-1', form: { title: '待填表' },
    });
    put(tx, { domain: 'owner-inbox.item', id: JSON.stringify(['execution.formPending', reqKey]) }, {
      itemId: JSON.stringify(['execution.formPending', reqKey]), kind: 'execution.formPending',
      sourceId: reqKey, sourceRole: s.worker, conversationId: 'owner/' + s.worker.roleId,
      scope: 'node', worldId: world.worldId, scopeId: 'a', visibility: 'node', body: '待填表', status: 'open',
    });
  });

  const closed = await s.close({ protocolMajor: 1, commandId: 'close-live', method: 'occupancy.close', target: s.worker, params: {} }, owner);
  expect(closed.status).toBe('applied');
  expect(s.released[0]!.trees).toEqual([opened.intent.tree]);
  expect(s.read('session.token', token.tokenDigest)?.value.revoked).toBe(true);
  expect(s.read('occupancy.attempt', opened.round.attemptId)?.value.state).toBe('needsReconciliation');
  const reqKey = JSON.stringify([opened.round.attemptId, 'req-1']);
  expect(s.read('owner-inbox.item', JSON.stringify(['execution.formPending', reqKey]))?.value.status).toBe('resolved');
  expect(s.read('occupancy.handoff', closed.actionId!)).toBeUndefined();
});

it('deactivates schedules, sources, loops, waits, and mail wakeups when closing a temporary Worker', async () => {
  const s = studioWithWorker();
  const { opened } = setupInFlightRound(s);
  const scope = business('a');
  const srcOccId = JSON.stringify(['source', 'src-1', 'ev-1']);
  const futureSrcOccId = JSON.stringify(['source', 'src-1', 'ev-future']);
  const waitOccId = JSON.stringify(['wait', 'wait-1']);

  s.commit('seed.wakes', tx => {
    put(tx, { domain: 'wakeups.mail', id: s.worker.roleId }, {
      recipient: s.worker, status: 'pending', throughSequence: 10, messageId: 'm-inflight',
      conversationId: 'owner/' + s.worker.roleId, workspace: studio,
    });
    put(tx, { domain: 'wakeups.schedule', id: 'sched-1' }, {
      role: s.worker, version: 1, active: true, nextDueAtMs: 5000,
      rule: { ruleId: 'sched-1', scope, localTime: '2026-12-08T10:00', timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'skip', prompt: 'tick' },
    });
    put(tx, { domain: 'wakeups.source', id: 'src-1' }, {
      role: s.worker, version: 1, active: true, cursor: null,
      source: { sourceId: 'src-1', scope, workspace: studio, executable: '/bin/true', argv: [], credentialRefs: [] },
    });
    put(tx, { domain: 'wakeups.loop', id: 'loop-1' }, {
      role: s.worker, version: 1, loop: { loopId: 'loop-1', scope, active: true, prompt: 'again' },
    });
    put(tx, { domain: 'wakeups.wait', id: 'wait-1' }, {
      waitId: 'wait-1', role: s.worker, scope, round: opened.round,
      condition: { kind: 'deadline', atMs: 9000 }, seenThrough: 1, seenSources: [], missingSources: [], status: 'pending', nextDueAtMs: 9000,
    });
    tx.apply({
      rows: [
        { ref: { domain: 'wakeups.occurrence', id: srcOccId }, expectedVersion: 0, next: { version: 1, value: {
          occurrenceId: srcOccId, actionId: JSON.stringify(['wakeups.dispatch', srcOccId]), kind: 'source',
          sourceId: 'src-1', eventId: 'ev-1', role: s.worker, scope, workspace: studio, occurredAt: 1000, dueAtMs: 1000,
          status: 'pending', reason: 'source event', receipt: { commandId: 'src-cmd', commitSequence: 1 },
        } } },
        { ref: { domain: 'wakeups.occurrence', id: futureSrcOccId }, expectedVersion: 0, next: { version: 1, value: {
          occurrenceId: futureSrcOccId, actionId: JSON.stringify(['wakeups.dispatch', futureSrcOccId]), kind: 'source',
          sourceId: 'src-1', eventId: 'ev-future', role: s.worker, scope, workspace: studio, occurredAt: 1000, dueAtMs: 500_000,
          status: 'pending', reason: 'future source event', receipt: { commandId: 'src-future-cmd', commitSequence: 1 },
        } } },
        { ref: { domain: 'wakeups.occurrence', id: waitOccId }, expectedVersion: 0, next: { version: 1, value: {
          occurrenceId: waitOccId, actionId: JSON.stringify(['wakeups.dispatch', waitOccId]), kind: 'wait',
          waitId: 'wait-1', role: s.worker, scope, workspace: studio, occurredAt: 1000, dueAtMs: 1000,
          status: 'pending', reason: 'wait ready', receipt: { commandId: 'wait-cmd', commitSequence: 1 },
        } } },
      ],
      outbox: [
        { actionId: JSON.stringify(['wakeups.dispatch', srcOccId]), commandId: 'src-cmd', kind: 'wakeups.dispatch', payload: { occurrenceId: srcOccId } },
        { actionId: JSON.stringify(['wakeups.dispatch', futureSrcOccId]), commandId: 'src-future-cmd', kind: 'wakeups.dispatch', payload: { occurrenceId: futureSrcOccId } },
        { actionId: JSON.stringify(['wakeups.dispatch', waitOccId]), commandId: 'wait-cmd', kind: 'wakeups.dispatch', payload: { occurrenceId: waitOccId } },
      ],
    });
  });

  expect((await s.close({ protocolMajor: 1, commandId: 'close-live', method: 'occupancy.close', target: s.worker, params: {} }, owner)).status).toBe('applied');
  expect(s.read('wakeups.mail', s.worker.roleId)?.value.status).toBe('idle');
  expect(s.read('wakeups.schedule', 'sched-1')?.value).toMatchObject({ active: false, version: 2 });
  expect(s.read('wakeups.schedule', 'sched-1')?.value.nextDueAtMs).toBeUndefined();
  expect(s.read('wakeups.source', 'src-1')?.value).toMatchObject({ active: false, version: 2 });
  expect(s.read('wakeups.loop', 'loop-1')?.value).toMatchObject({ version: 2, loop: { active: false } });
  expect(s.read('wakeups.wait', 'wait-1')?.value).toMatchObject({ status: 'expired' });
  expect(s.read('wakeups.wait', 'wait-1')?.value.nextDueAtMs).toBeUndefined();
  const srcOcc = s.read('wakeups.occurrence', srcOccId)?.value as Parameters<typeof occurrenceReady>[2] | undefined;
  expect(srcOcc).toBeDefined();
  expect(s.read('wakeups.occurrence', futureSrcOccId)).toBeDefined();
  expect(s.read('wakeups.occurrence', waitOccId)).toBeDefined();
  expect(s.f.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind='wakeups.dispatch'").get()?.n).toBe(3);
  expect(s.commit('check.occReady', tx => occurrenceReady(s.f.db, tx, srcOcc!, () => true))).toBe(false);
  expect(recoverWakeWork(s.f.db, 100_000)).toEqual({ occurrences: [], mail: [], unsent: [], nextSchedule: undefined });
  expect(registeredSources(s.f.db)).toEqual([]);
  expect(s.commit('late.refresh', tx => refreshWake(s.f.db, tx, s.worker))).toBe(false);
  expect(s.read('wakeups.mail', s.worker.roleId)?.value.status).toBe('idle');
});

it('holds in-flight deliveries in needsReconciliation across close until reconciliation settles before completing letters', async () => {
  const s = studioWithWorker();
  const { opened, header, tree, link, target, batch } = setupInFlightRound(s);

  expect((await s.close({ protocolMajor: 1, commandId: 'close-live', method: 'occupancy.close', target: s.worker, params: {} }, owner)).status).toBe('applied');
  expect(runLetterCompletion(s).completed).toEqual([]);
  for (const id of ['m-inflight', 'm-midround']) {
    const key = JSON.stringify([id, s.worker.roleId]);
    expect(s.read('conversations.message', id)).toBeDefined();
    expect(s.read('conversations.delivery', key)).toBeDefined();
    expect(s.read('conversations.roundDelivery', key)?.value).toMatchObject({ state: 'needsReconciliation' });
    expect(s.read('execution.mailInput', key)?.value).toMatchObject({ attemptId: opened.round.attemptId });
  }

  s.f.write(tx => {
    ingestInterventionReport(s.f.db, tx, s.f.budget, link, tree, {
      kind: 'driver.consumed', header: { ...header, requestId: 'late-echo/' + opened.round.attemptId }, target,
      messageIds: ['m-inflight'], vendorRequestId: 'input/' + opened.round.attemptId, evidenceRef: 'echo/' + opened.round.attemptId,
    });
    mailNotSent(tx, batch.promptId, 'not-sent/' + batch.promptId);
  });
  expect(s.read('wakeups.mail', s.worker.roleId)?.value.status).toBe('idle');
  expect(runLetterCompletion(s).completed.map(c => c.messageId).sort()).toEqual(['m-inflight', 'm-midround']);
  for (const id of ['m-inflight', 'm-midround']) {
    const key = JSON.stringify([id, s.worker.roleId]);
    expect(s.read('conversations.message', id)).toBeUndefined();
    expect(s.read('conversations.delivery', key)).toBeUndefined();
    expect(s.read('conversations.roundDelivery', key)).toBeUndefined();
    expect(s.read('execution.mailInput', key)).toBeUndefined();
  }
});

it('rejects closed temporary Workers in blind reveal, group mentions, and group membership additions while keeping blind groups editable', async () => {
  const s = studioWithWorker();
  const editorCaller = seatEditor(s);

  expect(s.run(s.chat['conversation.open'], 'conversation.open', world, {
    conversationId: 'blind/worker-collector', collector: asMember(s.worker),
    members: [asMember(editor), asMember(ceo), asMember(s.worker)],
  }).status).toBe('applied');

  const w2 = s.spawn('盲评成员');
  const w2Caller = sessionCaller(sessionFor(s, w2, 'tok-w2'));
  expect(s.run(s.chat['conversation.open'], 'conversation.open', world, {
    conversationId: 'blind/owner-collector', collector: { ...world, kind: 'owner', subjectId: 'owner' },
    members: [asMember(editor), asMember(w2)],
  }).status).toBe('applied');
  expect(s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'blindReply', conversationId: 'blind/owner-collector', replyId: 'br-1', body: '我的独立意见',
  }, { caller: w2Caller }).status).toBe('received');

  expect((await s.close({ protocolMajor: 1, commandId: 'close-w1', method: 'occupancy.close', target: s.worker, params: {} }, owner)).status).toBe('applied');
  expect((await s.close({ protocolMajor: 1, commandId: 'close-w2', method: 'occupancy.close', target: w2, params: {} }, owner)).status).toBe('applied');

  expect(s.run(s.chat['conversation.setMembers'], 'conversation.setMembers', world, {
    conversationId: 'blind/worker-collector', members: [asMember(editor)],
  }).status).toBe('applied');
  expect(s.run(s.chat['conversation.setMembers'], 'conversation.setMembers', world, {
    conversationId: 'blind/worker-collector', members: [asMember(editor), asMember(s.worker)],
  })).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.members' }, hint: closedRecipientHint });
  expect(s.run(s.chat['conversation.open'], 'conversation.open', world, {
    conversationId: 'blind/new-closed-collector', collector: asMember(s.worker), members: [asMember(editor)],
  })).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.collector' }, hint: closedRecipientHint });

  const badReveal = s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'reveal', conversationId: 'blind/owner-collector', replyId: 'br-1', memberVersion: 1,
    messageId: 'rev-closed', recipients: [w2],
  });
  expect(badReveal).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: closedRecipientHint });
  expect(validFailedReceipt(badReveal)).toBe(true);
  expect(s.read('conversations.delivery', JSON.stringify(['rev-closed', w2.roleId]))).toBeUndefined();
  expect(s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'reveal', conversationId: 'blind/owner-collector', replyId: 'br-1', memberVersion: 1,
    messageId: 'rev-live', recipients: [editor],
  }).status).toBe('applied');

  const posted = result(s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'post', conversationId: 'group/leaders', messageId: 'post-live', body: '今日同步',
  })) as { deliveries: { recipient: RoleAddress }[] };
  expect(posted.deliveries.map(d => d.recipient)).toEqual([editor, ceo]);
  expect(s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'post', conversationId: 'group/leaders', messageId: 'post-mention', body: '看下', mentions: [s.worker],
  })).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.mentions' }, hint: closedRecipientHint });
});

it('rejects closed temporary Workers across direct mail, rework/delivery, and inbox sends with schema-valid hints', async () => {
  const s = studioWithWorker();
  const editorCaller = seatEditor(s);
  const w2 = s.spawn('交付成员');
  const w2Caller = sessionCaller(sessionFor(s, w2, 'tok-w2'));

  const dispToW2 = s.run(s.assignments['assignments.dispatch'], 'assignments.dispatch', editor, {
    ...business('a'), offeredTo: w2, messageId: 'm-disp-w2', body: '做报告', workspace: studio,
  }, { caller: editorCaller });
  const aToW2 = (result(dispToW2) as { assignment: { assignmentId: string } }).assignment.assignmentId;
  expect(s.run(s.assignments['assignments.claim'], 'assignments.claim', w2, { assignmentId: aToW2 }, { version: 1, caller: w2Caller }).status).toBe('applied');
  expect(s.run(s.assignments['assignments.deliver'], 'assignments.deliver', w2, {
    assignmentId: aToW2, deliveryId: 'del-w2', messageId: 'm-del-w2', body: '交稿', artifacts: [],
  }, { caller: w2Caller }).status).toBe('applied');

  const dispFromW2 = s.run(s.assignments['assignments.dispatch'], 'assignments.dispatch', w2, {
    ...business('a'), offeredTo: editor, messageId: 'm-disp-ed', body: '帮我查一下', workspace: studio,
  }, { caller: w2Caller });
  const aFromW2 = (result(dispFromW2) as { assignment: { assignmentId: string } }).assignment.assignmentId;
  expect(s.run(s.assignments['assignments.claim'], 'assignments.claim', editor, { assignmentId: aFromW2 }, { version: 1, caller: editorCaller }).status).toBe('applied');

  const askedOwner = s.run(s.inbox['inbox.ask'], 'inbox.ask', editor, {
    itemId: 'q-owner', messageId: 'm-q-owner', conversationId: 'owner/' + editor.roleId,
    recipient: { ...world, kind: 'owner', subjectId: 'owner' }, requestKind: 'question', body: '请看方案',
  }, { caller: editorCaller });
  expect(askedOwner.status).toBe('applied');

  expect((await s.close({ protocolMajor: 1, commandId: 'close-w1', method: 'occupancy.close', target: s.worker, params: {} }, owner)).status).toBe('applied');
  expect((await s.close({ protocolMajor: 1, commandId: 'close-w2', method: 'occupancy.close', target: w2, params: {} }, owner)).status).toBe('applied');

  const direct = s.run(s.mail('conversation.send'), 'conversation.send', world, {
    ...business('a'), recipients: [s.worker], messageId: 'direct-closed', body: '还在吗', workspace: studio,
  });
  expect(direct).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: closedRecipientHint });
  expect(validFailedReceipt(direct)).toBe(true);

  const rework = s.run(s.assignments['assignments.returnForRework'], 'assignments.returnForRework', editor, {
    assignmentId: aToW2, messageId: 'm-rework', body: '再改一版',
  }, { caller: editorCaller });
  expect(rework).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: closedRecipientHint });
  expect(s.read('conversations.delivery', JSON.stringify(['m-rework', w2.roleId]))).toBeUndefined();

  const deliverToClosed = s.run(s.assignments['assignments.deliver'], 'assignments.deliver', editor, {
    assignmentId: aFromW2, deliveryId: 'del-to-closed', messageId: 'm-del-to-closed', body: '查完了', artifacts: [],
  }, { caller: editorCaller });
  expect(deliverToClosed).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: closedRecipientHint });
  expect(s.read('conversations.delivery', JSON.stringify(['m-del-to-closed', w2.roleId]))).toBeUndefined();

  expect(s.run(s.inbox['inbox.ask'], 'inbox.ask', editor, {
    itemId: 'q-closed', messageId: 'm-q-closed', conversationId: 'owner/' + s.worker.roleId,
    recipient: asMember(s.worker), requestKind: 'question', body: '请回答',
  }, { caller: editorCaller })).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipient' }, hint: closedRecipientHint });
  expect(s.read('owner-inbox.item', 'q-closed')).toBeUndefined();

  expect(s.run(s.inbox['inbox.requestMaterial'], 'inbox.requestMaterial', editor, {
    itemId: 'mat-closed', messageId: 'm-mat-closed', conversationId: 'owner/' + s.worker.roleId,
    recipient: asMember(s.worker), body: '补材料', items: [{ label: '原稿' }],
  }, { caller: editorCaller })).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.recipient' }, hint: closedRecipientHint });
  expect(s.read('owner-inbox.item', 'mat-closed')).toBeUndefined();

  expect(s.run(s.inbox['inbox.reply'], 'inbox.reply', world, {
    itemId: 'q-owner', kind: 'forward', invitee: s.worker, messageId: 'm-fwd-closed',
    causeKind: 'message', causeId: 'm-q-owner', body: '请给意见',
  }, { version: 1 })).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.invitee' }, hint: closedRecipientHint });
  expect(s.read('conversations.delivery', JSON.stringify(['m-fwd-closed', s.worker.roleId]))).toBeUndefined();
});

it('requires expectedVersion only for placement close in occupancy_close MCP schema', async () => {
  type Tool = { name: string; inputSchema: { required?: string[]; properties: Record<string, { oneOf?: { required?: string[] }[] }> } };
  const methods = new Set(groups.flatMap(group => Object.keys(group.operations)));
  const sessionTools = createSessionTools(groups, new Map([...methods].map(method => [method, async () => ({})])));
  const close = (sessionTools.tools as unknown as Tool[]).find(tool => tool.name === 'occupancy_close')!;
  expect(close.inputSchema.required).not.toContain('expectedVersion');
  expect(close.inputSchema.properties.params!.oneOf!.map(option => option.required ?? [])).toEqual([[], ['kind', 'occupancyGeneration']]);

  const fakeSession: SessionToken = {
    tokenDigest: 'd', role: editor, execution: host,
    tree: { launchId: 'l', treeId: 't', treeGeneration: 1 },
    sessionId: 's', occupancyGeneration: 1, scope: 'node', worldId: world.worldId, scopeId: 'a', revoked: false,
  };
  await expect(sessionTools.call({
    protocolMajor: 1, commandId: 'mcp-placement-no-ver', method: 'occupancy.close', target: editor,
    params: { kind: 'placement', occupancyGeneration: 1 },
  }, fakeSession)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: '/expectedVersion' } });
});

it('exempts pre-close unread deliveries of a closed Worker from unread views and completes settled group letters', async () => {
  const s = studioWithWorker();
  const ownerViewer = { author: { ...world, kind: 'owner' as const, subjectId: 'owner' }, trustedOwner: true };
  const readMsg = (conversationId: string, messageId: string) =>
    readGroupMailbox(s.f.db, ownerViewer, { role: editor, conversationId }).entries
      .find(entry => entry.kind === 'message' && entry.value.messageId === messageId);

  expect(s.run(s.chat['conversation.open'], 'conversation.open', world, {
    conversationId: 'group/plan-b', members: [asMember(editor), asMember(s.worker)],
  }).status).toBe('applied');
  expect(s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'post', conversationId: 'group/plan-b', messageId: 'm-pre-close', body: '收回前发给群里的信', mentions: [editor],
  }).status).toBe('received');

  s.f.accept(s.f.open(editor, business('a'), studio).frame);
  expect(runLetterCompletion(s).completed).toEqual([]);
  const beforeClose = readMsg('group/plan-b', 'm-pre-close');
  expect(beforeClose).toMatchObject({ mailState: 'inFlight' });
  expect(beforeClose?.kind === 'message' && beforeClose.deliveries?.map(d => [d.recipient.roleId, d.status]))
    .toEqual([[s.worker.roleId, 'pending'], [editor.roleId, 'consumed']]);
  expect(readGroupDeliveryStatus(s.f.db, ownerViewer, s.worker, { conversationId: 'group/plan-b' }).messages)
    .toMatchObject([{ message: { messageId: 'm-pre-close' }, state: 'nextRound' }]);

  expect((await s.close({ protocolMajor: 1, commandId: 'close-plan-b', method: 'occupancy.close', target: s.worker, params: {} }, owner)).status).toBe('applied');
  expect(s.read('conversations.delivery', JSON.stringify(['m-pre-close', s.worker.roleId]))?.value).toMatchObject({ status: 'pending' });
  expect(readMsg('group/plan-b', 'm-pre-close')?.kind === 'message' && readMsg('group/plan-b', 'm-pre-close')?.deliveries?.map(d => [d.recipient.roleId, d.status]))
    .toEqual([[editor.roleId, 'consumed']]);
  expect(readGroupDeliveryStatus(s.f.db, ownerViewer, s.worker, { conversationId: 'group/plan-b' }).messages).toEqual([]);
  const firstRun = runLetterCompletion(s);
  expect(firstRun.completed.map(c => c.messageId)).toEqual(['m-pre-close']);
  expect(s.read('conversations.message', 'm-pre-close')).toBeUndefined();
  expect(s.read('conversations.delivery', JSON.stringify(['m-pre-close', s.worker.roleId]))).toBeUndefined();
  expect(readMsg('group/plan-b', 'm-pre-close')).toMatchObject({ mailState: 'processed', deliveries: [] });
});

it('completes pre-close group letters when live recipients consume after closing a temporary Worker', async () => {
  const s = studioWithWorker();
  const ownerViewer = { author: { ...world, kind: 'owner' as const, subjectId: 'owner' }, trustedOwner: true };
  const readMsg = (conversationId: string, messageId: string) =>
    readGroupMailbox(s.f.db, ownerViewer, { role: ceo, conversationId }).entries
      .find(entry => entry.kind === 'message' && entry.value.messageId === messageId);

  const w2 = s.spawn('先收回');
  expect(s.run(s.chat['conversation.open'], 'conversation.open', world, {
    conversationId: 'group/plan-b-2', members: [asMember(ceo), asMember(w2)],
  }).status).toBe('applied');
  expect(s.run(s.chat['conversation.send'], 'conversation.send', world, {
    kind: 'post', conversationId: 'group/plan-b-2', messageId: 'm-pre-close-2', body: '先收回再消费', mentions: [ceo],
  }).status).toBe('received');
  expect((await s.close({ protocolMajor: 1, commandId: 'close-plan-b-2', method: 'occupancy.close', target: w2, params: {} }, owner)).status).toBe('applied');
  expect(runLetterCompletion(s).completed).toEqual([]);
  const waitingLive = readMsg('group/plan-b-2', 'm-pre-close-2');
  expect(waitingLive?.kind === 'message' && waitingLive.deliveries?.map(d => [d.recipient.roleId, d.status]))
    .toEqual([[ceo.roleId, 'pending']]);
  s.f.accept(s.f.open(ceo, worldScope, office).frame);
  expect(runLetterCompletion(s).completed.map(c => c.messageId)).toEqual(['m-pre-close-2']);
  expect(readMsg('group/plan-b-2', 'm-pre-close-2')).toMatchObject({ mailState: 'processed', deliveries: [] });
});
