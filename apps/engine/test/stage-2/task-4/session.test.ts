import { expect, it } from 'vitest';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';
import { recordSettingsEvidence, settingsStatus } from '@rawdesk/occupancy/applied-settings';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { put } from '../../../src/execution/wake.js';
import { account, business, ceo, editor, fixture, global, repo, studio } from './fixture.js';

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
        role, parent: ceo, archived: true, version: 1, businessId: 'a', templateRoleId: 'editor', displayName: '编辑' });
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

it('requires a fresh observation after a directory change opens a new session with identical settings', () => {
  const f = fixture();
  const scope = business('a');
  try {
    f.post(scope, 'before', repo, editor);
    const first = f.open(editor, scope, repo);
    f.write(tx => {
      tx.apply(recordSettingsEvidence(tx, first.round, { kind: 'applied', promptDigest: first.input.promptDigest, sourceRef: 'first-observation' }));
      expect(settingsStatus(tx, first.round)?.firstRound).toEqual(first.round);
    });
    // A database saved by the preceding build has a key without the session ID.
    const oldKey = [first.input.selectionId, first.round.occupancyGeneration, first.input.settingsVersion, first.input.relationVersion, first.input.promptDigest];
    const migrated = f.db.prepare("UPDATE current_rows SET id=? WHERE domain='occupancy.appliedSettings' AND id=?")
      .run(JSON.stringify(oldKey), JSON.stringify([...oldKey, first.round.sessionId]));
    expect(migrated.changes).toBe(1);
    f.finish(first.frame);
    f.post(scope, 'after', studio, editor);
    const cold = f.open(editor, scope, studio);
    expect(cold.round.occupancyGeneration).toBe(first.round.occupancyGeneration);
    expect(cold.session.retiredSessionId).toBe(first.round.sessionId);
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
