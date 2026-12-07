import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { CompanyAddress, RoleAddress } from '@rawdesk/contracts/base';
import { proveCompanyChain } from '../stage-2/task-wire/mailbox-proof.js';

type Letter = { messageId: string; body: string };
const letter = (body: string): Letter => ({ messageId: randomUUID(), body });

async function observe<T>(file: string, label: string, read: () => T | undefined): Promise<T> {
  let changed = Promise.withResolvers<void>();
  const progress = () => { changed.resolve(); changed = Promise.withResolvers<void>(); };
  watchFile(file, { interval: 15 }, progress);
  const timer = setTimeout(() => changed.reject(Error(label)), 6500);
  try {
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      await changed.promise;
    }
  } finally { clearTimeout(timer); unwatchFile(file, progress); }
}

it.each(['legacy', 'explicit'] as const)('runs a new business from the owner through RAW, PM and a temporary worker and back with Agent source %s', async source => {
  await proveCompanyChain(async ({ company, workspace, client, cfg }) => {
    const role = (roleId: string): RoleAddress => ({ ...company, roleId });
    const raw = role('ceo'), pm = role('studio-pm'), leader = role('studio-leader');
    const scope = { scope: 'business', companyId: company.companyId, businessId: 'studio' };
    const wire = (method: string, target: CompanyAddress, params: object, commandId: string = randomUUID()) =>
      ({ protocolMajor: 1, method, target, params, commandId });
    const query = (name: string, target: CompanyAddress, params = {}): Promise<any> => client.query(wire(name, target, params) as any);
    async function open(who: RoleAddress, input: Letter) {
      const file = join(cfg, who.roleId + '.jsonl');
      const prompt = await observe(file, who.roleId + ' 未收到「' + input.body + '」', () => {
        if (!existsSync(file)) return;
        const inputs: { id: string; body: string }[] = readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
        return inputs.find(item => item.body.includes(input.body) && item.body.includes(input.messageId))?.id;
      });
      async function tool(name: string, target: CompanyAddress, params: object, expectedVersion?: number) {
        const id = randomUUID(), instruction = join(cfg, 'tool-' + prompt), reply = join(cfg, 'reply-' + id);
        writeFileSync(instruction + '.tmp', JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name,
          arguments: { commandId: randomUUID(), target, params, expectedVersion } } }));
        renameSync(instruction + '.tmp', instruction);
        const response = await observe(reply, who.roleId + ' 未返回 ' + name, () =>
          existsSync(reply) ? JSON.parse(readFileSync(reply, 'utf8')) : undefined);
        expect(response.status, name).toBe(200);
        const rpc = response.rpc;
        expect(rpc.error, name).toBeUndefined();
        const value = JSON.parse(rpc.result.content[0].text);
        expect(value.error, name + ' ' + JSON.stringify(value.error)).toBeUndefined();
        return value;
      }
      const inbox = await tool('conversation_read', who, {});
      const received = inbox.messages.find((item: Letter) => item.messageId === input.messageId);
      expect(received, who.roleId).toMatchObject(input);
      async function finish() {
        const history = await query('conversation.readRounds', who);
        const current = history.rounds.find((entry: any) => !entry.terminalSourceId);
        expect(current, who.roleId + ' live round').toBeDefined();
        const stream = client.subscribe(wire('activity.subscribe', company,
          { roleId: who.roleId, afterSequence: history.position.watermark }) as any)[Symbol.asyncIterator]();
        const deadline = AbortSignal.timeout(5000);
        const cancel = () => { void stream.return?.(); };
        deadline.addEventListener('abort', cancel);
        try {
          writeFileSync(join(cfg, 'finish-' + prompt), '');
          for (;;) {
            const rounds = await query('conversation.readRounds', who);
            if (rounds.rounds.some((r: any) => r.round.attemptId === current.round.attemptId && r.terminalSourceId)) break;
            if (deadline.aborted || (await stream.next()).done) throw Error('缺少轮次终态 ' + who.roleId);
          }
        } finally { deadline.removeEventListener('abort', cancel); await stream.return?.(); }
        const status = await query('conversation.deliveryStatus', who, { commandId: received.commandId });
        expect(status.messages).toContainEqual(expect.objectContaining({ state: 'consumed',
          message: expect.objectContaining({ messageId: input.messageId }), evidenceRef: expect.any(String) }));
      }
      return { tool, finish, received };
    }
    const start = letter('请建工作室，交付一份验收记录。'), offer = letter('请 PM 核对需求并安排执行。');
    const welcome = letter('请 Leader 确认工作室就绪。'), ready = letter('工作室已就绪。');
    const accepted = letter('PM 已领单并安排执行。'), task = letter('请 Worker 核对样本甲。');
    const product = letter('样本甲核对通过。'), delivery = letter('PM 已验收样本甲。'), report = letter('工作室已交付验收记录。');
    let accountRef = 'legacy-agent';
    if (source === 'explicit') {
      const { deviceId, instanceId } = company;
      const registration = await client.command(wire('occupancy.registerAccount', company,
        { execution: { deviceId, instanceId }, driverId: 'claude', configRef: 'official', authMode: 'subscription' }) as any);
      expect(registration.status).toBe('applied');
      accountRef = (registration as { result: { accountRef: string } }).result.accountRef;
      const home = (await query('agents.bindings', company)).roles.find((entry: any) => entry.role.roleId === raw.roleId);
      const bound = await client.command({ ...wire('occupancy.bindAccount', raw,
        { scope: home.scope, selection: { accountRef }, occupancyGeneration: home.occupancyGeneration }), expectedVersion: home.bindingVersion } as any);
      expect(bound.status).toBe('applied');
    }
    const first = await client.command(wire('conversation.send', company, { ...start, workspace, recipients: [raw],
      conversationId: 'owner/ceo' }) as any);
    expect(first).toMatchObject({ result: { deliveries: [{ status: 'pending' }] } });
    const ceo = await open(raw, start);
    for (const [kind, id, displayName] of [['node', 'studio', '工作室'], ['role', leader.roleId, 'Leader'], ['role', pm.roleId, 'PM']]) {
      await ceo.tool('organization_create', company, { kind, id, displayName, executionScope: scope }, 0);
    }
    const parent = (await ceo.tool('assignments_dispatch', raw, { ...offer, workspace, offeredTo: pm })).result.assignment;
    const offered = await query('conversation.read', pm);
    expect(offered.messages).toContainEqual(expect.objectContaining({ ...offer, conversationId: parent.origin.conversationId }));
    expect(offered.deliveries).toContainEqual(expect.objectContaining({ messageId: offer.messageId, status: 'pending' }));
    await ceo.tool('conversation_send', company, { ...welcome, workspace, recipients: [leader], conversationId: 'owner/ceo' }, 0);
    await ceo.finish();
    const lead = await open(leader, welcome);
    expect(await lead.tool('conversation_send', company, { ...ready, recipients: [] })).toMatchObject({ result: { deliveries: [] } });
    await lead.finish();
    const manager = await open(pm, offer);
    const claim = async (session: typeof manager, who: RoleAddress, assignmentId: string) => {
      const listed = await session.tool('assignments_list', who, {});
      expect(listed.assignments).toContainEqual(expect.objectContaining({ assignmentId }));
      const original = await session.tool('assignments_read', company, { assignmentId });
      return (await session.tool('assignments_claim', who, { assignmentId }, original.version)).result.claimVersion;
    };
    const mainClaim = await claim(manager, pm, parent.assignmentId);
    await manager.tool('conversation_send', company, { ...accepted, recipients: [raw] }, manager.received.memberVersion);
    const spawned = (await manager.tool('organization_spawn_worker', pm, { presetRoleKey: 'worker', displayName: '验收员' })).result;
    expect(spawned).toMatchObject({ businessId: scope.businessId, parent: pm });
    const worker: RoleAddress = spawned.role;
    const sub = (await manager.tool('assignments_dispatch', pm,
      { ...task, workspace, offeredTo: worker, conversationId: 'owner/ceo', causeId: parent.assignmentId })).result.assignment;
    await manager.finish();
    const ack = await open(raw, accepted);
    expect(ack.received.conversationId).toBe(parent.origin.conversationId);
    await ack.finish();
    const executor = await open(worker, task);
    expect(sub.origin.conversationId).not.toBe('owner/ceo');
    const workerClaim = await claim(executor, worker, sub.assignmentId);
    await executor.tool('assignments_deliver', worker,
      { assignmentId: sub.assignmentId, claimVersion: workerClaim, ...product, artifacts: [] });
    await executor.finish();
    const returned = await open(pm, product);
    expect(returned.received).toMatchObject({ causeId: sub.assignmentId, conversationId: sub.origin.conversationId });
    await returned.tool('assignments_deliver', pm,
      { assignmentId: parent.assignmentId, claimVersion: mainClaim, ...delivery, artifacts: [] });
    await returned.finish();
    const final = await open(raw, delivery);
    expect(final.received).toMatchObject({ causeId: parent.assignmentId, conversationId: parent.origin.conversationId });
    expect(await final.tool('conversation_send', company, { ...report, recipients: [] })).toMatchObject({ result: { deliveries: [] } });
    await final.finish();
    for (const params of [{}, { scope }]) {
      const bindings = (await query('agents.bindings', company, params)).roles;
      for (const who of [leader, pm, worker]) expect(bindings).toContainEqual(expect.objectContaining({
        role: who, scope, source, bindingVersion: source === 'explicit' ? 1 : 0,
        selection: expect.objectContaining({ accountRef, driverId: 'claude' }),
      }));
    }

    for (const [who, letters, assignments] of [
      [raw, [start, offer, welcome, accepted, delivery, report], [parent]],
      [leader, [welcome, ready], []], [pm, [offer, accepted, task, product, delivery], [parent, sub]],
      [worker, [task, product], [sub]],
    ] as const) {
      const page = await query('conversation.read', who);
      for (const item of letters) {
        const mail = page.messages.find((m: Letter) => m.messageId === item.messageId);
        expect(mail).toMatchObject(item);
        for (const recipient of mail.recipients) expect(page.deliveries).toContainEqual(expect.objectContaining({
          messageId: item.messageId, recipient, status: 'consumed',
        }));
      }
      const work = await query('assignments.list', who);
      for (const { assignmentId } of assignments) expect(work.assignments).toContainEqual(expect.objectContaining({ assignmentId }));
      const history = await query('conversation.readRounds', who);
      expect(history.rounds.some((entry: any) => entry.terminalSourceId && entry.round.role.roleId === who.roleId)).toBe(true);
    }
    for (const [original, result] of [[parent, delivery], [sub, product]] as const) {
      const work = await query('assignments.read', company, { assignmentId: original.assignmentId });
      expect(work.claim).toMatchObject({ claimant: { role: original.offeredTo } });
      expect(work.deliveries).toContainEqual(expect.objectContaining({
        delivery: expect.objectContaining({ assignmentId: original.assignmentId }),
        message: expect.objectContaining(result), recordId: expect.any(String),
      }));
    }
    const owner = await query('conversation.read', raw, { conversationId: 'owner/ceo' });
    expect(owner.messages).toContainEqual(expect.objectContaining({ ...report, recipients: [] }));
    expect(owner.messages.map((item: Letter) => item.messageId)).not.toContain(offer.messageId);
  });
}, 29_000);
