import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { expect, it } from 'vitest';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { refreshExecutionConfig } from '../../../src/execution/account-config.js';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { ceo, world, fixture, global, host, office, owner } from '../task-4/fixture.js';

it('uses the office, freezes the submitted settings and reopens an unsent intent against its original account version', () => {
  const root = mkdtempSync(join(tmpdir(), 'wire-preparation-'));
  const f = fixture();
  try {
    const profile = { driverId: 'claude', executable: join(root, 'cli'), configDir: root, model: 'fixture',
      driverVersion: 'fixture', currency: 'USD', estimatedMicros: 20, estimateSource: 'sample', windows: [] };
    f.write(tx => {
      for (const [domain, id] of [['organization.world', world.worldId], ['organization.role', ceo.roleId]] as const) {
        const ref = { domain, id };
        put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
      }
      const login = registerAccount(tx, { driverId: 'claude', configRef: 'fixture', execution: host, authMode: 'subscription' });
      tx.apply(login.changes);
      tx.apply(accountBindingChange({ role: ceo, scope: global, selection: { accountRef: login.result.accountRef }, version: 1, occupancyGeneration: 0 }));
    });
    const settings = join(root, 'execution.json');
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId },
      launch: 'e', buildId: 'b', presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const deps = { options, world, db: f.db, commit: worldCommit(f.writer, world, owner), idle: new Map(), prepareWake: prepareMailWake };
    expect(f.post(global, 'office-mail').status).toBe('received');
    // Task-28 leaves this marker after a successful round-boundary handoff.
    f.write(tx => put(tx, { domain: 'occupancy.placement', id: ceo.roleId }, { state: 'active' }));
    const missing = { domain: 'owner-inbox.item', id: JSON.stringify(['execution.accountMissing', null, ceo.roleId]) };
    expect(prepareRound(deps, ceo)).toBeUndefined();
    expect(f.write(tx => tx.readRow(missing))?.value.status).toBe('open');
    writeFileSync(settings, JSON.stringify({ accounts: { fixture: profile } }));
    refreshExecutionConfig(root);
    const first = prepareRound(deps, ceo)!;
    expect(f.write(tx => tx.readRow(missing))?.value.status).toBe('resolved');
    expect(first).toMatchObject({ scope: global, intent: { workspace: office }, config: { accountConfigVersion: '1', executable: profile.executable } });
    expect(first.systemPrompt).toContain('/installed/notes/v1');
    writeFileSync(settings, JSON.stringify({ accounts: { fixture: { ...profile, executable: join(root, 'changed-cli') } } }));
    refreshExecutionConfig(root);
    f.write(tx => f.configure(tx, ceo, global, '新版提示', 3));
    const retried = prepareRound(deps, ceo, first.intent)!;
    expect(retried.intent).toEqual(first.intent);
    expect(retried.systemPrompt).toBe(first.systemPrompt);
    expect(retried.config).toEqual(first.config);
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('opens separate frozen rounds for public dispatch and mail to the same role and root in two groups', async () => {
  const { editor, business, repo } = await import('../task-4/fixture.js');
  const { execute } = await import('@rawdesk/command-runtime/execute');
  const { mailHandlers } = await import('../../../src/server.js');
  const { fileURLToPath } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'wire-groups-'));
  const f = fixture();
  try {
    const scope = business('a');
    const edges = ['write', 'check'].map(id => ({ relationId: 'duty-' + id, kind: 'collaborates' as const,
      from: { kind: 'role' as const, id: editor.roleId }, to: { kind: 'node' as const, id }, responsibility: 'duty ' + id }));
    f.write(tx => {
      for (const edge of edges) put(tx, { domain: 'organization.business', id: edge.to.id }, {
        organization: { archived: false, values: { executionScope: scope, relations: [edge] } } });
      f.configure(tx, editor, scope, 'editor', 2);
      const login = registerAccount(tx, { driverId: 'claude', configRef: 'fixture', execution: host, authMode: 'subscription' });
      tx.apply(login.changes);
      tx.apply(accountBindingChange({ role: editor, scope, selection: { accountRef: login.result.accountRef }, version: 1, occupancyGeneration: 0 }));
    });
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
      presets: fileURLToPath(new URL('../../../../../presets/', import.meta.url)), build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { fixture: { driverId: 'claude', executable: '/fixture', configDir: root, model: 'model',
      driverVersion: 'fixture', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] } } }));
    const deps = { options, world, db: f.db, commit: worldCommit(f.writer, world, owner), idle: new Map(), prepareWake: prepareMailWake };
    const dispatch = (id: string, selection: object) => execute(f.writer, { commandId: id, method: 'assignments.dispatch',
      target: ceo, protocolMajor: 1, params: { ...scope, offeredTo: editor, ...selection, messageId: id, workspace: repo, conversationId: 'work', body: id } },
    owner, f.assignments['assignments.dispatch']);
    expect(dispatch('ambiguous', {})).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.groupId' } });
    expect(dispatch('A', { groupId: 'write' })).toMatchObject({ result: { assignment: { groupId: 'write' } } });
    const openOffer = dispatch('open offer', { offeredTo: undefined, relationId: 'missing' });
    expect(openOffer).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.relationId' } });
    const mail = mailHandlers(options.presets, world)('conversation.send');
    expect(execute(f.writer, { commandId: 'B', protocolMajor: 1, method: 'conversation.send', target: world,
      params: { ...scope, relationId: 'duty-check', recipients: [editor], mentions: [editor], workspace: repo, messageId: 'B', conversationId: 'work', body: 'check' } }, owner, mail).status).toBe('received');
    for (const [id, group, other] of [['A', 'write', 'check'], ['B', 'check', 'write']] as const) {
      const opened = prepareRound(deps, editor)!;
      expect(opened.intent).toMatchObject({ messageIds: [id], roleInput: { groupId: group, workspace: repo } });
      expect(opened.systemPrompt).toContain('duty ' + group);
      expect(opened.systemPrompt).not.toContain('duty ' + other);
      if (id === 'A') {
        const { takeOpen, consumeOpenPermit } = await import('../../../src/execution/dispatch.js');
        const frame = f.write(tx => {
          const header = { sender: host, receiver: host, protocolMajor: 1, engineLaunchId: 'e', requestId: opened.intent.intentId, connectionGeneration: 1 };
          const frame = takeOpen(tx, opened.intent.round.attemptId, { ...header, local: host, peer: host }, {
            kind: 'tree.challenge', tree: opened.intent.tree, header, challenge: 'nonce' }, 'b')!;
          consumeOpenPermit(tx, f.budget, frame.permit);
          return frame;
        });
        f.accept(frame); f.finish(frame);
      }
    }
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('opens ungrouped delivery, inbox and revealed mail for a role in two groups', async () => {
  const { editor, business, repo, studio } = await import('../task-4/fixture.js');
  const { execute } = await import('@rawdesk/command-runtime/execute');
  const { worldMutations } = await import('../../../src/execution/world-commands.js');
  const { mailHandlers } = await import('../../../src/server.js');
  const f = fixture();
  const scope = business('a');
  try {
    f.write(tx => {
      f.configure(tx, ceo, scope, 'collector', 1);
      for (const id of ['write', 'check']) {
        put(tx, { domain: 'organization.business', id }, { organization: { archived: false, values: { executionScope: scope,
          relations: [{ relationId: id, kind: 'collaborates', from: { kind: 'role', id: editor.roleId },
            to: { kind: 'node', id }, responsibility: 'group duty ' + id }] } } });
      }
    });
    const handlers = { ...f.assignments, ...worldMutations(f.db, mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world), () => true) };
    const cmd = (method: keyof typeof handlers, id: string, params: Record<string, unknown>, target = world, caller: AuthenticatedCaller = owner, version?: number) =>
      execute(f.writer, { method, protocolMajor: 1, commandId: id, target, params, ...(version !== undefined && { expectedVersion: version }) },
        caller, handlers[method]);
    const role = (subjectId: string) => ({ ...world, subjectId, kind: 'role' as const });
    const boss = { ...world, kind: 'owner' as const, subjectId: owner.subjectId };
    const writer = { ...owner, principal: 'role' as const, subjectId: ceo.roleId };
    const members = [role(editor.roleId), role(ceo.roleId), boss];
    expect(cmd('conversation.open', 'group', { conversationId: 'group', members }).status).toBe('applied');
    expect(cmd('conversation.send', 'quiet', { conversationId: 'group', kind: 'post', messageId: 'quiet', body: 'quiet' }, world, writer).status).toBe('received');
    expect(cmd('conversation.open', 'blind', { conversationId: 'panel', members, collector: boss }).status).toBe('applied');
    expect(cmd('conversation.send', 'blind-answer', { conversationId: 'panel', kind: 'blindReply', replyId: 'answer', body: 'assessment' }, world, writer).status).toBe('received');
    expect(cmd('conversation.send', 'reveal', { conversationId: 'panel', kind: 'reveal', messageId: 'reveal',
      replyId: 'answer', memberVersion: 1, recipients: [editor] }).status).toBe('applied');
    const offer = f.offer(scope, 'offer', repo, ceo, editor);
    if ('error' in offer) throw offer.error;
    const { assignmentId } = (offer.result as { assignment: { assignmentId: string } }).assignment;
    const working = f.open(ceo, scope, repo);
    f.accept(working.frame);
    expect(cmd('assignments.claim', 'claim', { assignmentId }, ceo, owner, 1)).toMatchObject({ status: 'applied' });
    expect(cmd('assignments.transfer', 'transfer', { actionId: 'transfer', assignmentId, stateVersion: 2, toRole: editor, reason: 'review' }, ceo))
      .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.groupId' } });
    f.finish(working.frame);
    expect(cmd('assignments.deliver', 'deliver', { assignmentId, claimVersion: 2, messageId: 'delivery', body: 'done', artifacts: [] }, ceo).status).toBe('applied');
    expect(cmd('inbox.ask', 'ask', { itemId: 'item', recipient: role(editor.roleId), conversationId: 'inbox',
      messageId: 'question', body: 'check delivery' }, ceo).status).toBe('applied');
    const opened = f.open(editor, scope, studio);
    expect(opened.intent.messageIds).toEqual(expect.arrayContaining(['quiet', 'reveal', 'delivery', 'question']));
    expect(opened.input.groupId).toBeUndefined();
    expect(opened.input.prompt).not.toContain('group duty');
  } finally { f.db.close(); }
});

it('resolves the selected model without requiring a holder fallback and preserves the official default', async () => {
  const { explicitProfile } = await import('../../../src/execution/account-config.js');
  const root = mkdtempSync(join(tmpdir(), 'wire-profile-'));
  const file = join(root, 'execution.json');
  const account = { accountRef: 'account', version: 2, registration: { driverId: 'test-provider', configRef: 'installed',
    execution: host, authMode: 'subscription' as const } };
  try {
    writeFileSync(file, 'null');
    expect(explicitProfile(root, account, { accountRef: account.accountRef })).toBeUndefined();
    writeFileSync(file, JSON.stringify({ accounts: { installed: { driverId: account.registration.driverId, configDir: root,
      executable: '/fixture', driverVersion: 'test', currency: 'USD', estimatedMicros: 0, estimateSource: 'test', windows: [] } } }));
    refreshExecutionConfig(root);
    expect(explicitProfile(root, account, { accountRef: account.accountRef, model: 'selected' })).toMatchObject({ model: 'selected' });
    expect(explicitProfile(root, account, { accountRef: account.accountRef, model: null })).toMatchObject({ officialDefaultModel: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
