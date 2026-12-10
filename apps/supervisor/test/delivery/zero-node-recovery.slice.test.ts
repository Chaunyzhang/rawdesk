import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoleAddress, RoundRef, WorldAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { InboxSnapshot } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { startSliceSupervisor } from './slice-harness.js';

it('reclaims pre-send reservation and delivers mail once when engine stops before opening the vendor round', async () => {
  const h = await startSliceSupervisor({
    tag: 'rec-pre',
    estimatedMicros: 20,
  });
  const holdRates = join(h.configDir, 'hold-rates');
  writeFileSync(holdRates, '');

  const rounds = (messageId: string) => h.vendorRounds()
    .map((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs.map(i => i.messageId))
    .filter((ids: (string | undefined)[]) => ids.includes(messageId));

  try {
    const created = await h.cmd<{ world: WorldAddress; roles: { address: RoleAddress }[] }>(
      'organization.create', h.instance, { workspace: h.workspace });
    const world = created.result.world;
    const raw = created.result.roles[0]!.address;
    const scope = { scope: 'world' as const, worldId: world.worldId };

    await h.cmd('occupancy.registerAccount', world, {
      execution: h.instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription',
    });
    await h.cmd('occupancy.selectAgent', raw, {
      scope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: h.instance }, model: 'fixture-model',
    }, 0);
    await h.cmd('pricing.publish', world, {
      table: {
        version: 'fixture-recovery-price',
        vendor: 'codex',
        currency: 'USD',
        sourceRef: 'fixture-prices',
        tokensPerUnit: 1_000_000,
        effectiveFromMs: 0,
        models: [{ model: 'fixture-model', rates: { input: 2_000_000, output: 2_000_000, cacheRead: 1_000_000, cacheCreation: 0 } }],
      },
    });

    const cmdPre1 = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-pre-1',
      body: '占预算开轮前断连', workspace: h.workspace,
    }, undefined, cmdPre1);

    await h.until(async () => {
      const budget = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
      expect(budget.world).toMatchObject({ used: 0, reserved: 20 });
    });
    expect(h.vendorRounds()).toEqual([]);

    await h.stopAndRelease('SIGKILL');
    expect(h.vendorRounds()).toEqual([]);

    rmSync(holdRates, { force: true });
    await h.startAfterStop();

    await h.until(async () => {
      const delivery = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: cmdPre1 });
      expect(delivery.messages).toEqual([]);
      expect(delivery.processed).toEqual([expect.objectContaining({ messageId: 'rec-pre-1', conversationId: 'desk/raw' })]);
      const budget = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
      expect(budget.world).toMatchObject({ used: 20, reserved: 0 });
    });

    expect(rounds('rec-pre-1')).toHaveLength(1);
    const replayPre = await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-pre-1',
      body: '占预算开轮前断连', workspace: h.workspace,
    }, undefined, cmdPre1);
    expect(replayPre.status).toBe('received');
    const budgetAfter = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
    expect(budgetAfter.world).toMatchObject({ used: 20, reserved: 0 });
    expect(rounds('rec-pre-1')).toHaveLength(1);
    expect(h.holderErrors).toEqual([]);
  } catch (error) {
    h.recordFailure(error);
  } finally {
    await h.dispose();
  }
}, 15_000);

it('hands an interrupted in-flight round back to the role without double-charging or duplicate vendor delivery', async () => {
  const h = await startSliceSupervisor({
    tag: 'rec-unk',
    estimatedMicros: 20,
    vendorEnv: { RAWDESK_FINISH_GATE: '1' },
    holdBeforeConsumed: true,
  });
  const gateFile = join(h.officeDir, 'finish-replay');

  const rounds = (messageId: string) => h.vendorRounds()
    .map((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs.map(i => i.messageId))
    .filter((ids: (string | undefined)[]) => ids.includes(messageId));

  try {
    const created = await h.cmd<{ world: WorldAddress; roles: { address: RoleAddress }[] }>(
      'organization.create', h.instance, { workspace: h.workspace });
    const world = created.result.world;
    const raw = created.result.roles[0]!.address;
    const scope = { scope: 'world' as const, worldId: world.worldId };

    await h.cmd('occupancy.registerAccount', world, {
      execution: h.instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription',
    });
    await h.cmd('occupancy.selectAgent', raw, {
      scope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: h.instance }, model: 'fixture-model',
    }, 0);
    await h.cmd('pricing.publish', world, {
      table: {
        version: 'fixture-recovery-price',
        vendor: 'codex',
        currency: 'USD',
        sourceRef: 'fixture-prices',
        tokensPerUnit: 1_000_000,
        effectiveFromMs: 0,
        models: [{ model: 'fixture-model', rates: { input: 2_000_000, output: 2_000_000, cacheRead: 1_000_000, cacheCreation: 0 } }],
      },
    });

    const cmdUnk2 = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-unk-2',
      body: '外部已收包但终态未确认断连', workspace: h.workspace,
    }, undefined, cmdUnk2);

    const unkPid = await h.until(() => {
      const inputs = h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) =>
        r.body.inputs.some(i => i.messageId === 'rec-unk-2'));
      expect(inputs).toHaveLength(1);
      return (inputs[0] as { pid: number }).pid;
    });

    const { unkRound, unkRequestId } = await h.until(async () => {
      const act = await h.query<{ events: Array<{ data: { attemptState?: string; round?: RoundRef; openRequest?: { intentId: string; messageIds: string[] } } }> }>(
        'activity.query', world, { roleId: raw.roleId });
      const roleSnap = act.events.find(e => e.data.attemptState === 'inRound' && e.data.openRequest?.messageIds.includes('rec-unk-2'))?.data;
      expect(roleSnap?.round).toBeDefined();
      expect(roleSnap?.openRequest?.intentId).toBeTruthy();
      expect(roleSnap!.openRequest!.intentId).not.toBe(roleSnap!.round!.attemptId);
      const budget = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
      expect(budget.world.reserved).toBe(20);
      return { unkRound: roleSnap!.round!, unkRequestId: roleSnap!.openRequest!.intentId };
    });

    const inFlightDelivery = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: cmdUnk2 });
    expect(inFlightDelivery.messages, JSON.stringify(inFlightDelivery)).toHaveLength(1);
    expect(inFlightDelivery.processed).toEqual([]);

    expect(h.openVendorTurns(unkPid)).toBe(1);
    await h.stopAndRelease('SIGKILL');
    expect(h.openVendorTurns(unkPid)).toBe(1);

    writeFileSync(gateFile, '');
    await h.startAfterStop();

    await h.until(async () => {
      const delivery = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: cmdUnk2 });
      expect(delivery.messages).toEqual([]);
      expect(delivery.processed).toEqual([expect.objectContaining({ messageId: 'rec-unk-2', conversationId: 'desk/raw' })]);
      expect(delivery.corrections).toEqual([]);
      const budget = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
      expect(budget.world).toMatchObject({ used: 42, reserved: 0 });
      const recStatus = await h.query<{ state: string }>('occupancy.recoveryStatus', raw, {});
      expect(recStatus.state).toBe('available');
    });

    const inbox = await h.query<InboxSnapshot>('inbox.list', world, {});
    expect(inbox.items.some(i => i.status === 'open' && ['execution.invalidReport', 'execution.processStopFailed'].includes(i.kind))).toBe(false);

    const unkRounds = h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) =>
      r.body.inputs.some(i => i.messageId === 'rec-unk-2')) as { body: { inputs: { kind?: string; prompt?: string; messageId?: string }[] } }[];
    expect(unkRounds).toHaveLength(2);
    expect(unkRounds[1]!.body.inputs[0]).toMatchObject({ kind: 'occurrence', prompt: expect.stringContaining('之前已经交给过这个岗位') });
    expect(unkRounds[1]!.body.inputs[1]).toMatchObject({ messageId: 'rec-unk-2' });

    const lostRef = JSON.stringify(['execution.lostRound', unkRound.attemptId]);
    const checked = await h.cmd('actions.reconcile', raw, { round: unkRound, originalRequestId: unkRequestId, disposition: 'check' });
    expect(checked.result).toMatchObject({ state: 'unknown', round: unkRound, originalRequestId: unkRequestId, sourceRef: lostRef });
    const abandonId = randomUUID();
    const abandoned = await h.cmd('actions.reconcile', raw, { round: unkRound, originalRequestId: unkRequestId, disposition: 'abandon' },
      undefined, abandonId);
    expect(abandoned.result).toMatchObject({ state: 'abandoned', round: unkRound, originalRequestId: unkRequestId, sourceRef: abandonId });
    const replayed = await h.cmd('actions.reconcile', raw, { round: unkRound, originalRequestId: unkRequestId, disposition: 'abandon' },
      undefined, abandonId);
    expect(replayed).toEqual(abandoned);

    const budgetAfterReconcile = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
    expect(budgetAfterReconcile.world).toMatchObject({ used: 42, reserved: 0 });

    const cmdPost3 = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-post-3',
      body: '恢复后新来信正常消费', workspace: h.workspace,
    }, undefined, cmdPost3);
    await h.until(async () => {
      const delivery = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: cmdPost3 });
      expect(delivery.messages).toEqual([]);
      expect(delivery.processed).toEqual([expect.objectContaining({ messageId: 'rec-post-3', conversationId: 'desk/raw' })]);
      const budget = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
      expect(budget.world).toMatchObject({ used: 62, reserved: 0 });
    });

    expect(rounds('rec-unk-2')).toHaveLength(2);
    expect(rounds('rec-post-3')).toEqual([['rec-post-3']]);
    expect(h.holderErrors).toEqual([]);
  } catch (error) {
    h.recordFailure(error);
  } finally {
    await h.dispose();
  }
}, 15_000);
