import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { appendAudit, closeAuditForTest, readAudit, type AuditEntry } from '../../src/audit.js';

afterEach(closeAuditForTest);

const entry = (overrides: Partial<AuditEntry>): AuditEntry => ({ auditId: 'a1', atMs: Date.parse('2026-12-11T08:00:00Z'), kind: 'owner',
  actorKind: 'owner', actorRef: 'owner', targetRef: 'approvals.rules', operation: 'approvals.setRules', authorization: 'control-1',
  result: 'applied', ruleVersion: 3, commandId: 'c1', ...overrides });

it('keeps an append-only audit that plugins cannot write as the owner and that reads back by time, actor and target', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-audit-'));
  try {
    appendAudit(root, entry({}));
    appendAudit(root, entry({ auditId: 'a2', atMs: Date.parse('2026-12-11T09:00:00Z'), kind: 'destruction', actorKind: 'system', actorRef: undefined,
      targetRef: 'business-7', operation: 'destroy', result: 'destroyed', scope: 'r-9f2c', generation: 4, ruleVersion: undefined,
      authorization: undefined, commandId: undefined }));
    expect(() => appendAudit(root, entry({ auditId: 'a3', actorKind: 'plugin' }))).toThrow('Plugins cannot write owner audit');

    const db = new DatabaseSync(join(root, 'audit', 'audit.sqlite'));
    expect(() => db.exec("UPDATE audit SET result='denied'")).toThrow('append-only');
    expect(() => db.exec('DELETE FROM audit')).toThrow('append-only');
    db.close();

    expect(await readAudit(root, { since: Date.parse('2026-12-11T08:30:00Z') })).toEqual([{ time: '2026-12-11T09:00:00.000Z',
      kind: 'destruction', actorKind: 'system', target: 'business-7', operation: 'destroy', result: 'destroyed', scope: 'r-9f2c', generation: 4, auditId: 'a2' }]);
    expect((await readAudit(root, { actor: 'owner', target: 'approvals.rules' })).map(row => 'auditId' in row && row.auditId)).toEqual(['a1']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('reports a broken chain when a row was changed outside the triggers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-audit-chain-'));
  try {
    appendAudit(root, entry({}));
    appendAudit(root, entry({ auditId: 'a2' }));
    closeAuditForTest();
    const db = new DatabaseSync(join(root, 'audit', 'audit.sqlite'));
    db.exec('DROP TRIGGER audit_no_update');
    db.exec("UPDATE audit SET result='denied' WHERE audit_id='a1'");
    db.close();
    expect(await readAudit(root)).toEqual([{ chainBroken: true, at: 1 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
