import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { readAccountBinding, registerAccount, accountBindingChange } from '@rawdesk/occupancy/accounts';
import { assignmentSettings } from '../../../src/execution/round-config.js';
import { failureNotice } from '../../../src/execution/failure-notice.js';
import { mailHandlers } from '../../../src/server.js';
import { put } from '../../../src/execution/wake.js';
import { business, company, editor, fixture, host, office, owner } from '../task-4/fixture.js';

it('F-08 spawns a Worker with the explicit parent account and keeps its effective binding on wake', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const root = mkdtempSync(join(tmpdir(), 'ov2-account-'));
  try {
    const scope = business('a');
    const selection = f.write(tx => {
      const registered = registerAccount(tx, { driverId: 'codex', configRef: 'profile', authMode: 'subscription', execution: host });
      tx.apply(registered.changes);
      const selection = { accountRef: registered.result.accountRef, driverId: 'codex', model: 'chosen' };
      tx.apply(accountBindingChange({ role: editor, scope, selection, version: 1, occupancyGeneration: 1 }));
      return selection;
    });
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { profile: { driverId: 'codex', executable: 'fixture',
      configDir: root, currency: 'USD', estimatedMicros: 1, estimateSource: 'fixture', windows: [], driverVersion: 'v1' } } }));
    const spawn = assignmentHandlers({ settingsFor: assignmentSettings({ instance: host, endpoint: { instanceRoot: root } } as never, company),
      sessions: {} as never, artifacts: {} as never })['organization.spawnWorker'];
    const receipt = execute(f.writer, { protocolMajor: 1, commandId: 'spawn', method: 'organization.spawnWorker', target: editor,
      params: { presetRoleKey: editor.roleId, displayName: 'Writer' } }, owner, spawn);
    expect(receipt.status).toBe('applied');
    if ('error' in receipt) throw Error(receipt.error.location);
    f.write(tx => expect(readAccountBinding(tx, receipt.result.role as typeof editor, scope)?.selection).toEqual(selection));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('F-15 sends the failure message in the company office when the business has no workspace', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const mail = mailHandlers(new URL('../../../../../presets/', import.meta.url).pathname, company);
  f.write(tx => {
    put(tx, { domain: 'organization.business', id: 'a' }, { organization: { archived: false, values: { executionScope: business('a') } } });
    failureNotice(tx, mail, owner, 'update', editor, 'failed', '换版失败');
    expect(tx.readRow({ domain: 'conversations.message', id: 'failed' })?.value.workspace).toEqual(office);
    expect(tx.readRow({ domain: 'owner-inbox.item', id: 'failed' })?.value.businessId).toBe('a');
  });
});
