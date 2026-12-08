import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { issueSessionToken, revokeSessionTokens, sessionCaller, sessionDigest, tokenRef } from '@rawdesk/command-runtime/session-caller';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import { platformLayout, type CreateWorldRequest, type ExecutionScope, type RoleAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { GraphResult } from '@rawdesk/contracts/original';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { AssignmentView, SessionToken } from '@rawdesk/contracts/work';
import { BUILTIN_RAW_ROLE_ID, type WorldPreset } from '@rawdesk/organization/world-preset';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { prepareHandoffMaterial } from '../../src/execution/handoff-material.js';
import { ingestInterventionReport, interventionMailHandler } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { available, nextMailSelection, prepareMailWake } from '../../src/execution/wake.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { mailHandlers } from '../../src/server.js';

// Exits 2–4 of Stage-3G on a world that has the built-in RAW, three ordinary roles and no
// node, department or organization edge. Every step goes through the public command
// handlers on a file-backed world database, which is reopened before the final checks.
const presets = fileURLToPath(new URL('../../../../presets', import.meta.url));
const instance = { deviceId: 'dev-3g12', instanceId: 'inst-3g12' };
const owner: AuthenticatedCaller = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const zeroNode: WorldPreset = { id: 'zero-node', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [],
  nodes: [], roles: [], relations: [] };
const account = { accountRef: 'account', accountConfigVersion: 'v1', accountWindowIds: ['w'], model: 'base', execution: instance,
  driverVersion: 'test', grantVersion: 0, ruleVersion: 0 };
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });
const unused = () => { throw new Error('No external service expected'); };

function zeroNodeWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-slice-3g12-'));
  mkdirSync(join(dir, 'office'));
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const create: CreateWorldRequest = { protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: instance,
    params: { presetId: zeroNode.id, workspace } };
  const world = worldAddressFor(create, owner);
  const path = platformLayout().worldDatabase(dir, world.worldId);
  mkdirSync(dirname(path), { recursive: true });
  let db = openWorldDatabase({ path, world, testSkipFullfsync: true });
  let writer = worldTransactions(db, world);
  const org = organizationHandlers(zeroNode);
  const mail = mailHandlers(presets, world, join(dir, 'office'));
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
  // The engine's own open path, without a vendor: select the waiting letters, open and consume them.
  function open(role: RoleAddress) {
    const frame = write(tx => {
      const selection = nextMailSelection(db, tx, role);
      if (!selection) throw new Error('No mail for ' + role.roleId);
      const input = settingsFor(tx, role, selection);
      const session = prepareRoleSession(db, tx, role, input, account, { hotReload: true })!;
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
    const speak = (sourceRef: string, body: string) => {
      report({ kind: 'driver.activity', target, header: { ...header, requestId: sourceRef }, sourceRef, activity: { kind: 'speech' }, body });
      return JSON.stringify([round.attemptId, 'action', sourceRef, null]);
    };
    const finish = (finalText: string) => {
      report({ kind: 'driver.terminal', header: { ...header, requestId: 'final/' + round.attemptId }, target,
        state: 'completed', sourceRef: 'final/' + round.attemptId, finalText });
    };
    return { frame, round, inputs: messageIds, speak, finish };
  }
  const reopen = () => {
    db.close();
    db = openWorldDatabase({ path, world, testSkipFullfsync: true });
    writer = worldTransactions(db, world);
  };
  const close = () => { try { db.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); };
  return { dir, world, workspace, run, write, open, reopen, close, get db() { return db; } };
}

type World = ReturnType<typeof zeroNodeWorld>;
const ownerChat = (w: World, role: RoleAddress, conversationId: string) => readGroupMailbox(w.db,
  { author: { ...w.world, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, { role, conversationId }).entries;

it('runs collaboration, dispatch, delivery and correction in a world with only RAW and three unlinked roles', async () => {
  const w = zeroNodeWorld();
  let readers: ReturnType<typeof createFinalReaders> | undefined;
  try {
    expect(w.run('organization.create', instance, { presetId: zeroNode.id, workspace: w.workspace }, owner, undefined, 'create-world'))
      .toMatchObject({ status: 'applied' });
    const worldScope: ExecutionScope = { scope: 'world', worldId: w.world.worldId };
    const [jia, yi, bing] = ['jia', 'yi', 'bing'].map(id => {
      expect(w.run('organization.create', w.world, { kind: 'role', id, displayName: id, executionScope: worldScope }, owner, 0))
        .toMatchObject({ status: 'applied' });
      return { ...w.world, roleId: id } as RoleAddress;
    }) as [RoleAddress, RoleAddress, RoleAddress];
    // Zero nodes, departments and edges; RAW is the built-in role.
    const count = (sql: string) => Number((w.db.prepare(sql).get() as { n: number }).n);
    expect(count(`SELECT count(*) AS n FROM current_rows WHERE domain='organization.business'`)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM current_rows WHERE domain LIKE 'organization.%'
      AND json_array_length(value_json, '$.organization.values.relations') > 0`)).toBe(0);
    expect(w.db.prepare(`SELECT id FROM current_rows WHERE domain='organization.role' ORDER BY id`).all().map(r => r.id))
      .toEqual([BUILTIN_RAW_ROLE_ID, 'bing', 'jia', 'yi'].sort());

    // Exit 2: 甲 → 乙 explicitly. Only 乙 wakes. 乙 sends 甲 a letter and reports in the same round:
    // the letter goes to their direct chat, the report only to owner/乙, and nothing loops back.
    expect(w.run('conversation.send', w.world, { ...worldScope, recipients: [yi], messageId: 'ask', body: '帮我查数据' }, roleCaller(jia)))
      .toMatchObject({ status: 'received' });
    expect(available(w.db, yi).map(m => m.messageId)).toEqual(['ask']);
    expect(available(w.db, bing)).toEqual([]);
    const reply = w.open(yi);
    expect(reply.inputs).toEqual(['ask']);
    expect(w.run('conversation.send', w.world, { ...worldScope, recipients: [jia], messageId: 'answer', body: '数据是 42' }, roleCaller(yi)))
      .toMatchObject({ status: 'received' });
    reply.finish('已把数据发给甲');
    expect(ownerChat(w, yi, 'owner/yi').filter(e => e.kind === 'roundReply').map(e => (e.value as { body: string }).body)).toEqual(['已把数据发给甲']);
    const direct = 'direct/' + JSON.stringify(['jia', 'yi']);
    expect(ownerChat(w, yi, direct).filter(e => e.kind === 'message').map(e => (e.value as { body: string }).body)).toEqual(['帮我查数据', '数据是 42']);
    expect(available(w.db, jia).map(m => m.messageId)).toEqual(['answer']);
    expect(available(w.db, yi)).toEqual([]);
    expect(w.write(tx => nextMailSelection(w.db, tx, yi))).toBeUndefined();

    // Exit 3: 甲 dispatches to 乙 directly, and opens a public offer that 乙 and 丙 race for.
    const dispatched = w.run('assignments.dispatch', jia, { ...worldScope, offeredTo: yi, messageId: 'job', body: '整理报表',
      workspace: w.workspace }, roleCaller(jia));
    expect(dispatched).toMatchObject({ status: 'applied' });
    const job = (dispatched as unknown as { result: AssignmentView }).result.assignment;
    const offer = w.run('assignments.dispatch', jia, { ...worldScope, conversationId: 'offers', messageId: 'open-offer', body: '谁来做封面',
      workspace: w.workspace }, roleCaller(jia));
    const opened = (offer as unknown as { result: AssignmentView }).result.assignment;
    const claim = (role: RoleAddress, commandId: string) => w.run('assignments.claim', role, { assignmentId: opened.assignmentId },
      roleCaller(role), 1, commandId);
    const claims = [claim(yi, 'claim-yi'), claim(bing, 'claim-bing')];
    expect(claims.map(r => r.status).sort()).toEqual(['applied', 'failed']);
    expect(claims.find(r => r.status === 'failed')).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    // A repeated original command only returns its original receipt.
    expect(claim(yi, 'claim-yi')).toEqual(claims[0]);
    expect(claims[0]).toMatchObject({ status: 'applied' });
    // 乙 explicitly transfers the won offer to 丙; the action names the new holder.
    const stateVersion = (w.db.prepare(`SELECT version FROM current_rows WHERE domain IN ('assignments.state','assignments.assignment')
      AND id=? ORDER BY domain DESC LIMIT 1`).get(opened.assignmentId) as { version: number }).version;
    expect(w.run('assignments.transfer', yi, { actionId: 'move-cover', assignmentId: opened.assignmentId, stateVersion, toRole: bing,
      reason: '丙更熟封面' }, roleCaller(yi))).toMatchObject({ status: 'applied' });
    expect(w.db.prepare(`SELECT value_json ->> '$.toRole.roleId' AS r FROM current_rows WHERE domain='assignments.action'
      AND value_json ->> '$.assignmentId'=?`).all(opened.assignmentId).map(row => row.r)).toEqual(['bing']);

    // 乙 creates a temporary post from its own request; 丙, with no link to either, closes it.
    const spawned = w.run('organization.spawnWorker', yi, { presetRoleKey: 'bing', displayName: '临时校对' }, roleCaller(yi));
    expect(spawned).toMatchObject({ status: 'applied', result: { initiatorRole: yi, scope: 'world', worldId: w.world.worldId } });
    const temp = (spawned as unknown as { result: { role: RoleAddress } }).result.role;
    expect(w.run('occupancy.close', temp, { occupancyGeneration: 1 }, roleCaller(bing), 1))
      .toMatchObject({ status: 'applied', result: { role: temp, initiatorRole: yi, archived: true } });

    // Exit 4: 乙 delivers on the original assignment; 甲 returns it for rework; 乙 delivers again.
    const yiRound = w.open(yi);
    expect(yiRound.inputs).toContain('job');
    expect(w.run('assignments.claim', yi, { assignmentId: job.assignmentId }, roleCaller(yi), 1)).toMatchObject({ status: 'applied' });
    const speech = yiRound.speak('raw/title', '标题改成英文');
    const deliver = (messageId: string, body: string) => w.run('assignments.deliver', yi, { assignmentId: job.assignmentId, messageId, body,
      artifacts: [] }, roleCaller(yi), undefined, 'deliver-' + messageId);
    expect(deliver('first', '报表初稿')).toMatchObject({ status: 'applied', result: { assignmentId: job.assignmentId } });
    expect(deliver('first', '报表初稿')).toEqual(deliver('first', '报表初稿'));
    const version = (w.db.prepare(`SELECT version FROM current_rows WHERE domain='assignments.assignment' AND id=?`)
      .get(job.assignmentId) as { version: number }).version;
    const rework = w.run('assignments.returnForRework', jia, { assignmentId: job.assignmentId, messageId: 'rework', body: '补上季度对比' },
      roleCaller(jia), version);
    expect(rework, JSON.stringify(rework)).toMatchObject({ status: 'applied' });
    expect(deliver('second', '报表终稿')).toMatchObject({ status: 'applied', result: { assignmentId: job.assignmentId } });
    expect(w.db.prepare(`SELECT value_json ->> '$.assignmentId' AS a FROM current_rows WHERE domain='assignments.delivery' ORDER BY id`).all()
      .map(r => r.a)).toEqual([job.assignmentId, job.assignmentId]);

    // Exit 7 (entry only): the owner corrects 乙's action on 甲's assignment. 甲 is not mailed or woken;
    // its own original assignment gains a direct link to the owner's text.
    const jiaMail = available(w.db, jia).map(m => m.messageId);
    expect(w.run('conversation.send', w.world, { ...worldScope, conversationId: 'owner/yi', recipients: [yi], messageId: 'fix',
      body: '标题保持中文', causeKind: 'correction', causeId: speech })).toMatchObject({ status: 'received' });
    expect(available(w.db, jia).map(m => m.messageId)).toEqual(jiaMail);
    yiRound.finish('已交终稿');

    // Exit 5 core: any same-world role can manage another. 丙 pauses 乙 without any link; 乙's mailbox keeps
    // receiving. A carry handoff of 乙 brings its own work and the correction, a clear one only base input.
    expect(w.run('occupancy.pause', yi, {}, roleCaller(bing), 0)).toMatchObject({ status: 'applied', result: { paused: true } });
    expect(w.run('conversation.send', w.world, { ...worldScope, recipients: [yi], messageId: 'while-paused', body: '暂停期间的来信' },
      roleCaller(jia))).toMatchObject({ status: 'received' });
    expect(available(w.db, yi).map(m => m.messageId)).toEqual(['rework', 'fix', 'while-paused']);
    const selection = { scope: worldScope, workspace: w.workspace };
    const carried = JSON.stringify(w.write(tx => prepareHandoffMaterial(w.db, tx, { mode: 'carry', handoffId: 'yi-handoff', role: yi,
      sourceWatermark: watermark(w.db), selection, canReadArtifact: () => true,
      target: { configurationDigest: 'cfg', contextTokens: 8000, outputReserveTokens: 512, estimateMarginTokens: 256, toolDescriptions: 'none' } })));
    const cleared = JSON.stringify(w.write(tx => prepareHandoffMaterial(w.db, tx, { mode: 'clear', role: yi, selection })));
    for (const body of ['整理报表', '标题保持中文']) {
      expect(carried).toContain(body);
      expect(cleared).not.toContain(body);
    }
    expect(w.run('occupancy.resume', yi, {}, roleCaller(bing), 1)).toMatchObject({ status: 'applied', result: { paused: false } });
    expect(available(w.db, yi).map(m => m.messageId)).toEqual(['rework', 'fix', 'while-paused']);

    // 甲 wakes for 乙's letter and both deliveries on its own assignment, and holds an ordinary session token.
    const jiaRound = w.open(jia);
    expect(jiaRound.inputs).toEqual(['answer', 'first', 'second']);
    const jiaCaller = w.write(tx => {
      const token = issueSessionToken({ role: jia, execution: instance, ...worldScope, tree: jiaRound.frame.tree,
        sessionId: jiaRound.round.sessionId, occupancyGeneration: jiaRound.round.occupancyGeneration });
      tx.apply(token.changes);
      return sessionCaller(tx.readRow(tokenRef(sessionDigest(token.secret)))!.value as SessionToken);
    });

    // The processed letters' transport rows go away. Unconsumed letters and each round's own reservation stay.
    const processed = ['ask', 'answer', 'job', 'first', 'second'];
    const removed = w.db.prepare(`DELETE FROM current_rows WHERE domain IN ('conversations.message','conversations.delivery')
      AND (id IN (SELECT value FROM json_each(?)) OR value_json ->> '$.messageId' IN (SELECT value FROM json_each(?)))`)
      .run(JSON.stringify(processed), JSON.stringify(processed));
    expect(Number(removed.changes)).toBeGreaterThanOrEqual(processed.length);
    expect(w.db.prepare(`SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id IN ('job','first','second')`).all()).toEqual([]);
    expect(available(w.db, yi).map(m => m.messageId)).toEqual(['rework', 'fix', 'while-paused']);
    for (const { round } of [reply, yiRound, jiaRound])
      expect(w.db.prepare(`SELECT 1 FROM current_rows WHERE domain='budget.reservation' AND id=?`).get(round.attemptId)).toBeDefined();

    // Across a restart, 甲 reaches the owner's correction from its original assignment through the read worker.
    w.reopen();
    const options: Start = { instance, endpoint: { instanceRoot: w.dir, instanceId: instance.instanceId },
      buildId: 'b', launch: 'engine', previous: [], presets: '', build: { buildId: 'b', artifactDigest: '1'.repeat(64) } };
    readers = createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
    const reader = readers.finalReader(options, w.world.worldId);
    const view = await reader.request({ kind: 'assignment', caller: jiaCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'read-job', method: 'assignments.read', target: jia, params: { assignmentId: job.assignmentId } } }) as AssignmentView;
    expect(view.recordId).toBe(originalId({ holder: instance, sourceId: job.assignmentId }));
    const graph = await reader.request({ kind: 'graph', caller: jiaCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'graph-job', method: 'memory.graph', target: w.world,
        params: { recordId: view.recordId!, direction: 'incoming', relations: ['supplements'] } } }) as GraphResult;
    expect(graph.items.map(item => [item.kind, item.body])).toEqual([['assignment', '整理报表'], ['correction', '标题保持中文']]);
    // The deliveries come back from the original assignment without their letters.
    const work = await reader.request({ kind: 'graph', caller: jiaCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'graph-deliveries', method: 'memory.graph', target: w.world,
        params: { recordId: view.recordId!, direction: 'incoming', relations: ['dispatchDelivery'] } } }) as GraphResult;
    // Graph order follows edge ids, not time.
    expect(work.items[0]!.body).toBe('整理报表');
    expect(work.items.slice(1).map(item => item.body).sort()).toEqual(['报表初稿', '报表终稿'].sort());
    expect(view.deliveries.map(d => d.recordId).sort()).toEqual(work.items.slice(1).map(item => item.recordId).sort());
    // 甲's carry handoff keeps the correction with its own assignment.
    const carry = w.write(tx => prepareHandoffMaterial(w.db, tx, { mode: 'carry', handoffId: 'jia-handoff', role: jia,
      sourceWatermark: watermark(w.db), selection: { scope: worldScope, workspace: w.workspace },
      target: { configurationDigest: 'cfg', contextTokens: 8000, outputReserveTokens: 512, estimateMarginTokens: 256, toolDescriptions: 'none' },
      canReadArtifact: () => true }));
    expect(JSON.stringify(carry)).toContain('标题保持中文');
  } finally {
    if (readers) await readers.closeFinalReaders();
    w.close();
  }
});
