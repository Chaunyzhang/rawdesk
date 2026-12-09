import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { runMailbox } from '../stage-2/task-wire/mailbox-proof.js';

const program = fileURLToPath(new URL('./vendor.cjs', import.meta.url));
const rows = (db: DatabaseSync, sql: string, ...args: string[]) => db.prepare(sql).all(...args).map(row => JSON.parse(String(row.value_json)));
const attempt = (db: DatabaseSync, id: string) => rows(db, "SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?", id)[0];
const replies = (db: DatabaseSync) => rows(db, `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
  AND value_json->>'$.kind'='reply' ORDER BY commit_sequence`).map(row => ({ body: row.body, attemptId: row.round.attemptId, conversationId: row.conversationId }));

// Engine, supervisor dispatch, driver host, tree proxy and the fake CLI run as real processes.
type Fixture = { client: { query(request: never): Promise<unknown>; command(request: never): Promise<{ status?: string }> };
  role: { roleId: string }; root: string; db: DatabaseSync; parent: string; adopted: string; send(messageId: string): Promise<void> };
async function ownTurn(mode: 'adopt' | 'interrupt' | 'sequence', check: (f: Fixture) => Promise<void>) {
  await runMailbox('i27-' + mode, { driver: 'claude', program, async run(f) {
    const { client, world, role, workspace, scope, root, db } = f;
    writeFileSync(join(root, 'i27-mode'), mode);
    const conversationId = 'owner/' + role.roleId;
    const send = async (messageId: string) => {
      const receipt = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'conversation.send', target: world,
        params: { ...scope, workspace, recipients: [role], mentions: [role], messageId, conversationId, body: messageId } } as never);
      expect(receipt.status).toBe('received');
    };
    await send('i27-start');
    // Round A replies and ends while its background subagent still runs.
    await vi.waitFor(() => expect(replies(db).map(r => r.body)).toEqual(['收到']), { timeout: 15_000, interval: 20 });
    const parent = replies(db)[0]!.attemptId;
    await vi.waitFor(() => expect(attempt(db, parent)?.terminalSourceId).toBeTruthy(), { timeout: 5000, interval: 20 });
    writeFileSync(join(root, 'child-done'), '');
    await vi.waitFor(() => expect(rows(db, "SELECT value_json FROM current_rows WHERE domain='execution.vendorTurn'")).toEqual([
      expect.objectContaining({ state: 'adopted', parentRound: expect.objectContaining({ attemptId: parent }), cause: expect.objectContaining({ taskIds: ['bg-1'] }) })]),
    { timeout: 8000, interval: 20 });
    const adopted = rows(db, "SELECT value_json FROM current_rows WHERE domain='execution.vendorTurn'")[0]!.adoptedAttemptId as string;
    await check({ ...f, parent, adopted, send } as unknown as Fixture);
  } });
}

it.runIf(process.platform === 'darwin')('adopts the CLI\'s own turn after a background subagent as a round with its reply in the owner chat', async () => {
  await ownTurn('adopt', async ({ client, role, db, parent, adopted }) => {
    await vi.waitFor(() => expect(attempt(db, adopted)?.terminalSourceId).toBeTruthy(), { timeout: 8000, interval: 20 });
    expect(replies(db)).toEqual([
      { body: '收到', attemptId: parent, conversationId: 'owner/' + role.roleId },
      { body: '总结', attemptId: adopted, conversationId: 'owner/' + role.roleId },
    ]);
    expect(attempt(db, adopted)).toMatchObject({ inputState: 'consumed', tree: attempt(db, parent).tree });
    const history = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'conversation.readRounds', target: role,
      params: { attemptId: adopted } } as never) as { rounds: { vendorTurn?: object; items: { body: string; activity: { kind: string } }[] }[] };
    expect(history.rounds[0]!.vendorTurn).toMatchObject({ disposition: 'adopted', taskIds: ['bg-1'], parentRound: expect.objectContaining({ attemptId: parent }) });
    expect(history.rounds[0]!.items).toContainEqual(expect.objectContaining({ body: '总结', activity: expect.objectContaining({ kind: 'speech' }) }));
    // The parent keeps only its own speech: the turn's speech is on the adopted round.
    const before = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'conversation.readRounds', target: role,
      params: { attemptId: parent } } as never) as { rounds: { items: { body: string }[] }[] };
    expect(before.rounds[0]!.items.map(item => item.body)).not.toContain('总结');
  });
}, 30_000);

it.runIf(process.platform === 'darwin')('lets the owner interrupt the adopted round while the CLI\'s own turn runs', async () => {
  await ownTurn('interrupt', async ({ client, role, root, db, adopted }) => {
    await vi.waitFor(() => {
      expect(attempt(db, adopted)?.state).toBe('inRound');
      expect(existsSync(join(root, 'own-turn-spoke'))).toBe(true);
      expect(rows(db, "SELECT value_json FROM current_rows WHERE domain='execution.cancelReady' AND id=?", adopted)).toHaveLength(1);
    }, { timeout: 8000, interval: 20 });
    const round = attempt(db, adopted).binding.round;
    const stop = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.interrupt', target: role,
      params: { round } } as never);
    expect('error' in stop).toBe(false);
    await vi.waitFor(() => expect(attempt(db, adopted)?.terminalSourceId).toBeTruthy(), { timeout: 8000, interval: 20 });
    expect(existsSync(join(root, 'interrupt-received'))).toBe(true);
    const history = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'conversation.readRounds', target: role,
      params: { attemptId: adopted } } as never) as { rounds: { items: { body: string; activity: { kind: string } }[] }[] };
    expect(history.rounds[0]!.items).toContainEqual(expect.objectContaining({ body: '总结', activity: expect.objectContaining({ kind: 'speech' }) }));
  });
}, 30_000);

it.runIf(process.platform === 'darwin')('adopts a second turn of the CLI\'s own after the first, then answers the owner\'s next letter as usual (review #1)', async () => {
  await ownTurn('sequence', async ({ role, root, db, parent, adopted, send }) => {
    await vi.waitFor(() => expect(attempt(db, adopted)?.terminalSourceId).toBeTruthy(), { timeout: 8000, interval: 20 });
    writeFileSync(join(root, 'child-2-done'), '');
    const turns = () => rows(db, "SELECT value_json FROM current_rows WHERE domain='execution.vendorTurn' ORDER BY commit_sequence");
    await vi.waitFor(() => {
      expect(turns()).toHaveLength(2);
      expect(turns()[1]).toMatchObject({ state: 'adopted', cause: expect.objectContaining({ taskIds: ['bg-2'] }) });
      expect(attempt(db, turns()[1]!.adoptedAttemptId)?.terminalSourceId).toBeTruthy();
    }, { timeout: 8000, interval: 20 });
    const second = turns()[1]!.adoptedAttemptId as string;
    // The role is free again: the owner's next letter opens a round on the same tree.
    await send('after-own-turns');
    await vi.waitFor(() => expect(replies(db).map(r => r.body)).toEqual(['收到', '总结', '总结二', '回信']), { timeout: 8000, interval: 20 });
    const next = replies(db)[3]!.attemptId;
    expect(replies(db).map(r => r.attemptId)).toEqual([parent, adopted, second, next]);
    expect(new Set([parent, adopted, second, next]).size).toBe(4);
    expect(attempt(db, next).tree).toEqual(attempt(db, parent).tree);
    expect(replies(db).every(r => r.conversationId === 'owner/' + role.roleId)).toBe(true);
  });
}, 30_000);

it.runIf(process.platform === 'darwin')('keeps a foreground subagent\'s waiting approval open once it goes to the background and its round ends, then runs its later calls through the owner\'s approvals (6.6)', async () => {
  await runMailbox('i27-approval', { driver: 'claude', program, tools: true, async run({ client, world, role, workspace, scope, root, db, authorise }) {
    writeFileSync(join(root, 'i27-mode'), 'approval');
    await authorise('approvals.setRules', 'approvals.rules:' + world.worldId, { rules: [{ ruleId: 'write', operation: 'Write' }] }, 0);
    const receipt = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'conversation.send', target: world,
      params: { ...scope, workspace, recipients: [role], mentions: [role], messageId: 'i27-start', conversationId: 'owner/' + role.roleId,
        body: 'i27-start' } } as never);
    expect(receipt.status).toBe('received');
    const actions = () => rows(db, "SELECT value_json FROM current_rows WHERE domain='approvals.action' ORDER BY commit_sequence");
    const view = async () => ((await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query', target: world,
      params: { roleId: role.roleId } } as never)) as { events: { kind: string; data: any }[] }).events.find(e => e.kind === 'activity.roleSnapshot')!.data;
    const card = async (action: any) => (await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'approvals.read', target: world,
      params: { approvalId: 'approval/' + action.binding.actionId } } as never)) as { approval: { state: string }; version: number };
    const approve = async (action: any) => {
      const approvalId = 'approval/' + action.binding.actionId;
      const { approval, version } = await card(action);
      expect(approval.state).toBe('pending');
      await authorise('approvals.approve', approvalId, { approvalId, actionId: action.binding.actionId, bindingDigest: action.bindingDigest }, version);
    };
    const answers = () => existsSync(join(root, 'hook-answers'))
      ? readFileSync(join(root, 'hook-answers'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    const subagent = (v: any) => v.resources.find((r: any) => r.resource.kind === 'subagent' && r.resource.child.taskId === 'bg-1');

    // The foreground subagent's Write waits on a card while its round is still open.
    await vi.waitFor(() => expect(actions()).toHaveLength(1), { timeout: 15_000, interval: 20 });
    expect(actions()[0]!.binding.request).toMatchObject({ kind: 'vendor', vendorRequestId: 'hook-w-1', toolCallId: 'w-1' });
    const parent = actions()[0]!.binding.request.target.round.attemptId as string;
    expect(attempt(db, parent)?.terminalSourceId).toBeFalsy();

    // The CLI moves it to the background and the round ends. The card stays open, now the subagent's.
    writeFileSync(join(root, 'background'), '');
    await vi.waitFor(() => expect(attempt(db, parent)?.terminalSourceId).toBeTruthy(), { timeout: 8000, interval: 20 });
    expect(replies(db)).toMatchObject([{ body: '收到', attemptId: parent }]);
    expect((await card(actions()[0])).approval.state).toBe('pending');
    expect(answers()).toEqual([]);
    const ended = await view();
    const child = ended.children.find((c: any) => c.child.taskId === 'bg-1');
    expect(child).toMatchObject({ target: { round: expect.objectContaining({ attemptId: parent }) } });
    expect(ended.blockingCalls).toContainEqual(expect.objectContaining({ kind: 'approval', requestId: 'hook-w-1', subagentId: child.subagentId,
      target: expect.objectContaining({ round: expect.objectContaining({ attemptId: parent }) }) }));
    expect(subagent(ended)).toMatchObject({ resource: { subagentId: child.subagentId, state: 'live' } });
    expect(subagent(ended).end).toBeUndefined();

    // Approved after the round ended, the Write runs. The Read that follows is not listed and opens no card; the next Write does.
    await approve(actions()[0]);
    await vi.waitFor(() => expect(actions()).toHaveLength(2), { timeout: 8000, interval: 20 });
    expect(readFileSync(join(root, 'wrote-w-1'), 'utf8')).toBe('one');
    expect(answers()).toEqual([{ id: 'w-1', decision: 'allow' }, { id: 'r-1', decision: 'none' }]);
    expect(actions()[1]!.binding.request).toMatchObject({ vendorRequestId: 'hook-w-2', toolCallId: 'w-2',
      target: expect.objectContaining({ round: expect.objectContaining({ attemptId: parent }) }) });
    await vi.waitFor(async () => expect((await view()).blockingCalls).toContainEqual(expect.objectContaining({ kind: 'approval',
      requestId: 'hook-w-2', subagentId: child.subagentId })), { timeout: 8000, interval: 20 });

    // Approved, it runs; the subagent ends and nothing blocks the role any more.
    await approve(actions()[1]);
    await vi.waitFor(() => expect(replies(db).map(r => r.body)).toEqual(['收到', '总结']), { timeout: 8000, interval: 20 });
    expect(readFileSync(join(root, 'wrote-w-2'), 'utf8')).toBe('two');
    expect(answers()).toEqual([{ id: 'w-1', decision: 'allow' }, { id: 'r-1', decision: 'none' }, { id: 'w-2', decision: 'allow' }]);
    expect(actions()).toHaveLength(2);
    await vi.waitFor(async () => {
      const done = await view();
      expect(done.blockingCalls).toEqual([]);
      expect(done.children).toContainEqual(expect.objectContaining({ subagentId: child.subagentId }));
      expect(subagent(done).end).toMatchObject({ kind: 'terminal' });
    }, { timeout: 8000, interval: 20 });
  } });
}, 30_000);
