import { expect, it } from 'vitest';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };
const execution = { deviceId: world.deviceId, instanceId: world.instanceId };

it('projects the selected effort into the Agent binding when the binding is written and when it changes', () => {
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

    const chosen = bind('pm', { model: 'claude-sonnet-x', reasoningEffort: 'high' }, 2);
    expect(agent(chosen)).toMatchObject({ agent: { driverId: 'claude', execution }, model: 'claude-sonnet-x', reasoningEffort: 'high' });
    expect(agent(chosen)).not.toHaveProperty('selection');

    // A null effort stays null so readers can tell "vendor default" from "never chosen".
    const vendor = bind('writer', { model: null, reasoningEffort: null }, 3);
    expect(agent(vendor)).toMatchObject({ model: null, reasoningEffort: null });
    const never = bind('editor', {}, 4);
    expect(agent(never)).not.toHaveProperty('model');
    expect(agent(never)).not.toHaveProperty('reasoningEffort');

    bind('pm', { model: 'claude-haiku-x' }, 5);
    expect(agent(chosen)).toMatchObject({ model: 'claude-haiku-x' });
    expect(agent(chosen)).not.toHaveProperty('reasoningEffort');
    bind('editor', { reasoningEffort: 'low' }, 6);
    expect(agent(never)).toMatchObject({ reasoningEffort: 'low' });
  } finally {
    db.close();
  }
});
