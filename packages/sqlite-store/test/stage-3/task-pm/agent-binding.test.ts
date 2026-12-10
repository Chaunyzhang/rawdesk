import { expect, it } from 'vitest';
import { openWorldDatabase } from '../../../src/world-db.js';

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };
const execution = { deviceId: world.deviceId, instanceId: world.instanceId };

it('projects reasoningEffort and permissionMode (string, null, omitted) into occupancy.agentBinding on insert and update', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const put = db.prepare(`INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)
      ON CONFLICT(domain,id) DO UPDATE SET version=version+1,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence`);
    const read = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.agentBinding' AND id=?");
    const agent = (id: string) => JSON.parse(String(read.get(id)?.value_json)) as Record<string, unknown>;
    put.run('occupancy.account', 'login', JSON.stringify({ accountRef: 'login', registration: { driverId: 'claude', execution } }), 1);
    const bind = (role: string, selection: Record<string, unknown>, sequence: number) => {
      const id = JSON.stringify([role, 'world', null]);
      put.run('occupancy.accountBinding', id, JSON.stringify({ role: { ...world, roleId: role },
        scope: { scope: 'world', worldId: world.worldId }, selection: { accountRef: 'login', ...selection }, occupancyGeneration: 0, version: 1 }), sequence);
      return id;
    };

    const chosen = bind('pm', { model: 'claude-sonnet-x', reasoningEffort: 'high', permissionMode: 'acceptEdits' }, 2);
    expect(agent(chosen)).toMatchObject({ agent: { driverId: 'claude', execution },
      model: 'claude-sonnet-x', reasoningEffort: 'high', permissionMode: 'acceptEdits' });
    expect(agent(chosen)).not.toHaveProperty('selection');

    // Null stays null so readers can distinguish vendor default from never chosen.
    const cleared = bind('writer', { model: null, reasoningEffort: null, permissionMode: null }, 3);
    expect(agent(cleared)).toMatchObject({ model: null, reasoningEffort: null, permissionMode: null });

    const omitted = bind('editor', {}, 4);
    expect(agent(omitted)).not.toHaveProperty('model');
    expect(agent(omitted)).not.toHaveProperty('reasoningEffort');
    expect(agent(omitted)).not.toHaveProperty('permissionMode');

    bind('pm', { model: 'claude-haiku-x' }, 5);
    expect(agent(chosen)).toMatchObject({ model: 'claude-haiku-x' });
    expect(agent(chosen)).not.toHaveProperty('reasoningEffort');
    expect(agent(chosen)).not.toHaveProperty('permissionMode');

    bind('editor', { reasoningEffort: 'low', permissionMode: 'default' }, 6);
    expect(agent(omitted)).toMatchObject({ reasoningEffort: 'low', permissionMode: 'default' });
  } finally {
    db.close();
  }
});
