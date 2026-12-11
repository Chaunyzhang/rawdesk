import type { RoleAddress } from '@rawdesk/contracts/base';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/test/fixtures/company-like.js';
import { BUILTIN_RAW_ROLE_ID } from '../../../../packages/domains/organization/src/world.js';
import { expect, it } from 'vitest';
import { argValue, withRealStack } from '../support/settings-resume-harness.js';

const macTest = it.runIf(process.platform === 'darwin');
const NODE_PRIVATE_RULE = 'NodePrivateRuleShouldStayOffRaw';

macTest('normalizes raw agent selection from a node scope onto world scope, emits and clears missing notice, and keeps session and vendorSessionId across model update', async () => {
  await withRealStack(['claude'], async f => {
    const applyRequestId = 'raw-scope-normalization-org';
    expect(await f.cmd('organization.apply', f.world, {
      requestId: applyRequestId,
      steps: companyLikeApplySteps({ includeRawLink: true, rules: NODE_PRIVATE_RULE }),
    })).toMatchObject({ status: 'applied' });

    const ids = companyLikeIds(f.world.worldId, applyRequestId);
    const raw: RoleAddress = { ...f.world, roleId: BUILTIN_RAW_ROLE_ID };
    const worldScope = { scope: 'world' as const, worldId: f.world.worldId };
    const nodeScope = { scope: 'node' as const, worldId: f.world.worldId, scopeId: ids.nodeId };

    const sendRawFromNode = async (messageId: string, body: string) => {
      expect(await f.cmd('conversation.send', f.world, {
        ...nodeScope,
        workspace: f.office,
        recipients: [raw],
        mentions: [raw],
        messageId,
        conversationId: 'owner/raw',
        body,
      })).toMatchObject({ status: 'received' });
    };

    // 1. Before RAW has a world binding, node mail triggers an active execution.accountMissing reminder instead of silently stalling.
    await sendRawFromNode('msg-raw-missing', 'ping raw before account selection');
    const missingItem = await f.waitUntil('execution.accountMissing reminder in system messages', async () => {
      const sys = await f.query('system.messages', f.world, {}) as { messages: Array<Record<string, any>> };
      const found = sys.messages.find(msg =>
        msg.kind === 'execution.accountMissing' && msg.state === 'active' && msg.sourceRole?.roleId === BUILTIN_RAW_ROLE_ID);
      if (!found) throw Error('waiting for execution.accountMissing');
      return found;
    });
    expect(missingItem).toMatchObject({
      kind: 'execution.accountMissing',
      category: 'reminder',
      state: 'active',
      scope: 'world',
    });
    expect(missingItem.scopeId).toBeUndefined();
    expect(((await f.query('conversation.readRounds', raw, {})) as { rounds: any[] }).rounds).toEqual([]);

    // 2. Call occupancy.selectAgent for raw passing a node scope -> normalized and readable at world scope.
    expect(await f.cmd('occupancy.selectAgent', raw, {
      scope: nodeScope,
      agent: { execution: f.local, driverId: 'claude' },
      loginRef: f.accounts.claude,
      model: 'fixture-model',
      occupancyGeneration: 0,
    }, 0)).toMatchObject({ status: 'applied', result: { state: 'selected', occupancyGeneration: 0 } });

    const bindingsDefault = await f.query('agents.bindings', f.world, {}) as { roles: Array<Record<string, any>> };
    const bindingsAtNode = await f.query('agents.bindings', f.world, { scope: nodeScope, view: 'agents' }) as { roles: Array<Record<string, any>> };
    const rawDefaultBinding = bindingsDefault.roles.find(entry => entry.role.roleId === BUILTIN_RAW_ROLE_ID);
    const rawNodeViewBinding = bindingsAtNode.roles.find(entry => entry.role.roleId === BUILTIN_RAW_ROLE_ID);
    expect(rawDefaultBinding).toMatchObject({
      scope: worldScope,
      bindingVersion: 1,
      selection: { accountRef: f.accounts.claude, model: 'fixture-model' },
    });
    expect(rawNodeViewBinding).toMatchObject({
      scope: worldScope,
      bindingVersion: 1,
      agent: { driverId: 'claude', execution: f.local },
      model: 'fixture-model',
    });

    // Version check against expectedVersion 0 conflicts because the binding was written at normalized world version 1.
    await expect(f.cmd('occupancy.selectAgent', raw, {
      scope: nodeScope,
      agent: { execution: f.local, driverId: 'claude' },
      loginRef: f.accounts.claude,
      model: 'fixture-model',
      occupancyGeneration: 0,
    }, 0)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });

    // Reminder clears and queued node mail runs in a real child process, replies cleanly, bills the world, and omits node rules.
    const round1 = await f.waitUntil('RAW round 1 completed and reminder cleared', async () => {
      const [sys, rounds, chat] = await Promise.all([
        f.query('system.messages', f.world, {}) as Promise<{ messages: Array<Record<string, any>> }>,
        f.query('conversation.readRounds', raw, {}) as Promise<{ rounds: any[] }>,
        f.query('conversation.read', raw, { conversationId: 'owner/raw' }) as Promise<{ entries: Array<Record<string, any>> }>,
      ]);
      const notice = sys.messages.find(m => m.itemId === missingItem.itemId);
      const r1 = rounds.rounds[0];
      const reply = r1 && chat.entries.find(e => e.kind === 'roundReply' && e.value.round?.attemptId === r1.round.attemptId);
      if (notice?.state !== 'cleared' || !r1?.terminalSourceId || !reply) throw Error('waiting for round 1 and reminder clearance');
      return { r1, reply };
    });
    expect(round1.reply.value.body).toMatch(/^ok /);
    expect(round1.r1.round.occupancyGeneration).toBe(1);

    const budgetAfterRound1 = await f.query('budget.read', f.world, {
      ...nodeScope,
      accountRef: f.accounts.claude!,
      includeAccountLimits: true,
      consumptionId: 'round/' + round1.r1.round.attemptId,
    }) as { node?: { used: number }; world: { used: number }; consumption?: { postings: Array<{ scope: { kind: string; scopeId: string } }> } };
    expect(budgetAfterRound1.world.used).toBeGreaterThan(0);
    expect(budgetAfterRound1.node?.used ?? 0).toBe(0);
    expect(budgetAfterRound1.consumption?.postings.some(p => p.scope.kind === 'world' && p.scope.scopeId === f.world.worldId)).toBe(true);
    expect(budgetAfterRound1.consumption?.postings.some(p => p.scope.kind === 'node')).toBe(false);

    const initFrame = f.frames('claude').find(frame => frame.kind === 'initialize');
    expect(String(initFrame?.appendSystemPrompt ?? '')).not.toContain(NODE_PRIVATE_RULE);

    const launchesBefore = f.launches('claude');
    expect(launchesBefore).toHaveLength(1);
    const vendorSession1 = argValue(launchesBefore[0]!.argv, '--session-id');
    expect(vendorSession1).toBeTruthy();
    expect(argValue(launchesBefore[0]!.argv, '--model')).toBe('fixture-model');

    // 3. Model-only update via occupancy.selectAgent with a node scope and no carryContext preserves sessionId & vendorSessionId.
    const statusBeforeUpdate = await f.query('occupancy.status', raw, {}) as { occupancyGeneration?: number };
    expect(statusBeforeUpdate.occupancyGeneration).toBe(1);
    const gen = statusBeforeUpdate.occupancyGeneration!;
    expect(await f.cmd('occupancy.selectAgent', raw, {
      scope: nodeScope,
      agent: { execution: f.local, driverId: 'claude' },
      loginRef: f.accounts.claude,
      model: 'claude-opus-live',
      occupancyGeneration: gen,
    }, rawDefaultBinding!.bindingVersion)).toMatchObject({
      status: 'applied',
      result: { state: 'active', sessionId: round1.r1.round.sessionId, occupancyGeneration: gen },
    });

    const bindingsAfterUpdate = await f.query('agents.bindings', f.world, {}) as { roles: Array<Record<string, any>> };
    expect(bindingsAfterUpdate.roles.find(entry => entry.role.roleId === BUILTIN_RAW_ROLE_ID)).toMatchObject({
      scope: worldScope,
      bindingVersion: 2,
      occupancyGeneration: gen,
      selection: { accountRef: f.accounts.claude, model: 'claude-opus-live' },
    });

    await sendRawFromNode('msg-raw-model-update', 'verify new model on same session');
    const round2 = await f.waitUntil('RAW round 2 with new model and resumed vendorSessionId', async () => {
      const [rounds, chat] = await Promise.all([
        f.query('conversation.readRounds', raw, {}) as Promise<{ rounds: any[] }>,
        f.query('conversation.read', raw, { conversationId: 'owner/raw' }) as Promise<{ entries: Array<Record<string, any>> }>,
      ]);
      if (rounds.rounds.length < 2) throw Error('waiting for round 2');
      const r2 = rounds.rounds.find(r => r.round.attemptId !== round1.r1.round.attemptId);
      const reply = r2 && chat.entries.find(e => e.kind === 'roundReply' && e.value.round?.attemptId === r2.round.attemptId);
      if (!r2?.terminalSourceId || !reply) throw Error('waiting for round 2 completion');
      return { r2, reply };
    });

    expect(round2.r2.round.sessionId).toBe(round1.r1.round.sessionId);
    expect(round2.r2.round.occupancyGeneration).toBe(1);
    expect(round2.reply.value.body).toMatch(/^ok /);

    const launchesAfter = f.launches('claude');
    expect(launchesAfter).toHaveLength(2);
    expect(argValue(launchesAfter[1]!.argv, '--resume')).toBe(vendorSession1);
    expect(argValue(launchesAfter[1]!.argv, '--model')).toBe('claude-opus-live');
  });
}, 25_000);
