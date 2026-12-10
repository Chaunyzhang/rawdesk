import { expect, it } from 'vitest';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';
import { recordSettingsEvidence, settingsStatus } from '@rawdesk/occupancy/applied-settings';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { put } from '../../src/execution/wake.js';
import { account, business, ceo, editor, fixture, global, repo, studio } from '../support/world.js';

it.each(['released', 'archived role', 'closed worker'] as const)('preserves the holder row for a %s seat on a stale wake', state => {
  const f = fixture();
  const role = state === 'closed worker' ? editor : ceo;
  const scope = state === 'closed worker' ? business('a') : global;
  const ref = { domain: 'occupancy.current', id: role.roleId };
  try {
    const prepare = () => f.write(tx => prepareRoleSession(f.db, tx, role, settingsFor(tx, role, { scope }), account, { hotReload: false }));
    const first = prepare()!;
    f.write(tx => {
      if (state === 'released') tx.apply(closeOccupant(tx, role, first.occupancyGeneration));
      if (state === 'closed worker') put(tx, { domain: 'organization.worker', id: role.roleId }, {
        role, initiatorRole: ceo, commandId: 'spawn', archived: true, version: 1, scope: 'node', worldId: role.worldId, scopeId: 'a', baseRoleId: 'editor', displayName: '编辑' });
      if (state === 'archived role') {
        const key = { domain: 'organization.role', id: role.roleId };
        const row = tx.readRow(key)!.value;
        put(tx, key, { ...row, organization: { ...row.organization as object, archived: true } });
      }
    });
    const before = f.write(tx => tx.readRow(ref));
    expect(before?.value.occupancyGeneration).toBe(first.occupancyGeneration);
    if (state === 'released') expect(before?.value).not.toHaveProperty('sessionId');
    expect(prepare()).toBeUndefined();
    expect(f.write(tx => tx.readRow(ref))).toEqual(before);
  } finally { f.db.close(); }
});

it('preserves session across directory changes and requires a fresh observation after a permitted reopen with identical settings', () => {
  const f = fixture();
  const scope = business('a');
  try {
    f.post(scope, 'before', repo, editor);
    const first = f.open(editor, scope, repo);
    f.write(tx => {
      tx.apply(recordSettingsEvidence(tx, first.round, { kind: 'applied', promptDigest: first.input.promptDigest, sourceRef: 'first-observation' }));
      expect(settingsStatus(tx, first.round)?.firstRound).toEqual(first.round);
    });
    f.finish(first.frame);
    f.post(scope, 'after', studio, editor);
    const resumed = f.open(editor, scope, studio);
    expect(resumed.round.occupancyGeneration).toBe(first.round.occupancyGeneration);
    expect(resumed.session.retiredSessionId).toBeUndefined();
    expect(resumed.round.sessionId).toBe(first.round.sessionId);
    expect(resumed.input.settingsVersion).toBe(first.input.settingsVersion);
    expect(resumed.input.promptDigest).toBe(first.input.promptDigest);
    f.write(tx => {
      expect(settingsStatus(tx, resumed.round)).toMatchObject({ status: '已生效', firstRound: first.round, sourceRef: 'first-observation' });
    });
    f.finish(resumed.frame);
    const reopened = f.write(tx => prepareRoleSession(f.db, tx, editor, settingsFor(tx, editor, { scope, workspace: studio }), account, { resumeRefused: true }))!;
    expect(reopened.retiredSessionId).toBe(first.round.sessionId);
    expect(reopened.sessionId).not.toBe(first.round.sessionId);
    f.post(scope, 'reopened', studio, editor);
    const cold = f.open(editor, scope, studio);
    expect(cold.round.occupancyGeneration).toBe(first.round.occupancyGeneration);
    expect(cold.round.sessionId).toBe(reopened.sessionId);
    expect(cold.round.sessionId).not.toBe(first.round.sessionId);
    expect(cold.input.settingsVersion).toBe(first.input.settingsVersion);
    expect(cold.input.promptDigest).toBe(first.input.promptDigest);
    f.write(tx => {
      tx.apply(recordSettingsEvidence(tx, first.round, { kind: 'applied', promptDigest: first.input.promptDigest, sourceRef: 'late-old' }));
      expect(settingsStatus(tx, first.round)).toMatchObject({ status: '已生效', firstRound: first.round, sourceRef: 'first-observation' });
      expect(settingsStatus(tx, cold.round)).toEqual({ status: '已提交，生效待证' });
      tx.apply(recordSettingsEvidence(tx, cold.round, { kind: 'applied', promptDigest: cold.input.promptDigest, sourceRef: 'cold-observation' }));
      expect(settingsStatus(tx, cold.round)).toEqual({ status: '已生效', firstRound: cold.round, sourceRef: 'cold-observation' });
      expect(settingsStatus(tx, first.round)?.firstRound).toEqual(first.round);
    });
  } finally { f.db.close(); }
});
