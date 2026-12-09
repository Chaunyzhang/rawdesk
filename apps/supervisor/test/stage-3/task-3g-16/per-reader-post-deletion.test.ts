import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { ConversationList, MembershipSnapshot } from '@rawdesk/contracts/collaboration';
import type { ConversationSnapshot, ExecutionScope, Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { readGroupDeliveryStatus, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { readMailOriginal } from '@rawdesk/sqlite-store/source-visibility';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [
  { createBudgetPort, settleRound },
  { assignmentHandlers, workViews },
  { execute },
  { groupHandlers },
  { inboxHandlers },
  { organizationHandlers },
  { sessionCaller },
  { BUILTIN_RAW_ROLE_ID },
  { worldAddressFor },
  { mailHandlers },
  { letterCompletion },
  { readWorldView, readWorldActivity },
  { readRoundActivity },
  { takeOpen, consumeOpenPermit, confirmTree },
  { ingestInterventionReport, interventionMailHandler },
  { prepareRoleSession, settingsFor },
  { nextMailSelection, prepareMailWake, put },
  consume,
  { mailEvidence },
  { workRecordId },
] = await Promise.all([
  'packages/command-runtime/src/admit-round.ts',
  'packages/command-runtime/src/assignment-commands.ts',
  'packages/command-runtime/src/execute.ts',
  'packages/command-runtime/src/group-commands.ts',
  'packages/command-runtime/src/inbox-commands.ts',
  'packages/command-runtime/src/organization-commands.ts',
  'packages/command-runtime/src/session-caller.ts',
  'packages/domains/organization/src/world-preset.ts',
  'packages/domains/organization/src/preset.ts',
  'apps/engine/src/server.ts',
  'apps/engine/src/runtime/final-collection.ts',
  'apps/engine/src/runtime/world-views.ts',
  'apps/engine/src/execution/round-activity.ts',
  'apps/engine/src/execution/dispatch.ts',
  'apps/engine/src/execution/intervene.ts',
  'apps/engine/src/execution/role-input.ts',
  'apps/engine/src/execution/wake.ts',
  'apps/engine/src/memory/consume-final.ts',
  'apps/engine/src/memory/mail-evidence.ts',
  'packages/search-views/src/original-links.ts',
].map(load));

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const preset = { id: 'zero-node-proof', version: 1, nodeKinds: [], budgetNodeKinds: [], credentialNodeKinds: [],
  nodes: [], roles: [], relations: [] };

it('verifies all read paths across owner, sender, recipient, non-member and outsider after real G15 deletion and DB reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g16-per-reader-'));
  const dbPath = join(dir, 'world.sqlite');
  const host = { deviceId: 'dev-g16', instanceId: 'inst-g16' };
  const workspace = { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' };
  const realOwner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const createCmd = { protocolMajor: 1 as const, commandId: 'create-world', method: 'organization.create' as const, target: host,
    params: { presetId: preset.id, workspace } };
  const realWorld = worldAddressFor(createCmd, realOwner);
  const expectedWorldId = realWorld.worldId;
  const realScope: ExecutionScope = { scope: 'world', worldId: expectedWorldId };

  let db: DatabaseSync | undefined = openWorldDatabase({ path: dbPath, world: realWorld, testSkipFullfsync: true });
  try {
    let writer = worldTransactions(db, realWorld);
    const org2 = organizationHandlers(preset);
    const mail2 = mailHandlers(presets, realWorld, dir);
    const send2 = interventionMailHandler(mail2('conversation.send'));
    const inbox2 = inboxHandlers({ trustedOwner: (c: { principal: string }) => c.principal === 'owner', canReadSource: () => true });
    const blindReplies = new Map<string, unknown>();
    const groupOps2 = groupHandlers({
      trustedOwner: (c: { principal: string }) => c.principal === 'owner',
      readBlindReply: (_v: unknown, chatId: string, replyId: string) => {
        const page = readWorldView(db!, { world: realWorld, readRow: (ref: { domain: string; id: string }) => {
          const found = db!.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
          return found ? { version: Number(found.version), value: JSON.parse(String(found.value_json)) } : undefined;
        } }, { caller: realOwner, trustedOwner: true, request: { protocolMajor: 1, commandId: 'blind-read', method: 'conversation.read',
          target: raw, params: { conversationId: chatId } } }) as ConversationSnapshot;
        return page.entries.find(e => e.kind === 'blindReply' && e.value.replyId === replyId)?.value ?? blindReplies.get(`${chatId}:${replyId}`);
      },
    });
    const assign2 = assignmentHandlers({
      settingsFor: () => ({ accountRef: 'acc', accountConfigVersion: 'v1', accountWindowIds: [], model: 'model',
        execution: host, driverVersion: 'test', grantVersion: 0, ruleVersion: 0, ...realScope, sessionId: 'unused',
        relationVersion: 1, settingsVersion: '1' }) as never,
      sessions: { revoke: () => ({}) },
      artifacts: { registered: () => undefined },
    });

    const initRes = execute(writer, createCmd, realOwner, org2['organization.create']);
    expect(initRes.status).toBe('applied');
    const raw: RoleAddress = { ...realWorld, roleId: BUILTIN_RAW_ROLE_ID };
    const addRole = (roleId: string, displayName: string) => {
      const add = execute(writer, { protocolMajor: 1, commandId: 'add-' + roleId, method: 'organization.create', target: realWorld,
        expectedVersion: 0, params: { kind: 'role', id: roleId, displayName, executionScope: realScope } }, realOwner, org2['organization.create']);
      expect(add.status).toBe('applied');
      return { ...realWorld, roleId } as RoleAddress;
    };
    const leader = addRole('leader', 'Leader');
    const outsider = addRole('outsider', 'Outsider');
    const foreignRole: RoleAddress = { ...host, worldId: 'other-world', roleId: 'stranger' };

    const roleAs = (role: RoleAddress) => sessionCaller({
      role, execution: host, ...realScope, sessionId: 'sess-' + role.roleId, occupancyGeneration: 1,
      tree: { treeId: 't-' + role.roleId, launchId: 'l-' + role.roleId, treeGeneration: 1 },
      tokenDigest: 'b'.repeat(64), revoked: false,
    });
    const leaderCaller = roleAs(leader);
    const outsiderCaller = roleAs(outsider);
    const foreignCaller = { source: host, principal: 'role' as const, subjectId: foreignRole.roleId, sourceGeneration: 1 };

    // 1. Update RAW settings -> resolved system notification & restorable revision.
    const revise = execute(writer, { protocolMajor: 1, commandId: 'revise-raw', method: 'organization.reviseSettings', target: realWorld,
      expectedVersion: 1, params: { subject: { kind: 'role', id: raw.roleId }, settings: { prompt: 'Updated RAW prompt' } } }, realOwner, org2['organization.reviseSettings']);
    expect(revise.status).toBe('applied');

    // 2. Owner sends a question-triggered dispatch & direct message; Leader receives, opens a round, consumes and replies.
    const directChat = 'direct/' + JSON.stringify([leader.roleId, raw.roleId].sort());
    const secretBody = '私密正文：仅供 raw 与 leader 查收，不得泄漏给 outsider 或外世界。';
    const sendDirect = () => execute(writer, { protocolMajor: 1, commandId: 'cmd-direct', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'msg-direct', conversationId: directChat, recipients: [leader], mentions: [leader], body: secretBody, workspace } },
    { source: host, principal: 'role', subjectId: raw.roleId, sourceGeneration: 1 }, send2);
    const sentDirect = sendDirect();
    expect(sentDirect.status).toBe('received');

    // 3. RAW dispatches an assignment to Leader with explicit direct conversation.
    const offerBody = '任务交付：生成发布核对单。';
    const dispatchRes = execute(writer, { protocolMajor: 1, commandId: 'cmd-dispatch', method: 'assignments.dispatch', target: raw,
      params: { offeredTo: leader, messageId: 'msg-offer', body: offerBody, workspace } }, roleAs(raw), assign2['assignments.dispatch']) as Receipt & { result: AssignmentView };
    expect(dispatchRes.status).toBe('applied');
    const assignmentId = dispatchRes.result.assignment.assignmentId;

    // 4. Leader asks owner a question via inbox.ask.
    const askRes = execute(writer, { protocolMajor: 1, commandId: 'cmd-ask', method: 'inbox.ask', target: leader,
      params: { itemId: 'q-leader', messageId: 'ask-msg', conversationId: 'owner/' + leader.roleId, body: '需要老板确认窗口？',
        recipient: { ...realWorld, kind: 'owner', subjectId: 'owner' } } }, leaderCaller, inbox2['inbox.ask']);
    expect(askRes.status).toBe('applied');

    // 5. Open Leader round, consume msg-direct and msg-offer, deliver assignment and emit roundReply + blindReply before deletion.
    const budget = createBudgetPort();
    const account = { accountRef: 'acc', accountConfigVersion: 'v1', accountWindowIds: [], model: 'model', execution: host,
      driverVersion: 'test', grantVersion: 0, ruleVersion: 0 };
    const options = { instance: host, endpoint: { instanceRoot: dir, instanceId: host.instanceId }, launch: 'engine',
      buildId: 'test', presets, previous: [], build: { buildId: 'test', artifactDigest: 'a'.repeat(64) } };
    const leaderRound = writer.commit({ protocolMajor: 1, commandId: 'open-leader', method: 'execution.test', target: realWorld, params: {} }, realOwner, tx => {
      const sel = nextMailSelection(db!, tx, leader)!;
      const input = settingsFor(tx, leader, sel);
      const sess = prepareRoleSession(db!, tx, leader, input, account, { hotReload: true })!;
      const round = { role: leader, sessionId: sess.sessionId, occupancyGeneration: sess.occupancyGeneration,
        attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: round.sessionId, treeId: round.sessionId, treeGeneration: 1 };
      const intent = prepareMailWake(db!, tx, budget, { round, tree, workspace, roleInput: input, credentialRefs: [],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [],
          basis: { kind: 'estimated', sourceRef: 'est', observedAtMs: 1 } } })!;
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
        session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
        runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
          accountRef: 'acc', accountConfigVersion: 'v1', actualDriverVersion: 'test', configurationDigest: 'cfg' },
        actualModel: 'model' });
      ingestInterventionReport(db!, tx, budget, link, tree, { kind: 'driver.consumed',
        header: { ...header, requestId: 'echo/' + round.attemptId }, target,
        messageIds: ['msg-direct', 'msg-offer'], vendorRequestId: 'in/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId });
      tx.apply(settleRound(tx, budget, frame.permit.consumptionId, { header, kind: 'driver.terminal', target,
        state: 'completed', finalText: 'Leader 已完成汇报。', sourceRef: 'finish/' + round.attemptId }));
      return { status: 'applied' as const, commandId: 'open-leader', commitSequence: tx.commitSequence, result: { round } };
    }) as Receipt & { result: { round: { attemptId: string } } };
    expect(leaderRound.status).toBe('applied');

    // Blind review group: unrevealed blind reply visible only to owner/collector/author, invisible to outsider member.
    expect(execute(writer, { protocolMajor: 1, commandId: 'open-blind', method: 'conversation.open', target: realWorld,
      params: { conversationId: 'blind/review', kind: 'blind', collector: asRoleMember(raw),
        members: [asRoleMember(raw), asRoleMember(leader), asRoleMember(outsider)] } }, realOwner, groupOps2['conversation.open']).status).toBe('applied');
    expect(execute(writer, { protocolMajor: 1, commandId: 'post-blind', method: 'conversation.send', target: realWorld,
      params: { kind: 'blindReply', conversationId: 'blind/review', replyId: 'br-1', body: '盲评意见仅裁判可见。' } },
    leaderCaller, groupOps2['conversation.send']).status).toBe('received');

    // Reconcile pending memory sources (round/owner events) + execute REAL G15 letterCompletion deletion.
    const unexpected = () => { throw new Error('unexpected pending source'); };
    const ev = { mail: mailEvidence(db, expectedWorldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected };
    const entries = consume.readPendingChanges(db).map((c: unknown) => consume.resolvePendingChange(db!, c, ev));
    if (entries.length) {
      writer.commit({ protocolMajor: 1, commandId: 'reconcile', method: 'memory.reconcilePending', target: realWorld, params: {} }, realOwner, tx => {
        consume.applyPendingCollection(db!, realWorld, tx, entries);
        return { status: 'applied', commandId: 'reconcile', commitSequence: tx.commitSequence, result: {} };
      });
    }
    const letters = letterCompletion(db, realWorld);
    const completed: { messageId: string; position: { commitSequence: number; ordinal: number } }[] = [];
    while (letters.queued()) completed.push(...letters.complete(writer, realOwner).completed);
    expect(completed.map(c => c.messageId).sort()).toEqual(['ask-msg', 'msg-direct', 'msg-offer']);

    // Assert zero residual transport rows in SQLite.
    const count = (sql: string) => Number((db!.prepare(sql).get() as { n: number }).n);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery'")).toBe(0);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.roundDelivery'")).toBe(0);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='execution.mailInput'")).toBe(0);
    expect(count('SELECT count(*) n FROM memory_message_completions')).toBe(3);

    // Close & reopen DB to prove all reads reconstruct strictly from durable memory tables.
    db.close();
    db = openRuntimeDatabase({ path: dbPath, world: realWorld });
    db.exec('PRAGMA fullfsync=OFF');
    writer = worldTransactions(db, realWorld);

    const readAs = (caller: unknown, trustedOwner: boolean, method: string, target: RoleAddress | typeof realWorld,
      params: Record<string, unknown> = {}, after?: number) => {
      let out: unknown;
      const receipt = writer.commit({ protocolMajor: 1, commandId: 'read-' + randomUUID(), method: 'test.read', target: realWorld, params: {} }, realOwner, tx => {
        out = readWorldView(db!, tx, { caller, trustedOwner, ...(after !== undefined && { after }),
          request: { protocolMajor: 1, commandId: 'q-' + randomUUID(), method, target, params } });
        return { status: 'applied', commandId: 'read', commitSequence: tx.commitSequence, result: {} };
      });
      if ('error' in receipt) throw receipt.error;
      return out;
    };

    // (a) conversation.read & subscribe & deliveryStatus for Owner, Sender (raw), Recipient (leader)
    for (const [label, caller, trusted, viewTarget] of [
      ['owner', realOwner, true, leader],
      ['sender', roleAs(raw), false, raw],
      ['recipient', leaderCaller, false, leader],
    ] as const) {
      const page = readAs(caller, trusted, 'conversation.read', viewTarget, { conversationId: directChat }) as ConversationSnapshot;
      const entry = page.entries.find(e => e.kind === 'message' && e.value.messageId === 'msg-direct') as {
        kind: 'message'; mailState?: string; deliveries?: unknown[]; publishedPosition?: unknown; value: { messageId: string; body: string };
      } | undefined;
      expect(entry, label).toMatchObject({ kind: 'message', mailState: 'processed', value: { messageId: 'msg-direct', body: secretBody } });
      expect(entry?.deliveries ?? [], label).toEqual([]);
      expect(entry?.publishedPosition).toBeDefined();

      const sub = readAs(caller, trusted, 'conversation.subscribe', viewTarget, {
        conversationId: directChat, after: { commitSequence: 0, atCommitEnd: true },
      }) as { entries: { kind: string; value?: { messageId?: string } }[] };
      expect(sub.entries.some(e => e.kind === 'message' && e.value?.messageId === 'msg-direct'), label).toBe(true);

      const status = readAs(caller, trusted, 'conversation.deliveryStatus', leader, { commandId: 'cmd-direct' }) as DeliveryStatus;
      expect(status.messages, label).toEqual([]);
      expect(status.processed, label).toMatchObject([{ messageId: 'msg-direct', conversationId: directChat }]);
      expect('roles' in status.processed[0]!).toBe(false);
    }

    // (b) Cross-world viewer MUST have zero visibility across originals, mailbox and deliveryStatus; untrusted owner & system notice single-read get ACCESS_DENIED.
    const foreignViewer = { author: { ...realWorld, worldId: 'other-world', kind: 'role' as const, subjectId: 'stranger' }, trustedOwner: false };
    expect(readGroupMailbox(db, foreignViewer, { role: leader, conversationId: directChat }).entries).toEqual([]);
    expect(readGroupDeliveryStatus(db, foreignViewer, leader, { commandId: 'cmd-direct' }).processed).toEqual([]);
    expect(() => readAs(realOwner, false, 'conversation.list', realWorld, {})).toThrow();
    const orgNotice = (readAs(realOwner, true, 'system.messages', realWorld, {}) as SystemMessagePage).messages.find(m => m.kind === 'organization.changed')!;
    expect(() => readAs(realOwner, true, 'inbox.read', realWorld, { itemId: orgNotice.itemId })).toThrow();
    const { record_id: recId } = db.prepare('SELECT record_id FROM memory_message_map WHERE message_id=?').get('msg-direct') as { record_id: string };
    expect(readMailOriginal(db, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, recId)?.body).toBe(secretBody);
    expect(readMailOriginal(db, { author: { ...realWorld, kind: 'role', subjectId: outsider.roleId }, trustedOwner: false }, recId)?.body).toBe(secretBody);
    expect(readMailOriginal(db, foreignViewer, recId)).toBeUndefined();

    // (c) Blind review visibility: collector (raw) & author (leader) see blindReply; outsider member does NOT.
    const collectorBlind = readAs(roleAs(raw), false, 'conversation.read', raw, { conversationId: 'blind/review' }) as ConversationSnapshot;
    expect(collectorBlind.entries.some(e => e.kind === 'blindReply')).toBe(true);
    const outsiderBlind = readAs(outsiderCaller, false, 'conversation.read', outsider, { conversationId: 'blind/review' }) as ConversationSnapshot;
    expect(outsiderBlind.entries.some(e => e.kind === 'blindReply')).toBe(false);

    // (d) conversation.list, conversation.members, conversation.readRounds, activity.query/subscribe, assignments.read, revisions.read, inbox.*, system.*
    const groupsList = readAs(realOwner, true, 'conversation.list', realWorld, {}) as ConversationList;
    expect(groupsList.items.map((c: { conversationId: string }) => c.conversationId)).toEqual(['blind/review']);
    const membersView = readAs(realOwner, true, 'conversation.members', realWorld, { conversationId: 'blind/review' }) as MembershipSnapshot;
    expect(membersView.members).toHaveLength(3);
    const roundActivity = readRoundActivity(db, { protocolMajor: 1, commandId: 'rr', method: 'conversation.readRounds', target: leader,
      params: { attemptId: leaderRound.result.round.attemptId } }, realOwner) as { rounds: unknown[] };
    expect(roundActivity.rounds).toHaveLength(1);
    const actSnap = readWorldActivity(db, realWorld, {
      request: { protocolMajor: 1, commandId: 'aq', method: 'activity.query', target: realWorld, params: { roleId: leader.roleId } },
      caller: realOwner, trustedOwner: true,
    }, { connectionGeneration: 1 }) as { events: unknown[]; position: { watermark: number } };
    expect(actSnap.events.length).toBeGreaterThan(0);
    const actSub = readWorldActivity(db, realWorld, {
      request: { protocolMajor: 1, commandId: 'as', method: 'activity.subscribe', target: realWorld,
        params: { roleId: leader.roleId, after: { commitSequence: 0, ordinal: 0 } } },
      caller: realOwner, trustedOwner: true,
    }, { connectionGeneration: 1 }) as { events: unknown[] };
    expect(actSub.events.length).toBeGreaterThan(0);

    // assignments.read dereferences canonical original & recordId after deletion.
    const snapRows = db.prepare('SELECT domain, id, version, value_json, commit_sequence FROM current_rows ORDER BY commit_sequence,id').all() as {
      domain: string; id: string; version: number; value_json: string; commit_sequence: number;
    }[];
    const snapshot = {
      watermark: Math.max(0, ...snapRows.map(r => r.commit_sequence)),
      rows: snapRows.map(r => ({ ref: { domain: r.domain, id: r.id }, row: { version: r.version, value: JSON.parse(r.value_json) }, commitSequence: r.commit_sequence })),
    };
    const aView = workViews(snapshot, (source: unknown) => workRecordId(db!, source as never, {
      canRead: () => true, canFollow: () => true,
    }))['assignments.read']({ protocolMajor: 1, commandId: 'ar', method: 'assignments.read', target: realWorld, params: { assignmentId } });
    expect(aView.assignment.assignmentId).toBe(assignmentId);
    expect(aView.recordId).toBeTruthy();
    expect(readMailOriginal(db, { author: { ...realWorld, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, aView.recordId!)?.body).toBe(offerBody);

    expect(readAs(realOwner, true, 'revisions.read', realWorld, { subject: { kind: 'role', id: raw.roleId }, version: 2 })).toMatchObject({
      state: { settings: { prompt: 'Updated RAW prompt' } },
    });
    expect((readAs(realOwner, true, 'inbox.list', realWorld, {}) as InboxSnapshot).items.map(i => i.itemId)).toEqual(['q-leader']);
    expect((readAs(realOwner, true, 'system.messages', realWorld, {}) as SystemMessagePage).messages.some(m => m.kind === 'organization.changed')).toBe(true);

    // (e) Replaying the same conversation.send commandId after deletion returns identical receipt without resurrecting deleted rows.
    const replaySend = execute(writer, { protocolMajor: 1, commandId: 'cmd-direct', method: 'conversation.send', target: realWorld,
      params: { ...realScope, messageId: 'msg-direct', conversationId: directChat, recipients: [leader], mentions: [leader], body: secretBody, workspace } },
    { source: host, principal: 'role', subjectId: raw.roleId, sourceGeneration: 1 }, send2);
    expect(replaySend).toEqual(sentDirect);
    expect(count("SELECT count(*) n FROM current_rows WHERE domain='conversations.message'")).toBe(0);
  } finally {
    if (db?.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function asRoleMember(role: RoleAddress) {
  const { roleId, ...rest } = role;
  return { ...rest, kind: 'role' as const, subjectId: roleId };
}
