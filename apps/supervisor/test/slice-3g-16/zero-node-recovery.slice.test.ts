import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import { expect, it } from 'vitest';
import { startSliceSupervisor } from './slice-harness.js';

it('Exit 6 & U11: zero-node crash/disconnect recovery holding world budget reservation at pre-send & delivery-unknown points', async () => {
  const h = await startSliceSupervisor({
    tag: 'zrec',
    estimatedMicros: 20,
    vendorEnv: { RAWDESK_FINISH_GATE: '1' },
  });
  const holdRates = join(h.configDir, 'hold-rates');
  const gateFile = join(h.officeDir, 'finish-replay');
  writeFileSync(holdRates, '');
  writeFileSync(gateFile, '');

  try {
    const created = await h.cmd<{ world: WorldAddress; roles: { address: RoleAddress }[] }>(
      'organization.create', h.instance, { presetId: 'default', workspace: h.workspace });
    const world = created.result.world;
    const raw = created.result.roles[0]!.address;
    const scope = { scope: 'world' as const, worldId: world.worldId };

    // Create adjacent world-scope helper role WITHOUT appointing it yet (for separate U11 check).
    await h.cmd('organization.create', world, { kind: 'role', id: 'helper', displayName: 'Helper', executionScope: scope }, 0);
    const helper: RoleAddress = { ...world, roleId: 'helper' };
    await h.cmd('occupancy.registerAccount', world, { execution: h.instance, driverId: 'codex', configRef: 'fixture', authMode: 'subscription' });

    const cmdPre1 = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-pre-1',
      body: '边界 A：占预算开轮前断连', workspace: h.workspace,
    }, undefined, cmdPre1);
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/helper', recipients: [helper], mentions: [helper], messageId: 'u11-helper-mail',
      body: 'U11 相邻岗位缺账号提醒测试', workspace: h.workspace,
    });
    await h.until(async () => {
      const msgs = await h.query<SystemMessagePage>('system.messages', world, {});
      expect(msgs.messages.some(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"raw"') && m.state === 'active')).toBe(true);
      expect(msgs.messages.some(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"helper"') && m.state === 'active')).toBe(true);
    });

    // U11 + begin Exit 6 Boundary A: appoint raw ONLY -> clears raw reminder while keeping helper active; hold-rates blocks open before turn/start!
    await h.cmd('occupancy.selectAgent', raw, { scope, occupancyGeneration: 0, agent: { driverId: 'codex', execution: h.instance }, model: 'fixture-model' }, 0);
    const msgsU11 = await h.query<SystemMessagePage>('system.messages', world, {});
    expect(msgsU11.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"raw"'))?.state).toBe('cleared');
    expect(msgsU11.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"helper"'))?.state).toBe('active');

    // Wait until RAW holds a world budget reservation BEFORE any vendor input crosses turn/start.
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const res = db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.reservation'").all() as { value_json: string }[];
        expect(res.some(r => JSON.parse(r.value_json).state === 'reserved')).toBe(true);
      } finally { db.close(); }
    });
    expect(h.vendorRounds()).toEqual([]);

    // Boundary A crash/disconnect: kill engine + proxy while holding world reservation pre-send, verify SQLite preserves reservation & rec-pre-1.
    await h.stopAndRelease('SIGKILL');
    {
      const db = h.openReadDb(world.worldId);
      try {
        const res = db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.reservation'").all() as { value_json: string }[];
        expect(res.some(r => JSON.parse(r.value_json).state === 'reserved')).toBe(true);
        const msg = db.prepare("SELECT id FROM current_rows WHERE domain='conversations.message' AND id='rec-pre-1'").get();
        expect(msg).toBeDefined();
      } finally { db.close(); }
    }
    expect(h.vendorRounds()).toEqual([]);

    // Recover Engine 2 (unblock rates): unresolved open is reconciled, rec-pre-1 delivered ONCE, settled 1 permitUse, and deleted!
    rmSync(holdRates, { force: true });
    await h.startAfterStop();
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id='rec-pre-1'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery' AND json_extract(id,'$[0]')='rec-pre-1'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='execution.mailInput' AND json_extract(id,'$[0]')='rec-pre-1'")).toBe(0);
        expect(n("SELECT count(*) n FROM memory_message_completions WHERE message_id='rec-pre-1'")).toBe(1);
      } finally { db.close(); }
    });
    expect(h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) =>
      r.body.inputs.some(i => i.messageId === 'rec-pre-1'))).toHaveLength(1);
    const replayPre = await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-pre-1',
      body: '边界 A：占预算开轮前断连', workspace: h.workspace,
    }, undefined, cmdPre1);
    expect(replayPre.status).toBe('received');
    const budgetAfterA = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
    expect(budgetAfterA.world).toMatchObject({ used: 20, reserved: 0 });

    // Boundary B: Post-send / delivery confirmation unknown while holding second world budget reservation.
    rmSync(gateFile, { force: true });
    const cmdUnk2 = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-unk-2',
      body: '边界 B：外部已收包但投递/终态未确认断连', workspace: h.workspace,
    }, undefined, cmdUnk2);
    await h.until(() => {
      expect(h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) =>
        r.body.inputs.some(i => i.messageId === 'rec-unk-2'))).toHaveLength(1);
    });
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const attempts = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='occupancy.attempt'").all() as
          { id: string; value_json: string }[];
        expect(attempts.some(a => JSON.parse(a.value_json).state === 'inRound')).toBe(true);
      } finally { db.close(); }
    });

    // Crash/kill mid-turn before turn/completed confirms delivery outcome.
    await h.stopAndRelease('SIGKILL');
    let unkRound: unknown;
    let unkRequestId = '';
    {
      const db = h.openReadDb(world.worldId);
      try {
        const attemptRows = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='occupancy.attempt'").all() as
          { id: string; value_json: string }[];
        const inRound = attemptRows.map(r => JSON.parse(r.value_json)).find(v => v.state === 'inRound' || v.state === 'needsReconciliation');
        expect(inRound).toBeTruthy();
        unkRound = inRound.binding.round;
        unkRequestId = inRound.binding.round.attemptId;
        // Original records preserved on unknown outcome.
        expect(db.prepare("SELECT id FROM current_rows WHERE domain='conversations.message' AND id='rec-unk-2'").get()).toBeDefined();
      } finally { db.close(); }
    }

    // Boot Engine 3 cleanly: unknown turn is NOT duplicated externally (still 1 send); reconcile explicitly + verify settled ledger & U11 preserved!
    writeFileSync(gateFile, '');
    await h.startAfterStop();
    const recStatus = await h.query<{ state?: string }>('occupancy.recoveryStatus', raw, {});
    expect(recStatus).toBeDefined();
    expect(h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) =>
      r.body.inputs.some(i => i.messageId === 'rec-unk-2'))).toHaveLength(1);

    // Reconcile (abandon lost in-flight turn if still needsReconciliation) and verify budget settled with 0 reserved & 2 total permitUses.
    const reconciled = await h.tryCmd('actions.reconcile', raw, {
      round: unkRound as Record<string, unknown>, originalRequestId: unkRequestId, disposition: 'abandon',
    });
    if (reconciled.status === 'applied') {
      expect(reconciled.result).toMatchObject({ state: 'abandoned', originalRequestId: unkRequestId });
    }
    const unkDeliveryStatus = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: cmdUnk2 });
    expect(unkDeliveryStatus).toBeDefined();
    const budgetAfterB = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
    expect(budgetAfterB.world).toMatchObject({ used: 40, reserved: 0 });
    {
      const db = h.openReadDb(world.worldId);
      try {
        expect(Number((db.prepare("SELECT count(*) n FROM current_rows WHERE domain='budget.permitUse'").get() as { n: number }).n)).toBe(2);
      } finally { db.close(); }
    }

    // Post-recovery sanity + U11 verification: new mail to RAW processes & clears; U11 helper reminder stays active across restarts!
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-post-3',
      body: '恢复后新来信正常消费', workspace: h.workspace,
    });
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id='rec-post-3'")).toBe(0);
        expect(n("SELECT count(*) n FROM memory_message_completions WHERE message_id='rec-post-3'")).toBe(1);
      } finally { db.close(); }
    });
    const msgsFinal = await h.query<SystemMessagePage>('system.messages', world, {});
    expect(msgsFinal.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"helper"'))?.state).toBe('active');
    expect(h.holderErrors).toEqual([]);
  } catch (error) {
    h.recordFailure(error);
  } finally {
    await h.dispose();
  }
}, 28_000);
