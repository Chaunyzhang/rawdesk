import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { ConversationList, MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import { platformLayout, type ConversationSnapshot, type ExecutionScope, type Receipt, type RoleAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { GraphResult } from '@rawdesk/contracts/original';
import type { InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import type { AssignmentView, Delivery, SessionToken } from '@rawdesk/contracts/work';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readGroupDeliveryStatus, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { canReadMailSource, readBlindReply, readMailOriginal } from '@rawdesk/sqlite-store/source-visibility';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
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
  { BUILTIN_RAW_ROLE_ID },
  { worldAddressFor },
  { mailHandlers },
  { letterCompletion },
  { createFinalReaders },
  { readWorldView, readWorldActivity },
  { readRoundActivity },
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
  'packages/domains/organization/src/world-preset.ts',
  'packages/domains/organization/src/preset.ts',
  'apps/engine/src/server.ts',
  'apps/engine/src/runtime/final-collection.ts',
  'apps/engine/src/runtime/final-reader.ts',
  'apps/engine/src/runtime/world-views.ts',
  'apps/engine/src/execution/round-activity.ts',
  'apps/engine/src/execution/dispatch.ts',
  'apps/engine/src/execution/intervene.ts',
  'apps/engine/src/execution/role-input.ts',
  'apps/engine/src/execution/wake.ts',
  'apps/engine/src/execution/triggers.ts',
  'apps/engine/src/memory/consume-final.ts',
  'apps/engine/src/memory/mail-evidence.ts',
].map(load));

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const preset = { id: 'zero-node-proof', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [],
  nodes: [], roles: [], relations: [] };

it('verifies all read paths with real visibility guards, read-only DB and finalReader after real G15 deletion and reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g16-per-reader-'));
  const host = { deviceId: 'dev-g16', instanceId: 'inst-g16' };
  const workspace = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
  const realOwner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const createCmd = { protocolMajor: 1 as const, commandId: 'create-world', method: 'organization.create' as const, target: host,
    params: { presetId: preset.id, workspace } };
  const realWorld = worldAddressFor(createCmd, realOwner);
  const dbPath = platformLayout().worldDatabase(dir, realWorld.worldId);
  mkdirSync(dirname(dbPath), { recursive: true });
  const realScope: ExecutionScope = { scope: 'world', worldId: realWorld.worldId };

  let db: DatabaseSync | undefined = openWorldDatabase({ path: dbPath, world: realWorld, testSkipFullfsync: true });
  let readDb: DatabaseSync | undefined;
  let readers: ReturnType<typeof createFinalReaders> | undefined;
  try {
    let clockMs = 10_000;
    const now = () => ++clockMs;
    let writer = worldTransactions(db, realWorld);
    const org2 = organizationHandlers(preset);
    const mail2 = mailHandlers(presets, realWorld, dir);
    const send2 = interventionMailHandler(mail2('conversation.send'));
    // Wire REAL visibility checks — zero `() => true` bypasses!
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

    // Issue REAL persisted SessionTokens so finalReader authenticates role callers genuinely.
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

    // 1. Update RAW settings -> resolved system notification & restorable revision.
    const seqBeforeRevise = Number((db.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence);
    const revise = execute(writer, { protocolMajor: 1, commandId: 'revise-raw', method: 'organization.reviseSettings', target: realWorld,
      expectedVersion: 1, params: { subject: { kind: 'role', id: raw.roleId }, settings: { prompt: 'Updated RAW prompt' } } }, realOwner, org2['organization.reviseSettings']);
    expect(revise.status).toBe('applied');

    // 2. Same-world ordinary work messages (readable by same-world colleagues per Atom-54/58; invisible cross-world) + group reply chain!
    const directChat = 'direct/' + JSON.stringify([leader.roleId, raw.roleId].sort());
    const workBody = '同世界工作对话正文：同世界成员可按 Atom-54/58 查，跨世界 strangers 拒访。';
    const sentDirect = execute(writer, { protocolMajor: 1, commandId: 'cmd-direct', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'msg-direct', conversationId: directChat, recipients: [leader], mentions: [leader], body: workBody, workspace } },
    rawCaller, send2);
    expect(sentDirect.status).toBe('received');

    // Open public group chat and send msg-group-root + replyTo msg-group-reply!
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

    // 3. RAW dispatches an assignment & Leader asks owner a question q-leader.
    const offerBody = '任务交付：生成发布核对单。';
    const dispatchRes = execute(writer, { protocolMajor: 1, commandId: 'cmd-dispatch', method: 'assignments.dispatch', target: raw,
      params: { offeredTo: leader, messageId: 'msg-offer', body: offerBody, workspace } }, rawCaller, assign2['assignments.dispatch']) as Receipt & { result: AssignmentView };
    expect(dispatchRes.status).toBe('applied');
    const assignmentId = dispatchRes.result.assignment.assignmentId;
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-ask', method: 'inbox.ask', target: leader,
      params: { itemId: 'q-leader', messageId: 'ask-msg', conversationId: 'owner/' + leader.roleId, body: '需要老板确认窗口？',
        recipient: { ...realWorld, kind: 'owner', subjectId: 'owner' } } }, leaderCaller, inbox2['inbox.ask']).status).toBe('applied');

    // 4. Open Leader round: establish occupancy session, consume mails, speak an action (for correction target)!
    const leaderRound = openActiveRound(leader, ['msg-direct', 'msg-group-root', 'msg-offer'], '准备使用旧版字段。');
    leaderCaller = issueRoleCaller(leader, leaderRound.round.sessionId);
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-claim', method: 'assignments.claim', target: leader,
      expectedVersion: 1, params: { assignmentId } }, leaderCaller, assign2['assignments.claim']).status).toBe('applied');
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-deliver', method: 'assignments.deliver', target: leader,
      params: { assignmentId, messageId: 'msg-deliver', body: '核对单初稿已交', artifacts: [] } }, leaderCaller, assign2['assignments.deliver']).status).toBe('applied');

    // Record owner correction targeting Leader's speech + register a REAL pending approval (approvals.request) while round is active!
    const speechActionId = JSON.stringify([leaderRound.round.attemptId, 'action', 'act/say-1', null]);
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-fix', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'msg-fix', conversationId: 'owner/' + leader.roleId, recipients: [leader],
        mentions: [leader], body: '纠正：统一改用 Stage-3G 新字段。', causeKind: 'correction', causeId: speechActionId, workspace } },
    realOwner, send2).status).toBe('received');

    // Pending approval created via real requestApprovalHandler (with rule & notification mail later deleted!).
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
    writer.commit({ protocolMajor: 1, commandId: 'settle-leader', method: 'execution.test', target: realWorld, params: {} }, realOwner, tx => {
      tx.apply(settleRound(tx, budget, leaderRound.consumptionId as never, {
        header: leaderRound.header as never, kind: 'driver.terminal', target: leaderRound.target as never,
        state: 'completed', finalText: 'Leader 已完成汇报。', sourceRef: 'finish/' + leaderRound.round.attemptId,
      }));
      return { status: 'applied', commandId: 'settle-leader', commitSequence: tx.commitSequence, result: {} };
    });

    // Open active rounds for raw (consuming msg-group-reply) and outsider (consuming msg-ping-out) so wakeups.wait has live sessions!
    const outDirectChat = 'direct/' + JSON.stringify([outsider.roleId, raw.roleId].sort());
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-ping-out', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'msg-ping-out', conversationId: outDirectChat, recipients: [outsider], mentions: [outsider],
        body: '外围观察员就绪通知。', workspace } }, rawCaller, send2).status).toBe('received');
    const rawRound = openActiveRound(raw, ['msg-group-reply']);
    rawCaller = issueRoleCaller(raw, rawRound.round.sessionId);
    const outRound = openActiveRound(outsider, ['msg-ping-out']);
    outsiderCaller = issueRoleCaller(outsider, outRound.round.sessionId);

    // Register a quorum wakeup wait BEFORE deletion (expecting leader reply / owner mail).
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-wait-1', method: 'wakeups.wait', target: raw,
      params: { waitId: 'wait-work', scope: realScope, condition: { kind: 'quorum', sources: [leader.roleId], count: 1, dedupeKey: 'sourceId' },
        conversationId: 'group/work' } },
    rawCaller, waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
    // Also register a second wait conditioned on blind/review: outsider starts 'pending', raw starts 'satisfied'.
    expect(execute(writer, { protocolMajor: 1, commandId: 'open-blind', method: 'conversation.open', target: realWorld,
      params: { conversationId: 'blind/review', kind: 'blind', collector: roleAuthor(raw),
        members: [raw, leader, outsider].map(asRoleMember) } }, realOwner, groupOps2['conversation.open']).status).toBe('applied');
    expect(execute(writer, { protocolMajor: 1, commandId: 'post-blind-1', method: 'conversation.send', target: realWorld,
      params: { kind: 'blindReply', conversationId: 'blind/review', replyId: 'br-1', body: '待揭示裁判初评。' } },
    rawCaller, groupOps2['conversation.send']).status).toBe('received');
    expect(execute(writer, { protocolMajor: 1, commandId: 'post-blind-2', method: 'conversation.send', target: realWorld,
      params: { kind: 'blindReply', conversationId: 'blind/review', replyId: 'br-2', body: '未揭示个人保密评审。' } },
    leaderCaller, groupOps2['conversation.send']).status).toBe('received');

    // Pre-reveal: outsider's quorum wait on raw's blind reply stays pending (it cannot see unrevealed blind replies).
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-wait-blind-out', method: 'wakeups.wait', target: outsider,
      params: { waitId: 'wait-blind-out', scope: realScope, condition: { kind: 'quorum', sources: [raw.roleId], count: 1, dedupeKey: 'authorId' },
        conversationId: 'blind/review' } },
    outsiderCaller, waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'pending' } });

    // Reconcile pending memory sources BEFORE reveal (reveal requires committed blind reply!).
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

    // Now reveal br-1 ONLY to leader (not outsider!); reconcile reveal mail + mark remaining delivered messages consumed!
    expect(execute(writer, { protocolMajor: 1, commandId: 'reveal-br-1', method: 'conversation.send', target: realWorld,
      params: { kind: 'reveal', conversationId: 'blind/review', replyId: 'br-1', memberVersion: 1,
        messageId: 'msg-reveal-1', recipients: [leader] } },
    rawCaller, groupOps2['conversation.send']).status).toBe('applied');
    const latestBlindConvTs = clockMs;

    // Mark all remaining unconsumed deliveries consumed so letterCompletion deletes EVERY mail!
    writer.commit({ protocolMajor: 1, commandId: 'consume-rest', method: 'test.consumeRest', target: realWorld, params: {} }, realOwner, tx => {
      const pendingRows = db!.prepare(`SELECT id, version, value_json FROM current_rows
        WHERE domain='conversations.delivery' AND value_json ->> '$.status' != 'consumed'`).all() as
        { id: string; version: number; value_json: string }[];
      for (const row of pendingRows) {
        const val = JSON.parse(row.value_json) as Record<string, unknown>;
        const rd = tx.readRow({ domain: 'conversations.roundDelivery', id: row.id });
        tx.apply({ rows: [
          { ref: { domain: 'conversations.delivery', id: row.id }, expectedVersion: row.version, next: { version: row.version + 1, value: { ...val, status: 'consumed' } } },
          ...(rd ? [{ ref: { domain: 'conversations.roundDelivery', id: row.id }, expectedVersion: rd.version, next: { version: rd.version + 1, value: { ...rd.value, state: 'consumed' } } }] : []),
        ] });
      }
      return { status: 'applied', commandId: 'consume-rest', commitSequence: tx.commitSequence, result: {} };
    });
    reconcileAll();

    const letters = letterCompletion(db, realWorld);
    const completed: { messageId: string; position: { commitSequence: number; ordinal: number } }[] = [];
    while (letters.queued()) completed.push(...letters.complete(writer, realOwner).completed);
    expect(completed.map(c => c.messageId).sort()).toEqual([
      'approval.mail/act-pending', 'ask-msg', 'msg-deliver', 'msg-direct', 'msg-fix',
      'msg-group-reply', 'msg-group-root', 'msg-offer', 'msg-ping-out', 'msg-reveal-1',
    ]);

    // Assert zero residual transport rows in SQLite.
    const count = (sql: string) => Number((db!.prepare(sql).get() as { n: number }).n);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery'")).toBe(0);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.roundDelivery'")).toBe(0);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='execution.mailInput'")).toBe(0);
    expect(count('SELECT count(*) n FROM memory_message_completions')).toBe(10);

    // Close & reopen DB, open dedicated READ-ONLY SQLite connection & real finalReader!
    db.close();
    db = openRuntimeDatabase({ path: dbPath, world: realWorld });
    db.exec('PRAGMA fullfsync=OFF');
    writer = worldTransactions(db, realWorld);
    readDb = new DatabaseSync(dbPath, { readOnly: true });
    readers = createFinalReaders(new URL('../../../../../apps/engine/target/src/main.js', import.meta.url));
    const finalReader = readers.finalReader({
      instance: host, endpoint: { instanceRoot: dir, instanceId: host.instanceId }, buildId: 'test',
      launch: 'engine', presets, previous: [], build: { buildId: 'test', artifactDigest: '1'.repeat(64) },
    }, realWorld.worldId);

    // Pure read-only query helper (NO write transaction / NO test.read commit!).
    const seqBeforeReads = Number((readDb.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence);
    const readAs = (caller: unknown, trustedOwner: boolean, method: string, target: RoleAddress | typeof realWorld,
      params: Record<string, unknown> = {}, after?: number) => {
      readDb!.exec('BEGIN');
      try {
        const readTx = {
          world: realWorld,
          readRow(ref: { domain: string; id: string }) {
            const found = readDb!.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
            return found ? { version: Number(found.version), value: JSON.parse(String(found.value_json)) } : undefined;
          },
        };
        return readWorldView(readDb!, readTx, {
          caller, trustedOwner, ...(after !== undefined && { after }),
          request: { protocolMajor: 1, commandId: 'q-' + randomUUID(), method, target, params },
        });
      } finally { readDb!.exec('ROLLBACK'); }
    };

    // (a) conversation.read & subscribe & deliveryStatus for Owner, Sender (raw), Recipient (leader)
    for (const [label, caller, trustedFlag, viewTarget] of [
      ['owner', realOwner, true, leader],
      ['sender', rawCaller, false, raw],
      ['recipient', leaderCaller, false, leader],
    ] as const) {
      const page = readAs(caller, trustedFlag, 'conversation.read', viewTarget, { conversationId: directChat }) as ConversationSnapshot;
      const entry = page.entries.find(e => e.kind === 'message' && e.value.messageId === 'msg-direct') as {
        kind: 'message'; mailState?: string; deliveries?: unknown[]; publishedPosition?: unknown; value: { messageId: string; body: string };
      } | undefined;
      expect(entry, label).toMatchObject({ kind: 'message', mailState: 'processed', value: { messageId: 'msg-direct', body: workBody } });
      expect(entry?.deliveries ?? [], label).toEqual([]);
      expect(entry?.publishedPosition).toBeDefined();

      const sub = readAs(caller, trustedFlag, 'conversation.subscribe', viewTarget, {
        conversationId: directChat, after: { commitSequence: 0, atCommitEnd: true },
      }) as { entries: { kind: string; value?: { messageId?: string } }[] };
      expect(sub.entries.some(e => e.kind === 'message' && e.value?.messageId === 'msg-direct'), label).toBe(true);

      const status = readAs(caller, trustedFlag, 'conversation.deliveryStatus', leader, { commandId: 'cmd-direct' }) as DeliveryStatus;
      expect(status.messages, label).toEqual([]);
      expect(status.processed, label).toMatchObject([{ messageId: 'msg-direct', conversationId: directChat }]);
      expect('roles' in status.processed[0]!).toBe(false);

      const fixStatus = readAs(caller, trustedFlag, 'conversation.deliveryStatus', leader, { commandId: 'cmd-fix' }) as DeliveryStatus;
      expect(fixStatus.corrections, label).toHaveLength(1);
      expect(fixStatus.corrections[0]!.originalAction.sourceId).toBe(speechActionId);
    }

    // (b) Cross-world viewer MUST have zero visibility & ACCESS_DENIED error codes; untrusted owner & notice inbox.read fail with ACCESS_DENIED.
    const foreignViewer = { author: { ...realWorld, worldId: 'other-world', kind: 'role' as const, subjectId: 'stranger' }, trustedOwner: false };
    const foreignCaller = { source: host, principal: 'role' as const, subjectId: 'stranger', sourceGeneration: 1 };
    expect(readGroupMailbox(readDb, foreignViewer, { role: leader, conversationId: directChat }).entries).toEqual([]);
    expect(readGroupDeliveryStatus(readDb, foreignViewer, leader, { commandId: 'cmd-direct' }).processed).toEqual([]);
    expect(() => readAs(realOwner, false, 'conversation.list', realWorld, {})).toThrowError(
      expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    const orgNotice = (readAs(realOwner, true, 'system.messages', realWorld, {}) as SystemMessagePage).messages.find(m => m.kind === 'organization.changed')!;
    expect(() => readAs(realOwner, true, 'inbox.read', realWorld, { itemId: orgNotice.itemId })).toThrowError(
      expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    const { record_id: recId } = readDb.prepare('SELECT record_id FROM memory_message_map WHERE message_id=?').get('msg-direct') as { record_id: string };
    expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, recId)?.body).toBe(workBody);
    expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'role', subjectId: outsider.roleId }, trustedOwner: false }, recId)?.body).toBe(workBody);
    expect(readMailOriginal(readDb, foreignViewer, recId)).toBeUndefined();

    // (c) Blind review & conversation.list lastMessageAtMs: collector(raw) sees consolidated br-1 & br-2;
    // revealed recipient(leader) sees own authored br-2 plus revealed message msg-reveal-1; outsider sees ZERO blind replies and ZERO msg-reveal-1!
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

    // (d) REAL finalReader queries with ZERO () => true guards: assignments.read, memory.graph (reply + corrects + supplements + dispatchDelivery),
    // approvals.read (pending approval after mail clear), conversation.readRounds, activity.query/subscribe!
    const membersView = readAs(realOwner, true, 'conversation.members', realWorld, { conversationId: 'blind/review' }) as MembershipSnapshot;
    expect(membersView.members).toHaveLength(3);
    const roundActivity = readRoundActivity(readDb, { protocolMajor: 1, commandId: 'rr', method: 'conversation.readRounds', target: leader,
      params: { attemptId: leaderRound.round.attemptId } }, realOwner) as { rounds: unknown[] };
    expect(roundActivity.rounds).toHaveLength(1);
    const actSnap = readWorldActivity(readDb, realWorld, {
      request: { protocolMajor: 1, commandId: 'aq', method: 'activity.query', target: realWorld, params: { roleId: leader.roleId } },
      caller: realOwner, trustedOwner: true,
    }, { connectionGeneration: 1 }) as { events: unknown[] };
    expect(actSnap.events.length).toBeGreaterThan(0);
    const actSub = readWorldActivity(readDb, realWorld, {
      request: { protocolMajor: 1, commandId: 'as', method: 'activity.subscribe', target: realWorld,
        params: { roleId: leader.roleId, after: { commitSequence: 0, ordinal: 0 } } },
      caller: realOwner, trustedOwner: true,
    }, { connectionGeneration: 1 }) as { events: unknown[] };
    expect(actSub.events.length).toBeGreaterThan(0);

    // assignments.read through REAL finalReader (no canRead: () => true)!
    const aView = await finalReader.request({
      kind: 'assignment', caller: rawCaller, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'ar', method: 'assignments.read', target: realWorld, params: { assignmentId } },
    }) as AssignmentView;
    expect(aView.assignment.assignmentId).toBe(assignmentId);
    expect(aView.recordId).toBeTruthy();
    expect((aView.deliveries as { delivery: Delivery }[]).map(d => d.delivery.mail.messageId)).toEqual(['msg-deliver']);
    expect(readMailOriginal(readDb, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, aView.recordId!)?.body).toBe(offerBody);
    await expect(finalReader.request({
      kind: 'assignment', caller: { ...foreignCaller, principal: 'owner' }, trustedOwner: false,
      request: { protocolMajor: 1, commandId: 'ar-foreign', method: 'assignments.read', target: { ...host, worldId: 'other-world' }, params: { assignmentId } },
    })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

    // memory.graph through REAL finalReader across reply, dispatchDelivery, corrects, and the blind reveal (below).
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

    // Blind replies are never memory originals, so memory.graph cannot reach unrevealed br-2 at all. The reveal of br-1 is an
    // ordinary letter to leader only: leader and raw see it in memory.graph, the outsider member of blind/review does not.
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

    // approvals.read on pending approval after mail clear (via real finalReader, stored card + ACCESS_DENIED check)!
    const approvalCard = await finalReader.request({
      kind: 'approval', caller: realOwner, trustedOwner: true, stored: true,
      request: { protocolMajor: 1, commandId: 'app-read', method: 'approvals.read', target: realWorld, params: { actionId: 'act-pending' } },
    }) as { card: { approval: { state: string; actionId: string }; action: { binding: { actionId: string } } } };
    expect(approvalCard.card.approval).toMatchObject({ state: 'pending', actionId: 'act-pending' });
    // Same-world colleague succeeds on non-blind world approval per Atom-54/58; role callers get ACCESS_DENIED on owner-only inbox/rule reads.
    await expect(finalReader.request({
      kind: 'approval', caller: outsiderCaller, trustedOwner: false, stored: true,
      request: { protocolMajor: 1, commandId: 'app-colleague', method: 'approvals.read', target: realWorld, params: { actionId: 'act-pending' } },
    })).resolves.toMatchObject({ card: { approval: { state: 'pending', actionId: 'act-pending' } } });
    expect((readAs(outsiderCaller, false, 'inbox.list', realWorld, {}) as InboxSnapshot).items.map(i => i.itemId)).toEqual(['q-leader', 'approval.item/act-pending']);
    expect(() => readAs(outsiderCaller, false, 'inbox.read', realWorld, { itemId: orgNotice.itemId })).toThrowError(
      expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
    expect(() => readAs(realOwner, false, 'inbox.read', realWorld, { itemId: orgNotice.itemId })).toThrowError(
      expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));

    // (e) revisions.read, inbox.list, VALID inbox.read(q-leader), system.messages, AND system.subscribe (initial + delta)!
    expect(readAs(realOwner, true, 'revisions.read', realWorld, { subject: { kind: 'role', id: raw.roleId }, version: 2 })).toMatchObject({
      state: { settings: { prompt: 'Updated RAW prompt' } },
    });
    expect((readAs(realOwner, true, 'inbox.list', realWorld, {}) as InboxSnapshot).items.map(i => i.itemId)).toEqual(['q-leader', 'approval.item/act-pending']);
    expect(readAs(realOwner, true, 'inbox.read', realWorld, { itemId: 'q-leader' })).toMatchObject({
      itemId: 'q-leader', body: '需要老板确认窗口？',
    });
    const sysAll = readAs(realOwner, true, 'system.messages', realWorld, {}) as SystemMessagePage;
    expect(sysAll.messages.some(m => m.kind === 'organization.changed')).toBe(true);
    const sysSubFrom0 = readAs(realOwner, true, 'system.subscribe', realWorld, {}, 0) as SystemMessagePage;
    expect(sysSubFrom0.messages.length).toBeGreaterThan(0);
    const sysSubDelta = readAs(realOwner, true, 'system.subscribe', realWorld, {}, seqBeforeRevise) as SystemMessagePage;
    expect(sysSubDelta.messages.some(m => m.kind === 'organization.changed')).toBe(true);

    // Zero writes occurred during all read queries above!
    expect(Number((readDb.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence)).toBe(seqBeforeReads);

    // (f) wakeups.wait / status & recheckWait after mail deletion & DB reopen!
    const wakeSnap = snapshotReader(readDb)({ domains: [...wakeReadDomains] });
    expect(wakeStatus(wakeSnap, realWorld, raw, { waitId: 'wait-work' })).toMatchObject({
      waits: [{ waitId: 'wait-work', status: 'satisfied' }],
    });
    expect(execute(writer, { protocolMajor: 1, commandId: 'cmd-wait-post', method: 'wakeups.wait', target: raw,
      params: { waitId: 'wait-work-after', scope: realScope, condition: { kind: 'quorum', sources: [leader.roleId], count: 1, dedupeKey: 'sourceId' },
        conversationId: 'group/work' } },
    rawCaller, waits['wakeups.wait'])).toMatchObject({ status: 'applied', result: { status: 'satisfied' } });
    // Even though br-1 was revealed to leader, outsider is still excluded so outsider's quorum wait stays pending!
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

    // (g) Replaying the same conversation.send commandId after deletion returns identical receipt without resurrecting deleted rows.
    const replaySend = execute(writer, { protocolMajor: 1, commandId: 'cmd-direct', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'msg-direct', conversationId: directChat, recipients: [leader], mentions: [leader], body: workBody, workspace } },
    rawCaller, send2);
    expect(replaySend).toEqual(sentDirect);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
  } finally {
    if (readers) await readers.closeFinalReaders();
    if (readDb?.isOpen) readDb.close();
    if (db?.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function asRoleMember(role: RoleAddress) {
  const { roleId, ...rest } = role;
  return { ...rest, kind: 'role' as const, subjectId: roleId };
}
