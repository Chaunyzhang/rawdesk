import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { ceo, company, fixture, global, host, office, owner } from '../task-4/fixture.js';

it('uses the office, freezes the submitted settings and reopens an unsent intent against its original account version', () => {
  const root = mkdtempSync(join(tmpdir(), 'wire-preparation-'));
  const f = fixture();
  try {
    f.write(tx => {
      for (const [domain, id] of [['organization.company', company.companyId], ['organization.role', ceo.roleId]] as const) {
        const ref = { domain, id };
        put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
      }
    });
    const profile = { executable: join(root, 'cli'), configDir: root, model: 'fixture', accountRef: 'fixture',
      accountConfigVersion: 'one', driverVersion: 'fixture', currency: 'USD', estimatedMicros: 20, estimateSource: 'sample', windows: [] };
    const settings = join(root, 'execution.json');
    writeFileSync(settings, JSON.stringify(profile));
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId },
      launch: 'e', buildId: 'b', presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const deps = { options, company, db: f.db, commit: companyCommit(f.writer, company, owner), idle: new Map(), prepareWake: prepareMailWake };
    expect(f.post(global, 'office-mail').status).toBe('received');
    const first = prepareRound(deps, ceo)!;
    expect(first).toMatchObject({ scope: global, intent: { workspace: office }, config: { accountConfigVersion: 'one' } });
    expect(first.systemPrompt).toContain('/installed/notes/v1');
    writeFileSync(settings, JSON.stringify({ ...profile, accountConfigVersion: 'two', executable: join(root, 'changed-cli') }));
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
      for (const [domain, id] of [['organization.company', company.companyId], ['organization.role', editor.roleId]] as const) {
        const ref = { domain, id };
        put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
      }
    });
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
      presets: fileURLToPath(new URL('../../../../../presets/', import.meta.url)), build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ executable: '/fixture', configDir: root, model: 'model',
      accountRef: 'fixture', accountConfigVersion: 'one', driverVersion: 'fixture', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] }));
    const deps = { options, company, db: f.db, commit: companyCommit(f.writer, company, owner), idle: new Map(), prepareWake: prepareMailWake };
    const dispatch = (id: string, selection: object) => execute(f.writer, { commandId: id, method: 'assignments.dispatch',
      target: ceo, protocolMajor: 1, params: { ...scope, ...selection, messageId: id, workspace: repo, offeredTo: editor, conversationId: 'work', body: id } },
    owner, f.assignments['assignments.dispatch']);
    expect(dispatch('ambiguous', {})).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.groupId' } });
    expect(dispatch('A', { groupId: 'write' })).toMatchObject({ result: { assignment: { groupId: 'write' } } });
    const mail = mailHandlers(options.presets, company)('conversation.send');
    expect(execute(f.writer, { commandId: 'B', protocolMajor: 1, method: 'conversation.send', target: company,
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
