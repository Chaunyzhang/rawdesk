import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { InboxSnapshot } from '@rawdesk/contracts/owner';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runMailbox } from '../stage-2/task-wire/mailbox-proof.js';

const program = fileURLToPath(new URL('./adopt-vendor.cjs', import.meta.url));
const macTest = it.runIf(process.platform === 'darwin');

type Harness = Parameters<Extract<Parameters<typeof runMailbox>[1], { run: unknown }>['run']>[0];
type RoundItem = { body: string; activity: { kind: string } };
type RoundView = { round: { attemptId: string; sessionId: string; role: RoleAddress }; state: string; terminalSourceId?: string;
  vendorTurn?: { disposition: string; taskIds: string[]; parentRound: { attemptId: string } }; items: RoundItem[] };

let f!: Harness;
const done = Promise.withResolvers<void>();
let runner!: Promise<void>;

if (process.platform === 'darwin') {
  beforeAll(async () => {
    const ready = Promise.withResolvers<Harness>();
    runner = runMailbox('i27-shared', {
      driver: 'claude',
      program,
      tools: true,
      async run(ctx) {
        ready.resolve(ctx);
        await done.promise;
      },
    });
    void runner.catch(err => ready.reject(err));
    f = await ready.promise;
  }, 15_000);

  afterAll(async () => {
    done.resolve();
    await runner;
  }, 15_000);
}

const sendTo = async (target: RoleAddress, messageId: string) => {
  const receipt = await f.client.command({
    protocolMajor: 1,
    commandId: randomUUID(),
    method: 'conversation.send',
    target: f.world,
    params: { ...f.scope, workspace: f.workspace, recipients: [target], mentions: [target], messageId,
      conversationId: 'owner/' + target.roleId, body: messageId },
  } as never);
  expect(receipt.status).toBe('received');
};

const readOwnerReplies = async (target: RoleAddress) => {
  const snap = await f.query('conversation.read', target, { conversationId: 'owner/' + target.roleId }) as {
    entries: Array<{ kind: string; value: { body: string; round: { attemptId: string; role: RoleAddress }; conversationId: string } }>;
  };
  return snap.entries
    .filter(e => e.kind === 'roundReply' && e.value.round.role.roleId === target.roleId)
    .map(e => ({ body: e.value.body, attemptId: e.value.round.attemptId, conversationId: e.value.conversationId }));
};

const readRounds = async (target: RoleAddress, attemptId?: string) => {
  const res = await f.query('conversation.readRounds', target, attemptId ? { attemptId } : {}) as { rounds: RoundView[] };
  return res.rounds;
};

const roleView = async (target: RoleAddress) => {
  const res = await f.query('activity.query', f.world, { roleId: target.roleId }) as { events: Array<{ kind: string; data: any }> };
  return res.events.find(e => e.kind === 'activity.roleSnapshot')!.data;
};

let seqParent!: RoundView;
let seqAdopted!: RoundView;

async function ensureSequenceFirstTurn() {
  if (seqAdopted) return { parent: seqParent, adopted: seqAdopted };
  writeFileSync(join(f.root, 'i27-mode-' + f.role.roleId), 'sequence');
  await sendTo(f.role, 'i27-start-' + f.role.roleId);
  await f.waitUntil('first round reply and terminal', async () => {
    const replies = await readOwnerReplies(f.role);
    expect(replies.map(r => r.body)).toEqual(['收到']);
    const rounds = await readRounds(f.role);
    expect(rounds[0]?.terminalSourceId).toBeTruthy();
    seqParent = rounds[0]!;
  });
  writeFileSync(join(f.root, 'child-done-' + f.role.roleId), '');
  await f.waitUntil('first adopted turn completed', async () => {
    const rounds = await readRounds(f.role);
    const adopted = rounds.find(r => r.vendorTurn?.parentRound.attemptId === seqParent.round.attemptId);
    expect(adopted?.terminalSourceId).toBeTruthy();
    expect(adopted?.vendorTurn).toMatchObject({ disposition: 'adopted', taskIds: ['bg-1'], parentRound: { attemptId: seqParent.round.attemptId } });
    seqAdopted = adopted!;
  });
  return { parent: seqParent, adopted: seqAdopted };
}

macTest('adopts the CLI\'s own turn after a background subagent as a round with its reply in the owner chat', async () => {
  const { parent, adopted } = await ensureSequenceFirstTurn();
  await f.waitUntil('adopted speech in owner chat', async () => {
    const replies = await readOwnerReplies(f.role);
    expect(replies.map(r => r.body)).toEqual(['收到', '总结']);
  });
  expect(adopted.round.sessionId).toBe(parent.round.sessionId);
  expect(adopted.items).toContainEqual(expect.objectContaining({ body: '总结', activity: expect.objectContaining({ kind: 'speech' }) }));
  const parentHistory = await readRounds(f.role, parent.round.attemptId);
  expect(parentHistory[0]!.items.map(i => i.body)).not.toContain('总结');
}, 10_000);

macTest('adopts a second turn of the CLI\'s own after the first, then answers the owner\'s next letter as usual', async () => {
  const { parent, adopted } = await ensureSequenceFirstTurn();
  writeFileSync(join(f.root, 'child-2-done-' + f.role.roleId), '');
  const second = await f.waitUntil('second adopted turn completed', async () => {
    const rounds = await readRounds(f.role);
    const hit = rounds.find(r => r.round.attemptId !== adopted.round.attemptId &&
      r.vendorTurn?.disposition === 'adopted' && r.vendorTurn.taskIds.includes('bg-2'));
    expect(hit?.terminalSourceId).toBeTruthy();
    return hit!;
  });
  await sendTo(f.role, 'after-own-turns');
  await f.waitUntil('follow-up owner reply completed', async () => {
    const replies = await readOwnerReplies(f.role);
    expect(replies.map(r => r.body)).toEqual(['收到', '总结', '总结二', '回信']);
  });
  const rounds = await readRounds(f.role);
  const next = rounds.at(-1)!;
  expect(next.terminalSourceId).toBeTruthy();
  expect(new Set([parent.round.attemptId, adopted.round.attemptId, second.round.attemptId, next.round.attemptId]).size).toBe(4);
  expect(next.round.sessionId).toBe(parent.round.sessionId);
}, 10_000);

macTest('lets the owner interrupt the adopted round while the CLI\'s own turn runs', async () => {
  const target = f.roleFor('leader');
  await f.select(target, f.accountRef);
  writeFileSync(join(f.root, 'i27-mode-' + target.roleId), 'interrupt');
  await sendTo(target, 'i27-start-' + target.roleId);
  const parent = await f.waitUntil('interrupt role first round terminal', async () => {
    const rounds = await readRounds(target);
    expect(rounds[0]?.terminalSourceId).toBeTruthy();
    return rounds[0]!;
  });
  writeFileSync(join(f.root, 'child-done-' + target.roleId), '');
  const spokeFile = join(f.root, 'own-turn-spoke-' + target.roleId);
  const adopted = await f.waitUntil('adopted turn cancelReady while running', async () => {
    const rounds = await readRounds(target);
    const live = rounds.find(r => r.vendorTurn?.parentRound.attemptId === parent.round.attemptId);
    expect(live).toBeDefined();
    expect(existsSync(spokeFile)).toBe(true);
    expect(f.hasCancelReady(live!.round.attemptId)).toBe(true);
    const view = await roleView(target);
    expect(view.attemptState).toBe('inRound');
    return live!.round;
  }, { files: [spokeFile] });
  const stop = await f.client.command({
    protocolMajor: 1,
    commandId: randomUUID(),
    method: 'occupancy.interrupt',
    target,
    params: { round: adopted },
  } as never);
  expect('error' in stop).toBe(false);
  await f.waitUntil('interrupted adopted turn terminal', async () => {
    const [doneRound] = await readRounds(target, adopted.attemptId);
    expect(doneRound?.terminalSourceId).toBeTruthy();
  });
  expect(existsSync(join(f.root, 'interrupt-received-' + target.roleId))).toBe(true);
  const [history] = await readRounds(target, adopted.attemptId);
  expect(history!.items).toContainEqual(expect.objectContaining({ body: '总结', activity: expect.objectContaining({ kind: 'speech' }) }));
}, 10_000);

macTest('keeps a foreground subagent\'s waiting approval open once it goes to the background and its round ends, then runs its later calls through the owner\'s approvals', async () => {
  const target = f.roleFor('worker');
  await f.select(target, f.accountRef);
  writeFileSync(join(f.root, 'i27-mode-' + target.roleId), 'approval');
  await f.authorise('approvals.setRules', 'approvals.rules:' + f.world.worldId, { rules: [{ ruleId: 'write', operation: 'Write' }] }, 0);
  await sendTo(target, 'i27-start-' + target.roleId);

  const openCard = async (vendorRequestId: string) => {
    const { items } = await f.query('inbox.list', f.world, {}) as InboxSnapshot;
    for (const item of items) {
      if ((item.kind !== 'approval' && item.kind !== 'execution.permissionPending') || item.status !== 'open') continue;
      const card = await f.query('approvals.read', f.world, { approvalId: 'approval/' + item.sourceId }) as {
        approval: { approvalId: string; state: string };
        action: { bindingDigest: string; binding: { actionId: string; request: { vendorRequestId: string; toolCallId: string; target: { round: { attemptId: string } } } } };
        version: number;
      };
      if (card.action.binding.request.vendorRequestId === vendorRequestId) return card;
    }
    return undefined;
  };
  const approve = async (card: NonNullable<Awaited<ReturnType<typeof openCard>>>) => {
    await f.authorise('approvals.approve', card.approval.approvalId, {
      approvalId: card.approval.approvalId,
      actionId: card.action.binding.actionId,
      bindingDigest: card.action.bindingDigest,
    }, card.version);
  };
  const answers = () => existsSync(join(f.root, 'hook-answers'))
    ? readFileSync(join(f.root, 'hook-answers'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const subagent = (v: any) => v.resources.find((r: any) => r.resource.kind === 'subagent' && r.resource.child.taskId === 'bg-1');

  const firstCard = await f.waitUntil('foreground subagent first Write approval', async () => {
    const card = await openCard('hook-w-1');
    expect(card?.approval.state).toBe('pending');
    return card!;
  });
  expect(firstCard.action.binding.request.toolCallId).toBe('w-1');
  const parentAttemptId = firstCard.action.binding.request.target.round.attemptId;
  expect((await readRounds(target, parentAttemptId))[0]?.terminalSourceId).toBeFalsy();

  writeFileSync(join(f.root, 'background-' + target.roleId), '');
  await f.waitUntil('parent round finished after subagent backgrounded', async () => {
    const [round] = await readRounds(target, parentAttemptId);
    expect(round?.terminalSourceId).toBeTruthy();
    expect((await readOwnerReplies(target)).map(r => r.body)).toEqual(['收到']);
  });
  const stillPending = await openCard('hook-w-1');
  expect(stillPending?.approval.state).toBe('pending');
  expect(answers()).toEqual([]);
  const ended = await roleView(target);
  const child = ended.children.find((c: any) => c.child.taskId === 'bg-1');
  expect(child.target.round.attemptId).toBe(parentAttemptId);
  expect(ended.blockingCalls).toContainEqual(expect.objectContaining({
    kind: 'approval', requestId: 'hook-w-1', subagentId: child.subagentId,
    target: expect.objectContaining({ round: expect.objectContaining({ attemptId: parentAttemptId }) }),
  }));
  expect(subagent(ended)).toMatchObject({ resource: { subagentId: child.subagentId, state: 'live' } });
  expect(subagent(ended).end).toBeUndefined();

  await approve(stillPending!);
  const secondCard = await f.waitUntil('background subagent second Write approval after auto-allowed Read', async () => {
    const card = await openCard('hook-w-2');
    expect(card?.approval.state).toBe('pending');
    return card!;
  }, { files: [join(f.root, 'wrote-w-1'), join(f.root, 'hook-answers')] });
  expect(readFileSync(join(f.root, 'wrote-w-1'), 'utf8')).toBe('one');
  expect(answers()).toEqual([{ id: 'w-1', decision: 'allow' }, { id: 'r-1', decision: 'none' }]);
  expect(secondCard.action.binding.request).toMatchObject({
    vendorRequestId: 'hook-w-2', toolCallId: 'w-2',
    target: expect.objectContaining({ round: expect.objectContaining({ attemptId: parentAttemptId }) }),
  });
  await f.waitUntil('blockingCalls holds second Write approval', async () => {
    expect((await roleView(target)).blockingCalls).toContainEqual(expect.objectContaining({
      kind: 'approval', requestId: 'hook-w-2', subagentId: child.subagentId,
    }));
  });

  await approve(secondCard);
  await f.waitUntil('background subagent finished and adopted turn spoke', async () => {
    expect((await readOwnerReplies(target)).map(r => r.body)).toEqual(['收到', '总结']);
    const done = await roleView(target);
    expect(done.blockingCalls).toEqual([]);
    expect(done.children).toContainEqual(expect.objectContaining({ subagentId: child.subagentId }));
    expect(subagent(done).end).toMatchObject({ kind: 'terminal' });
  }, { files: [join(f.root, 'wrote-w-2'), join(f.root, 'hook-answers')] });
  expect(readFileSync(join(f.root, 'wrote-w-2'), 'utf8')).toBe('two');
  expect(answers()).toEqual([{ id: 'w-1', decision: 'allow' }, { id: 'r-1', decision: 'none' }, { id: 'w-2', decision: 'allow' }]);
}, 10_000);
