import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { WorldAddress, RoleAddress } from '@rawdesk/contracts/base';
import { proveWorldChain } from '../mailbox/mailbox-proof.js';

type Letter = { messageId: string; body: string };
const letter = (body: string): Letter => ({ messageId: randomUUID(), body });

async function observe<T>(file: string, _waitingFor: string, read: () => T | undefined): Promise<T> {
  let changed = Promise.withResolvers<void>();
  const progress = () => { changed.resolve(); changed = Promise.withResolvers<void>(); };
  const watcher = watch(dirname(file), { persistent: false }, progress);
  try {
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      await changed.promise;
    }
  } finally { watcher.close(); }
}

it('runs a new business from the owner through RAW, PM and a temporary worker and back with explicit Agent', async () => {
  await proveWorldChain(async ({ world, workspace, client, cfg }) => {
    const role = (roleId: string): RoleAddress => ({ ...world, roleId });
    const raw = role('raw'), pm = role('studio-pm'), leader = role('studio-leader');
    const scope = { scope: 'node', worldId: world.worldId, scopeId: 'studio' };
    const wire = (method: string, target: WorldAddress, params: object, commandId: string = randomUUID()) =>
      ({ protocolMajor: 1, method, target, params, commandId });
    const query = (name: string, target: WorldAddress, params = {}): Promise<any> => client.query(wire(name, target, params) as any);
    async function open(who: RoleAddress, input: Letter) {
      const file = join(cfg, who.roleId + '.jsonl');
      const prompt = await observe(file, who.roleId + ' 未收到「' + input.body + '」', () => {
        if (!existsSync(file)) return;
        const inputs: { id: string; body: string }[] = readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
        return inputs.find(item => (item.body.includes(input.body) || item.body.includes(JSON.stringify(input.body))) && item.body.includes(input.messageId))?.id;
      });
      async function invoke(method: string, params: object) {
        const id = randomUUID(), instruction = join(cfg, 'tool-' + prompt), reply = join(cfg, 'reply-' + id);
        writeFileSync(instruction + '.tmp', JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        renameSync(instruction + '.tmp', instruction);
        const response = await observe(reply, who.roleId + ' 未返回 ' + method, () =>
          existsSync(reply) ? JSON.parse(readFileSync(reply, 'utf8')) : undefined);
        expect(response.status, JSON.stringify(response.error)).toBe(200);
        return response;
      }
      async function call(name: string, target: WorldAddress, params: object, expectedVersion?: number, commandId: string = randomUUID()) {
        const response = await invoke('tools/call', { name, arguments: { commandId, target, params, expectedVersion } });
        const rpc = response.rpc;
        expect(rpc.error, name).toBeUndefined();
        return { isError: rpc.result.isError === true, value: JSON.parse(rpc.result.content[0].text) };
      }
      async function tool(name: string, target: WorldAddress, params: object, expectedVersion?: number, commandId: string = randomUUID()) {
        const { value } = await call(name, target, params, expectedVersion, commandId);
        expect(value.error, name + ' ' + JSON.stringify(value.error)).toBeUndefined();
        return value;
      }
      const inbox = await tool('conversation_read', who, {});
      const received = inbox.entries.find((e: any) => e.kind === 'message' && e.value.messageId === input.messageId)?.value;
      expect(received, who.roleId).toMatchObject(input);
      async function finish() {
        const history = await query('conversation.readRounds', who);
        const current = history.rounds.find((entry: any) => !entry.terminalSourceId);
        expect(current, who.roleId + ' live round').toBeDefined();
        const stream = client.subscribe(wire('activity.subscribe', world,
          { roleId: who.roleId, after: { commitSequence: history.position.watermark, atCommitEnd: true } }) as any)[Symbol.asyncIterator]();
        // The whole conversation from its start, so a letter deleted before this point still arrives as processed.
        const chat = client.subscribe(wire('conversation.subscribe', who, { conversationId: received.conversationId,
          after: { commitSequence: 0, atCommitEnd: true } }) as any)[Symbol.asyncIterator]();
        // Names the dependency that still holds the letter when the stream closes early.
        async function missing() {
          const status = await query('conversation.deliveryStatus', who, { commandId: received.commandId });
          const live = status.messages.find((m: any) => m.message.messageId === input.messageId);
          if (!live) return '信 ' + input.messageId + ' 已不在投递中，聊天订阅没收到它的 processed';
          return live.state === 'consumed' ? '信 ' + input.messageId + ' 已消费，缺少删除事务（记忆原文、原轮输入或跨机依赖未解除）'
            : '缺少 ' + who.roleId + ' 对信 ' + input.messageId + ' 的消费确认（当前 ' + live.state + '）';
        }
        let waitingFinish = true;
        const dumpMissing = async () => {
          if (!waitingFinish) return;
          waitingFinish = false;
          const detail = await missing().catch(err => 'missing() 查询失败: ' + String(err));
          console.error('world-chain failed:', detail);
        };
        onTestFinished(async ({ task }) => {
          if (task.result?.state === 'fail') await dumpMissing();
        });
        try {
          writeFileSync(join(cfg, 'finish-' + prompt), '');
          for (;;) {
            const rounds = await query('conversation.readRounds', who);
            if (rounds.rounds.some((r: any) => r.round.attemptId === current.round.attemptId && r.terminalSourceId)) break;
            if ((await stream.next()).done) throw Error('缺少轮次终态 ' + who.roleId);
          }
          for (;;) {
            const update = await chat.next();
            if (update.done) throw Error(await missing());
            if (update.value.entries.some((e: any) => e.kind === 'message' && e.value.messageId === input.messageId &&
              e.mailState === 'processed')) break;
          }
          waitingFinish = false;
        } catch (err) {
          await dumpMissing();
          throw err;
        } finally { await stream.return?.(); await chat.return?.(); }
        const status = await query('conversation.deliveryStatus', who, { commandId: received.commandId });
        expect(status.processed).toContainEqual({ messageId: input.messageId, conversationId: received.conversationId,
          completedPosition: { commitSequence: expect.any(Number), ordinal: expect.any(Number) } });
      }
      return { call, tool, finish, received, document: (body?: string) => invoke('fixture/document', { body }) };
    }
    const start = letter('请建工作室，交付一份验收记录。'), offer = letter('请 PM 核对需求并安排执行。');
    const welcome = letter('请 Leader 确认工作室就绪。'), ready = letter('工作室已就绪。');
    const accepted = letter('PM 已领单并安排执行。'), task = letter('请 Worker 核对样本甲。');
    const product = letter('样本甲核对通过。'), delivery = letter('PM 已验收样本甲。'), report = letter('工作室已交付验收记录。');
    const budget = () => query('budget.read', world, { scope: 'world', worldId: world.worldId });
    const openingBalance = (await budget()).world;
    async function deliverOnce(session: Awaited<ReturnType<typeof open>>, who: RoleAddress, assignmentId: string,
      claimVersion: number, result: Letter) {
      const commandId = randomUUID();
      const params = { assignmentId, claimVersion, ...result, artifacts: [] };
      const first = await session.tool('assignments_deliver', who, params, undefined, commandId);
      expect(await session.tool('assignments_deliver', who, params, undefined, commandId)).toEqual(first);
      expect(first.result).toMatchObject({ commandId, assignmentId, claimVersion, mail: { messageId: result.messageId } });
      return first;
    }
    const { deviceId, instanceId } = world;
    const registration = await client.command(wire('occupancy.registerAccount', world,
      { execution: { deviceId, instanceId }, driverId: 'claude', configRef: 'official', authMode: 'subscription' }) as any);
    expect(registration.status).toBe('applied');
    const accountRef = (registration as { result: { accountRef: string } }).result.accountRef;
    const home = (await query('agents.bindings', world)).roles.find((entry: any) => entry.role.roleId === raw.roleId);
    const bound = await client.command({ ...wire('occupancy.selectAgent', raw,
      { scope: home.scope, agent: { execution: { deviceId, instanceId }, driverId: 'claude' }, loginRef: accountRef, occupancyGeneration: home.occupancyGeneration }), expectedVersion: home.bindingVersion } as any);
    expect(bound.status).toBe('applied');
    const first = await client.command(wire('conversation.send', world, { ...start, workspace, recipients: [raw],
      conversationId: 'owner/raw' }) as any);
    expect(first).toMatchObject({ result: { deliveries: [{ status: 'pending' }] } });
    const ceo = await open(raw, start);
    for (const [kind, id, displayName] of [['node', 'studio', '工作室'], ['role', leader.roleId, 'Leader'], ['role', pm.roleId, 'PM']]) {
      await ceo.tool('organization_create', world,
        { kind, id, displayName, executionScope: scope, ...(kind === 'node' ? { carriesBudget: true, carriesCredentials: true } : {}) }, 0);
    }
    const parent = (await ceo.tool('assignments_dispatch', raw, { ...offer, ...scope, workspace, offeredTo: pm })).result.assignment;
    const offered = await query('conversation.read', pm);
    const offeredMsg = offered.entries.find((e: any) => e.kind === 'message' && e.value.messageId === offer.messageId);
    expect(offeredMsg?.value).toMatchObject({ ...offer, conversationId: parent.origin.conversationId });
    expect(offeredMsg?.deliveries).toContainEqual(expect.objectContaining({ messageId: offer.messageId, status: 'pending' }));
    // #26 rejects sending through the role's own owner/<roleId> conversation; peer hints still normalize to direct/[...].
    expect(await ceo.call('conversation_send', world, { ...welcome, workspace, recipients: [leader], conversationId: 'owner/raw' }, 0))
      .toMatchObject({ isError: true, value: { status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.conversationId' }, hint: '给老板的话直接写在这一轮的回复里' } });
    expect(await ceo.tool('conversation_send', world, { ...welcome, workspace, recipients: [leader] }, 0))
      .toMatchObject({ result: { conversationId: 'direct/["raw","studio-leader"]' } });
    await ceo.finish();
    const lead = await open(leader, welcome);
    expect(await lead.call('conversation_send', world, { ...ready, recipients: [] })).toMatchObject({
      isError: true, value: { status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: '给老板的话直接写在这一轮的回复里' },
    });
    await lead.finish();
    const manager = await open(pm, offer);
    const claim = async (session: typeof manager, who: RoleAddress, assignmentId: string) => {
      const listed = await session.tool('assignments_list', who, {});
      expect(listed.assignments).toContainEqual(expect.objectContaining({ assignmentId }));
      const original = await session.tool('assignments_read', world, { assignmentId });
      const receipt = await session.tool('assignments_claim', who, { assignmentId }, original.version);
      expect(receipt.result).toMatchObject({ assignmentId, commandId: receipt.commandId, claimant: { role: who } });
      return receipt;
    };
    const mainClaim = await claim(manager, pm, parent.assignmentId);
    await manager.tool('conversation_send', world, { ...accepted, recipients: [raw] }, manager.received.memberVersion);
    const spawned = (await manager.tool('organization_spawn_worker', pm, { baseRoleId: pm.roleId, displayName: '验收员' })).result;
    expect(spawned).toMatchObject({ scope: scope.scope, worldId: scope.worldId, scopeId: scope.scopeId, initiatorRole: pm });
    const worker: RoleAddress = spawned.role;
    const sub = (await manager.tool('assignments_dispatch', pm,
      { ...task, workspace, offeredTo: worker, conversationId: 'owner/raw', causeId: parent.assignmentId })).result.assignment;
    await manager.finish();
    const ack = await open(raw, accepted);
    expect(ack.received.conversationId).toBe(parent.origin.conversationId);
    await ack.finish();
    const executor = await open(worker, task);
    expect(sub.origin.conversationId).not.toBe('owner/raw');
    const workerClaim = await claim(executor, worker, sub.assignmentId);
    expect(executor.received).toMatchObject({ causeId: sub.assignmentId, body: task.body });
    const sourceRecord = ['# 样本甲验收记录', '核对项目：派单正文、收件人、原单号。', '结论：通过。', '子单 ' + sub.assignmentId].join('\n');
    const digest = createHash('sha256').update(sourceRecord).digest('hex');
    const document = await executor.document(sourceRecord);
    expect(document).toMatchObject({ body: sourceRecord, digest });
    product.body += '\n验收记录.md · SHA-256 ' + digest + '\n' + document.body;
    const subReceipt = await deliverOnce(executor, worker, sub.assignmentId, workerClaim.result.claimVersion, product);
    await executor.finish();
    const returned = await open(pm, product);
    expect(await returned.document()).toMatchObject({ body: sourceRecord, digest });
    expect(returned.received).toMatchObject({ causeId: sub.assignmentId, conversationId: sub.origin.conversationId });
    const subView = await returned.tool('assignments_read', world, { assignmentId: sub.assignmentId });
    expect(subView.claim.commandId).toBe(workerClaim.commandId);
    expect(subView.deliveries).toMatchObject([{ delivery: { deliveryId: subReceipt.result.deliveryId }, message: product }]);
    delivery.body += '\n子单交货回执 ' + subReceipt.commandId + '\n' + returned.received.body;
    const parentReceipt = await deliverOnce(returned, pm, parent.assignmentId, mainClaim.result.claimVersion, delivery);
    await returned.finish();
    const final = await open(raw, delivery);
    expect(await final.document()).toMatchObject({ body: sourceRecord, digest });
    expect(final.received).toMatchObject({ causeId: parent.assignmentId, conversationId: parent.origin.conversationId });
    const parentView = await final.tool('assignments_read', world, { assignmentId: parent.assignmentId });
    expect(parentView.claim.commandId).toBe(mainClaim.commandId);
    expect(parentView.deliveries).toMatchObject([{ delivery: { deliveryId: parentReceipt.result.deliveryId }, message: delivery }]);
    report.body += '\n原单交货回执 ' + parentReceipt.commandId + '\n' + final.received.body;
    expect(await final.call('conversation_send', world, { ...report, recipients: [] })).toMatchObject({
      isError: true, value: { status: 'failed',
        error: { code: 'INVALID_ARGUMENT', location: 'params.recipients' }, hint: '给老板的话直接写在这一轮的回复里' },
    });
    await final.finish();
    for (const params of [{}, { scope }]) {
      const bindings = (await query('agents.bindings', world, params)).roles;
      for (const who of [leader, pm, worker]) expect(bindings).toContainEqual(expect.objectContaining({
        role: who, scope, source: 'explicit', bindingVersion: 1,
        selection: expect.objectContaining({ accountRef, driverId: 'claude' }),
      }));
    }

    for (const [who, letters, assignments] of [
      [raw, [start, offer, welcome, accepted, delivery], [parent]],
      [leader, [welcome], []], [pm, [offer, accepted, task, product, delivery], [parent, sub]],
      [worker, [task, product], [sub]],
    ] as const) {
      const page = await query('conversation.read', who);
      const history = await query('conversation.readRounds', who);
      const items = history.rounds.flatMap((entry: any) => entry.items);
      for (const item of letters) {
        const entry = page.entries.find((e: any) => e.kind === 'message' && e.value.messageId === item.messageId);
        const mail = entry?.value;
        expect(mail).toMatchObject(item);
        if (mail.sender.kind === 'role' && mail.sender.subjectId === who.roleId) {
          expect(items).toContainEqual(expect.objectContaining({ activity: { kind: 'speech', speechSource: 'message' },
            ...item, recipients: mail.recipients, conversationId: mail.conversationId }));
        }
        expect(entry.mailState, item.body).toBe('processed');
      }
      const work = await query('assignments.list', who);
      for (const { assignmentId } of assignments) expect(work.assignments).toContainEqual(expect.objectContaining({ assignmentId }));
      expect(history.rounds.some((entry: any) => entry.terminalSourceId && entry.round.role.roleId === who.roleId)).toBe(true);
    }
    // #18: the public round view exposes committed sends and #26 round replies.
    const history = await query('conversation.readRounds', raw);
    const items = history.rounds.flatMap((r: any) => r.items);
    expect(items).toContainEqual(expect.objectContaining({ activity: { kind: 'speech', speechSource: 'message' },
      body: welcome.body, messageId: welcome.messageId, recipients: [leader], conversationId: 'direct/["raw","studio-leader"]' }));
    expect(items).toContainEqual(expect.objectContaining({ activity: { kind: 'speech', speechSource: 'reply' },
      conversationId: 'owner/raw' }));
    for (const [original, result] of [[parent, delivery], [sub, product]] as const) {
      const work = await query('assignments.read', world, { assignmentId: original.assignmentId });
      expect(work.claim).toMatchObject({ claimant: { role: original.offeredTo } });
      expect(work.deliveries).toHaveLength(1);
      expect(work.deliveries).toContainEqual(expect.objectContaining({
        delivery: expect.objectContaining({ assignmentId: original.assignmentId }),
        message: expect.objectContaining(result), recordId: expect.any(String),
      }));
    }
    const owner = await query('conversation.read', raw, { conversationId: 'owner/raw' });
    expect(owner.entries.filter((e: any) => e.kind === 'roundReply').length).toBeGreaterThanOrEqual(1);
    const ownerMessages = owner.entries.filter((e: any) => e.kind === 'message').map((e: any) => e.value.messageId);
    expect(ownerMessages).toEqual([start.messageId]);
    expect(ownerMessages).not.toContain(report.messageId);
    expect(ownerMessages).not.toContain(offer.messageId);
    const closingBalance = (await budget()).world;
    expect(closingBalance.reserved).toBe(0);
    expect(closingBalance.used).toBe(openingBalance.used);
    if (process.env.RAWDESK_F07_PROOF === '1') console.info(JSON.stringify({ source: 'explicit', parent: parent.assignmentId,
      mainClaim: mainClaim.commandId, sub: sub.assignmentId, workerClaim: workerClaim.commandId,
      subReceipt: subReceipt.commandId, parentReceipt: parentReceipt.commandId,
      ownerMessageId: report.messageId, ownerBody: report.body, pmBody: manager.received.body, workerBody: executor.received.body,
      openingBalance, closingBalance }));
  });
}, 15_000);
