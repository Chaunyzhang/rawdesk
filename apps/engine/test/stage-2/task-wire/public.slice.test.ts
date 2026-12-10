import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { execute } from '@rawdesk/command-runtime/execute';
import { issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type CreateWorldRequest, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';
import { mailHandlers } from '../../../src/server.js';
import { put } from '../../../src/execution/wake.js';

const blindPayload = { kind: 'blindReply', conversationId: 'jury', replyId: 'r', body: 'secret score' };

async function withPublicEngine<T>(
  run: (ctx: {
    client: ReturnType<typeof engineAt>;
    call: (method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>,
      options?: { role?: string; query?: boolean; version?: number; id?: string }) => Promise<unknown>;
    instance: { deviceId: string; instanceId: string };
    world: ReturnType<typeof worldAddressFor>;
    workspace: { ownerDeviceId: string; rootId: string; relativePath: string };
    businessId: string;
    filter: { scope: string; worldId: string; scopeId: string };
    role: (key: string) => { deviceId: string; instanceId: string; worldId: string; roleId: string };
    author: (subjectId: string) => { deviceId: string; instanceId: string; worldId: string; kind: string; subjectId: string };
    idFor: (key: string) => string;
  }) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'wire-'));
  const instance = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const create: CreateWorldRequest = { protocolMajor: 1, commandId: 'setup', method: 'organization.create',
    target: instance, params: { workspace } };
  const world = worldAddressFor(create, caller);
  const applyRequestId = 'wire-public-org';
  const ids = companyLikeIds(world.worldId, applyRequestId);
  const businessId = ids.nodeId;
  const roleKeyMap: Record<string, string> = {
    [BUILTIN_RAW_ROLE_ID]: BUILTIN_RAW_ROLE_ID,
    ceo: BUILTIN_RAW_ROLE_ID,
    leader: ids.leadId,
    pm: ids.coordinatorId,
    worker: ids.executorId,
  };
  const idFor = (key: string) => roleKeyMap[key] ?? key;
  const role = (key: string) => ({ ...world, roleId: idFor(key) });
  const author = (subjectId: string) => ({ ...world, kind: 'role', subjectId: idFor(subjectId) });
  const file = platformLayout().worldDatabase(root, world.worldId);
  mkdirSync(dirname(file), { recursive: true });
  const db = openWorldDatabase({ path: file, world });
  try {
    const writer = worldTransactions(db, world);
    const mail = mailHandlers(world);
    expect(execute(writer, create, caller, mail('organization.create')).status).toBe('applied');
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'apply', method: 'organization.apply', target: world,
      params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
    }, caller, mail('organization.apply')).status).toBe('applied');
    const secrets = new Map<string, string>();
    for (const key of ['ceo', 'pm', 'leader', 'worker']) {
      const id = idFor(key);
      const token = issueSessionToken({ role: role(key), execution: instance, scope: 'node', worldId: world.worldId, scopeId: businessId, occupancyGeneration: 1,
        sessionId: id, tree: { treeId: id, launchId: id, treeGeneration: 1 } });
      secrets.set(key, token.secret);
      const commandId = 'token/' + key;
      writer.commit({ ...create, commandId, target: world }, caller, tx => {
        const settings = { execution: instance, scope: 'node' as const, worldId: world.worldId, scopeId: businessId, accountRef: 'fixture', accountConfigVersion: '1',
          accountWindowIds: [], grantVersion: 0, ruleVersion: 0, relationVersion: 1, settingsVersion: '1', driverVersion: 'test', model: 'test' };
        tx.apply(assignOccupant(tx, role(key), { ...settings, sessionId: id }, 0));
        tx.apply(token.changes);
        if (key === 'ceo') {
          const round = { role: role(id), sessionId: id, occupancyGeneration: 1, roundId: 'past', attemptId: 'past' };
          const target = { round, vendorSessionId: 'native', vendorConnectionGeneration: 1 };
          for (const [requestId, sourceRef] of [['visible', 'plain'], ['indirect', 'native-source'], ['provider', 'form'],
            ['child-tool', 'tool-finished']]) {
            put(tx, { domain: 'occupancy.liveResource', id: JSON.stringify([id, 'past', requestId]) }, { resource: {
              kind: requestId === 'provider' ? 'approval' : 'tool', requestId, sourceRef, state: 'live', target,
              ...(requestId === 'child-tool' && { subagentId: 'child' }) } });
          }
          put(tx, { domain: 'execution.providerRequest', id: JSON.stringify(['past', 'provider']) },
            { attemptId: 'past', form: { sourceRef: 'native-source' } });
          put(tx, { domain: 'occupancy.subagent', id: 'child' }, { startSourceRef: 'native-source' });
          put(tx, { domain: 'occupancy.attempt', id: 'past' }, { binding: { ...settings, round }, state: 'terminated' });
          put(tx, { domain: 'execution.finalEvidence', id: 'tool-input' }, { sourceId: 'tool-input', originalRef: 'native-source', round, holder: instance,
            kind: 'action', body: JSON.stringify({ target: world, params: blindPayload }),
            activity: { kind: 'toolCall', toolCallId: 'tool', toolName: 'mcp__rawdesk__conversation_send' } });
        }
        if (key === 'leader') {
          const round = { role: role(key), sessionId: id, occupancyGeneration: 1, roundId: 'review', attemptId: 'review' };
          put(tx, { domain: 'occupancy.attempt', id: 'review' }, { binding: { ...settings, round }, state: 'terminated' });
          for (const [sourceId, activity, body] of [
            ['delivery', { kind: 'intervention' }, JSON.stringify({ messageId: 'published', body: blindPayload.body })],
            ['correction', { kind: 'intervention' }, blindPayload.body],
            ['nested-output', { kind: 'toolResult', toolName: 'memory_graph' },
              JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ records: [{ holder: instance, sourceId: 'delivery', body: blindPayload.body }] }) }] })],
            ['tool-output', { kind: 'toolResult', toolName: 'conversation_read' },
              JSON.stringify([{ type: 'text', text: JSON.stringify({ messages: [{ messageId: 'published', body: blindPayload.body }] }) }])],
          ] as const) {
            const value = { scope: 'node', worldId: world.worldId, scopeId: businessId, kind: 'result', holder: instance, role: role(key), round, sourceId,
              author: author(key), commandId: 'review', occurredAtMs: 1, body, ...(sourceId === 'delivery' && { causeId: 'published' }),
              ...(sourceId === 'correction' && { causeId: 'delivery' }) };
            put(tx, { domain: 'execution.finalEvidence', id: sourceId }, { ...value, activity });
            const recordId = JSON.stringify([instance.deviceId, instance.instanceId, sourceId]);
            put(tx, { domain: 'memory.original', id: recordId }, { ...value, recordId });
          }
        }
        return { commandId, status: 'applied', result: {}, commitSequence: tx.commitSequence };
      });
    }
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const launch = randomUUID();
    const child = fork(new URL('../../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId], {
      cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: root, USERPROFILE: root, PATH: process.env.PATH,
        TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir() },
    });
    const exited = once(child, 'exit');
    try {
      const ready = Promise.race([once(child, 'message'), exited.then(() => { throw new Error('Engine exited before registration'); })]);
      child.send({ instance, endpoint, launch, previous: [], buildId: basename(root),
        build: { buildId: 'wire', artifactDigest: '1'.repeat(64) } });
      await ready;
      const client = engineAt(endpoint, launch);
      function call(method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>,
        options: { role?: string; query?: boolean; version?: number; id?: string } = {}) {
        const request = { protocolMajor: 1, commandId: options.id ?? method + '/' + randomUUID(), method, target, params,
          ...(options.version !== undefined && { expectedVersion: options.version }) };
        const wire = options.role ? { ...request, target: method === 'organization.read' ? world : target,
          method: options.query ? 'session.query' : 'session.command',
          params: { secret: secrets.get(options.role), command: request } } : request;
        return options.query ? client.query(wire) : client.command(wire);
      }
      return await run({
        client, call, instance, world, workspace, businessId,
        filter: { scope: 'node', worldId: world.worldId, scopeId: businessId },
        role, author, idFor,
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  } finally {
    db.close();
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

it('isolates unrevealed blind replies and blocker evidence by caller role', () => withPublicEngine(async ({
  call, world, role, author,
}) => {
  expect(await call('conversation.open', world, { conversationId: 'jury', members: ['ceo', 'pm', 'leader'].map(author),
    collector: author('pm') })).toMatchObject({ status: 'applied' });
  expect(await call('conversation.send', world, blindPayload, { role: 'ceo', id: 'blind' })).toMatchObject({ status: 'received' });
  for (const id of ['ceo', 'pm', 'leader']) {
    const recovery = await call('occupancy.recoveryStatus', role('ceo'), {}, { role: id, query: true }) as { blockers: { requestId: string }[] };
    expect(recovery.blockers.map(b => b.requestId).sort()).toEqual(id === 'leader' ? ['visible'] : ['child-tool', 'indirect', 'provider', 'visible']);
    const page = await call('conversation.read', role('ceo'), { conversationId: 'jury' }, { role: id, query: true });
    if (id === 'leader') expect(JSON.stringify(page)).not.toContain('secret score');
    else expect(page).toMatchObject({ entries: expect.arrayContaining([
      expect.objectContaining({ kind: 'blindReply', value: expect.objectContaining({ body: 'secret score', replyId: 'r' }) }),
    ]) });
    const round = await call('conversation.readRounds', role('ceo'), { attemptId: 'past' }, { role: id, query: true });
    expect(JSON.stringify(round).includes('secret score')).toBe(id !== 'leader');
  }
}));

it('reveals blind replies idempotently and enforces original source visibility in rounds and memory graph', () => withPublicEngine(async ({
  call, instance, world, role, author,
}) => {
  expect(await call('conversation.open', world, { conversationId: 'jury', members: ['ceo', 'pm', 'leader'].map(author),
    collector: author('pm') })).toMatchObject({ status: 'applied' });
  expect(await call('conversation.send', world, blindPayload, { role: 'ceo', id: 'blind' })).toMatchObject({ status: 'received' });
  const reveal = { kind: 'reveal', conversationId: 'jury', replyId: 'r', memberVersion: 1,
    messageId: 'published', recipients: [role('leader')] };
  expect(await call('conversation.send', world, reveal, { role: 'pm' })).toMatchObject({ status: 'applied' });
  expect(await call('conversation.send', world, { ...reveal, messageId: 'repeated' }, { role: 'pm' }))
    .toMatchObject({ result: { deliveries: [{ mail: { messageId: 'published' } }] } });
  expect(await call('conversation.read', role('leader'), { conversationId: 'jury' }, { role: 'leader', query: true }))
    .toMatchObject({ entries: [{ kind: 'message', value: { messageId: 'published', body: 'secret score' } }] });
  for (const viewer of ['leader', 'worker']) {
    const authorized = viewer === 'leader';
    const query = { query: true, role: viewer };
    const activity = await call('conversation.readRounds', role('leader'), { attemptId: 'review' }, query);
    expect(JSON.stringify(activity).includes(blindPayload.body)).toBe(authorized);
    for (const sourceId of ['delivery', 'tool-output', 'nested-output', 'correction']) {
      const graph = await call('memory.graph', world, { source: { holder: instance, sourceId } }, query);
      expect(JSON.stringify(graph).includes(blindPayload.body)).toBe(authorized);
    }
  }
}));

it('publishes organization updates over system subscribe, revisions, roster, activity, and system notices', () => withPublicEngine(async ({
  client, call, instance, world, workspace, filter, role, idFor,
}) => {
  const subject = { kind: 'role', id: idFor('leader') };
  const snapshot = await call('system.messages', world, filter, { query: true }) as { position: { watermark: number } };
  const changes = client.subscribe({ protocolMajor: 1, commandId: 'watch-system', target: world,
    method: 'system.subscribe', params: { ...filter, afterSequence: snapshot.position.watermark } })[Symbol.asyncIterator]();
  try {
    const pushed = changes.next();
    expect(await call('organization.update', world, { subject, changes: { displayName: '总编' } }, { role: 'ceo', version: 1 }))
      .toMatchObject({ status: 'applied' });
    expect(await pushed).toMatchObject({ value: { messages: [expect.objectContaining({ kind: 'organization.changed',
      category: 'notification' })], commitSequence: expect.any(Number) } });
  } finally { await changes.return(); }
  expect(await call('revisions.read', world, { subject, version: 2 }, { role: 'pm', query: true }))
    .toMatchObject({ state: { values: { displayName: '总编' } } });
  expect(await call('revisions.list', world, { subject }, { query: true }))
    .toMatchObject({ revisions: [{ version: 2 }, { version: 1 }] });
  const roster = await call('organization.read', instance, {}, { role: 'pm', query: true });
  expect(roster).toMatchObject({ worlds: [{ world, workspace, roles: expect.arrayContaining([
    { address: role('leader'), displayName: '总编' },
  ]) }] });
  const activity = await call('activity.query', world, { roleId: idFor('leader') }, { role: 'pm', query: true });
  expect(activity).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ kind: 'organization.changed' })]) });
  expect(JSON.stringify(activity)).not.toContain('secret score');
  expect(await call('inbox.list', world, {}, { query: true })).toMatchObject({ items: [] });
  const notices = await call('system.messages', world, {}, { query: true });
  expect(notices).toMatchObject({ messages: expect.arrayContaining([
    expect.objectContaining({ kind: 'organization.changed', category: 'notification', details: expect.objectContaining({ handled: true }), createdAtMs: expect.any(Number),
      body: '老板创建了世界，包含 0 个节点和 1 个岗位（RAW）。' }),
    expect.objectContaining({ kind: 'organization.changed', category: 'notification', details: expect.objectContaining({ handled: true }), createdAtMs: expect.any(Number),
      body: 'RAW将岗位「组织统筹」改名为「总编」。' }),
  ]) });
}));

it('handles competitive assignment claims, dual views of an owner question, idempotent reply, and wakeups', () => withPublicEngine(async ({
  call, world, workspace, filter, role, author,
}) => {
  const offered = await call('assignments.dispatch', role('ceo'), { workspace, ...filter, conversationId: 'work',
    messageId: 'offer', body: '校对' }, { role: 'ceo' }) as { result: { assignment: { assignmentId: string } } };
  const { assignmentId } = offered.result.assignment;
  const claims = await Promise.allSettled(['pm', 'leader'].map(id =>
    call('assignments.claim', role(id), { assignmentId }, { role: id, version: 1 })));
  expect(claims).toEqual(expect.arrayContaining([
    { status: 'fulfilled', value: expect.objectContaining({ status: 'applied' }) },
    { status: 'rejected', reason: { error: expect.objectContaining({ code: 'WRITE_CONFLICT' }) } },
  ]));
  expect(await call('assignments.read', world, { assignmentId }, { role: 'ceo', query: true }))
    .toMatchObject({ assignment: { origin: { messageId: 'offer' } }, version: 2 });

  const question = { itemId: 'sample', conversationId: 'editorial', messageId: 'need', recipient: author('pm'), body: '哪一份？' };
  const opened = await call('inbox.ask', role('ceo'), question, { role: 'ceo' });
  expect(opened).toMatchObject({ status: 'applied', result: { createdAtMs: expect.any(Number) } });
  const item = await call('inbox.read', world, { itemId: 'sample' }, { query: true, role: 'pm' });
  expect(item).toMatchObject({ itemId: 'sample', origin: { messageId: 'need' } });
  expect(opened).toHaveProperty('result', item);
  expect(await call('conversation.read', role('pm'), { conversationId: 'editorial' }, { query: true, role: 'pm' }))
    .toMatchObject({ entries: [
      expect.objectContaining({ kind: 'message', value: expect.objectContaining({ messageId: 'need' }) }),
      expect.objectContaining({ kind: 'ownerItem', value: expect.objectContaining({ itemId: 'sample' }) }),
    ] });

  const answer = { kind: 'answer', itemId: 'sample', messageId: 'answered', causeKind: 'message', causeId: 'need', body: '第二份' };
  const reply = () => call('inbox.reply', world, answer, { role: 'pm', version: 1, id: 'answer' });
  const answered = await reply();
  expect(answered).toEqual(await reply());
  const updated = await call('inbox.read', world, { itemId: 'sample' }, { query: true, role: 'ceo' });
  expect(updated).toMatchObject({ version: 2, updatedAtMs: expect.any(Number), responses: [{ mail: { messageId: 'answered' } }] });
  expect(answered).toHaveProperty('result', updated);

  const rule = { ruleId: 'proof', scope: filter,
    localTime: '2099-01-01T09:00', timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'skip', prompt: '开会' };
  expect(await call('wakeups.schedule', role('pm'), rule, { role: 'pm' })).toMatchObject({ status: 'applied' });
  expect(await call('wakeups.status', role('pm'), {}, { query: true, role: 'pm' }))
    .toMatchObject({ schedules: [{ rule }], waits: [], occurrences: [] });
  expect(await call('notifications.status', world, {}, { query: true })).toHaveProperty('settings');
}));
