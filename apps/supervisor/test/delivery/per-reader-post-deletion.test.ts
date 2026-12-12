import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ConversationList, MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import { platformLayout, type ConversationSnapshot, type ExecutionScope, type Receipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { GraphResult } from '@rawdesk/contracts/original';
import type { InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import type { AssignmentView, Delivery, SessionToken } from '@rawdesk/contracts/work';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { canReadMailSource, readBlindReply, readMailOriginal } from '@rawdesk/sqlite-store/source-visibility';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [
  { createBudgetPort, settleRound },
  { assignmentHandlers },
  { execute },
  { groupHandlers },
  { inboxHandlers },
  { requestApprovalHandler },
  { organizationHandlers },
  { issueSessionToken, sessionCaller, sessionDigest },
  { originalId },
  { waitHandlers, recheckWait },
  { BUILTIN_RAW_ROLE_ID, worldAddressFor },
  { mailHandlers },
  { letterCompletion },
  { createFinalReaders },
  { readWorldView },
  { confirmTree, consumeOpenPermit, takeOpen },
  { ingestInterventionReport, interventionMailHandler },
  { prepareRoleSession, settingsFor },
  { nextMailSelection, prepareMailWake },
  { wakeReadDomains, wakeStatus },
  consume,
  { mailEvidence },
] = await Promise.all([
  'packages/command-runtime/src/admit-round.ts',
  'packages/command-runtime/src/assignment-commands.ts',
  'packages/command-runtime/src/execute.ts',
  'packages/command-runtime/src/group-commands.ts',
  'packages/command-runtime/src/inbox-commands.ts',
  'packages/command-runtime/src/managed-action.ts',
  'packages/command-runtime/src/organization-commands.ts',
  'packages/command-runtime/src/session-caller.ts',
  'packages/command-runtime/src/work-ports.ts',
  'packages/command-runtime/src/wait-commands.ts',
  'packages/domains/organization/src/world.ts',
  'apps/engine/src/server.ts',
  'apps/engine/src/runtime/final-collection.ts',
  'apps/engine/src/runtime/final-reader.ts',
  'apps/engine/src/runtime/world-views.ts',
  'apps/engine/src/execution/dispatch.ts',
  'apps/engine/src/execution/intervene.ts',
  'apps/engine/src/execution/role-input.ts',
  'apps/engine/src/execution/wake.ts',
  'apps/engine/src/execution/triggers.ts',
  'apps/engine/src/memory/consume-final.ts',
  'apps/engine/src/memory/mail-evidence.ts',
].map(load));

function asRoleMember(role: RoleAddress) {
  const { roleId, ...rest } = role;
  return { ...rest, kind: 'role' as const, subjectId: roleId };
}

async function createDeletedWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g16-per-reader-'));
  const host = { deviceId: 'dev-g16', instanceId: 'inst-g16' };
  const workspace = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
  const realOwner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const createCmd = { protocolMajor: 1 as const, commandId: 'create-world', method: 'organization.create' as const, target: host,
    params: { workspace } };
  const realWorld = worldAddressFor(createCmd, realOwner);
  const dbPath = platformLayout().worldDatabase(dir, realWorld.worldId);
  mkdirSync(dirname(dbPath), { recursive: true });
  const realScope: ExecutionScope = { scope: 'world', worldId: realWorld.worldId };

  let db: DatabaseSync | undefined = openWorldDatabase({ path: dbPath, world: realWorld, testSkipSync: true });
  let clockMs = 10_000;
  const now = () => ++clockMs;
  let writer = worldTransactions(db, realWorld);
  const org2 = organizationHandlers();
  const mail2 = mailHandlers(realWorld, dir);
  const send2 = interventionMailHandler(mail2('conversation.send'));
  const trusted = (c: { principal: string; source?: { deviceId: string; instanceId: string } }) =>
    c.principal === 'owner' && c.source?.deviceId === host.deviceId && c.source?.instanceId === host.instanceId;
  const inbox2 = inboxHandlers({
    trustedOwner: trusted,
    canReadSource: (_tx: unknown, viewer: Parameters<typeof canReadMailSource>[1], source: Parameters<typeof canReadMailSource>[2]) => canReadMailSource(db!, viewer, source),
    now,
  });
  const groupOps2 = groupHandlers({
    trustedOwner: trusted,
    readBlindReply: (viewer: Parameters<typeof readBlindReply>[1], chatId: string, replyId: string) => readBlindReply(db!, viewer, chatId, replyId),
    now,
  });
  const assign2 = assignmentHandlers({
    settingsFor: () => ({ accountRef: 'acc', accountConfigVersion: 'v1', accountWindowIds: [], model: 'model',
      execution: host, driverVersion: 'test', grantVersion: 0, ruleVersion: 0, ...realScope, sessionId: 'unused',
      relationVersion: 1, settingsVersion: '1' }) as never,
    sessions: { revoke: () => ({}) },
    artifacts: { registered: () => undefined },
  });
  const waits = waitHandlers({
    now,
    canReadMailSource: (viewer: Parameters<typeof canReadMailSource>[1], source: Parameters<typeof canReadMailSource>[2]) => canReadMailSource(db!, viewer, source),
    *readRows(domain: string) {
      for (const row of db!.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=? ORDER BY commit_sequence, id').iterate(domain)) {
        yield { value: JSON.parse(String((row as { value_json: string }).value_json)), commitSequence: Number((row as { commit_sequence: number }).commit_sequence) };
      }
    },
  });

  expect(execute(writer, createCmd, realOwner, org2['organization.create']).status).toBe('applied');
  const raw: RoleAddress = { ...realWorld, roleId: BUILTIN_RAW_ROLE_ID };
  const addRole = (roleId: string, displayName: string) => {
    expect(execute(writer, { protocolMajor: 1, commandId: 'add-' + roleId, method: 'organization.create', target: realWorld,
      expectedVersion: 0, params: { kind: 'role', id: roleId, displayName, executionScope: realScope } }, realOwner, org2['organization.create']).status).toBe('applied');
    return { ...realWorld, roleId } as RoleAddress;
  };
  const leader = addRole('leader', 'Leader');
  const outsider = addRole('outsider', 'Outsider');

  const issueRoleCaller = (role: RoleAddress, sessionId = 'sess-' + role.roleId,
    tree = { treeId: sessionId, launchId: sessionId, treeGeneration: 1 }) => {
    let token!: SessionToken;
    writer.commit({ protocolMajor: 1, commandId: 'tok-' + role.roleId + '-' + randomUUID(), method: 'test.tok', target: realWorld, params: {} }, realOwner, tx => {
      const issued = issueSessionToken({
        role, execution: host, ...realScope, sessionId, occupancyGeneration: 1, tree,
      });
      tx.apply(issued.changes);
      token = tx.readRow({ domain: 'session.token', id: sessionDigest(issued.secret) })!.value as SessionToken;
      return { status: 'applied', commandId: 'tok', commitSequence: tx.commitSequence, result: {} };
    });
    return sessionCaller(token);
  };
  let rawCaller = issueRoleCaller(raw);
  let leaderCaller = issueRoleCaller(leader);
  let outsiderCaller = issueRoleCaller(outsider);
  const roleAuthor = (role: RoleAddress) => ({ ...realWorld, kind: 'role' as const, subjectId: role.roleId });

  const budget = createBudgetPort();
  const account = { accountRef: 'acc', accountConfigVersion: 'v1', accountWindowIds: [], model: 'model', execution: host,
    driverVersion: 'test', grantVersion: 0, ruleVersion: 0 };
  type RoundHandle = {
    round: { role: RoleAddress; occupancyGeneration: number; sessionId: string; attemptId: string; roundId: string };
    settingsVersion: string;
    consumptionId: string;
    header: Record<string, unknown>;
    target: Record<string, unknown>;
  };
  const openActiveRound = (role: RoleAddress, extraConsumed: string[] = [], speech?: string) => {
    const res = writer.commit({ protocolMajor: 1, commandId: 'open-' + role.roleId + '-' + randomUUID(),
      method: 'execution.test', target: realWorld, params: {} }, realOwner, tx => {
      const sel = nextMailSelection(db!, tx, role)!;
      const input = settingsFor(tx, role, sel);
      const sess = prepareRoleSession(db!, tx, role, input, account, { hotReload: true })!;
      const round = { role, sessionId: sess.sessionId, occupancyGeneration: sess.occupancyGeneration,
        attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: round.sessionId, treeId: round.sessionId, treeGeneration: 1 };
      prepareMailWake(db!, tx, budget, { round, tree, workspace, roleInput: input, credentialRefs: [],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [],
          basis: { kind: 'estimated', sourceRef: 'est', observedAtMs: 1 } } });
      const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
      const frame = takeOpen(tx, round.attemptId, { local: host, peer: host, ...header },
        { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'build')!;
      consumeOpenPermit(tx, budget, frame.permit);
      const link = { local: host, peer: host, ...header };
      const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
        bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
      ingestInterventionReport(db!, tx, budget, link, tree, { kind: 'driver.roundOpenedV2',
        header: { ...header, requestId: 'open/' + round.attemptId }, target, openRequestId: header.requestId,
        sourceRef: 'open/' + round.attemptId, workspaceIdentity: { workspace, volumeId: 'vol', fileId: '.' },
        session: { tree, driverLaunchId: 'host-' + role.roleId, vendorInstanceId: 'vendor-' + role.roleId },
        runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
          accountRef: 'acc', accountConfigVersion: 'v1', actualDriverVersion: 'test', configurationDigest: 'cfg' },
        actualModel: 'model' });
      const mailIntent = tx.readRow({ domain: 'execution.mailIntent', id: round.attemptId })?.value as
        { messageIds?: string[] } | undefined;
      const msgIds = [...new Set([...(mailIntent?.messageIds ?? []), ...extraConsumed])];
      ingestInterventionReport(db!, tx, budget, link, tree, { kind: 'driver.consumed',
        header: { ...header, requestId: 'echo/' + round.attemptId }, target,
        messageIds: msgIds, vendorRequestId: 'in/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId });
      if (speech !== undefined) {
        ingestInterventionReport(db!, tx, budget, link, tree, { kind: 'driver.activity', target,
          header: { ...header, requestId: 'act/say-1' }, sourceRef: 'act/say-1',
          activity: { kind: 'speech' }, body: speech });
      }
      return { status: 'applied' as const, commandId: 'open', commitSequence: tx.commitSequence,
        result: { round, settingsVersion: input.settingsVersion, consumptionId: frame.permit.consumptionId, header, target } };
    }) as Receipt & { result: RoundHandle };
    expect(res.status).toBe('applied');
    return res.result;
  };
  const closeRound = (handle: RoundHandle, text: string) => {
    writer.commit({ protocolMajor: 1, commandId: 'settle-' + handle.round.attemptId, method: 'execution.test', target: realWorld, params: {} }, realOwner, tx => {
      tx.apply(settleRound(tx, budget, handle.consumptionId as never, {
        header: handle.header as never, kind: 'driver.terminal', target: handle.target as never,
        state: 'completed', finalText: text, sourceRef: 'finish/' + handle.round.attemptId,
      }));
      return { status: 'applied', commandId: 'settle', commitSequence: tx.commitSequence, result: {} };
    });
  };

  const seqBeforeRevise = Number((db.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence);
  expect(execute(writer, { protocolMajor: 1, commandId: 'revise-raw', method: 'organization.reviseSettings', target: realWorld,
    expectedVersion: 1, params: { subject: { kind: 'role', id: raw.roleId }, settings: { prompt: 'Updated RAW prompt' } } }, realOwner, org2['organization.reviseSettings']).status).toBe('applied');

  const directChat = 'direct/' + JSON.stringify([leader.roleId, raw.roleId].sort());
  const workBody = '同世界工作对话正文：同世界成员可按 Atom-54/58 查，跨世界 strangers 拒访。';
  const directCmd = { protocolMajor: 1 as const, commandId: 'cmd-direct', method: 'conversation.send' as const, target: realWorld,
    params: { ...realScope, messageId: 'msg-direct', conversationId: directChat, recipients: [leader], mentions: [leader], body: workBody, workspace } };
  const sentDirect = execute(writer, directCmd, rawCaller, send2);
  expect(sentDirect.status).toBe('received');

  expect(execute(writer, { protocolMajor: 1, commandId: 'open-group', method: 'conversation.open', target: realWorld,
    params: { conversationId: 'group/work', kind: 'group', members: [raw, leader, outsider].map(asRoleMember) } },
  realOwner, groupOps2['conversation.open']).status).toBe('applied');
  expect(execute(writer, { protocolMajor: 1, commandId: 'post-grp-1', method: 'conversation.send', target: realWorld,
    params: { kind: 'public', conversationId: 'group/work', messageId: 'msg-group-root', body: '群讨论议题一', mentions: [leader] } },
  rawCaller, groupOps2['conversation.send']).status).toBe('received');
  const rootRecId = originalId({ holder: host, sourceId: 'msg-group-root' });
  expect(execute(writer, { protocolMajor: 1, commandId: 'post-grp-reply', method: 'conversation.send', target: realWorld,
    params: { kind: 'public', conversationId: 'group/work', messageId: 'msg-group-reply', body: '回复议题一并确认细节',
      causeKind: 'message', causeId: 'msg-group-root', recordId: rootRecId, mentions: [raw] } },
  leaderCaller, groupOps2['conversation.send']).status).toBe('received');

  const offerBody = '任务交付：生成发布核对单。';
  const dispatchRes = execute(writer, { protocolMajor: 1, commandId: 'cmd-dispatch', method: 'assignments.dispatch', target: raw,
    params: { offeredTo: leader, messageId: 'msg-offer', body: offerBody, workspace } }, rawCaller, assign2['assignments.dispatch']) as Receipt & { result: AssignmentView };
  expect(dispatchRes.status).toBe('applied');
  const assignmentId = dispatchRes.result.assignment.assignmentId;
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-ask', method: 'inbox.ask', target: leader,
    params: { itemId: 'q-leader', messageId: 'ask-msg', conversationId: 'owner/' + leader.roleId, body: '需要老板确认窗口？',
      recipient: { ...realWorld, kind: 'owner', subjectId: 'owner' } } }, leaderCaller, inbox2['inbox.ask']).status).toBe('applied');

  const leaderRound = openActiveRound(leader, ['msg-direct', 'msg-group-root', 'msg-offer'], '准备使用旧版字段。');
  leaderCaller = issueRoleCaller(leader, leaderRound.round.sessionId);
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-claim', method: 'assignments.claim', target: leader,
    expectedVersion: 1, params: { assignmentId } }, leaderCaller, assign2['assignments.claim']).status).toBe('applied');
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-deliver', method: 'assignments.deliver', target: leader,
    params: { assignmentId, messageId: 'msg-deliver', body: '核对单初稿已交', artifacts: [] } }, leaderCaller, assign2['assignments.deliver']).status).toBe('applied');

  const speechActionId = JSON.stringify([leaderRound.round.attemptId, 'action', 'act/say-1', null]);
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-fix', method: 'conversation.send', target: realWorld,
    params: { ...realScope, messageId: 'msg-fix', conversationId: 'owner/' + leader.roleId, recipients: [leader],
      mentions: [leader], body: '纠正：统一改用 Stage-3G 新字段。', causeKind: 'correction', causeId: speechActionId, workspace } },
  realOwner, send2).status).toBe('received');

  writer.commit({ protocolMajor: 1, commandId: 'seed-rules', method: 'test.rules', target: realWorld, params: {} }, realOwner, tx => {
    tx.apply({ rows: [{ ref: { domain: 'approvals.rules', id: 'world' }, expectedVersion: 0,
      next: { version: 1, value: { version: 1, rules: [{ ruleId: 'r-merge', operation: 'git.merge', repository: 'rawdesk', targetBranch: 'main' }] } } }] });
    return { status: 'applied', commandId: 'seed-rules', commitSequence: tx.commitSequence, result: {} };
  });
  const pendingAction = {
    binding: {
      actionId: 'act-pending', ...realScope, operation: 'git.merge' as const,
      target: { kind: 'pullRequestMerge' as const, pullRequest: { repository: 'rawdesk', number: 16 }, targetBranch: 'main',
        headSha: 'a'.repeat(40), strategy: 'squash' as const },
      execution: host,
      originalAction: { sourceId: speechActionId, commandId: 'cmd-tool-1', causeId: assignmentId, originalRef: 'act/say-1',
        ...realScope, round: leaderRound.round, holder: host, settingsVersion: leaderRound.settingsVersion },
      mailbox: { role: leader, conversationId: 'owner/' + leader.roleId, messageId: 'approval.mail/act-pending' },
      parameterDigest: 'd'.repeat(64),
      request: { kind: 'session' as const, requestId: 'req-pend', connectionId: 'c1' },
      expiresAtMs: Date.now() + 300_000,
    },
    parameters: {}, coverage: [],
  };
  const reqApproval = requestApprovalHandler((_tx: unknown, id: string) => id === 'act-pending' ? pendingAction : undefined, now);
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-open-approval', method: 'approvals.request', target: realWorld,
    params: { actionId: 'act-pending', operation: 'git.merge', parameters: {}, target: pendingAction.binding.target } },
  realOwner, reqApproval).status).toBe('applied');
  closeRound(leaderRound, 'Leader 已完成汇报。');

  const outDirectChat = 'direct/' + JSON.stringify([outsider.roleId, raw.roleId].sort());
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-ping-out', method: 'conversation.send', target: realWorld,
    params: { ...realScope, messageId: 'msg-ping-out', conversationId: outDirectChat, recipients: [outsider], mentions: [outsider],
      body: '外围观察员就绪通知。', workspace } }, rawCaller, send2).status).toBe('received');
  const rawRound = openActiveRound(raw, ['msg-group-reply', 'msg-deliver']);
  rawCaller = issueRoleCaller(raw, rawRound.round.sessionId);
  const outRound = openActiveRound(outsider, ['msg-ping-out']);
  outsiderCaller = issueRoleCaller(outsider, outRound.round.sessionId);

  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-wait-1', method: 'wakeups.wait', target: raw,
    params: { waitId: 'wait-work', scope: realScope, condition: { kind: 'quorum', sources: [leader.roleId], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'group/work' } },
  rawCaller, waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });

  expect(execute(writer, { protocolMajor: 1, commandId: 'open-blind', method: 'conversation.open', target: realWorld,
    params: { conversationId: 'blind/review', kind: 'blind', collector: roleAuthor(raw),
      members: [raw, leader, outsider].map(asRoleMember) } }, realOwner, groupOps2['conversation.open']).status).toBe('applied');
  expect(execute(writer, { protocolMajor: 1, commandId: 'post-blind-1', method: 'conversation.send', target: realWorld,
    params: { kind: 'blindReply', conversationId: 'blind/review', replyId: 'br-1', body: '待揭示裁判初评。' } },
  rawCaller, groupOps2['conversation.send']).status).toBe('received');
  expect(execute(writer, { protocolMajor: 1, commandId: 'post-blind-2', method: 'conversation.send', target: realWorld,
    params: { kind: 'blindReply', conversationId: 'blind/review', replyId: 'br-2', body: '未揭示个人保密评审。' } },
  leaderCaller, groupOps2['conversation.send']).status).toBe('received');
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-wait-blind-out', method: 'wakeups.wait', target: outsider,
    params: { waitId: 'wait-blind-out', scope: realScope, condition: { kind: 'quorum', sources: [raw.roleId], count: 1, dedupeKey: 'authorId' },
      conversationId: 'blind/review' } },
  outsiderCaller, waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'pending' } });

  const reconcileAll = () => {
    const ev = { mail: mailEvidence(db!, realWorld.worldId), event: () => [], round: () => [], owner: () => [], approval: () => [] };
    const pending = consume.readPendingChanges(db!).map((c: unknown) => consume.resolvePendingChange(db!, c, ev));
    if (pending.length) {
      writer.commit({ protocolMajor: 1, commandId: 'reconcile-' + randomUUID(), method: 'memory.reconcilePending', target: realWorld, params: {} }, realOwner, tx => {
        consume.applyPendingCollection(db!, realWorld, tx, pending);
        return { status: 'applied', commandId: 'reconcile', commitSequence: tx.commitSequence, result: {} };
      });
    }
  };
  reconcileAll();

  expect(execute(writer, { protocolMajor: 1, commandId: 'reveal-br-1', method: 'conversation.send', target: realWorld,
    params: { kind: 'reveal', conversationId: 'blind/review', replyId: 'br-1', memberVersion: 1,
      messageId: 'msg-reveal-1', recipients: [leader] } },
  rawCaller, groupOps2['conversation.send']).status).toBe('applied');
  const latestBlindConvTs = clockMs;

  // Consume Leader's remaining deliveries through a real round ingest rather than manual row edits.
  const leaderRound2 = openActiveRound(leader, ['msg-fix', 'msg-reveal-1']);
  closeRound(leaderRound2, 'Leader 已确认更正与揭示信。');
  reconcileAll();

  const letters = letterCompletion(db, realWorld);
  expect(db.prepare("SELECT 1 FROM current_rows WHERE domain='conversations.message' AND id='ask-msg'").get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM memory_message_map WHERE message_id='ask-msg'").get()).toBeUndefined();
  const completed: { messageId: string }[] = [];
  while (letters.queued()) completed.push(...letters.complete(writer, realOwner).completed);
  expect(completed.map(c => c.messageId).sort()).toEqual([
    'approval.mail/act-pending', 'msg-deliver', 'msg-direct', 'msg-fix',
    'msg-group-reply', 'msg-group-root', 'msg-offer', 'msg-ping-out', 'msg-reveal-1',
  ]);
  const count = (sql: string) => Number((db!.prepare(sql).get() as { n: number }).n);
  expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
  expect(count('SELECT count(*) n FROM memory_message_completions')).toBe(9);

  db.close();
  db = openRuntimeDatabase({ path: dbPath, world: realWorld });
  db.exec('PRAGMA fullfsync=OFF');
  writer = worldTransactions(db, realWorld);
  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  const readers = createFinalReaders(new URL('../../../engine/target/src/main.js', import.meta.url));
  const finalReader = readers.finalReader({
    instance: host, endpoint: { instanceRoot: dir, instanceId: host.instanceId }, buildId: 'test',
    launch: 'engine', previous: [], build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
  }, realWorld.worldId);

  const readAs = (caller: unknown, trustedOwner: boolean, method: string, target: RoleAddress | typeof realWorld,
    params: Record<string, unknown> = {}, after?: number) => {
    readDb.exec('BEGIN');
    try {
      const readTx = {
        world: realWorld,
        readRow(ref: { domain: string; id: string }) {
          const found = readDb.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
          return found ? { version: Number(found.version), value: JSON.parse(String(found.value_json)) } : undefined;
        },
      };
      return readWorldView(readDb, readTx, {
        caller, trustedOwner, ...(after !== undefined && { after }),
        request: { protocolMajor: 1, commandId: 'q-' + randomUUID(), method, target, params },
      });
    } finally { readDb.exec('ROLLBACK'); }
  };

  return {
    dir, db, readDb, readers, finalReader, writer, now, readAs, realOwner, realWorld, realScope, host,
    raw, leader, outsider, rawCaller, leaderCaller, outsiderCaller, directChat, directCmd, sentDirect,
    rootRecId, assignmentId, offerBody, speechActionId, workBody, latestBlindConvTs, seqBeforeRevise,
    waits, send2, count,
    async close() {
      await readers.closeFinalReaders();
      if (readDb.isOpen) readDb.close();
      if (db?.isOpen) db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let fixture: Awaited<ReturnType<typeof createDeletedWorld>>;
beforeAll(async () => { fixture = await createDeletedWorld(); });
afterAll(async () => { await fixture?.close(); });

it('enforces group chat and blind review visibility across collector, revealed participant and outsider after deletion', () => {
  const { readDb, readAs, realOwner, realWorld, raw, leader, outsider, rawCaller, leaderCaller, outsiderCaller, directChat, workBody, latestBlindConvTs } = fixture;
  const foreignViewer = { author: { ...realWorld, worldId: 'other-world', kind: 'role' as const, subjectId: 'stranger' }, trustedOwner: false };
  expect(readGroupMailbox(readDb, foreignViewer, { role: leader, conversationId: directChat }).entries).toEqual([]);
  expect(() => readAs(realOwner, false, 'conversation.list', realWorld, {})).toThrowError(
    expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));

  const { record_id: recId } = readDb.prepare('SELECT record_id FROM memory_message_map WHERE message_id=?').get('msg-direct') as { record_id: string };
  expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, recId)?.body).toBe(workBody);
  expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'role', subjectId: outsider.roleId }, trustedOwner: false }, recId)?.body).toBe(workBody);
  expect(readMailOriginal(readDb, foreignViewer, recId)).toBeUndefined();

  const rawBlind = readAs(rawCaller, false, 'conversation.read', raw, { conversationId: 'blind/review' }) as ConversationSnapshot;
  expect(rawBlind.entries.filter(e => e.kind === 'blindReply').map(e => (e as { value: { replyId: string } }).value.replyId).sort()).toEqual(['br-1', 'br-2']);
  const leaderBlind = readAs(leaderCaller, false, 'conversation.read', leader, { conversationId: 'blind/review' }) as ConversationSnapshot;
  expect(leaderBlind.entries.filter(e => e.kind === 'blindReply').map(e => (e as { value: { replyId: string } }).value.replyId)).toEqual(['br-2']);
  expect(leaderBlind.entries.some(e => e.kind === 'message' && e.value.messageId === 'msg-reveal-1' && e.value.body === '待揭示裁判初评。')).toBe(true);
  const outsiderBlind = readAs(outsiderCaller, false, 'conversation.read', outsider, { conversationId: 'blind/review' }) as ConversationSnapshot;
  expect(outsiderBlind.entries.filter(e => e.kind === 'blindReply')).toEqual([]);
  expect(outsiderBlind.entries.some(e => e.kind === 'message' && e.value.messageId === 'msg-reveal-1')).toBe(false);

  const rawGroups = (readAs(rawCaller, false, 'conversation.list', realWorld, {}) as ConversationList).items;
  const outsiderGroups = (readAs(outsiderCaller, false, 'conversation.list', realWorld, {}) as ConversationList).items;
  expect(rawGroups.map(c => c.conversationId)).toEqual(['blind/review', 'group/work']);
  expect(rawGroups.find(c => c.conversationId === 'blind/review')?.lastMessageAtMs).toBe(latestBlindConvTs);
  expect(outsiderGroups.find(c => c.conversationId === 'blind/review')?.lastMessageAtMs).toBeNull();
  expect(typeof outsiderGroups.find(c => c.conversationId === 'group/work')?.lastMessageAtMs).toBe('number');
  expect((readAs(realOwner, true, 'conversation.members', realWorld, { conversationId: 'blind/review' }) as MembershipSnapshot).members).toHaveLength(3);
});

it('serves reply, dispatchDelivery, corrections and revealed blind edges from memory.graph and assignments.read', async () => {
  const { readDb, finalReader, realWorld, host, rawCaller, leaderCaller, outsiderCaller, rootRecId, assignmentId, offerBody, speechActionId } = fixture;
  const foreignCaller = { source: host, principal: 'role' as const, subjectId: 'stranger', sourceGeneration: 1 };
  const seqBefore = Number((readDb.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence);

  const aView = await finalReader.request({
    kind: 'assignment', caller: rawCaller, trustedOwner: false,
    request: { protocolMajor: 1, commandId: 'ar', method: 'assignments.read', target: realWorld, params: { assignmentId } },
  }) as AssignmentView;
  expect(aView.assignment.assignmentId).toBe(assignmentId);
  expect((aView.deliveries as { delivery: Delivery }[]).map(d => d.delivery.mail.messageId)).toEqual(['msg-deliver']);
  expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, aView.recordId!)?.body).toBe(offerBody);
  await expect(finalReader.request({
    kind: 'assignment', caller: { ...foreignCaller, principal: 'owner' }, trustedOwner: false,
    request: { protocolMajor: 1, commandId: 'ar-foreign', method: 'assignments.read', target: { ...host, worldId: 'other-world' }, params: { assignmentId } },
  })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

  const grpGraph = await finalReader.request({
    kind: 'graph', caller: leaderCaller, trustedOwner: false,
    request: { protocolMajor: 1, commandId: 'g-reply', method: 'memory.graph', target: realWorld,
      params: { recordId: rootRecId, direction: 'incoming', relations: ['reply'] } },
  }) as GraphResult;
  expect(grpGraph.items.map(i => i.body)).toEqual(['群讨论议题一', '回复议题一并确认细节']);
  expect(grpGraph.edges.map(e => e.kind)).toEqual(['reply']);

  const delGraph = await finalReader.request({
    kind: 'graph', caller: rawCaller, trustedOwner: false,
    request: { protocolMajor: 1, commandId: 'g-del', method: 'memory.graph', target: realWorld,
      params: { recordId: aView.recordId!, direction: 'incoming', relations: ['dispatchDelivery'] } },
  }) as GraphResult;
  expect(delGraph.items.map(i => i.body)).toEqual([offerBody, '核对单初稿已交']);

  const corrRecId = originalId({ holder: host, sourceId: 'msg-fix' });
  const corrGraph = await finalReader.request({
    kind: 'graph', caller: leaderCaller, trustedOwner: false,
    request: { protocolMajor: 1, commandId: 'g-corr', method: 'memory.graph', target: realWorld,
      params: { recordId: corrRecId, direction: 'outgoing', relations: ['corrects'] } },
  }) as GraphResult;
  expect(corrGraph.items.map(i => i.sourceId)).toEqual(['msg-fix', speechActionId]);
  expect(corrGraph.edges.map(e => e.kind)).toEqual(['corrects']);

  const foreignGraph = await finalReader.request({
    kind: 'graph', caller: foreignCaller, trustedOwner: false,
    request: { protocolMajor: 1, commandId: 'g-foreign', method: 'memory.graph', target: realWorld,
      params: { recordId: rootRecId, direction: 'both' } },
  }) as GraphResult;
  expect(foreignGraph.items).toEqual([]);

  const revealRecId = originalId({ holder: host, sourceId: 'msg-reveal-1' });
  const revealGraph = (caller: typeof rawCaller, commandId: string) => finalReader.request({
    kind: 'graph', caller, trustedOwner: false,
    request: { protocolMajor: 1, commandId, method: 'memory.graph', target: realWorld, params: { recordId: revealRecId, direction: 'both' } },
  }) as Promise<GraphResult>;
  const [revealLeader, revealRaw, revealOutsider] = await Promise.all([
    revealGraph(leaderCaller, 'g-reveal-leader'), revealGraph(rawCaller, 'g-reveal-raw'), revealGraph(outsiderCaller, 'g-reveal-outsider'),
  ]);
  expect(revealLeader.items.map(i => i.body)).toEqual(['待揭示裁判初评。']);
  expect(revealRaw.items.map(i => i.body)).toEqual(['待揭示裁判初评。']);
  expect(revealOutsider.items).toEqual([]);
  expect([revealLeader, revealRaw, revealOutsider].flatMap(g => g.items.map(i => i.body))).not.toContain('未揭示个人保密评审。');
  expect(Number((readDb.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence)).toBe(seqBefore);
});

it('preserves pending approval cards, owner inbox items, revisions and system message deltas after deletion', async () => {
  const { finalReader, readDb, readAs, realOwner, realWorld, host, raw, leader, outsiderCaller, seqBeforeRevise } = fixture;
  const approvalCard = await finalReader.request({
    kind: 'approval', caller: realOwner, trustedOwner: true, stored: true,
    request: { protocolMajor: 1, commandId: 'app-read', method: 'approvals.read', target: realWorld, params: { actionId: 'act-pending' } },
  }) as { card: { approval: { state: string; actionId: string } } };
  expect(approvalCard.card.approval).toMatchObject({ state: 'pending', actionId: 'act-pending' });
  await expect(finalReader.request({
    kind: 'approval', caller: outsiderCaller, trustedOwner: false, stored: true,
    request: { protocolMajor: 1, commandId: 'app-colleague', method: 'approvals.read', target: realWorld, params: { actionId: 'act-pending' } },
  })).resolves.toMatchObject({ card: { approval: { state: 'pending', actionId: 'act-pending' } } });

  const orgNotice = (readAs(realOwner, true, 'system.messages', realWorld, {}) as SystemMessagePage).messages.find(m => m.kind === 'organization.changed')!;
  expect((readAs(outsiderCaller, false, 'inbox.list', realWorld, {}) as InboxSnapshot).items.map(i => i.itemId)).toEqual(['q-leader', 'approval.item/act-pending']);
  expect(() => readAs(outsiderCaller, false, 'inbox.read', realWorld, { itemId: orgNotice.itemId })).toThrowError(
    expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
  expect(() => readAs(realOwner, false, 'inbox.read', realWorld, { itemId: orgNotice.itemId })).toThrowError(
    expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));

  expect(readAs(realOwner, true, 'revisions.read', realWorld, { subject: { kind: 'role', id: raw.roleId }, version: 2 })).toMatchObject({
    state: { settings: { prompt: 'Updated RAW prompt' } },
  });
  expect((readAs(realOwner, true, 'inbox.list', realWorld, {}) as InboxSnapshot).items.map(i => i.itemId)).toEqual(['q-leader', 'approval.item/act-pending']);
  const question = { itemId: 'q-leader', sourceId: 'ask-msg', body: '需要老板确认窗口？', questionState: 'pending' };
  expect(readAs(realOwner, true, 'inbox.read', realWorld, { itemId: 'q-leader' })).toMatchObject(question);
  const chat = readAs(realOwner, true, 'conversation.read', leader, { conversationId: 'owner/' + leader.roleId }) as ConversationSnapshot;
  expect(chat.entries.filter(entry => entry.kind === 'ownerItem' && entry.key.itemId === question.itemId))
    .toMatchObject([{ value: question }]);
  expect(chat.entries.some(entry => entry.kind === 'message' && entry.value.messageId === question.sourceId)).toBe(false);
  expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true },
    originalId({ holder: host, sourceId: question.sourceId }))).toMatchObject({ body: question.body, role: leader });
  const sysAll = readAs(realOwner, true, 'system.messages', realWorld, {}) as SystemMessagePage;
  expect(sysAll.messages.some(m => m.kind === 'organization.changed')).toBe(true);
  expect((readAs(realOwner, true, 'system.subscribe', realWorld, {}, 0) as SystemMessagePage).messages.length).toBeGreaterThan(0);
  const sysSubDelta = readAs(realOwner, true, 'system.subscribe', realWorld, {}, seqBeforeRevise) as SystemMessagePage;
  expect(sysSubDelta.messages.some(m => m.kind === 'organization.changed')).toBe(true);
});

it('preserves satisfied and pending wakeups and idempotent send receipts after letter deletion', () => {
  const { db, readDb, writer, now, realOwner, realWorld, realScope, raw, rawCaller, waits, directCmd, sentDirect, send2, count } = fixture;
  const wakeSnap = snapshotReader(readDb)({ domains: [...wakeReadDomains] });
  expect(wakeStatus(wakeSnap, realWorld, raw, { waitId: 'wait-work' })).toMatchObject({
    waits: [{ waitId: 'wait-work', status: 'satisfied' }],
  });
  expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-wait-post', method: 'wakeups.wait', target: raw,
    params: { waitId: 'wait-work-after', scope: realScope, condition: { kind: 'quorum', sources: [fixture.leader.roleId], count: 1, dedupeKey: 'sourceId' },
      conversationId: 'group/work' } },
  rawCaller, waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });

  const recheckOut = writer.commit({ protocolMajor: 1, commandId: 'recheck-out', method: 'test.recheck', target: realWorld, params: {} }, realOwner, tx => ({
    status: 'applied', commandId: 'recheck-out', commitSequence: tx.commitSequence,
    result: recheckWait(tx, {
      now,
      canReadMailSource: (viewer: Parameters<typeof canReadMailSource>[1], source: Parameters<typeof canReadMailSource>[2]) => canReadMailSource(db!, viewer, source),
      *readRows(domain: string) {
        for (const row of db!.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=? ORDER BY commit_sequence, id').iterate(domain)) {
          yield { value: JSON.parse(String((row as { value_json: string }).value_json)), commitSequence: Number((row as { commit_sequence: number }).commit_sequence) };
        }
      },
    }, 'wait-blind-out', 'recheck-out'),
  }));
  expect(recheckOut).toMatchObject({ status: 'applied', result: { status: 'pending' } });

  expect(execute(writer, directCmd, rawCaller, send2)).toEqual(sentDirect);
  expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
});
