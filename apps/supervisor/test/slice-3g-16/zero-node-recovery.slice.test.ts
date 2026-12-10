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

  const rounds = (messageId: string) => h.vendorRounds()
    .map((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs.map(i => i.messageId))
    .filter((ids: (string | undefined)[]) => ids.includes(messageId));
  const ledger = (worldId: string) => {
    const db = h.openReadDb(worldId);
    try {
      const reservations = (db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.reservation'").all() as { value_json: string }[])
        .map(r => String(JSON.parse(r.value_json).state)).sort();
      const permitUses = Number((db.prepare("SELECT count(*) n FROM current_rows WHERE domain='budget.permitUse'").get() as { n: number }).n);
      return { reservations, permitUses };
    } finally { db.close(); }
  };

  try {
    const created = await h.cmd<{ world: WorldAddress; roles: { address: RoleAddress }[] }>(
      'organization.create', h.instance, { workspace: h.workspace });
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
      // Budget settles on driver.terminal after sealArchive, which can commit right after driver.consumed completes the letter row.
      expect(ledger(world.worldId)).toEqual({ reservations: ['released', 'settled'], permitUses: 1 });
    });
    expect(rounds('rec-pre-1')).toHaveLength(1);
    const replayPre = await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-pre-1',
      body: '边界 A：占预算开轮前断连', workspace: h.workspace,
    }, undefined, cmdPre1);
    expect(replayPre.status).toBe('received');
    const budgetAfterA = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
    expect(budgetAfterA.world).toMatchObject({ used: 20, reserved: 0 });
    // The killed pre-send attempt released its hold; the recovered attempt settled; exactly one permit was consumed.
    expect(ledger(world.worldId)).toEqual({ reservations: ['released', 'settled'], permitUses: 1 });

    // Boundary B: Post-send / delivery confirmation unknown while holding second world budget reservation.
    rmSync(gateFile, { force: true });
    const cmdUnk2 = randomUUID();
    await h.cmd('conversation.send', world, {
      ...scope, conversationId: 'desk/raw', recipients: [raw], mentions: [raw], messageId: 'rec-unk-2',
      body: '边界 B：外部已收包但投递/终态未确认断连', workspace: h.workspace,
    }, undefined, cmdUnk2);
    const unkPid = await h.until(() => {
      const inputs = h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) => r.body.inputs.some(i => i.messageId === 'rec-unk-2'));
      expect(inputs).toHaveLength(1);
      return (inputs[0] as { pid: number }).pid;
    });
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const attempts = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='occupancy.attempt'").all() as
          { id: string; value_json: string }[];
        expect(attempts.some(a => JSON.parse(a.value_json).state === 'inRound')).toBe(true);
      } finally { db.close(); }
    });

    // Crash/kill mid-turn: the vendor (held by the finish gate) has not completed the turn, before or after the kill.
    expect(h.openVendorTurns(unkPid)).toBe(1);
    await h.stopAndRelease('SIGKILL');
    expect(h.openVendorTurns(unkPid)).toBe(1);
    let unkRound: Record<string, unknown>;
    let unkRequestId: string;
    {
      const db = h.openReadDb(world.worldId);
      try {
        const attempts = (db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt'").all() as { value_json: string }[])
          .map(r => JSON.parse(r.value_json));
        const inRound = attempts.filter(v => v.state === 'inRound');
        expect(inRound).toHaveLength(1);
        expect(inRound[0].terminalSourceId).toBeUndefined();
        unkRound = inRound[0].binding.round;
        // The original request id of a mail round is the intent's own id, not the attempt id.
        const intent = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.mailIntent' AND id=?")
          .get(String(unkRound.attemptId)) as { value_json: string };
        const parsed = JSON.parse(intent.value_json) as { intentId: string; round: unknown; messageIds: string[] };
        expect(parsed).toMatchObject({ round: unkRound, messageIds: ['rec-unk-2'] });
        expect(parsed.intentId).not.toBe(unkRound.attemptId);
        unkRequestId = parsed.intentId;
        // Original records preserved on unknown outcome.
        expect(db.prepare("SELECT id FROM current_rows WHERE domain='conversations.message' AND id='rec-unk-2'").get()).toBeDefined();
      } finally { db.close(); }
    }

    // Boot Engine 3: PR #42 hands local unconfirmed rounds over to the role's own Agent (terminated, settled,
    // no owner card) and delivers rec-unk-2 in the role's next round with an inspection notice.
    writeFileSync(gateFile, '');
    await h.startAfterStop();
    await h.until(() => {
      const db = h.openReadDb(world.worldId);
      try {
        const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(String(unkRound.attemptId)) as
          { value_json: string } | undefined;
        const parsedAttempt = row && JSON.parse(row.value_json);
        expect(parsedAttempt).toMatchObject({ state: 'terminated' });
        expect(parsedAttempt?.terminalSourceId).toBeUndefined();
        expect(db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.lostRound' AND id=?").get(String(unkRound.attemptId))).toBeDefined();
        const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.message' AND id='rec-unk-2'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='conversations.delivery' AND json_extract(id,'$[0]')='rec-unk-2'")).toBe(0);
        expect(n("SELECT count(*) n FROM current_rows WHERE domain='execution.mailInput' AND json_extract(id,'$[0]')='rec-unk-2'")).toBe(0);
        expect(n("SELECT count(*) n FROM memory_message_completions WHERE message_id='rec-unk-2'")).toBe(1);
        expect(db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND id=?").get(JSON.stringify(['execution.invalidReport', unkRound.attemptId]))).toBeUndefined();
        expect(db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND id=? AND value_json ->> '$.status'='open'").get(JSON.stringify(['execution.processStopFailed', unkRound.attemptId]))).toBeUndefined();
      } finally { db.close(); }
      expect(ledger(world.worldId)).toEqual({ reservations: ['released', 'settled', 'settled', 'settled'], permitUses: 3 });
    });
    const recStatus = await h.query<{ state: string }>('occupancy.recoveryStatus', raw, {});
    expect(recStatus.state).toBe('available');
    const unkRounds = h.vendorRounds().filter((r: { body: { inputs: { messageId?: string }[] } }) =>
      r.body.inputs.some(i => i.messageId === 'rec-unk-2')) as { body: { inputs: { kind?: string; prompt?: string; messageId?: string }[] } }[];
    expect(unkRounds).toHaveLength(2);
    expect(unkRounds[1]!.body.inputs[0]).toMatchObject({ kind: 'occurrence', prompt: expect.stringContaining('之前已经交给过这个岗位') });
    expect(unkRounds[1]!.body.inputs[1]).toMatchObject({ messageId: 'rec-unk-2' });

    const handoverDeliveryStatus = await h.query<DeliveryStatus>('conversation.deliveryStatus', raw, { commandId: cmdUnk2 });
    expect(handoverDeliveryStatus.messages).toEqual([]);
    expect(handoverDeliveryStatus.processed).toEqual([expect.objectContaining({ messageId: 'rec-unk-2', conversationId: 'desk/raw' })]);
    expect(handoverDeliveryStatus.corrections).toEqual([]);

    // Reconcile along the original request id: check still reports unknown via lostRound evidence; abandon records abandoned without double-charging.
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

    const budgetAfterB = await h.query<{ world: { used: number; reserved: number } }>('budget.read', world, {});
    expect(budgetAfterB.world).toMatchObject({ used: 60, reserved: 0 });
    expect(ledger(world.worldId)).toEqual({ reservations: ['released', 'settled', 'settled', 'settled'], permitUses: 3 });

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
      expect(ledger(world.worldId)).toEqual({ reservations: ['released', 'settled', 'settled', 'settled', 'settled'], permitUses: 4 });
    });
    // The handed-over letter is not resent again with the next round.
    expect(rounds('rec-unk-2')).toHaveLength(2);
    expect(rounds('rec-post-3')).toEqual([['rec-post-3']]);
    const msgsFinal = await h.query<SystemMessagePage>('system.messages', world, {});
    expect(msgsFinal.messages.find(m => m.kind === 'execution.accountMissing' && m.itemId.includes('"helper"'))?.state).toBe('active');
    expect(h.holderErrors).toEqual([]);
  } catch (error) {
    h.recordFailure(error);
  } finally {
    await h.dispose();
  }
}, 28_000);
