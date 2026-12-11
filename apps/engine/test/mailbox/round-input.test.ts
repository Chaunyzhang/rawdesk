import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readBudget } from '@rawdesk/budget/limits';
import { workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import { issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { Message } from '@rawdesk/contracts/base';
import type { OrganizationRelation } from '@rawdesk/contracts/organization';
import { recordSettingsEvidence, settingsStatus } from '@rawdesk/occupancy/applied-settings';
import { originalId } from '@rawdesk/memory/originals';
import { readOriginalGraph } from '@rawdesk/search-views/original-links';
import { injectForOpen } from '../../src/execution/dispatch.js';
import { confirmWorkspaceIdentity } from '../../src/execution/ingest.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { intentRef } from '../../src/execution/wake.js';
import { account, business, ceo, world, editor, fixture, global, host, office, repo, shop, studio } from '../support/world.js';

it('batches cross-scope mail into the seat scope, charges role ledgers and collects a world original', () => {
  const f = fixture();
  try {
    for (const [scope, id, workspace] of [[global, 'office', undefined], [business('a'), 'folder', studio],
      [business('a'), 'repository', repo], [business('b'), 'at-office', office]] as const) {
      expect(f.post(scope, id, workspace).status).toBe('received');
    }
    expect(f.post(business('a'), 'foreign-root', shop)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    // World role ceo merges all four cross-scope deliveries into one world/office round and charges only world budget.
    const ceoRound = f.open(ceo, global, office);
    expect(ceoRound.frame.inputs.map(mail => 'messageId' in mail ? mail.messageId : mail.occurrenceId))
      .toEqual(['office', 'folder', 'repository', 'at-office']);
    expect(ceoRound.frame.workspace).toEqual(office);
    expect(ceoRound.frame.permit.binding).toMatchObject(global);
    expect(ceoRound.intent.scope).toEqual(global);
    expect(ceoRound.input.prompt.includes('制作规则')).toBe(false);
    expect(ceoRound.input.prompt).toContain('笔记（notes，v1）\n记录结果\n/installed/notes/v1');
    const injected: string[] = [];
    f.write(tx => {
      expect(ceoRound.intent.credentials).toEqual([]);
      injectForOpen(tx, { peer: host, round: ceoRound.round, scope: global, inject: (_ref, value) => injected.push(value) },
        grant => grant.scope === 'node' ? grant.scopeId : grant.worldId);
      expect(ceoRound.frame.permit.binding).not.toHaveProperty('scopeId');
      expect(ceoRound.frame.permit.binding).not.toHaveProperty('businessId');
      const message = tx.readRow({ domain: 'conversations.message', id: 'office' })!.value as Message;
      const record = tx.readRow({ domain: 'memory.original', id: originalId({ holder: host, sourceId: 'office' }) })?.value;
      expect(record).toMatchObject({ body: message.body, ...global, role: ceo });
    });
    const graph = readOriginalGraph(f.db, { method: 'memory.graph', target: world, commandId: 'office-original',
      protocolMajor: 1, params: { source: { holder: host, sourceId: 'office' } } }, { canRead: () => true, canFollow: () => true }, 1);
    expect(graph.status).toBe('ok');
    expect(graph.items).toHaveLength(1);
    expect(graph.items[0]).toMatchObject({ ...global, body: 'office', role: ceo });
    expect(graph.items[0]).not.toHaveProperty('businessId');
    expect(injected).toEqual([]);
    f.finish(ceoRound.frame);

    // Node roles execute strictly in their own node scope and charge their own node ledger + world ledger.
    const reviewer = { ...world, roleId: 'reviewer' };
    f.write(tx => f.configure(tx, reviewer, business('b'), '审稿', 1));
    expect(f.post(global, 'ed-world', office, editor).status).toBe('received');
    expect(f.post(business('a'), 'ed-studio', studio, editor).status).toBe('received');
    expect(f.post(business('a'), 'ed-repo', repo, editor).status).toBe('received');
    expect(f.post(business('b'), 'rev-b', shop, reviewer).status).toBe('received');
    for (const [role, scope, ids, workspace] of [
      [editor, business('a'), ['ed-world', 'ed-studio'], studio],
      [editor, business('a'), ['ed-repo'], repo],
      [reviewer, business('b'), ['rev-b'], shop],
    ] as const) {
      const opened = f.open(role, scope, workspace);
      expect(opened.frame.inputs.map(mail => 'messageId' in mail ? mail.messageId : mail.occurrenceId)).toEqual(ids);
      expect(opened.frame.permit.binding).toMatchObject(scope);
      const roleInjected: string[] = [];
      f.write(tx => {
        injectForOpen(tx, { peer: host, round: opened.round, scope, inject: (_ref, value) => roleInjected.push(value) },
          grant => grant.scope === 'node' ? grant.scopeId : grant.worldId);
      });
      expect(roleInjected).toEqual([scope.scopeId]);
      f.finish(opened.frame);
    }
    const balances = f.db.prepare("SELECT id,value_json FROM current_rows WHERE domain='budget.ledger'").all().map(row =>
      ({ ref: { domain: 'budget.ledger', id: String(row.id) }, row: { version: 1, value: JSON.parse(String(row.value_json)) } }));
    const snapshot = { watermark: 1, rows: balances };
    const sum = readBudget(world, 'USD', { ...global, accountRef: 'account' }, snapshot);
    expect(sum).not.toHaveProperty('node');
    expect(sum.world).toMatchObject({ used: 80, reserved: 0 });
    expect(sum.accountWindows[0]).toMatchObject({ used: 4, reserved: 0 });
    expect(readBudget(world, 'USD', business('a'), snapshot).node?.used).toBe(40);
    expect(readBudget(world, 'USD', business('b'), snapshot).node?.used).toBe(20);
    expect(f.write(tx => workDirectory(tx, business('b'), editor).workspace)).toEqual(shop);
  } finally { f.db.close(); }
});

it('freezes the dispatched assignment checkout while opening in the receiving seat scope', () => {
  const f = fixture();
  try {
    for (const [scope, id, where] of [[business('a'), 'repo-offer', repo], [business('b'), 'office-offer', office]] as const) {
      expect(f.offer(scope, id, where)).toMatchObject({ status: 'applied', result: { assignment: { ...scope, workspace: where } } });
      const { frame } = f.open(editor, business('a'), where);
      expect(frame.inputs.map(input => 'messageId' in input ? input.messageId : input.occurrenceId)).toEqual([id]);
      expect(frame.permit.binding).toMatchObject(business('a'));
      expect(frame.workspace).toEqual(where);
      f.finish(frame);
    }
  } finally { f.db.close(); }
});

it('opens each role on its own seat scope regardless of dispatch scope', () => {
  const f = fixture();
  try {
    const receipt = f.offer(global, 'world-offer', office);
    expect(receipt).toMatchObject({ status: 'applied', result: { assignment: { ...global, workspace: office } } });
    const edRound = f.open(editor, business('a'), office);
    expect(edRound.frame.inputs.map(input => 'messageId' in input ? input.messageId : input.occurrenceId)).toEqual(['world-offer']);
    expect(edRound.frame.permit.binding).toMatchObject(business('a'));
    expect(edRound.frame.workspace).toEqual(office);
    f.finish(edRound.frame);

    const ceoReceipt = f.offer(business('a'), 'ceo-offer', office, ceo, editor);
    expect(ceoReceipt).toMatchObject({ status: 'applied', result: { assignment: { ...business('a'), workspace: office } } });
    const ceoRound = f.open(ceo, global, office);
    expect(ceoRound.frame.inputs.map(input => 'messageId' in input ? input.messageId : input.occurrenceId)).toEqual(['ceo-offer']);
    expect(ceoRound.frame.permit.binding).toMatchObject(global);
    expect(ceoRound.frame.permit.binding).not.toHaveProperty('scopeId');
    expect(ceoRound.frame.permit.binding).not.toHaveProperty('businessId');
    expect(ceoRound.frame.workspace).toEqual(office);
    f.finish(ceoRound.frame);
  } finally { f.db.close(); }
});

it('keeps generation at a settings change, revokes only the retired session and separates read and application evidence', () => {
  const f = fixture();
  const edge = (id: string, duty: string): OrganizationRelation => ({ relationId: id, kind: 'collaborates',
    from: { kind: 'role', id: editor.roleId }, to: { kind: 'node', id }, responsibility: duty });
  const edges = [edge('a', '写稿'), edge('b', '发货')];
  const scope = business('a');
  try {
    f.write(tx => f.configure(tx, editor, scope, '第一版', 2, edges));
    f.post(scope, 'first', repo, editor);
    const first = f.open(editor, scope, repo);
    const token = f.write(tx => {
      const issued = issueSessionToken({ ...scope, role: editor, execution: host, occupancyGeneration: first.round.occupancyGeneration,
        sessionId: first.round.sessionId, tree: first.frame.tree });
      tx.apply(issued.changes);
      return issued.secret;
    });
    const selection = { scope, workspace: repo, groupId: 'a', relationId: 'a' };
    const before = f.write(tx => settingsFor(tx, editor, selection));
    expect(before.relations).toEqual([edges[0]]);
    const originalHolder = f.write(tx => prepareRoleSession(f.db, tx, ceo, settingsFor(tx, ceo, { scope: global }), account, { hotReload: false }))!;
    f.write(tx => f.configure(tx, editor, scope, '第二版', 3, [edges[0]!, edge('b', '核单')]));
    f.write(tx => {
      const after = settingsFor(tx, editor, selection);
      expect(after.relations).toEqual(before.relations);
      expect(after.prompt).not.toContain('写稿');
      expect(after.prompt).not.toContain('核单');
      expect(prepareRoleSession(f.db, tx, editor, after, account, { hotReload: false })).toBeUndefined();
      const updated = prepareRoleSession(f.db, tx, ceo, settingsFor(tx, ceo, { scope: global }), account, { hotReload: false });
      expect(updated).toEqual(originalHolder);
      expect(updated?.retiredSessionId).toBeUndefined();
      expect(settingsStatus(tx, first.round)?.status).toBe('已提交，生效待证');
      expect((tx.readRow(intentRef(first.round.attemptId))!.value.roleInput as typeof first.input).prompt).toContain('第一版');
    });
    f.finish(first.frame);
    f.post(scope, 'hot', repo, editor);
    const hot = f.open(editor, scope, repo, true);
    expect(hot.round.sessionId).toBe(first.round.sessionId);
    expect(hot.round.occupancyGeneration).toBe(first.round.occupancyGeneration);
    f.write(tx => {
      const skill = hot.input.skills[0]!;
      tx.apply(recordSettingsEvidence(tx, hot.round, { kind: 'skillRead', skill: { packageId: skill.packageId, version: skill.version },
        installedPath: skill.installedPath, sourceRef: 'read-receipt' }));
      expect(settingsStatus(tx, hot.round)?.status).toBe('已提交，生效待证');
      tx.apply(recordSettingsEvidence(tx, hot.round, { kind: 'applied', promptDigest: hot.input.promptDigest, sourceRef: 'observed-marker' }));
      expect(settingsStatus(tx, hot.round)).toMatchObject({ status: '已生效', firstRound: hot.round, sourceRef: 'observed-marker' });
    });
    f.finish(hot.frame);
    f.write(tx => f.configure(tx, editor, scope, '第三版', 4, edges));
    f.post(scope, 'kept', repo, editor);
    const kept = f.open(editor, scope, repo, false);
    expect(kept.round.sessionId).toBe(hot.round.sessionId);
    expect(kept.round.occupancyGeneration).toBe(hot.round.occupancyGeneration);
    f.write(tx => {
      expect(tx.readRow({ domain: 'session.token', id: sessionDigest(token) })?.value.revoked).toBe(false);
      expect(settingsStatus(tx, kept.round)?.status).toBe('已提交，生效待证');
    });
    f.finish(kept.frame);
    const reopened = f.write(tx => prepareRoleSession(f.db, tx, editor, settingsFor(tx, editor, selection), account, { resumeRefused: true }))!;
    expect(reopened.retiredSessionId).toBe(hot.round.sessionId);
    f.post(scope, 'cold', repo, editor);
    const cold = f.open(editor, scope, repo);
    expect(cold.round.sessionId).toBe(reopened.sessionId);
    expect(cold.round.sessionId).not.toBe(hot.round.sessionId);
    expect(cold.round.occupancyGeneration).toBe(hot.round.occupancyGeneration);
    f.write(tx => {
      expect(tx.readRow({ domain: 'session.token', id: sessionDigest(token) })?.value.revoked).toBe(true);
      expect(settingsStatus(tx, cold.round)?.status).toBe('已提交，生效待证');
    });
  } finally { f.db.close(); }
});

it('rejects a changed directory identity for an already observed workspace', () => {
  const f = fixture();
  const instance = mkdtempSync(join(tmpdir(), 's2-4-workspace-'));
  try {
    const folder = join(instance, 'sub');
    mkdirSync(folder);
    function observed(relativePath: string) {
      const entry = statSync(folder, { bigint: true });
      return { workspace: { ...repo, relativePath }, volumeId: String(entry.dev), fileId: String(entry.ino) };
    }
    const first = observed('sub');
    f.write(tx => confirmWorkspaceIdentity(tx, { ...repo, relativePath: 'sub/' }, first));
    f.write(tx => confirmWorkspaceIdentity(tx, { ...repo, relativePath: './sub' }, observed('sub/')));
    expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='execution.workspaceIdentity'").get()?.n).toBe(1);
    renameSync(folder, folder + '-previous');
    mkdirSync(folder);
    const replaced = observed('./sub');
    expect(replaced.fileId).not.toBe(first.fileId);
    expect(() => f.write(tx => confirmWorkspaceIdentity(tx, first.workspace, replaced))).toThrow('identity changed');
  } finally {
    f.db.close();
    rmSync(instance, { recursive: true, force: true });
  }
});
