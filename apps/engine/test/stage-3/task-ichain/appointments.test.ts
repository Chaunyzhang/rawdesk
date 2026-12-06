import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { dispatchOwned } from '@rawdesk/assignments/work';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { HarnessSelection } from '@rawdesk/contracts/harness';
import { queuedDelivery, recordDelivery, roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { sendMessage } from '@rawdesk/conversations/mailbox';
import { asMember } from '@rawdesk/conversations/members';
import { accountBindingChange, readAccountBinding, registerAccount } from '@rawdesk/occupancy/accounts';
import { markMailPending } from '@rawdesk/wakeups/mail';
import { refreshExecutionConfig } from '../../../src/execution/account-config.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { assignmentSettings, creatorAgent } from '../../../src/execution/round-config.js';
import { nextMailSelection, prepareMailWake, put } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';
import type { Worker } from '@rawdesk/contracts/work';
import { business, ceo, company, editor, fixture, global, host, office, owner } from '../../stage-2/task-4/fixture.js';

const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const actor = sessionCaller({ ...global, role: ceo, tokenDigest: '1'.repeat(64), execution: host, revoked: false,
  occupancyGeneration: 1, sessionId: 's', tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } });
function setup() {
  const f = fixture(), root = mkdtempSync(join(tmpdir(), 'rd-ichain-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const profile = { executable: 'fixture', configDir: root, model: 'fixture-model', accountRef: 'legacy-agent',
    accountConfigVersion: '1', driverVersion: 'sdk', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] };
  writeFileSync(join(root, 'execution.json'), JSON.stringify(profile));
  return { ...f, root, profile };
}

it('redeems an existing queued Stage-1 dispatch in owner/ceo using the preset PM’s Agent and the original scope', () => {
  const f = setup();
  const commandId = 'old-dispatch';
  const dispatch = { conversationId: 'owner/ceo', messageId: 'old-offer', workspace: office, offeredTo: editor, body: '旧派单正文' };
  f.write(tx => {
    for (const [domain, id] of [['organization.company', company.companyId], ['organization.role', editor.roleId]] as const) {
      const ref = { domain, id };
      put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
    }
    // Persist the original wire shape with the same mailbox and assignment
    // domain writers used before automatic direct routing was introduced.
    const original = dispatchOwned(ceo, global, commandId, dispatch);
    tx.apply(original.changes);
    const mail = sendMessage({ method: 'conversation.send', protocolMajor: 1, target: company, commandId, params: {
      ...global, conversationId: dispatch.conversationId, messageId: dispatch.messageId, workspace: office, body: dispatch.body,
      recipients: [editor], mentions: [editor], causeKind: 'assignment', causeId: original.result.assignmentId,
    } }, { sender: asMember(ceo), workspace: office, hasRole: () => true, commitSequence: tx.commitSequence });
    tx.apply(mail.changes);
    tx.apply(markMailPending(mail.message, editor, 0));
    tx.apply(recordDelivery(tx, queuedDelivery(mail.message, editor)));
    expect(tx.readRow(roundDeliveryRef(dispatch.messageId, editor))?.value.state).toBe('queued');
    expect(nextMailSelection(f.db, tx, editor)).toMatchObject({ scope: global, workspace: office });
  });
  const prepared = prepareRound({ company, db: f.db, idle: new Map(), prepareWake: prepareMailWake, commit: (_method, run) => f.write(run),
    options: { instance: host, endpoint: { instanceRoot: f.root } } as Parameters<typeof prepareRound>[0]['options'] }, editor);
  expect(prepared).toMatchObject({ scope: global, config: { accountRef: f.profile.accountRef },
    intent: { conversationId: dispatch.conversationId, messageIds: [dispatch.messageId], workspace: office } });
});

it('copies the creator’s registered selection, accepts an explicit replacement and atomically rejects an unknown Agent', () => {
  const f = setup();
  const [parent, override] = f.write(tx => ['claude', 'codex'].map(driverId => {
    const entry = registerAccount(tx, { driverId, configRef: driverId, execution: host, authMode: 'subscription' });
    tx.apply(entry.changes);
    return { accountRef: entry.result.accountRef, driverId, model: driverId + '-model' };
  })) as [HarnessSelection, HarnessSelection];
  f.write(tx => tx.apply(accountBindingChange({ role: ceo, scope: global, selection: parent, version: 1, occupancyGeneration: 0 })));
  const handler = mailHandlers(presets, company, f.root, creatorAgent(f.root))('organization.create');
  const scope = business('b');
  function create(id: string, selection?: HarnessSelection) {
    return execute(f.writer, { protocolMajor: 1, method: 'organization.create', commandId: id, expectedVersion: 0, target: company,
      params: { kind: 'role', id, displayName: id, executionScope: scope, ...(selection && { selection }) } }, actor, handler);
  }
  expect(create('inherited').status).toBe('applied');
  expect(create('chosen', override).status).toBe('applied');
  expect(create('unknown', { accountRef: 'missing' })).toMatchObject({ error: { code: 'NOT_FOUND' } });
  f.write(tx => {
    expect(readAccountBinding(tx, { ...company, roleId: 'inherited' }, scope)?.selection).toEqual(parent);
    expect(readAccountBinding(tx, { ...company, roleId: 'chosen' }, scope)?.selection).toEqual(override);
    expect(tx.readRow({ domain: 'organization.role', id: 'unknown' })).toBeUndefined();
  });
  // RAW is calling for a different parent role. Its own session chooses the
  // default Agent, even when that role and the worker template use another one.
  const workerScope = business('a');
  f.write(tx => tx.apply(accountBindingChange({ role: editor, scope: workerScope, selection: override, version: 1, occupancyGeneration: 0 })));
  writeFileSync(join(f.root, 'execution.json'), JSON.stringify({ ...f.profile,
    accounts: { claude: { ...f.profile, driverId: 'claude' }, codex: { ...f.profile, driverId: 'codex' } } }));
  refreshExecutionConfig(f.root);
  const spawn = assignmentHandlers({ settingsFor: assignmentSettings({ instance: host, endpoint: { instanceRoot: f.root } } as never, company),
    sessions: {} as never, artifacts: {} as never })['organization.spawnWorker'];
  for (const [id, expected, placement] of [['default-worker', parent, {}], ['chosen-worker', override, { ...host, selection: override }]] as const) {
    const receipt = execute(f.writer, { protocolMajor: 1, commandId: id, method: 'organization.spawnWorker', target: editor,
      params: { displayName: id, presetRoleKey: editor.roleId, ...placement } }, actor, spawn);
    if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
    const worker = (receipt.result as Worker).role;
    f.write(tx => {
      expect(readAccountBinding(tx, worker, workerScope)?.selection).toEqual(expected);
      expect(tx.readRow({ domain: 'occupancy.current', id: worker.roleId })?.value).toMatchObject({ accountRef: expected.accountRef, model: expected.model });
    });
  }
});

it('keeps inherited handwritten Agents implicit for old writers and lets the owner replace them with the public bind command', () => {
  const f = setup();
  const role = { ...company, roleId: 'business-pm' }, scope = business('b'), lookup = creatorAgent(f.root);
  const selected = f.write(tx => {
    for (const ref of [{ domain: 'organization.company', id: company.companyId }, { domain: 'organization.role', id: ceo.roleId }])
      put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
    const agent = registerAccount(tx, { driverId: 'codex', configRef: 'local', execution: host, authMode: 'subscription' });
    tx.apply(agent.changes);
    return { accountRef: agent.result.accountRef, driverId: 'codex' };
  });
  const create = mailHandlers(presets, company, f.root, lookup)('organization.create');
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'create', method: 'organization.create', target: company,
    expectedVersion: 0, params: { kind: 'role', id: role.roleId, displayName: 'PM', executionScope: scope } }, actor, create).status).toBe('applied');
  f.write(tx => {
    expect(readAccountBinding(tx, role, scope)).toBeUndefined();
    expect(lookup(tx, role, global)).toMatchObject({ accountRef: f.profile.accountRef, driverId: 'claude' });
  });
  const bind = accountHandlers({ legacySelection: lookup })['occupancy.bindAccount'];
  expect(execute(f.writer, { protocolMajor: 1, commandId: 'replace', method: 'occupancy.bindAccount', target: role, expectedVersion: 0,
    params: { scope, selection: selected, occupancyGeneration: 0 } }, owner, bind)).toMatchObject({ result: { selection: selected, version: 1 } });
  f.write(tx => expect(lookup(tx, role, global)).toEqual(selected));
});
