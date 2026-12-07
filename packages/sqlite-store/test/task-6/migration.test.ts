import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { openWorldDatabase, watermark, type WorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions, startWorldWriter } from '@rawdesk/sqlite-store/writer';
import { caller, world, letter, letterHandler } from '../task-2/letter.js';
import type { FixtureRow } from './writer-entry.js';

function seedFirstLetter(options: WorldDatabase) {
  const db = new DatabaseSync(options.path);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(readFileSync(new URL('../../migrations/001-world.sql', import.meta.url), 'utf8'));
    db.prepare('INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES(1, ?, ?, ?)')
      .run(world.deviceId, world.instanceId, world.worldId);
    db.exec('COMMIT');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    return execute(worldTransactions(db, world), letter(1), caller, letterHandler);
  } finally {
    db.close();
  }
}

it('upgrades an existing world with its first letter, and enforces round identities in the real writer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-round-'));
  const options = { path: join(dir, 'world.sqlite'), world };
  try {
    const first = seedFirstLetter(options);
    expect(first).toMatchObject({ status: 'received', commitSequence: 1 });
    const entry = new URL('../../target/test/task-6/writer-entry.js', import.meta.url);
    const writer = startWorldWriter(options, entry);
    let serial = 0;
    const put = (...rows: FixtureRow[]) => writer.request({
      caller, command: { protocolMajor: 1, commandId: 'fixture-' + ++serial, method: 'proof.write', target: world, params: { rows } },
    });
    try {
      expect(await writer.request({ command: letter(1), caller })).toEqual(first);
      const db = new DatabaseSync(options.path, { readOnly: true });
      try {
        expect(db.prepare('PRAGMA user_version').get()?.user_version).toBeGreaterThanOrEqual(2);
        expect(watermark(db)).toBe(1);
      } finally { db.close(); }

      const execution = { deviceId: 'executor-39', instanceId: 'dev-copper' };
      const round = { role: { ...world, roleId: 'role-47' }, occupancyGeneration: 3, sessionId: 'session-89', roundId: 'round-73', attemptId: 'attempt-59' };
      const binding = {
        round, businessId: 'b', relationVersion: 5, execution, accountRef: 'account-113', accountConfigVersion: 'cfg-9',
        accountWindowIds: ['w1'], model: 'model-test', driverVersion: 'driver-7', settingsVersion: 'settings-2', ruleVersion: 8, grantVersion: 15,
      };
      const permit = { permitId: 'p1', intentId: 'intent', reservationId: 'reserve', consumptionId: 'usage', binding };
      const basis = { kind: 'estimated', sourceRef: 'usage-ref', observedAtMs: 1000, confidence: 'high', reason: 'test-tokens' };
      const reservation = { permit, state: 'reserved', currency: 'USD', reservedMicros: 123, windows: [{ windowId: 'w1', reservedBps: 11 }], basis };
      const use = { permitId: 'p1', intentId: 'intent', consumptionId: 'usage', attemptId: round.attemptId };
      const business = { kind: 'business', scopeId: 'b', currency: 'USD' };
      const global = { kind: 'world', scopeId: world.worldId, currency: 'USD' };
      const window = { kind: 'accountWindow', scopeId: 'account-113', windowId: 'w1' };
      const ledgers = [business, global, window].map((scope, i): FixtureRow => [
        'budget.ledger', 'ledger-' + i, { scope, used: 0, reserved: 5, correction: 0, limitVersion: 0 },
      ]);
      await put(
        ['occupancy.attempt', round.attemptId, { binding, state: 'inRound', inputState: 'vendorAccepted' }],
        ['budget.reservation', 'intent', reservation], ['budget.permitUse', 'p1', use], ...ledgers,
      );
      await expect(put(['messages', 'rolled-back', { body: 'rollback' }], ['budget.permitUse', 'p1', use])).rejects.toThrow(/already recorded/);
      await expect(put(['budget.reservation', 'intent', { ...reservation, permit: { ...permit, permitId: 'p2' } }])).rejects.toThrow(/original round binding/);
      await put(['budget.reservation', 'intent', { ...reservation, permit: Object.fromEntries(Object.entries(permit).reverse()) }]);
      await expect(put(['occupancy.attempt', 'other', { binding: { ...binding, round: { ...round, attemptId: 'other' } }, state: 'starting' }])).rejects.toThrow(/UNIQUE/);

      const posting = { scope: business, consumptionId: 'usage', sourceId: 'receipt1', kind: 'used', amount: 10, basis };
      const correction = { ...posting, kind: 'correction', sourceId: 'pricing2', amount: -2 };
      await put(['budget.posting', 'business', posting], ['budget.posting', 'world', { ...posting, scope: global }], ['budget.posting', 'adjust', correction]);
      await expect(put(['budget.posting', 'same-evidence', correction])).rejects.toThrow(/UNIQUE/);

      const request = { operation: 'privacy.setGrant', operationDigest: 'a'.repeat(64), targetId: 'privacy.grant:b:executor-39:dev-copper:credential-ref', targetVersion: 0 };
      const challenge = { challengeId: 'nonce1', world, controlId: 'trusted-control', expiresAtMs: 2000, request };
      const decision = { decisionId: 'decision1', challengeId: 'nonce1', controlId: 'trusted-control', commandId: 'change-grant', decidedAtMs: 1800, ...request };
      const grant = { businessId: 'b', execution, credentialRef: 'credential-ref', granted: true };
      const audit = {
        auditId: 'audit1', decisionId: 'decision1', commandId: 'change-grant', identityKind: 'owner', subjectId: 'person1',
        controlId: 'trusted-control', operation: 'privacy.setGrant', targetRef: 'credential-ref', authorizationVersion: 1, result: 'applied',
      };
      await put(['owner.challenge', 'nonce1', challenge]);
      await expect(put(['owner.decision', 'decision1', { ...decision, targetVersion: 1 }])).rejects.toThrow(/live challenge/);
      const original = { sourceId: 'original1', commandId: 'source-cmd', round, holder: execution, causeId: 'cause-13', settingsVersion: 'settings-2', originalRef: 'artifact-17' };
      await expect(put(['memory.roundSource', 'different-id', original])).rejects.toThrow(/constraint/i);
      await put(['owner.decision', 'decision1', decision], ['privacy.grant', 'grant1', grant], ['owner.audit', 'audit1', audit], ['memory.roundSource', 'original1', original]);
      await expect(put(['owner.decision', 'decision2', { ...decision, decisionId: 'decision2' }])).rejects.toThrow(/UNIQUE/);
      await expect(put(['owner.audit', 'audit1', audit])).rejects.toThrow(/already recorded/);
    } finally { await writer.close(); }

    const db = new DatabaseSync(options.path, { readOnly: true });
    try {
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
      const message = db.prepare("SELECT json_extract(value_json, '$.body') AS body FROM current_rows WHERE domain='messages' AND id=?");
      expect(message.get('letter-1')?.body).toBe('原文 1');
      expect(message.get('rolled-back')).toBeUndefined();
    } finally { db.close(); }

    const fresh = openWorldDatabase({ path: join(dir, 'fresh.sqlite'), world });
    try {
      expect(fresh.prepare('PRAGMA user_version').get()?.user_version).toBeGreaterThanOrEqual(2);
      expect(fresh.prepare("SELECT name FROM pragma_table_xinfo('current_rows') WHERE name='round_row_valid'").get()?.name).toBe('round_row_valid');
    } finally { fresh.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
