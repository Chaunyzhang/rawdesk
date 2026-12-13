import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import {
  issueSessionToken, registerSessionToken, revokeSessionTokens, sessionCaller, sessionDigest, tokenRef,
} from '@rawdesk/command-runtime/session-caller';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import {
  platformLayout, type CreateWorldRequest, type ExecutionScope, type Receipt, type RoleAddress, type WireCommandEnvelope,
  type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { GraphParams, GraphResult } from '@rawdesk/contracts/original';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { AssignmentView, SessionToken } from '@rawdesk/contracts/work';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { prepareHandoffMaterial } from '../../src/execution/handoff-material.js';
import { placementExecution } from '../../src/execution/handoff-worker.js';
import { ingestInterventionReport, interventionMailHandler } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { available, nextMailSelection, prepareMailWake } from '../../src/execution/wake.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailHandlers } from '../../src/server.js';

// Contract exits 2–5 of Stage-3G, each on its own world that has the built-in RAW, three
// ordinary roles and no node, department or organization edge. Every step goes through the
// public command handlers on a file-backed world database, which each case reopens.
const instance = { deviceId: 'dev-3g12', instanceId: 'inst-3g12' };
const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const account = { accountRef: 'account', accountConfigVersion: 'v1', accountWindowIds: ['w'], model: 'base', execution: instance,
  driverVersion: 'test', grantVersion: 0, ruleVersion: 0 };
const capacity = { configurationDigest: 'cfg', contextTokens: 8000, outputReserveTokens: 512, estimateMarginTokens: 256, toolDescriptions: 'none' };
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });
const unused = () => { throw new Error('No external service expected'); };
const body = (entry: { value: unknown }) => (entry.value as { body: string }).body;

function smallWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-slice-3g12-'));
  mkdirSync(join(dir, 'office'));
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const create: CreateWorldRequest = { protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: instance,
    params: { workspace } };
  const world = worldAddressFor(create, owner);
  const worldScope: ExecutionScope = { scope: 'world', worldId: world.worldId };
  const path = platformLayout().worldDatabase(dir, world.worldId);
  mkdirSync(dirname(path), { recursive: true });
  let db = openWorldDatabase({ path, world, testSkipFullfsync: true });
  let writer = worldTransactions(db, world, checkPlacementWrite);
  const org = organizationHandlers();
  const mail = mailHandlers(world, join(dir, 'office'));
  const send = interventionMailHandler(mail('conversation.send'));
  // A temporary post starts on the settings frozen at its creation request; closing it revokes its tokens.
  const assignments = assignmentHandlers({
    settingsFor: (_tx, worker) => ({ ...account, scope: worker.scope, worldId: worker.worldId, sessionId: 'unopened',
      relationVersion: 1, settingsVersion: '1' }) as never,
    sessions: { revoke: (tx, role, generation) => revokeSessionTokens(tx, db.prepare(`SELECT id FROM current_rows WHERE domain='session.token'
      AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.occupancyGeneration'=?`).all(role.roleId, generation).map(row => String(row.id))) },
    artifacts: { registered: unused } });
  const handlers: Record<string, unknown> = { ...org, ...assignments, 'conversation.send': send };
  const run = (method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>,
    caller = owner, expectedVersion?: number, commandId: string = randomUUID()) =>
    execute(writer, { protocolMajor: 1, commandId, method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) } as WireCommandEnvelope,
      caller, (handlers[method] ?? mail(method as Parameters<typeof mail>[0])) as never);
  const budget = createBudgetPort();
  function write<T>(fn: (tx: WriteTransaction) => T): T {
    let value!: T;
    const commandId = randomUUID();
    const receipt = writer.commit({ method: 'execution.test', target: world, commandId, params: {}, protocolMajor: 1 }, owner, tx => {
      value = fn(tx);
      return { commandId, commitSequence: tx.commitSequence, result: {}, status: 'applied' };
    });
    if ('error' in receipt) throw receipt.error;
    return value;
  }
  // The world, then the given roles, all through organization.create.
  function start(roles: { id: string; scope?: ExecutionScope }[] = ['jia', 'yi', 'bing'].map(id => ({ id }))) {
    expect(run('organization.create', instance, { workspace }, owner, undefined, 'create-world'))
      .toMatchObject({ status: 'applied' });
    return roles.map(({ id, scope }) => {
      expect(run('organization.create', world, { kind: 'role', id, displayName: id, executionScope: scope ?? worldScope }, owner, 0))
        .toMatchObject({ status: 'applied' });
      return { ...world, roleId: id } as RoleAddress;
    });
  }
  // The engine's own open path, without a vendor: select the waiting letters, open and consume them.
  function open(role: RoleAddress, profile = account) {
    const frame = write(tx => {
      const selection = nextMailSelection(db, tx, role);
      if (!selection) throw new Error('No mail for ' + role.roleId);
      const input = settingsFor(tx, role, selection);
      const session = prepareRoleSession(db, tx, role, input, profile, { hotReload: true })!;
      const round: RoundRef = { role, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration,
        attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: round.sessionId, treeId: round.sessionId, treeGeneration: 1 };
      prepareMailWake(db, tx, budget, { round, tree, workspace: input.workspace, roleInput: input, credentialRefs: [],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
          basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1 } } });
      const header = { sender: instance, receiver: instance, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
      const frame = takeOpen(tx, round.attemptId, { local: instance, peer: instance, ...header }, { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'build')!;
      consumeOpenPermit(tx, budget, frame.permit);
      return frame;
    });
    const { header, tree, workspace, permit: { binding } } = frame;
    const { round } = binding;
    const link = { local: instance, peer: instance, ...header };
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const report = (data: Parameters<typeof ingestInterventionReport>[5]) =>
      write(tx => ingestInterventionReport(db, tx, budget, link, tree, data, 1000));
    write(tx => confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } }));
    report({ kind: 'driver.roundOpenedV2', header: { ...header, requestId: 'open/' + round.attemptId }, target,
      openRequestId: header.requestId, sourceRef: 'open/' + round.attemptId,
      workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath },
      session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
      runtime: { execution: instance, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: binding.accountRef, accountConfigVersion: binding.accountConfigVersion,
        actualDriverVersion: binding.driverVersion, configurationDigest: 'cfg' }, actualModel: binding.model });
    const messageIds = frame.inputs.flatMap(i => 'messageId' in i ? [i.messageId] : []);
    if (messageIds.length) report({ kind: 'driver.consumed', header: { ...header, requestId: 'echo/' + round.attemptId }, target,
      messageIds: messageIds as [string, ...string[]], vendorRequestId: 'input/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId });
    const speak = (sourceRef: string, text: string) => {
      report({ kind: 'driver.activity', target, header: { ...header, requestId: sourceRef }, sourceRef, activity: { kind: 'speech' }, body: text });
      return JSON.stringify([round.attemptId, 'action', sourceRef, null]);
    };
    const finish = (finalText: string) => {
      report({ kind: 'driver.terminal', header: { ...header, requestId: 'final/' + round.attemptId }, target,
        state: 'completed', sourceRef: 'final/' + round.attemptId, finalText });
    };
    // The session token a running round hands its Agent; role reads on the read worker need it.
    const caller = () => write(tx => {
      const token = issueSessionToken({ role, execution: instance, ...worldScope, tree, sessionId: round.sessionId,
        occupancyGeneration: round.occupancyGeneration });
      tx.apply(token.changes);
      return sessionCaller(tx.readRow(tokenRef(sessionDigest(token.secret)))!.value as SessionToken);
    });
    return { frame, round, workspace, inputs: messageIds, speak, finish, caller };
  }
  // Processed letters lose their transport rows, as the deletion of G15 will do.
  function dropTransport(messageIds: string[]) {
    const ids = JSON.stringify(messageIds);
    const removed = db.prepare(`DELETE FROM current_rows WHERE domain IN ('conversations.message','conversations.delivery')
      AND (id IN (SELECT value FROM json_each(?)) OR value_json ->> '$.messageId' IN (SELECT value FROM json_each(?)))`).run(ids, ids);
    expect(Number(removed.changes)).toBeGreaterThanOrEqual(messageIds.length);
    expect(db.prepare(`SELECT id FROM current_rows WHERE domain='conversations.message' AND id IN (SELECT value FROM json_each(?))`)
      .all(ids)).toEqual([]);
  }
  const reservation = (round: RoundRef) => db.prepare(`SELECT 1 FROM current_rows WHERE domain='budget.reservation' AND id=?`).get(round.attemptId);
  const row = (domain: string, id: string) => {
    const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return found && JSON.parse(String(found.value_json)) as Record<string, unknown>;
  };
  const reopen = () => {
    db.close();
    db = openWorldDatabase({ path, world, testSkipFullfsync: true });
    writer = worldTransactions(db, world, checkPlacementWrite);
  };
  let readers: ReturnType<typeof createFinalReaders> | undefined;
  // The real read worker on the reopened file.
  function reader() {
    const options: Start = { instance, endpoint: { instanceRoot: dir, instanceId: instance.instanceId },
      buildId: 'b', launch: 'engine', previous: [], build: { buildId: 'b', artifactDigest: '1'.repeat(64) } };
    readers ??= createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
    return readers.finalReader(options, world.worldId);
  }
  // Same-instance replacement through the engine's placement worker, with no other machine.
  function placement() {
    const services: Parameters<typeof placementExecution>[3] = { closeWorker: assignments['occupancy.close'],
      resolveTarget: (_tx, target) => ({ ...account, accountRef: target.selection.accountRef, driverId: 'fixture',
        model: target.selection.model ?? account.model, carry: capacity }),
      canReadArtifact: () => true };
    return placementExecution(db, writer, worldCommit(writer, world, owner), services, async () => {}).handlers;
  }
  const close = async () => {
    try { if (readers) await readers.closeFinalReaders(); } finally {
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return { dir, world, worldScope, workspace, run, write, start, open, dropTransport, reservation, row, reopen, reader,
    placement, close, get db() { return db; } };
}

type World = ReturnType<typeof smallWorld>;
const ownerChat = (w: World, role: RoleAddress, conversationId: string) => readGroupMailbox(w.db,
  { author: { ...w.world, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, { role, conversationId }).entries;
const mailbox = (w: World, role: RoleAddress) => available(w.db, role).map(m => m.messageId);
const result = (receipt: Receipt) => {
  if ('error' in receipt) throw new Error(JSON.stringify(receipt.error));
  return receipt.result;
};

it('starts a world with only RAW and three roles: no node, department or edge', async () => {
  const w = smallWorld();
  try {
    w.start();
    const count = (sql: string) => Number((w.db.prepare(sql).get() as { n: number }).n);
    expect(count(`SELECT count(*) AS n FROM current_rows WHERE domain='organization.node'`)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM current_rows WHERE domain='organization.business'`)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM current_rows WHERE domain LIKE 'organization.%'
      AND json_array_length(value_json, '$.organization.values.relations') > 0`)).toBe(0);
    expect(w.db.prepare(`SELECT id FROM current_rows WHERE domain='organization.role' ORDER BY id`).all().map(r => r.id))
      .toEqual([BUILTIN_RAW_ROLE_ID, 'bing', 'jia', 'yi'].sort());
  } finally { await w.close(); }
});

it('exit 2: 甲 writes 乙, 乙 answers and reports; the chat comes back from memory after its transport rows go', async () => {
  const w = smallWorld();
  try {
    const [jia, yi, bing] = w.start() as [RoleAddress, RoleAddress, RoleAddress];
    // Only 乙 wakes. 乙 writes 甲 and reports in the same round: the letter goes to their direct chat,
    // the report only to owner/乙, and nothing loops back.
    expect(w.run('conversation.send', w.world, { ...w.worldScope, recipients: [yi], messageId: 'ask', body: '帮我查数据' }, roleCaller(jia)))
      .toMatchObject({ status: 'received' });
    expect(mailbox(w, yi)).toEqual(['ask']);
    expect(mailbox(w, bing)).toEqual([]);
    const reply = w.open(yi);
    expect(reply.inputs).toEqual(['ask']);
    expect(w.run('conversation.send', w.world, { ...w.worldScope, recipients: [jia], messageId: 'answer', body: '数据是 42' }, roleCaller(yi)))
      .toMatchObject({ status: 'received' });
    reply.finish('已把数据发给甲');
    expect(ownerChat(w, yi, 'owner/yi').filter(e => e.kind === 'roundReply').map(body)).toEqual(['已把数据发给甲']);
    const direct = 'direct/' + JSON.stringify(['jia', 'yi']);
    expect(ownerChat(w, yi, direct).filter(e => e.kind === 'message').map(body)).toEqual(['帮我查数据', '数据是 42']);
    expect(mailbox(w, yi)).toEqual([]);
    expect(w.write(tx => nextMailSelection(w.db, tx, yi))).toBeUndefined();
    const answer = w.open(jia);
    expect(answer.inputs).toEqual(['answer']);
    answer.finish('收到');
    const jiaCaller = answer.caller();

    w.dropTransport(['ask', 'answer']);
    w.reopen();
    for (const round of [reply.round, answer.round]) expect(w.reservation(round)).toBeDefined();
    const chat = await w.reader().request({ kind: 'public', caller: jiaCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'read-direct', method: 'conversation.read', target: jia, params: { conversationId: direct } } }) as
      { entries: { kind: string; value: unknown }[] };
    expect(chat.entries.filter(e => e.kind === 'message').map(body)).toEqual(['帮我查数据', '数据是 42']);
  } finally { await w.close(); }
});

it('exit 3: one of two claims wins, the winner transfers by name, and an unlinked role closes a temporary post', async () => {
  const w = smallWorld();
  try {
    const [jia, yi, bing] = w.start() as [RoleAddress, RoleAddress, RoleAddress];
    // 乙 and 丙 each run a round when they see the offer.
    for (const role of [yi, bing]) expect(w.run('conversation.send', w.world, { ...w.worldScope, recipients: [role],
      messageId: 'hello-' + role.roleId, body: '有新单' }, roleCaller(jia))).toMatchObject({ status: 'received' });
    const seats = [w.open(yi), w.open(bing)];
    const offer = w.run('assignments.dispatch', jia, { ...w.worldScope, conversationId: 'offers', messageId: 'open-offer', body: '谁来做封面',
      workspace: w.workspace }, roleCaller(jia));
    const opened = (offer as unknown as { result: AssignmentView }).result.assignment;
    const claim = (role: RoleAddress, commandId: string) => w.run('assignments.claim', role, { assignmentId: opened.assignmentId },
      roleCaller(role), 1, commandId);
    const claims = [claim(yi, 'claim-yi'), claim(bing, 'claim-bing')];
    expect(claims.map(r => r.status).sort(), JSON.stringify(claims)).toEqual(['applied', 'failed']);
    expect(claims.find(r => r.status === 'failed')).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(claims[0]).toMatchObject({ status: 'applied' });
    // A repeated original command only returns its original receipt.
    expect(claim(yi, 'claim-yi')).toEqual(claims[0]);
    // 乙 explicitly transfers the won offer to 丙; the action names the new holder.
    const stateVersion = (w.db.prepare(`SELECT version FROM current_rows WHERE domain IN ('assignments.state','assignments.assignment')
      AND id=? ORDER BY domain DESC LIMIT 1`).get(opened.assignmentId) as { version: number }).version;
    expect(w.run('assignments.transfer', yi, { actionId: 'move-cover', assignmentId: opened.assignmentId, stateVersion, toRole: bing,
      reason: '丙更熟封面' }, roleCaller(yi))).toMatchObject({ status: 'applied' });
    // 乙 creates a temporary post from its own request; 丙, with no link to either, closes it.
    const spawned = w.run('organization.spawnWorker', yi, { baseRoleId: 'bing', displayName: '临时校对' }, roleCaller(yi));
    expect(spawned).toMatchObject({ status: 'applied', result: { initiatorRole: yi, scope: 'world', worldId: w.world.worldId } });
    const temp = (spawned as unknown as { result: { role: RoleAddress } }).result.role;
    expect(w.run('occupancy.close', temp, { occupancyGeneration: 1 }, roleCaller(bing), 1))
      .toMatchObject({ status: 'applied', result: { role: temp, initiatorRole: yi, archived: true } });
    for (const seat of seats) seat.finish('done');

    w.reopen();
    expect(claim(yi, 'claim-yi')).toEqual(claims[0]);
    expect(w.db.prepare(`SELECT value_json ->> '$.toRole.roleId' AS r FROM current_rows WHERE domain='assignments.action'
      AND value_json ->> '$.assignmentId'=?`).all(opened.assignmentId).map(r => r.r)).toEqual(['bing']);
    expect(w.row('organization.worker', temp.roleId)).toMatchObject({ archived: true });
  } finally { await w.close(); }
});

it('exit 4: deliveries, rework and the owner correction come back from the original assignment after the letters go', async () => {
  const w = smallWorld();
  try {
    const [jia, yi] = w.start() as [RoleAddress, RoleAddress, RoleAddress];
    const dispatched = w.run('assignments.dispatch', jia, { ...w.worldScope, offeredTo: yi, messageId: 'job', body: '整理报表',
      workspace: w.workspace }, roleCaller(jia));
    const job = (dispatched as unknown as { result: AssignmentView }).result.assignment;
    // 乙 delivers on the original assignment; 甲 returns it for rework; 乙 delivers again.
    const yiRound = w.open(yi);
    expect(yiRound.inputs).toEqual(['job']);
    expect(w.run('assignments.claim', yi, { assignmentId: job.assignmentId }, roleCaller(yi), 1)).toMatchObject({ status: 'applied' });
    const speech = yiRound.speak('raw/title', '标题改成英文');
    const deliver = (messageId: string, text: string) => w.run('assignments.deliver', yi, { assignmentId: job.assignmentId, messageId,
      body: text, artifacts: [] }, roleCaller(yi), undefined, 'deliver-' + messageId);
    expect(deliver('first', '报表初稿')).toMatchObject({ status: 'applied', result: { assignmentId: job.assignmentId } });
    expect(deliver('first', '报表初稿')).toEqual(deliver('first', '报表初稿'));
    const version = (w.db.prepare(`SELECT version FROM current_rows WHERE domain='assignments.assignment' AND id=?`)
      .get(job.assignmentId) as { version: number }).version;
    expect(w.run('assignments.returnForRework', jia, { assignmentId: job.assignmentId, messageId: 'rework', body: '补上季度对比' },
      roleCaller(jia), version)).toMatchObject({ status: 'applied' });
    expect(deliver('second', '报表终稿')).toMatchObject({ status: 'applied', result: { assignmentId: job.assignmentId } });
    // The owner corrects 乙's action on 甲's assignment. 甲 is not mailed; its assignment gains a direct link.
    const jiaMail = mailbox(w, jia);
    expect(w.run('conversation.send', w.world, { ...w.worldScope, conversationId: 'owner/yi', recipients: [yi], messageId: 'fix',
      body: '标题保持中文', causeKind: 'correction', causeId: speech })).toMatchObject({ status: 'received' });
    expect(mailbox(w, jia)).toEqual(jiaMail);
    yiRound.finish('已交终稿');
    const jiaRound = w.open(jia);
    expect(jiaRound.inputs).toEqual(['first', 'second']);
    jiaRound.finish('收到两版');
    const jiaCaller = jiaRound.caller();

    w.dropTransport(['job', 'first', 'second']);
    w.reopen();
    expect(mailbox(w, yi)).toEqual(['rework', 'fix']);
    for (const round of [yiRound.round, jiaRound.round]) expect(w.reservation(round)).toBeDefined();
    const reader = w.reader();
    const view = await reader.request({ kind: 'assignment', caller: jiaCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'read-job', method: 'assignments.read', target: jia, params: { assignmentId: job.assignmentId } } }) as AssignmentView;
    expect(view.recordId).toBe(originalId({ holder: instance, sourceId: job.assignmentId }));
    const graph = (commandId: string, relations: NonNullable<GraphParams['relations']>) => reader.request({ kind: 'graph', caller: jiaCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId, method: 'memory.graph', target: w.world,
        params: { recordId: view.recordId!, direction: 'incoming', relations } } }) as Promise<GraphResult>;
    expect((await graph('graph-job', ['supplements'])).items.map(item => [item.kind, item.body]))
      .toEqual([['assignment', '整理报表'], ['correction', '标题保持中文']]);
    const work = await graph('graph-deliveries', ['dispatchDelivery']);
    // Graph order follows edge ids, not time.
    expect(work.items[0]!.body).toBe('整理报表');
    expect(work.items.slice(1).map(item => item.body).sort()).toEqual(['报表初稿', '报表终稿'].sort());
    expect(view.deliveries.map(d => d.recordId).sort()).toEqual(work.items.slice(1).map(item => item.recordId).sort());
    // 甲's carry handoff keeps the correction with its own assignment.
    const carry = w.write(tx => prepareHandoffMaterial(w.db, tx, { mode: 'carry', handoffId: 'jia-handoff', role: jia,
      sourceWatermark: watermark(w.db), selection: { scope: w.worldScope, workspace: w.workspace }, target: capacity,
      canReadArtifact: () => true }));
    expect(JSON.stringify(carry)).toContain('标题保持中文');
  } finally { await w.close(); }
});

it('after a pause, replacement with carryContext and reset, 乙 keeps its mail and only carry brings its work', async () => {
  const w = smallWorld();
  try {
    const [jia, yi, bing] = w.start() as [RoleAddress, RoleAddress, RoleAddress];
    const letter = (messageId: string) => expect(w.run('conversation.send', w.world, { ...w.worldScope, recipients: [yi], messageId,
      body: messageId }, roleCaller(jia))).toMatchObject({ status: 'received' });
    const dispatched = w.run('assignments.dispatch', jia, { ...w.worldScope, offeredTo: yi, messageId: 'job', body: '整理报表',
      workspace: w.workspace }, roleCaller(jia));
    const job = (dispatched as unknown as { result: AssignmentView }).result.assignment;
    const yiRound = w.open(yi);
    expect(w.run('assignments.claim', yi, { assignmentId: job.assignmentId }, roleCaller(yi), 1)).toMatchObject({ status: 'applied' });
    const speech = yiRound.speak('raw/title', '标题改成英文');
    expect(w.run('conversation.send', w.world, { ...w.worldScope, conversationId: 'owner/yi', recipients: [yi], messageId: 'fix',
      body: '标题保持中文', causeKind: 'correction', causeId: speech })).toMatchObject({ status: 'received' });
    yiRound.finish('先做着');

    // 丙 pauses and resumes 乙 without any link; a letter in between still reaches 乙.
    expect(w.run('occupancy.pause', yi, {}, roleCaller(bing), 0)).toMatchObject({ status: 'applied', result: { paused: true } });
    letter('while-paused');
    expect(w.run('occupancy.resume', yi, {}, roleCaller(bing), 1)).toMatchObject({ status: 'applied', result: { paused: false } });
    letter('before-replace');
    expect(mailbox(w, yi)).toEqual(['fix', 'while-paused', 'before-replace']);

    // 丙 replaces 乙's Agent carrying its progress (carryContext: true), then clears 乙's context via occupancy.reset.
    const bingToken: SessionToken = { ...w.worldScope, role: bing, execution: instance, occupancyGeneration: 1, sessionId: 'bing-session',
      tree: { launchId: 'bing', treeId: 'bing', treeGeneration: 1 }, tokenDigest: 'bing-key', revoked: false };
    w.write(tx => tx.apply(registerSessionToken(bingToken, bingToken.tokenDigest)));
    const accountRef = w.write(tx => {
      const registered = registerAccount(tx, { driverId: 'fixture', configRef: 'replacement-login', authMode: 'subscription', execution: instance });
      tx.apply(registered.changes);
      return registered.result.accountRef;
    });
    const handoffInput = (id: string) => JSON.stringify(w.row('occupancy.handoffInput', id));
    const replace = async (occupancyGeneration: number, carryContext: boolean) => result(await w.placement().get('occupancy.replace')!(
      { protocolMajor: 1, method: 'occupancy.replace', commandId: 'replace-' + String(carryContext), target: yi,
        params: { occupancyGeneration, selection: { accountRef }, carryContext } }, sessionCaller(bingToken)));
    const carried = await replace(1, true);
    expect(carried).toMatchObject({ role: yi, state: 'active', occupancyGeneration: 2 });
    expect(handoffInput(String(carried.handoffId))).toContain('整理报表');
    expect(handoffInput(String(carried.handoffId))).not.toMatch(/标题保持中文|while-paused|before-replace/);
    letter('after-carry');
    expect(mailbox(w, yi)).toEqual(['fix', 'while-paused', 'before-replace', 'after-carry']);
    const resetReceipt = result(await w.placement().get('occupancy.reset')!(
      { protocolMajor: 1, method: 'occupancy.reset', commandId: 'reset-yi', target: yi, params: { occupancyGeneration: 2 } },
      sessionCaller(bingToken)));
    expect(resetReceipt).toMatchObject({ role: yi, state: 'active', occupancyGeneration: 3 });
    expect(handoffInput(String(resetReceipt.handoffId))).toContain('"mode":"clear"');
    expect(handoffInput(String(resetReceipt.handoffId))).not.toContain('整理报表');
    expect(handoffInput(String(resetReceipt.handoffId))).not.toContain('标题保持中文');
    letter('after-reset');

    w.reopen();
    expect(w.row('occupancy.current', yi.roleId)).toMatchObject({ role: yi, occupancyGeneration: 3, accountRef });
    expect(mailbox(w, yi)).toEqual(['fix', 'while-paused', 'before-replace', 'after-carry', 'after-reset']);
    // The new occupant opens on the original role's mailbox.
    expect(w.open(yi, { ...account, accountRef }).inputs).toEqual(['fix', 'while-paused', 'before-replace', 'after-carry', 'after-reset']);
    const consumed = w.write(tx => prepareHandoffMaterial(w.db, tx, { mode: 'carry', handoffId: 'after-read', role: yi,
      sourceWatermark: watermark(w.db), selection: { scope: w.worldScope, workspace: w.workspace }, target: capacity,
      canReadArtifact: () => true }));
    if (!consumed.ok) throw Error(JSON.stringify(consumed));
    expect(consumed.blocks.filter(block => block.kind === 'correction')).toMatchObject([
      { items: [{ body: '标题保持中文', source: { sourceId: 'fix' } }] },
    ]);
  } finally { await w.close(); }
});

it('keeps each assignment and its rework on the directory it froze after 乙 moves from node A to node B', async () => {
  const w = smallWorld();
  try {
    const nodeA: ExecutionScope = { scope: 'node', worldId: w.world.worldId, scopeId: 'nodeA' };
    const nodeB: ExecutionScope = { scope: 'node', worldId: w.world.worldId, scopeId: 'nodeB' };
    const root = (rootId: string): WorkspaceRef => ({ ownerDeviceId: instance.deviceId, rootId, relativePath: '.' });
    w.start([]);
    for (const [id, scope] of [['nodeA', nodeA], ['nodeB', nodeB]] as const) {
      const node = w.run('organization.create', w.world, { kind: 'node', id, nodeType: 'unit', carriesBudget: true, carriesCredentials: true, displayName: id, executionScope: scope }, owner, 0);
      expect(node, JSON.stringify(node)).toMatchObject({ status: 'applied' });
      const rooted = w.run('organization.update', w.world, { subject: { kind: 'node', id },
        changes: { roots: { preferredRoot: root('root-' + id), roots: [{ kind: 'folder', workspace: root('root-' + id) }] } } }, owner, 1);
      expect(rooted, JSON.stringify(rooted)).toMatchObject({ status: 'applied' });
    }
    const [jia, yi, bing] = [['jia', nodeA], ['yi', nodeA], ['bing', nodeB]].map(([id, scope]) => {
      expect(w.run('organization.create', w.world, { kind: 'role', id, displayName: id, executionScope: scope }, owner, 0))
        .toMatchObject({ status: 'applied' });
      return { ...w.world, roleId: id as string } as RoleAddress;
    }) as [RoleAddress, RoleAddress, RoleAddress];
    // Each dispatch names its node and that node's directory, which the assignment freezes.
    const dispatch = (from: RoleAddress, scope: ExecutionScope, messageId: string, workspace: WorkspaceRef) =>
      (result(w.run('assignments.dispatch', from, { ...scope, offeredTo: yi, messageId, body: messageId, workspace }, roleCaller(from))) as AssignmentView).assignment;
    const jobA = dispatch(jia, nodeA, 'job-a', root('root-nodeA'));
    expect(w.run('organization.update', w.world, { subject: { kind: 'role', id: 'yi' }, changes: { executionScope: nodeB } }, owner, 1))
      .toMatchObject({ status: 'applied' });
    const jobB = dispatch(bing, nodeB, 'job-b', root('root-nodeB'));
    expect(w.row('assignments.assignment', jobA.assignmentId)).toMatchObject({ workspace: root('root-nodeA') });
    expect(w.row('assignments.assignment', jobB.assignmentId)).toMatchObject({ workspace: root('root-nodeB') });
    // 乙 opens one round per assignment, each in that assignment's own directory.
    const rounds = [0, 1].map(() => {
      const round = w.open(yi);
      round.finish('done');
      return [round.inputs, round.workspace];
    });
    expect(rounds).toEqual([[['job-a'], root('root-nodeA')], [['job-b'], root('root-nodeB')]]);
    // Now in node B, 乙 delivers A's assignment; 甲 in node A returns it, and 乙's rework round opens in A's directory.
    expect(w.run('assignments.claim', yi, { assignmentId: jobA.assignmentId }, roleCaller(yi), 1)).toMatchObject({ status: 'applied' });
    expect(w.run('assignments.deliver', yi, { assignmentId: jobA.assignmentId, messageId: 'a-done', body: 'A 做完了', artifacts: [] },
      roleCaller(yi))).toMatchObject({ status: 'applied' });
    const version = (w.db.prepare(`SELECT version FROM current_rows WHERE domain='assignments.assignment' AND id=?`)
      .get(jobA.assignmentId) as { version: number }).version;
    expect(w.run('assignments.returnForRework', jia, { assignmentId: jobA.assignmentId, messageId: 'a-rework', body: 'A 再改一版' },
      roleCaller(jia), version)).toMatchObject({ status: 'applied' });
    w.reopen();
    expect(w.row('assignments.assignment', jobA.assignmentId)).toMatchObject({ workspace: root('root-nodeA') });
    const rework = w.open(yi);
    expect([rework.inputs, rework.workspace]).toEqual([['a-rework'], root('root-nodeA')]);
  } finally { await w.close(); }
});
