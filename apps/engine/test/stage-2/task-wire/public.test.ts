import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute } from '@rawdesk/command-runtime/execute';
import { issueSessionToken } from '@rawdesk/command-runtime/session-caller';
import { platformLayout, type CreateCompanyRequest, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { companyAddressFor } from '@rawdesk/organization/preset';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';
import { mailHandlers } from '../../../src/server.js';
import { put } from '../../../src/execution/wake.js';

it('uses authenticated role tools and the public engine for group mail, revisions, waits and the two views of an owner question', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wire-'));
  const instance = { deviceId: 'local', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'studio', relativePath: '.' };
  const create: CreateCompanyRequest = { protocolMajor: 1, commandId: 'setup', method: 'organization.create',
    target: instance, params: { presetId: 'default', workspace } };
  const company = companyAddressFor(create, caller);
  const role = (roleId: string) => ({ ...company, roleId });
  const author = (subjectId: string) => ({ ...company, kind: 'role', subjectId });
  const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
  const file = platformLayout().companyDatabase(root, company.companyId);
  mkdirSync(dirname(file), { recursive: true });
  const db = openCompanyDatabase({ path: file, company });
  try {
    const writer = companyTransactions(db, company);
    expect(execute(writer, create, caller, mailHandlers(presets, company)('organization.create')).status).toBe('applied');
    const secrets = new Map<string, string>();
    const blind = { kind: 'blindReply', conversationId: 'jury', replyId: 'r', body: 'secret score' };
    for (const id of ['ceo', 'pm', 'leader', 'worker']) {
      const token = issueSessionToken({ role: role(id), execution: instance, businessId: 'business', occupancyGeneration: 1,
        sessionId: id, tree: { treeId: id, launchId: id, treeGeneration: 1 } });
      secrets.set(id, token.secret);
      const commandId = 'token/' + id;
      writer.commit({ ...create, commandId, target: company }, caller, tx => {
        const settings = { execution: instance, businessId: 'business', accountRef: 'fixture', accountConfigVersion: '1',
          accountWindowIds: [], grantVersion: 0, ruleVersion: 0, relationVersion: 1, settingsVersion: '1', driverVersion: 'test', model: 'test' };
        tx.apply(assignOccupant(tx, role(id), { ...settings, sessionId: id }, 0));
        tx.apply(token.changes);
        if (id === 'ceo') {
          const round = { role: role(id), sessionId: id, occupancyGeneration: 1, roundId: 'past', attemptId: 'past' };
          const target = { round, vendorSessionId: 'native', vendorConnectionGeneration: 1 };
          for (const [requestId, sourceRef] of [['visible','plain'], ['indirect','native-source'], ['provider','form'],
            ['child-tool','tool-finished']]) {
            put(tx, { domain: 'occupancy.liveResource', id: JSON.stringify([id,'past',requestId]) }, { resource: {
              kind: requestId === 'provider' ? 'approval' : 'tool', requestId, sourceRef, state: 'live', target,
              ...(requestId === 'child-tool' && { subagentId: 'child' }) } });
          }
          put(tx, { domain: 'execution.providerRequest', id: JSON.stringify(['past','provider']) },
            { attemptId: 'past', form: { sourceRef: 'native-source' } });
          put(tx, { domain: 'occupancy.subagent', id: 'child' }, { startSourceRef: 'native-source' });
          put(tx, { domain: 'occupancy.attempt', id: 'past' }, { binding: { ...settings, round }, state: 'terminated' });
          put(tx, { domain: 'execution.finalEvidence', id: 'tool-input' }, { sourceId: 'tool-input', originalRef: 'native-source', round, holder: instance,
            kind: 'action', body: JSON.stringify({ target: company, params: blind }),
            activity: { kind: 'toolCall', toolCallId: 'tool', toolName: 'mcp__rawdesk__conversation_send' } });
        }
        if (id === 'leader') {
          const round = { role: role(id), sessionId: id, occupancyGeneration: 1, roundId: 'review', attemptId: 'review' };
          put(tx, { domain: 'occupancy.attempt', id: 'review' }, { binding: { ...settings, round }, state: 'terminated' });
          for (const [sourceId, activity, body] of [
            ['delivery', { kind: 'intervention' }, JSON.stringify({ messageId: 'published', body: blind.body })],
            ['correction', { kind: 'intervention' }, blind.body],
            ['nested-output', { kind: 'toolResult', toolName: 'memory_graph' },
              JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ records: [{ holder: instance, sourceId: 'delivery', body: blind.body }] }) }] })],
            ['tool-output', { kind: 'toolResult', toolName: 'conversation_read' },
              JSON.stringify([{ type: 'text', text: JSON.stringify({ messages: [{ messageId: 'published', body: blind.body }] }) }])],
          ] as const) {
            const value = { businessId: 'business', kind: 'result', holder: instance, role: role(id), round, sourceId,
              author: author(id), commandId: 'review', occurredAtMs: 1, body, ...(sourceId === 'delivery' && { causeId: 'published' }),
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
      child.send({ instance, endpoint, launch, presets, previous: [], buildId: basename(root),
        build: { buildId: 'wire', artifactDigest: '1'.repeat(64) } });
      await ready;
      const client = engineAt(endpoint, launch);
      function call(method: string, target: WireCommandEnvelope['target'], params: Record<string, unknown>,
        options: { role?: string; query?: boolean; version?: number; id?: string } = {}) {
        const request = { protocolMajor: 1, commandId: options.id ?? method + '/' + randomUUID(), method, target, params,
          ...(options.version !== undefined && { expectedVersion: options.version }) };
        const wire = options.role ? { ...request, target: method === 'organization.read' ? company : target,
          method: options.query ? 'session.query' : 'session.command',
          params: { secret: secrets.get(options.role), command: request } } : request;
        return options.query ? client.query(wire) : client.command(wire);
      }
      expect(await call('conversation.open', company, { conversationId: 'jury', members: ['ceo','pm','leader'].map(author),
        collector: author('pm') })).toMatchObject({ status: 'applied' });
      expect(await call('conversation.send', company, blind, { role: 'ceo', id: 'blind' })).toMatchObject({ status: 'received' });
      for (const id of ['ceo','pm','leader']) {
        const recovery = await call('occupancy.recoveryStatus', role('ceo'), {}, { role: id, query: true }) as { blockers: { requestId: string }[] };
        expect(recovery.blockers.map(b => b.requestId).sort()).toEqual(id === 'leader' ? ['visible'] : ['child-tool','indirect','provider','visible']);
        const page = await call('conversation.read', role('ceo'), { conversationId: 'jury' }, { role: id, query: true });
        if (id === 'leader') expect(JSON.stringify(page)).not.toContain('secret score');
        else expect(page).toMatchObject({ blindReplies: [{ body: 'secret score', replyId: 'r' }] });
        const round = await call('conversation.readRounds', role('ceo'), { attemptId: 'past' }, { role: id, query: true });
        expect(JSON.stringify(round).includes('secret score')).toBe(id !== 'leader');
      }
      const subject = { kind: 'role', id: 'ceo' };
      const filter = { scope: 'business', companyId: company.companyId, businessId: 'business' };
      const snapshot = await call('system.messages', company, filter, { query: true }) as { position: { watermark: number } };
      const changes = client.subscribe({ protocolMajor: 1, commandId: 'watch-system', target: company,
        method: 'system.subscribe', params: { ...filter, afterSequence: snapshot.position.watermark } })[Symbol.asyncIterator]();
      try {
        const pushed = changes.next();
        expect(await call('organization.update', company, { subject, changes: { displayName: '总编' } }, { role: 'ceo', version: 1 }))
          .toMatchObject({ status: 'applied' });
        expect(await pushed).toMatchObject({ value: { messages: [expect.objectContaining({ kind: 'organization.changed',
          category: 'notification' })], commitSequence: expect.any(Number) } });
      } finally { await changes.return(); }
      expect(await call('revisions.read', company, { subject, version: 2 }, { role: 'pm', query: true }))
        .toMatchObject({ state: { values: { displayName: '总编' } } });
      expect(await call('revisions.list', company, { subject }, { query: true }))
        .toMatchObject({ revisions: [{ version: 2 }, { version: 1 }] });
      const roster = await call('organization.read', instance, {}, { role: 'pm', query: true });
      expect(roster).toMatchObject({ companies: [{ company, workspace, roles: expect.arrayContaining([
        { address: role('ceo'), displayName: '总编' },
      ]) }] });
      const activity = await call('activity.query', company, { roleId: 'ceo' }, { role: 'leader', query: true });
      expect(activity).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ kind: 'organization.changed' })]) });
      expect(JSON.stringify(activity)).not.toContain('secret score');
      expect(await call('inbox.list', company, {}, { query: true })).toMatchObject({ items: [] });
      const notices = await call('system.messages', company, {}, { query: true });
      expect(notices).toMatchObject({ messages: expect.arrayContaining([
        expect.objectContaining({ kind: 'organization.changed', category: 'notification', details: expect.objectContaining({ handled: true }), createdAtMs: expect.any(Number),
          body: '公司建好了，包含 1 个业务和 4 个岗位（RAW、Leader、PM、Worker）。无需你处理。' }),
        expect.objectContaining({ kind: 'organization.changed', category: 'notification', details: expect.objectContaining({ handled: false }), createdAtMs: expect.any(Number),
          body: '将岗位「RAW」改名为「总编」。请查看这项变更。' }),
      ]) });
      const reveal = { kind: 'reveal', conversationId: 'jury', replyId: 'r', memberVersion: 1,
        messageId: 'published', recipients: [role('leader')] };
      expect(await call('conversation.send', company, reveal, { role: 'pm' })).toMatchObject({ status: 'applied' });
      expect(await call('conversation.send', company, { ...reveal, messageId: 'repeated' }, { role: 'pm' }))
        .toMatchObject({ result: { deliveries: [{ mail: { messageId: 'published' } }] } });
      expect(await call('conversation.read', role('leader'), { conversationId: 'jury' }, { role: 'leader', query: true }))
        .toMatchObject({ messages: [{ messageId: 'published', body: 'secret score' }] });
      for (const viewer of ['leader', 'worker']) {
        const authorized = viewer === 'leader';
        const query = { query: true, role: viewer };
        const activity = await call('conversation.readRounds', role('leader'), { attemptId: 'review' }, query);
        expect(JSON.stringify(activity).includes(blind.body)).toBe(authorized);
        for (const sourceId of ['delivery', 'tool-output', 'nested-output', 'correction']) {
          const graph = await call('memory.graph', company, { source: { holder: instance, sourceId } }, query);
          expect(JSON.stringify(graph).includes(blind.body)).toBe(authorized);
        }
      }
      const offered = await call('assignments.dispatch', role('ceo'), { workspace, businessId: 'business', conversationId: 'work',
        messageId: 'offer', body: '校对' }, { role: 'ceo' }) as { result: { assignment: { assignmentId: string } } };
      const { assignmentId } = offered.result.assignment;
      const claims = await Promise.allSettled(['pm', 'leader'].map(id =>
        call('assignments.claim', role(id), { assignmentId }, { role: id, version: 1 })));
      expect(claims).toEqual(expect.arrayContaining([
        { status: 'fulfilled', value: expect.objectContaining({ status: 'applied' }) },
        { status: 'rejected', reason: { error: expect.objectContaining({ code: 'WRITE_CONFLICT' }) } },
      ]));
      expect(await call('assignments.read', company, { assignmentId }, { role: 'ceo', query: true }))
        .toMatchObject({ assignment: { origin: { messageId: 'offer' } }, version: 2 });
      const question = { itemId: 'sample', conversationId: 'editorial', messageId: 'need', recipient: author('pm'), body: '哪一份？' };
      const opened = await call('inbox.ask', role('ceo'), question, { role: 'ceo' });
      expect(opened).toMatchObject({ status: 'applied', result: { createdAtMs: expect.any(Number) } });
      const item = await call('inbox.read', company, { itemId: 'sample' }, { query: true, role: 'pm' });
      expect(item).toMatchObject({ itemId: 'sample', origin: { messageId: 'need' } });
      expect(opened).toHaveProperty('result', item);
      expect(await call('conversation.read', role('pm'), { conversationId: 'editorial' }, { query: true, role: 'pm' }))
        .toMatchObject({ itemIds: ['sample'], messages: [{ messageId: 'need' }] });
      const answer = { kind: 'answer', itemId: 'sample', messageId: 'answered', causeKind: 'message', causeId: 'need', body: '第二份' };
      const reply = () => call('inbox.reply', company, answer, { role: 'pm', version: 1, id: 'answer' });
      const answered = await reply();
      expect(answered).toEqual(await reply());
      const updated = await call('inbox.read', company, { itemId: 'sample' }, { query: true, role: 'ceo' });
      expect(updated).toMatchObject({ version: 2, updatedAtMs: expect.any(Number), responses: [{ mail: { messageId: 'answered' } }] });
      expect(answered).toHaveProperty('result', updated);
      const rule = { ruleId: 'proof', scope: { scope: 'business', companyId: company.companyId, businessId: 'business' },
        localTime: '2099-01-01T09:00', timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'skip', prompt: '开会' };
      expect(await call('wakeups.schedule', role('pm'), rule, { role: 'pm' })).toMatchObject({ status: 'applied' });
      expect(await call('wakeups.status', role('pm'), {}, { query: true, role: 'pm' }))
        .toMatchObject({ schedules: [{ rule }], waits: [], occurrences: [] });
      expect(await call('notifications.status', company, {}, { query: true })).toHaveProperty('settings');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  } finally {
    db.close();
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
